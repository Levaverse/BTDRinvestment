// 发布链增量化（2.13）：releasesThrough 从最近一个可信基点起只验证新增的合并，输出仍是从引导合并开始的完整列表（前缀取自基点那次可信运行的
// verified-integration-input 产物，逐项标 trusted: true）。假仓库 + 假接口 + 假产物（fakeArtifacts），不联网。编号对应计划 2.13 的验收表 I-1 到 I-15。
//
// 公共夹具 H：引导合并 B0（根提交）、板块 shop 带迁移 M1、报告 R1、类型同步 T1、板块 blog 无迁移 M2、板块 shop 第二个迁移 M3，共 6 个第一父提交。
// 可信运行的产物用全量模式真实跑出的列表；每个测试复制一份现成的 H。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_BASE_SEARCH, RELEASE_LIST_POLICY, findTrustedBase, manual, releasesThrough } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts, holdingOrigin } from "./helpers/fake-api.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";

const REPO = "acme/shop";
const MAINT = "maint-login";
const BOT = "github-actions[bot]";
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/";
const RUN = 900;
const hex = (n) => String(n).padStart(40, "d");
const BOOT_HEAD = hex(1);
const mig = (name) => "db/migrations/" + name;
const ARTIFACT = "verified-integration-input";

const modulesJson = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/shop/**", "db/migrations/*_shop_*.sql"] },
    { id: "blog", dependsOn: ["foundation"], writablePaths: ["src/features/blog/**"] },
    { id: "none", dependsOn: ["foundation"], writablePaths: ["src/features/none/**", "db/migrations/*_none_*.sql"] },
  ],
}, null, 2) + "\n";

const scratchDirs = [];
const repos = new Set();
after(() => {
  repos.forEach((repo) => repo.dispose());
  scratchDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function scratch(name) {
  const dir = join(fixtureRoot(), "inc-" + name + "-" + scratchDirs.length);
  mkdirSync(dir, { recursive: true });
  scratchDirs.push(dir);
  return dir;
}

// 发布链在调用时才读这三个环境变量，所以导入之后再设也有效。
function setEnv() {
  process.env.GITHUB_REPOSITORY = REPO;
  process.env.MAINTAINER_GITHUB_LOGIN = MAINT;
  delete process.env.MACHINE_GITHUB_LOGIN;
}

// 一个"集成链"的夹具：造提交，同时登记 PR、头上的证据、可信状态与产物。start 是下一个 PR 编号/头提交号的起点。
function newWorld(repo, routes, start, readOnly = false) {
  let counter = start;
  const pullsKey = (sha) => "commits/" + sha + "/pulls?per_page=100";
  const statusesKey = (sha) => "commits/" + sha + "/statuses?per_page=100";

  const w = {
    repo,
    routes,
    artifacts: {},
    counter: () => counter,
    pullsKey,
    statusesKey,
    setPulls(sha, prs) {
      routes[pullsKey(sha)] = [prs];
      if (!routes[statusesKey(sha)]) routes[statusesKey(sha)] = [[]];
    },
    pr({ sha, number, base = "integration", head, headSha, mergedBy = MAINT }) {
      return {
        number, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: sha, base: { ref: base },
        head: { ref: head, sha: headSha, repo: { full_name: REPO } }, merged_by: { login: mergedBy },
      };
    },
    // 给 PR 头登记齐全的证据：可信 guard、verify、可信 e2e、Vercel。
    evidence(head, n) {
      routes[statusesKey(head)] = [[
        { context: "guard", state: "success", creator: { login: BOT }, target_url: RUN_URL + (100 + n) },
        { context: "e2e", state: "success", creator: { login: BOT }, target_url: RUN_URL + (200 + n) },
        { context: "Vercel", state: "success", creator: { login: "vercel[bot]" } },
      ]];
      routes["commits/" + head + "/check-runs?filter=latest&per_page=100"] = [{
        check_runs: [{ name: "verify", head_sha: head, app: { slug: "github-actions" }, conclusion: "success" }],
      }];
      routes["actions/runs/" + (100 + n)] = { id: 100 + n, path: ".github/workflows/guard.yml@refs/heads/main", event: "pull_request_target", conclusion: "success", repository: { full_name: REPO } };
      routes["actions/runs/" + (100 + n) + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "guard-" + head }] }];
      routes["actions/runs/" + (200 + n)] = { id: 200 + n, path: ".github/workflows/e2e-status.yml@refs/heads/main", event: "workflow_run", conclusion: "success", repository: { full_name: REPO } };
      routes["actions/runs/" + (200 + n) + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "e2e-" + head }] }];
    },
    // 在集成链上造一次 squash 合并，登记 PR 与证据。返回 { sha, head, number, branch }。
    merge({ branch, files, mergedBy = MAINT, noEvidence = false, message, headSha }) {
      if (readOnly) throw new Error("This world shares a repository with other tests; ask for an isolated world to add commits");
      counter += 1;
      const head = headSha ?? hex(counter);
      const sha = repo.squashOnto("integration", files, message ?? ("merge " + branch));
      const number = 10 + counter;
      w.setPulls(sha, [w.pr({ sha, number, head: branch, headSha: head, mergedBy })]);
      if (!noEvidence) w.evidence(head, counter);
      return { sha, head, number, branch };
    },
    // 登记合并提交 sha 上的 integration-schema 状态与它指向的运行。每个选项都可单独改坏。
    schemaStatus(sha, {
      creator = BOT, state = "success", runId = RUN, runPath = ".github/workflows/migrate-integration.yml", branch = "main",
      event = "workflow_run", conclusion = "success", url,
    } = {}) {
      routes[statusesKey(sha)] = [[{ context: "integration-schema", state, creator: { login: creator }, target_url: url ?? RUN_URL + runId }]];
      routes["actions/runs/" + runId] = { id: runId, repository: { full_name: REPO }, head_branch: branch, event, path: runPath + "@refs/heads/main", conclusion };
    },
    // 一次可信运行：给 shas 发可信成功状态，并登记它的 verified-integration-input 产物。
    trust(shas, runId, releases) {
      for (const sha of shas) w.schemaStatus(sha, { runId });
      w.artifacts[runId + "/" + ARTIFACT] = releases;
    },
  };
  return w;
}

let seed;
let shared;
// 公共夹具 H 的一份副本。isolated 为真时仓库是独立的一份（可以往里加提交、移分支）；否则与别的测试共用同一个只读仓库，只有接口路由与产物是自己的。
function world(name, { isolated = false } = {}) {
  if (!seed) {
    const repo = createRepo("inc-seed");
    repos.add(repo);
    seed = newWorld(repo, {}, 1);
    seed.boot = repo.commit({
      "docs/modules.json": modulesJson,
      "src/lib/database.types.ts": "export type Json = null;\n",
      "src/app/page.tsx": "export default function Page() { return null; }\n",
      "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n',
      "e2e/acceptance/delivered/shop.json": '{"delivered":false}\n',
      "e2e/acceptance/delivered/blog.json": '{"delivered":false}\n',
      [mig("20260101000000_foundation_schema.sql")]: "create table t (id int);\n",
    }, "stage-0", "integration");
    seed.setPulls(seed.boot, [seed.pr({ sha: seed.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    // 入口脚本读 origin/main 上的档位（读不出就拒绝）：给一个只带 docs/tier.md 的 main 头，标准档（integration 链）。
    repo.setRemote("main", repo.commit({ "docs/tier.md": "tier: standard\n" }, "tier", "tier-holder"));
    seed.m1 = seed.merge({ branch: "module/shop", files: { "src/features/shop/a.ts": "export const a = 1;\n", [mig("20260102000000_shop_add.sql")]: "create table shop_a (id int);\n" } });
    seed.r1 = seed.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" } });
    seed.t1 = seed.merge({ branch: "fix/foundation-3", files: { "src/lib/database.types.ts": "export type Json = string;\n" }, noEvidence: true });
    seed.m2 = seed.merge({ branch: "module/blog", files: { "src/features/blog/a.ts": "export const a = 1;\n" } });
    seed.m3 = seed.merge({ branch: "module/shop", files: { [mig("20260105000000_shop_more.sql")]: "create table shop_b (id int);\n" } });
    // 公共夹具 H 上不变的结果只算一次：全量模式到 M2 的列表（可信运行的产物）与到 M3 的列表。
    seed.expected = { toM2: full(seed, seed.m2.sha).releases, toM3: full(seed, seed.m3.sha).releases };
    assert.equal(seed.expected.toM2.length, 5);
    assert.equal(seed.expected.toM3.length, 6);
  }
  let repo;
  if (isolated) {
    repo = seed.repo.clone(name);
    repos.add(repo);
  } else {
    shared ??= seed.repo.clone("inc-shared");
    repos.add(shared);
    repo = shared;
  }
  const w = newWorld(repo, structuredClone(seed.routes), seed.counter(), !isolated);
  Object.assign(w, { boot: seed.boot, m1: seed.m1, r1: seed.r1, t1: seed.t1, m2: seed.m2, m3: seed.m3 });
  // 每个测试一份可以随便改的副本。
  w.fullToM2 = structuredClone(seed.expected.toM2);
  w.fullToM3 = structuredClone(seed.expected.toM3);
  return w;
}

// git 的输出按命令缓存：同一个提交号的内容永远不变，所以只缓存不含 origin/integration、origin/main 的命令（那两个引用会移动）；出错不缓存。
const gitCache = new Map();
function cachedGit(repo) {
  return (...args) => {
    const cacheable = !args.some((arg) => /origin\/(?:integration|main)/.test(arg));
    const key = args.join("\u0000");
    if (cacheable && gitCache.has(key)) return gitCache.get(key);
    const output = repo.git(...args).trim();
    if (cacheable) gitCache.set(key, output);
    return output;
  };
}
const ioFor = (w) => ({ git: cachedGit(w.repo), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts) });

// H 里到 M2 为止的五个提交。
const upToM2 = (w) => [w.boot, w.m1.sha, w.r1.sha, w.t1.sha, w.m2.sha];

// 跑一次 releasesThrough（io 是新的，调用记录在 result.io 里）。origin/integration 指向当前 integration 头。
function run(w, target, options) {
  setEnv();
  w.repo.setRemote("integration", w.repo.rev("integration"));
  const io = ioFor(w);
  try {
    return { ok: true, releases: releasesThrough(target, true, io, options), io };
  } catch (error) {
    return { ok: false, message: error.message, io };
  }
}
const full = (w, target) => run(w, target, { mode: "full" });
const core = ({ sha, owner, typeSync, reviewedSha }) => ({ sha, owner, typeSync, reviewedSha });
const withoutTrusted = (releases) => releases.map(({ trusted, ...rest }) => rest);
const endpoints = (result) => result.io.api.calls.map((call) => call.endpoint);
const pullsCalls = (result) => endpoints(result).filter((endpoint) => /^commits\/[0-9a-f]{40}\/pulls\?per_page=100$/.test(endpoint));

// 增量没有用上基点时，结果与全量逐项相同（H 上到 M3 的全量结果是预先算好的），没有任何条目带 trusted。
function assertSameAsFull(w, label) {
  const inc = run(w, w.m3.sha);
  assert.equal(inc.ok, true, label + "：" + inc.message);
  assert.deepEqual(inc.releases, w.fullToM3, label);
  assert.ok(inc.releases.every((entry) => entry.trusted === undefined), label + "：不该有 trusted");
  return inc;
}

describe("I-1、I-2：基点与等价", () => {
  test("I-1 增量与全量逐项相同；前 5 项带 trusted；调用次数按新增提交算", () => {
    const w = world("inc-i1");
    const artifact = w.fullToM2;
    assert.equal(artifact.length, 5);
    w.trust(upToM2(w), RUN, artifact);
    const inc = run(w, w.m3.sha);
    const all = full(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.equal(all.ok, true, all.message);
    assert.deepEqual(inc.releases.map(core), all.releases.map(core));
    assert.deepEqual(withoutTrusted(inc.releases), all.releases);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    // 只对 M3 查 PR；基点查找：M2 的状态 1 次、运行 1 次、产物下载 1 次。
    assert.deepEqual(pullsCalls(inc), ["commits/" + w.m3.sha + "/pulls?per_page=100"]);
    assert.equal(endpoints(inc).filter((endpoint) => endpoint === w.statusesKey(w.m2.sha)).length, 1);
    assert.equal(endpoints(inc).filter((endpoint) => endpoint === "actions/runs/" + RUN).length, 1);
    assert.deepEqual(inc.io.downloadArtifact.calls, [RUN + "/" + ARTIFACT]);
    // 全量对每个提交都查了 PR。
    assert.equal(pullsCalls(all).length, 6);
    assert.deepEqual(all.io.downloadArtifact.calls, []);
  });

  test("I-1 把增量输出交给 collectBatches 与 migrate：与全量输出走完同一串语句", () => {
    const w = world("inc-i1-migrate");
    w.trust(upToM2(w), RUN, w.fullToM2);
    const inc = run(w, w.m3.sha);
    const viaInc = migrateRun(w.repo, inc.releases);
    const viaAll = migrateRun(w.repo, w.fullToM3);
    assert.equal(viaAll.ok, true, viaAll.message);
    assert.equal(viaInc.ok, true, viaInc.message);
    assert.deepEqual(viaInc.log, viaAll.log);
    assert.ok(viaInc.log.some((entry) => entry.kind === "query" && entry.sql.includes("create table shop_b")), "后缀里的迁移照常执行");
  });

  test("I-2 目标自身已可信：基点仍是 M2，M3 仍被分类、仍查 PR", () => {
    const w = world("inc-i2");
    w.trust(upToM2(w), RUN, w.fullToM2);
    w.schemaStatus(w.m3.sha, { runId: RUN });
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    assert.deepEqual(pullsCalls(inc), ["commits/" + w.m3.sha + "/pulls?per_page=100"]);
    assert.equal(endpoints(inc).filter((endpoint) => endpoint === w.statusesKey(w.m3.sha)).length, 1, "M3 的状态只在 hasTrustedSchemaStatus 里查一次，基点查找不看目标自身");
    assert.deepEqual(withoutTrusted(inc.releases), w.fullToM3);
  });

  test("I-2 目标自己有可信状态也不跳过分类：认不出的目标照样报错", () => {
    const w = world("inc-i2-unrecognised");
    w.trust(upToM2(w), RUN, w.fullToM2);
    w.schemaStatus(w.m3.sha, { runId: RUN });
    w.routes[w.pullsKey(w.m3.sha)][0][0].head.ref = "feature/x";
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, false);
    assert.match(inc.message, new RegExp("^Unrecognised integration merge " + w.m3.sha));
  });

  test("产物里排在基点之后的条目不会被带成可信：基点之后的提交仍然重新验证", () => {
    const w = world("inc-later-entries");
    // 这次可信运行的列表一直排到 M3；但只有 M2 及以前有可信状态，基点是 M2。
    w.trust(upToM2(w), RUN, w.fullToM3);
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    assert.deepEqual(pullsCalls(inc), ["commits/" + w.m3.sha + "/pulls?per_page=100"]);
  });
});

describe("I-3、I-4：历史误判被隔离，新增误判被拒", () => {
  test("I-3 历史上的误判 X 在基点之前：增量成功，全量报 Unrecognised … X", () => {
    const w = world("inc-i3");
    const artifact = w.fullToM2;
    w.trust(upToM2(w), RUN, artifact);
    // R1 在产物里是认得出的报告；把它的 PR 换成一个不属任何类别的分支，就是"后来才认不出"的历史合并 X。
    w.routes[w.pullsKey(w.r1.sha)][0][0].head.ref = "feature/x";
    const inc = run(w, w.m3.sha);
    const all = full(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    assert.equal(inc.releases[2].sha, w.r1.sha);
    assert.equal(all.ok, false);
    assert.match(all.message, new RegExp("^Unrecognised integration merge " + w.r1.sha));
  });

  test("I-4 基点之后新增的认不出的合并 X：报错含 X 的提交号、PR 号、分支名和改动文件数", () => {
    const w = world("inc-i4");
    w.trust(upToM2(w), RUN, w.fullToM2);
    w.routes[w.pullsKey(w.m3.sha)][0][0].head.ref = "feature/x";
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, false);
    assert.ok(inc.message.startsWith("Unrecognised integration merge " + w.m3.sha + " (PR #" + w.m3.number + ", branch feature/x, 1 files)"), inc.message);
    assert.equal(full(w, w.m3.sha).message, inc.message, "全量报同一句");
  });

  test("认不出的原因（前三条）跟在括号之后；没有原因时只有括号", () => {
    const w = world("inc-i4-reasons");
    // 地基修订没有批准记录：有原因。
    w.routes[w.pullsKey(w.m3.sha)][0][0].head.ref = "fix/foundation-8";
    const withReason = full(w, w.m3.sha);
    assert.equal(withReason.ok, false);
    assert.match(withReason.message, /^Unrecognised integration merge [0-9a-f]{40} \(PR #\d+, branch fix\/foundation-8, 1 files\): foundation-repair：没有这个 PR 的批准记录(?:; |$)/);
    assert.ok(withReason.message.split("; ").length <= 3, "最多前三条原因：" + withReason.message);
    // 不属任何类别的分支名：没有原因可报。
    w.routes[w.pullsKey(w.m3.sha)][0][0].head.ref = "feature/x";
    const without = full(w, w.m3.sha);
    assert.equal(without.message, "Unrecognised integration merge " + w.m3.sha + " (PR #" + w.m3.number + ", branch feature/x, 1 files)");
  });
});

describe("I-4b：按手册的恢复步骤", () => {
  const releasePreview = fileURLToPath(new URL("../release-preview.mjs", import.meta.url));
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;

  test("认不出的地基修订 X：生成批准记录、合入 main、合并修复提交 F，重跑后新合并只从 F 起增量验证", () => {
    const w = world("inc-i4b", { isolated: true });
    const prefixShas = upToM2(w);
    w.trust(prefixShas, RUN, w.fullToM2);
    // 基点 M2 之后：M3（正常）、X（没有批准记录的地基修订，维护者合并）。X 的 PR 头是仓库里真实存在的提交（生成记录要取它与目标的共同祖先）。
    w.repo.branch("x-head", w.m2.sha);
    const xHead = w.repo.commit({ "src/lib/x.ts": "export const x = 1;\n" }, "x head", "x-head");
    const x = w.merge({ branch: "fix/foundation-8", files: { "src/lib/x.ts": "export const x = 1;\n" }, headSha: xHead });
    const before = run(w, x.sha);
    assert.equal(before.ok, false);
    assert.ok(before.message.startsWith("Unrecognised integration merge " + x.sha + " (PR #" + x.number + ", branch fix/foundation-8, 1 files)"), before.message);
    assert.match(before.message, /foundation-repair：没有这个 PR 的批准记录/);

    // ② 在本机运行 release-preview.mjs --pr <n> --print-approval --merged <SHA>（origin 就是夹具仓库自己）。
    w.repo.git("remote", "add", "origin", w.repo.dir);
    w.repo.git("config", "--unset-all", "remote.origin.fetch");
    w.repo.branch("main", w.boot);
    const dir = scratch("i4b");
    writeFileSync(join(dir, "routes.json"), JSON.stringify({
      ["pulls/" + x.number]: { number: x.number, state: "closed", merge_commit_sha: x.sha, head: { sha: x.head, ref: x.branch, repo: { full_name: REPO } }, base: { ref: "integration" } },
    }));
    const cli = spawnSync(process.execPath, ["--import", preload, releasePreview, "--pr", String(x.number), "--print-approval", "--merged", x.sha], {
      cwd: w.repo.dir, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, FAKE_GH_ROUTES: join(dir, "routes.json") },
    });
    assert.equal(cli.status, 0, cli.stderr + cli.stdout);
    const record = JSON.parse(cli.stdout);
    assert.equal(record.pr, x.number);
    assert.equal(record.headSha, x.head);

    // 把记录合入 main 的 .github/release-approvals.json（假仓库里：origin/main 指向带这个文件的提交）。
    const approvals = w.repo.commit({ ".github/release-approvals.json": JSON.stringify({ approvals: [record] }) + "\n" }, "approvals", "approvals-main");
    w.repo.setRemote("main", approvals);

    // 再按正常类别合并修复提交 F。
    const f = w.merge({ branch: "module/blog", files: { "src/features/blog/fix.ts": "export const fix = 1;\n" } });

    // ③ 重新触发信号：从 M2 起增量验证 M3、X、F，这一次 X 凭记录认得出；用这份列表模拟新一次 trusted integration schema 运行（运行号 901）。
    const rerun = run(w, f.sha);
    assert.equal(rerun.ok, true, rerun.message);
    assert.deepEqual(rerun.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined, undefined, undefined]);
    assert.equal(rerun.releases[6].sha, x.sha);
    assert.equal(rerun.releases[6].owner, null);
    assert.deepEqual(rerun.releases.map(core), full(w, f.sha).releases.map(core), "与全量验证同一结果");
    // publish 只给非前缀条目（M3、X、F）发状态。
    const issued = rerun.releases.filter((entry) => entry.trusted !== true).map(({ sha }) => sha);
    assert.deepEqual(issued, [w.m3.sha, x.sha, f.sha]);
    w.trust(issued, 901, rerun.releases);

    // F 之后的新合并 N：基点是 F，前缀取自 901 号运行的产物。
    const n = w.merge({ branch: "module/blog", files: { "src/features/blog/next.ts": "export const next = 1;\n" } });
    const after = run(w, n.sha);
    assert.equal(after.ok, true, after.message);
    assert.deepEqual(after.releases.map(({ trusted }) => trusted), [true, true, true, true, true, true, true, true, undefined]);
    assert.deepEqual(after.releases.at(-2).sha, f.sha);
    assert.deepEqual(after.io.downloadArtifact.calls, ["901/" + ARTIFACT]);
    assert.deepEqual(pullsCalls(after), ["commits/" + n.sha + "/pulls?per_page=100"]);
  });
});

describe("I-5、I-11、findTrustedBase：没有基点与搜索上限", () => {
  test("I-5 没有任何可信状态：增量与全量输出相同；基点查找只调状态接口 5 次", () => {
    const w = world("inc-i5");
    assertSameAsFull(w, "无可信状态");
    setEnv();
    const chain = [w.m3.sha, w.m2.sha, w.t1.sha, w.r1.sha, w.m1.sha, w.boot];
    const io = ioFor(w);
    assert.equal(findTrustedBase(chain, io), null);
    assert.deepEqual(io.api.calls.map((call) => call.endpoint), chain.slice(1).map(w.statusesKey));
    assert.deepEqual(io.downloadArtifact.calls, []);
  });

  // 合成的链（不是真提交）：findTrustedBase 只靠接口与产物。
  function synthetic(length, trustedIndex) {
    const shas = Array.from({ length }, (_, index) => String(index + 1).padStart(40, "e"));
    const routes = {};
    const artifacts = {};
    for (const sha of shas) routes["commits/" + sha + "/statuses?per_page=100"] = [[]];
    if (trustedIndex !== undefined) {
      const sha = shas[trustedIndex];
      routes["commits/" + sha + "/statuses?per_page=100"] = [[{ context: "integration-schema", state: "success", creator: { login: BOT }, target_url: RUN_URL + RUN }]];
      routes["actions/runs/" + RUN] = { id: RUN, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
      artifacts[RUN + "/" + ARTIFACT] = [{ sha: shas[length - 1] }, { sha }];
    }
    setEnv();
    return { shas, io: { api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts) } };
  }

  test("I-11 搜索上限：25 个无状态提交之后才有可信提交，找不到，状态接口恰好调用 " + MAX_BASE_SEARCH + " 次", () => {
    assert.equal(MAX_BASE_SEARCH, 20);
    const { shas, io } = synthetic(27, 26);
    assert.equal(findTrustedBase(shas, io), null);
    assert.equal(io.api.calls.length, 20);
    assert.deepEqual(io.api.calls.map((call) => call.endpoint), shas.slice(1, 21).map((sha) => "commits/" + sha + "/statuses?per_page=100"));
    assert.deepEqual(io.downloadArtifact.calls, []);
  });

  test("搜索上限的边界：下标 20 的提交找得到，下标 21 的找不到；目标（下标 0）自身不看", () => {
    const edge = synthetic(25, 20);
    assert.equal(findTrustedBase(edge.shas, edge.io)?.base, edge.shas[20]);
    const past = synthetic(25, 21);
    assert.equal(findTrustedBase(past.shas, past.io), null);
    const self = synthetic(3, 0);
    assert.equal(findTrustedBase(self.shas, self.io), null);
    assert.ok(!self.io.api.calls.some((call) => call.endpoint.includes(self.shas[0])));
    const alone = synthetic(1);
    assert.equal(findTrustedBase(alone.shas, alone.io), null);
    assert.equal(alone.io.api.calls.length, 0);
  });

  test("I-11 在真实链上：可信状态在 21 个提交之外，增量回退全量；在 20 个之内就取到", () => {
    const w = world("inc-i11", { isolated: true });
    // 再合 16 次报告：链长 22。B0 离目标 21 个提交，M1 离目标 20 个；搜索只看目标之后的 20 个。
    let last;
    for (let day = 10; day < 26; day += 1) last = w.merge({ branch: "report/2026-02-" + day, files: { "docs/run-report.md": "# r " + day + "\n" } });
    w.trust([w.boot], RUN, w.fullToM2.slice(0, 1));
    const far = run(w, last.sha);
    assert.equal(far.ok, true, far.message);
    assert.equal(far.releases.length, 22);
    assert.ok(far.releases.every((entry) => entry.trusted === undefined));
    assert.deepEqual(far.io.downloadArtifact.calls, []);
    assert.equal(pullsCalls(far).length, 22, "回退全量：每个提交都查 PR");
    // 对照：M1 也有可信状态时，它正好在 20 个之内，增量取到它。
    w.trust([w.boot, w.m1.sha], RUN, w.fullToM2.slice(0, 2));
    const near = run(w, last.sha);
    assert.equal(near.ok, true, near.message);
    assert.deepEqual(near.releases.map(({ trusted }) => trusted).filter(Boolean), [true, true]);
    assert.deepEqual(near.io.downloadArtifact.calls, [RUN + "/" + ARTIFACT]);
    assert.equal(pullsCalls(near).length, 20);
    assert.deepEqual(withoutTrusted(near.releases), far.releases);
  });
});

describe("I-6、I-7：伪造或错位的证据不当基点", () => {
  // 每一种都只有 M2 带这个状态；不论哪种，增量都不把 M2 当基点，结果与全量相同。
  const variants = [
    ["创建者不是 github-actions[bot]", { creator: "someone" }, false],
    ["目标链接指向 guard.yml 的运行", { runPath: ".github/workflows/guard.yml" }, false],
    ["运行不在 main 上", { branch: "integration" }, false],
    ["运行没有成功", { conclusion: "failure" }, false],
    ["运行的事件不是 workflow_run", { event: "push" }, false],
    ["状态不是 success", { state: "pending" }, false],
    ["目标链接指向别的仓库的运行", { url: "https://github.com/evil/repo/actions/runs/" + RUN }, false],
    ["目标链接不是运行链接", { url: "https://example.invalid/" + RUN }, false],
  ];
  for (const [index, [name, options]] of variants.entries()) {
    test("I-6 " + name, () => {
      const w = world("inc-i6-" + index);
      const artifact = w.fullToM2;
      w.schemaStatus(w.m2.sha, options);
      w.artifacts[RUN + "/" + ARTIFACT] = artifact;
      const inc = assertSameAsFull(w, name);
      assert.deepEqual(inc.io.downloadArtifact.calls, [], "没通过运行核对的状态，不去下载它的产物");
    });
  }

  test("I-6 运行和工作流都正确，但产物里没有 M2（属于另一个 SHA）", () => {
    const w = world("inc-i6-artifact-other");
    const artifact = w.fullToM2;
    w.schemaStatus(w.m2.sha);
    w.artifacts[RUN + "/" + ARTIFACT] = artifact.slice(0, 4);
    const inc = assertSameAsFull(w, "产物不含 M2");
    assert.deepEqual(inc.io.downloadArtifact.calls, [RUN + "/" + ARTIFACT]);
  });

  test("I-6 产物已过期（下载失败）", () => {
    const w = world("inc-i6-expired");
    w.schemaStatus(w.m2.sha);
    const inc = assertSameAsFull(w, "产物已过期");
    assert.deepEqual(inc.io.downloadArtifact.calls, [RUN + "/" + ARTIFACT]);
  });

  test("I-6 产物不是数组", () => {
    const w = world("inc-i6-not-array");
    w.schemaStatus(w.m2.sha);
    w.artifacts[RUN + "/" + ARTIFACT] = { sha: w.m2.sha };
    assertSameAsFull(w, "产物不是数组");
  });

  test("I-6 基点候选作废后继续往旧的找：M2 的产物过期，M1 有可信状态与产物", () => {
    const w = world("inc-i6-older");
    const artifact = w.fullToM2;
    w.schemaStatus(w.m2.sha, { runId: 901 });
    w.schemaStatus(w.m1.sha);
    w.artifacts[RUN + "/" + ARTIFACT] = artifact;
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, undefined, undefined, undefined, undefined]);
    assert.deepEqual(withoutTrusted(inc.releases), w.fullToM3);
  });

  test("I-7 最新状态优先：M2 先成功、后被失败覆盖，不当基点", () => {
    const w = world("inc-i7");
    w.trust(upToM2(w), RUN, w.fullToM2);
    w.routes[w.statusesKey(w.m2.sha)] = [[
      { context: "integration-schema", state: "failure", creator: { login: BOT }, target_url: RUN_URL + 901 },
      { context: "integration-schema", state: "success", creator: { login: BOT }, target_url: RUN_URL + RUN },
    ]];
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    // M2 不是基点，下一个候选 T1 有可信状态：基点退到 T1，M2 与 M3 重新验证。
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, undefined, undefined]);
    assert.deepEqual(inc.releases[3].sha, w.t1.sha);
    assert.deepEqual(withoutTrusted(inc.releases), w.fullToM3);
  });

  test("I-7 对照：先失败、后成功（最新是成功）时 M2 当基点；别的上下文的新状态不影响", () => {
    const w = world("inc-i7-control");
    w.trust(upToM2(w), RUN, w.fullToM2);
    w.routes[w.statusesKey(w.m2.sha)] = [[
      { context: "e2e", state: "failure", creator: { login: BOT }, target_url: RUN_URL + 5 },
      { context: "integration-schema", state: "success", creator: { login: BOT }, target_url: RUN_URL + RUN },
      { context: "integration-schema", state: "failure", creator: { login: BOT }, target_url: RUN_URL + 899 },
    ]];
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
  });

  test("I-7 最新一条不是机器人发的（别人覆盖了状态）：不当基点", () => {
    const w = world("inc-i7-overridden");
    const artifact = w.fullToM2;
    w.schemaStatus(w.m2.sha);
    w.routes[w.statusesKey(w.m2.sha)][0].unshift({ context: "integration-schema", state: "success", creator: { login: "someone" }, target_url: RUN_URL + RUN });
    w.artifacts[RUN + "/" + ARTIFACT] = artifact;
    assertSameAsFull(w, "最新一条是别人发的");
  });
});

describe("I-8、I-9：前缀的核对与引导映射", () => {
  function malformed(name, change) {
    test("I-8 " + name + "：放弃增量，走全量", () => {
      const w = world("inc-i8-" + name.length + "-" + Math.abs([...name].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7) % 1000));
      w.trust(upToM2(w), RUN, change(w.fullToM2, w));
      const inc = assertSameAsFull(w, name);
      assert.deepEqual(inc.io.downloadArtifact.calls, [RUN + "/" + ARTIFACT], "产物下载了，但前缀没被采用");
    });
  }
  malformed("产物里两项之间不是第一父关系（跳过 R1）", (list) => list.filter((entry, index) => index !== 2));
  malformed("产物里有不在当前链上的提交", (list) => list.map((entry, index) => (index === 3 ? { ...entry, sha: hex(777) } : entry)));
  malformed("产物里的次序被打乱", (list) => [list[0], list[2], list[1], list[3], list[4]]);
  malformed("产物里有一项不是对象", (list) => list.map((entry, index) => (index === 1 ? null : entry)));
  malformed("产物里有一项的提交号不是完整 SHA", (list) => list.map((entry, index) => (index === 1 ? { ...entry, sha: entry.sha.slice(0, 12) } : entry)));
  malformed("产物里重复了同一项", (list) => [list[0], list[1], list[1], list[2], list[3], list[4]]);
  // 核验策略标记（RELEASE_LIST_POLICY，M3-B 1.9b 修复 2）：旧脚本写的产物（没有 policy 或更低）可能收录了现在不认的合并，基点之前的提交又不再验，所以整份前缀不复用。
  malformed("产物是旧脚本写的（每一项都没有 policy）", (list) => list.map(({ policy, ...rest }) => rest));
  malformed("产物的 policy 低于当前策略", (list) => list.map((entry) => ({ ...entry, policy: RELEASE_LIST_POLICY - 1 })));
  malformed("产物只有基点这一项没有 policy", (list) => list.map(({ policy, ...rest }, index) => (index === 4 ? rest : { ...rest, policy })));
  malformed("产物只有第一项（引导）的 policy 是字符串", (list) => list.map((entry, index) => (index === 0 ? { ...entry, policy: String(RELEASE_LIST_POLICY) } : entry)));

  test("I-9 policy 比当前策略高的产物照常复用：前缀项保留自己的标记，新验证的项带当前标记", () => {
    const w = world("inc-i9-policy-higher");
    w.trust(upToM2(w), RUN, w.fullToM2.map((entry) => ({ ...entry, policy: RELEASE_LIST_POLICY + 1 })));
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    assert.deepEqual(inc.releases.map(({ policy }) => policy), [...Array(5).fill(RELEASE_LIST_POLICY + 1), RELEASE_LIST_POLICY]);
  });

  test("I-9 引导映射：第 0 项的 reviewedSha 原样保留，输出交给 collectBatches 不报错", () => {
    const w = world("inc-i9");
    const artifact = w.fullToM2;
    assert.equal(artifact[0].reviewedSha, BOOT_HEAD);
    w.trust(upToM2(w), RUN, artifact);
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.equal(inc.releases[0].reviewedSha, BOOT_HEAD);
    assert.equal(inc.releases[0].trusted, true);
    const viaInc = migrateRun(w.repo, inc.releases);
    assert.equal(viaInc.ok, true, viaInc.message);
  });

  test("I-9 前缀里的其他字段原样保留（reviewedBootstrap、syncSource 与不认识的字段；join 自阶段 4 起有含义，见 release-legacy-prefix-cases）", () => {
    const w = world("inc-i9-fields");
    const artifact = w.fullToM2;
    artifact[0].reviewedBootstrap = true;
    artifact[4].syncSource = "a".repeat(40);
    artifact[4].note = { from: "x" };
    w.trust(upToM2(w), RUN, artifact);
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.slice(0, 5), artifact.map((entry) => ({ ...entry, trusted: true })));
  });

  test("产物是升级前的旧格式（无业主写作 \"none\"）：读入时转成 null", () => {
    const w = world("inc-old-none");
    const artifact = w.fullToM2;
    const old = artifact.map((entry) => (entry.owner === null ? { ...entry, owner: "none" } : entry));
    assert.equal(old.filter((entry) => entry.owner === "none").length, 2, "R1、T1 两项无业主");
    w.trust(upToM2(w), RUN, old);
    const inc = run(w, w.m3.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(withoutTrusted(inc.releases), w.fullToM3);
    assert.equal(inc.releases[2].owner, null);
    assert.equal(inc.releases[3].owner, null);
  });

  test("板块本身就叫 none 且带迁移：它的 owner 不被当成旧格式的无业主值", () => {
    const w = world("inc-module-none", { isolated: true });
    const n1 = w.merge({ branch: "module/none", files: { "src/features/none/a.ts": "export const a = 1;\n", [mig("20260106000000_none_add.sql")]: "create table none_a (id int);\n" } });
    const artifact = full(w, n1.sha).releases;
    assert.equal(artifact.at(-1).owner, "none");
    w.trust([...upToM2(w), w.m3.sha, n1.sha], RUN, artifact);
    const next = w.merge({ branch: "report/2026-02-01", files: { "docs/run-report.md": "# next\n" } });
    const inc = run(w, next.sha);
    assert.equal(inc.ok, true, inc.message);
    assert.equal(inc.releases.find((entry) => entry.sha === n1.sha).owner, "none");
    const viaInc = migrateRun(w.repo, inc.releases);
    assert.equal(viaInc.ok, true, viaInc.message);
    assert.deepEqual(withoutTrusted(inc.releases), full(w, next.sha).releases);
  });
});

describe("I-10：目标必须在第一父链上", () => {
  test("目标是某个第二父提交：增量与全量都报同一句", () => {
    const w = world("inc-i10", { isolated: true });
    const side = w.repo.squashOnto("integration", { "x.txt": "1\n" }, "side");
    w.repo.branch("side", side);
    w.repo.branch("integration", w.m3.sha);
    const merge = w.repo.mergeCommit("integration", "side", "merge side", { "src/features/shop/b.ts": "export const b = 1;\n" });
    w.setPulls(merge, [w.pr({ sha: merge, number: 40, head: "module/shop", headSha: hex(40) })]);
    for (const options of [undefined, { mode: "full" }]) {
      const result = run(w, side, options);
      assert.equal(result.ok, false);
      assert.equal(result.message, "SHA must be on the integration first-parent chain");
    }
  });

  test("不是完整提交号：报原句", () => {
    const w = world("inc-short");
    assert.equal(run(w, "abc123").message, "Provide a full integration SHA");
  });
});

// 子进程：真实的 trusted-release.mjs 入口，假 gh 应答接口与产物下载。
describe("I-12 到 I-15：入口脚本、信号输出与全量开关", () => {
  const script = fileURLToPath(new URL("../trusted-release.mjs", import.meta.url));
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;

  function entry(w, { signal = {}, env = {}, mode = "integration" } = {}) {
    const dir = scratch("entry");
    const tip = w.repo.rev("integration");
    w.repo.setRemote("integration", tip);
    // 入口现在取 main 失败就拒绝：origin 就是仓库自己，本地 main 分支就是 origin/main 现在指的提交（取回之后不变）。
    if (!w.repo.git("remote").split("\n").includes("origin")) {
      w.repo.git("remote", "add", "origin", w.repo.dir);
      w.repo.git("config", "--unset-all", "remote.origin.fetch");
    }
    w.repo.git("update-ref", "refs/heads/main", w.repo.rev("refs/remotes/origin/main"));
    const event = {
      repository: { full_name: REPO },
      workflow_run: {
        repository: { full_name: REPO }, head_repository: { full_name: REPO }, workflow_id: 77,
        path: ".github/workflows/integration-merged.yml@refs/heads/integration", event: "push", head_sha: tip, head_branch: "integration", conclusion: "success", ...signal,
      },
    };
    writeFileSync(join(dir, "event.json"), JSON.stringify(event));
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ ...w.routes, "actions/workflows/integration-merged.yml": { id: 77 } }));
    writeFileSync(join(dir, "artifacts.json"), JSON.stringify(w.artifacts));
    writeFileSync(join(dir, "output.txt"), "");
    rmSync(join(w.repo.dir, "verified-releases.json"), { force: true });
    const result = spawnSync(process.execPath, ["--import", preload, script, mode], {
      cwd: w.repo.dir, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT,
        GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_OUTPUT: join(dir, "output.txt"),
        FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_ARTIFACTS: join(dir, "artifacts.json"), FAKE_GH_LOG: join(dir, "calls.log"), ...env,
      },
    });
    const text = readFileSync(join(dir, "output.txt"), "utf8");
    let calls = [];
    try {
      calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).endpoint);
    } catch {
      // 没有调用过 gh
    }
    let releases = null;
    try {
      releases = JSON.parse(readFileSync(join(w.repo.dir, "verified-releases.json"), "utf8"));
    } catch {
      // 没有写出列表
    }
    return {
      status: result.status, stderr: result.stderr, text, calls, releases, tip,
      outputs: Object.fromEntries(text.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
      pulls: calls.filter((endpoint) => /^commits\/[0-9a-f]{40}\/pulls\?per_page=100$/.test(endpoint)).length,
      downloads: calls.filter((endpoint) => endpoint.startsWith("run-download ")),
    };
  }

  function trustedWorld(name) {
    const w = world(name);
    w.trust(upToM2(w), RUN, w.fullToM2);
    return w;
  }

  test("I-12 缺省（不设 RELEASE_CHAIN_MODE）：增量，只对 M3 查 PR；输出的列表前 5 项带 trusted", () => {
    const w = trustedWorld("inc-i12-default");
    const got = entry(w);
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.pulls, 1);
    assert.deepEqual(got.downloads, ["run-download " + RUN + "/" + ARTIFACT]);
    assert.deepEqual(got.releases.map(({ trusted }) => trusted), [true, true, true, true, true, undefined]);
    assert.deepEqual(got.outputs, { signal_verified: "true", signal_sha: got.tip });
  });

  test("I-12 RELEASE_CHAIN_MODE=full：每个提交都被分类，PR 接口调用次数等于链长，不下载产物", () => {
    const w = trustedWorld("inc-i12-full");
    const got = entry(w, { env: { RELEASE_CHAIN_MODE: "full" } });
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.pulls, 6);
    assert.deepEqual(got.downloads, []);
    assert.ok(got.releases.every((entry) => entry.trusted === undefined));
  });

  test("I-12 其他取值（只认 full）一律按增量", () => {
    const w = trustedWorld("inc-i12-other");
    for (const value of ["FULL", "true", ""]) {
      const got = entry(w, { env: { RELEASE_CHAIN_MODE: value } });
      assert.equal(got.status, 0, got.stderr);
      assert.equal(got.pulls, 1, JSON.stringify(value));
    }
  });

  test("RELEASE_CHAIN_MODE 缺省与 full 各跑一次：输出的列表去掉 trusted 之后相同", () => {
    const w = trustedWorld("inc-i12-same");
    const incremental = entry(w);
    const all = entry(w, { env: { RELEASE_CHAIN_MODE: "full" } });
    assert.deepEqual(withoutTrusted(incremental.releases), all.releases);
  });

  test("I-13 manual 生产模式固定全量：即使有可信基点，也每个提交都分类、不下载产物", () => {
    const w = trustedWorld("inc-i13");
    const ref = w.m3.sha;
    w.repo.setRemote("integration", ref);
    const e2eRun = 777;
    w.routes["pulls/5"] = { number: 5, state: "open", base: { ref: "main" }, head: { ref: "integration", sha: ref, repo: { full_name: REPO } } };
    w.routes["pulls/5/reviews?per_page=100"] = [[]];
    w.routes[w.statusesKey(ref)] = [[
      { context: "integration-schema", state: "success", creator: { login: BOT }, target_url: RUN_URL + RUN },
      { context: "e2e", state: "success", creator: { login: BOT }, target_url: RUN_URL + e2eRun },
      { context: "Vercel", state: "success", creator: { login: "vercel[bot]" } },
    ]];
    w.routes["actions/runs/" + e2eRun] = { id: e2eRun, path: ".github/workflows/e2e-status.yml@refs/heads/main", event: "workflow_run", conclusion: "success", repository: { full_name: REPO } };
    w.routes["actions/runs/" + e2eRun + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "e2e-" + ref }] }];
    const saved = {};
    const keys = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
    for (const key of keys) saved[key] = process.env[key];
    try {
      setEnv();
      Object.assign(process.env, { GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: MAINT, GITHUB_TRIGGERING_ACTOR: MAINT, REVIEWED_SHA: ref });
      const io = holdingOrigin(ioFor(w));
      const releases = manual({ inputs: { mode: "production", ref, pull_request: "5" } }, io);
      assert.deepEqual(releases.map(({ sha }) => sha), [...upToM2(w), ref]);
      assert.ok(releases.every((entry) => entry.trusted === undefined));
      assert.equal(io.api.calls.filter(({ endpoint }) => /^commits\/[0-9a-f]{40}\/pulls\?per_page=100$/.test(endpoint)).length, 6);
      assert.deepEqual(io.downloadArtifact.calls, []);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  test("I-14 信号合法、链上有认不出的合并：先写 signal_verified 与 signal_sha，再写 reason；退出码 1", () => {
    const w = world("inc-i14");
    w.routes[w.pullsKey(w.m2.sha)][0][0].head.ref = "feature/x";
    const got = entry(w);
    assert.equal(got.status, 1);
    assert.deepEqual(Object.keys(got.outputs), ["signal_verified", "signal_sha", "reason"]);
    assert.equal(got.outputs.signal_verified, "true");
    assert.equal(got.outputs.signal_sha, got.tip);
    assert.match(got.outputs.reason, /^Unrecognised integration merge [0-9a-f]{40} PR #\d+ branch feature\/x 1 files/);
    assert.match(got.outputs.reason, /^[A-Za-z0-9:/#._ -]{1,140}$/, "只留字母数字与 :/#._- 和空格，不超过 140 字");
    assert.equal(got.text.trim().split("\n").length, 3, "每个键一行，reason 里没有换行");
    assert.ok(!got.text.includes('"') && !got.text.includes("'"));
    assert.ok(got.stderr.includes("Unrecognised integration merge"));
    assert.equal(got.releases, null, "没有写出列表");
  });

  test("I-14 reason 超长时截到 140 字", () => {
    const w = world("inc-i14-long");
    w.routes[w.pullsKey(w.m2.sha)][0][0].head.ref = "feature/" + "x".repeat(300);
    const got = entry(w);
    assert.equal(got.status, 1);
    assert.equal(got.outputs.reason.length, 140);
  });

  test("I-14 认不出的合并在基点之后时同样写出 reason；基点之前的历史误判不再阻断（signal_verified 照写）", () => {
    const w = trustedWorld("inc-i14-incremental");
    w.routes[w.pullsKey(w.r1.sha)][0][0].head.ref = "feature/x";
    const fine = entry(w);
    assert.equal(fine.status, 0, fine.stderr);
    assert.equal(fine.outputs.signal_verified, "true");
    assert.ok(!("reason" in fine.outputs));
    const broken = entry(w, { env: { RELEASE_CHAIN_MODE: "full" } });
    assert.equal(broken.status, 1);
    assert.match(broken.outputs.reason, new RegExp("^Unrecognised integration merge " + w.r1.sha));
  });

  test("I-15 信号不可信（工作流路径不对）：不写 signal_verified 与 signal_sha；退出码 1", () => {
    const w = world("inc-i15-path");
    const got = entry(w, { signal: { path: ".github/workflows/other.yml@refs/heads/integration" } });
    assert.equal(got.status, 1);
    assert.ok(!("signal_verified" in got.outputs));
    assert.ok(!("signal_sha" in got.outputs));
    assert.equal(got.outputs.reason, "Reject untrusted workflow signal");
    assert.equal(got.pulls, 0, "信号没过，不去碰链");
  });

  for (const [name, signal] of [
    ["信号运行的分支不是 integration", { head_branch: "feature/x" }],
    ["信号运行没有成功", { conclusion: "failure" }],
    ["信号运行来自别的仓库", { head_repository: { full_name: "evil/shop" } }],
    ["信号运行的事件不是 push", { event: "pull_request" }],
  ]) {
    test("I-15 " + name + "：不写 signal_verified", () => {
      const w = world("inc-i15-" + name.length);
      const got = entry(w, { signal });
      assert.equal(got.status, 1);
      assert.ok(!("signal_verified" in got.outputs), got.text);
      assert.ok(!("signal_sha" in got.outputs));
    });
  }

  test("manual 入口不写信号输出", () => {
    const w = world("inc-manual-silent");
    const got = entry(w, { mode: "manual" });
    assert.equal(got.status, 1);
    assert.equal(got.text, "");
  });

  test("没有设置 GITHUB_OUTPUT 时不报错、不写文件（本机运行）", () => {
    const w = trustedWorld("inc-no-output");
    const got = entry(w, { env: { GITHUB_OUTPUT: "" } });
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.text, "");
  });
});

// migrate() 的驱动：在子进程里（pg 换成假的）对一份发布列表跑 collectBatches 与 migrate，返回 { ok, message?, log }。
const migrateDriver = fileURLToPath(new URL("./helpers/migrate-driver.mjs", import.meta.url));
const registerPg = pathToFileURL(fileURLToPath(new URL("./helpers/fake-pg-register.mjs", import.meta.url))).href;
function migrateRun(repo, releases) {
  const output = execFileSync(process.execPath, ["--import", registerPg, migrateDriver], {
    cwd: repo.dir, input: JSON.stringify({ mode: "collect", releases }), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return JSON.parse(output.trim().split("\n").at(-1));
}
