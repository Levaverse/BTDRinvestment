// 一层结构（极简档）下的发布链与生产迁移（2.3a 阶段 4 第 27 项，计划里的 O-1 到 O-13）。假仓库、假接口、假产物、假 docs/tier.md（tier: minimal），不联网。
// main 的第一父链：B0（stage-0 引导）→ S1（板块带迁移，机器账号以外合并，没有审查）→ S2（报告，机器账号合并，无审查）→ S3（fix/foundation-8 地基修订，机器账号合并，
// 头上有 strict 审查）→ S4（approval/pr-8，只追加一条带 review 的批准记录，机器账号合并）→ S5（fix/docs-3 改工作流，main 维护，机器账号合并，strict 审查）。
// O-10（标准档已合并的发布）、O-12 第三项与 O-13（维护者触发不比上限）在 release-current-cases.mjs 的"manual 生产迁移按档位"与"阶段 4：机器账号合并"里。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RELEASE_LIST_POLICY, manual, releasesThrough } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts, holdingOrigin } from "./helpers/fake-api.mjs";
import { BOOT_HEAD, MACHINE, MAINT, REPO, RUN_URL, baseFiles, hex, mig, newChain, recordFor, routeKeys, rulesFor } from "./helpers/chain-world.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";

const repos = new Set();
const scratchDirs = [];
after(() => {
  repos.forEach((repo) => repo.dispose());
  scratchDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const scratch = (name) => {
  const dir = join(fixtureRoot(), "one-" + name + "-" + scratchDirs.length);
  mkdirSync(dir, { recursive: true });
  scratchDirs.push(dir);
  return dir;
};

const STRICT = { review: { checklist: "strict" } };
const SHOP = { "src/features/storefront/a.ts": "export const a = 1;\n", [mig("20260102000000_storefront_init.sql")]: "create table s (id int);\n" };

function setEnv() {
  Object.assign(process.env, { GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE });
}

// git 的输出按命令缓存：只缓存参数里全是提交号的命令（HEAD、origin/…、refs/… 会移动，不缓存）。
const gitCache = new Map();
function cachedGit(repo) {
  return (...args) => {
    const cacheable = !args.some((arg) => /origin\/|HEAD|refs\//.test(arg));
    const key = repo.dir + "\u0000" + args.join("\u0000");
    if (cacheable && gitCache.has(key)) return gitCache.get(key);
    const output = repo.git(...args).trim();
    if (cacheable) gitCache.set(key, output);
    return output;
  };
}
const ioFor = (w) => ({ git: cachedGit(w.repo), api: fakeApi(w.routes), downloadArtifact: fakeArtifacts(w.artifacts) });

// 种子仓库：B0 → S1…S5（见文件头）。每个测试复制一份。
let seed;
function world(name) {
  if (!seed) {
    const repo = createRepo("one-seed");
    repos.add(repo);
    const w = newChain(repo, { "rules/branches/main": rulesFor(["verify", "guard"]) });
    w.boot = repo.commit(baseFiles({ tier: "minimal", cap: 1 }), "stage-0", "main");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    w.s1 = w.merge({ branch: "module/storefront", files: SHOP });
    w.s2 = w.merge({ branch: "report/2026-01-03", files: { "docs/run-report.md": "# r\n" }, mergedBy: MACHINE });
    w.s3 = w.merge({ branch: "fix/foundation-8", number: 8, files: { "src/lib/helper.ts": "export const helper = 2;\n" }, mergedBy: MACHINE, review: STRICT });
    const record = recordFor(repo, { number: 8, merged: w.s3.sha, head: w.s3.head, review: { context: "independent-review", headSha: w.s3.head, runId: 708 } });
    w.s4 = w.merge({ branch: "approval/pr-8", number: 9, files: { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" }, mergedBy: MACHINE, noEvidence: true });
    w.s5 = w.merge({ branch: "fix/docs-3", number: 10, files: { ".github/workflows/e2e.yml": "name: e2e v2\n" }, mergedBy: MACHINE, review: STRICT });
    seed = w;
  }
  const repo = seed.repo.clone(name);
  repos.add(repo);
  const w = newChain(repo, structuredClone(seed.routes), structuredClone(seed.artifacts), { start: seed.counter() });
  Object.assign(w, { boot: seed.boot, s1: seed.s1, s2: seed.s2, s3: seed.s3, s4: seed.s4, s5: seed.s5 });
  return w;
}

// 只有 B0 的世界：O-8、O-9、O-11 往里加自己的提交。档位与上限不同的各造一份种子。
const bareSeeds = new Map();
function bare(name, { tier = "minimal", cap = 1, rules = ["verify", "guard"] } = {}) {
  const key = tier + ":" + cap;
  if (!bareSeeds.has(key)) {
    const repo = createRepo("one-bare-" + tier + "-" + cap);
    repos.add(repo);
    const seeded = newChain(repo, {});
    seeded.boot = repo.commit(baseFiles({ tier, cap }), "stage-0", "main");
    seeded.setPulls(seeded.boot, [seeded.pr({ sha: seeded.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    bareSeeds.set(key, seeded);
  }
  const bareSeed = bareSeeds.get(key);
  const repo = bareSeed.repo.clone(name);
  repos.add(repo);
  const w = newChain(repo, structuredClone(bareSeed.routes), {}, { start: 1 });
  w.boot = bareSeed.boot;
  w.routes["rules/branches/main"] = rulesFor(rules);
  return w;
}

function chain(w, target, options = {}) {
  setEnv();
  w.repo.setRemote("main", w.repo.rev("main"));
  const io = ioFor(w);
  try {
    return { ok: true, releases: releasesThrough(target, true, io, { mode: "full", chainBranch: "main", ...options }), io };
  } catch (error) {
    return { ok: false, message: error.message, io };
  }
}
const shas = (result) => result.releases.map(({ sha }) => sha);
const owners = (result) => result.releases.map(({ owner }) => owner);

// 旧策略产物的夹具（修复 2，审查发现 2）：B0（极简）→ S1 板块 → HI（维护者调到高保障档）→ D（d1/，先由维护者合并）→ MI（维护者调回极简档）→ S2 板块。
// 修复前的脚本对这条链跑出的列表没有 policy 标记（oldList）；带当前标记的是 list。基点是 MI：可信运行 900 签发了它的 integration-schema，产物登记在 900/verified-integration-input。
// 此时每一条都合规，列表真实跑出；各用例再用 violate 把 D 的合并改成违规的（高保障档机器账号合并、别人合并），模拟"修复前的脚本认了它，修复后不认"。
const ARTIFACT_KEY = "900/verified-integration-input";
const D1_FILES = { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n', "docs/intake-checklist.md": "# 接入清单\n" };
function oldArtifactWorld(name) {
  const w = bare(name);
  w.s1 = w.merge({ branch: "module/storefront", files: { "src/features/storefront/a.ts": "export const a = 1;\n" } });
  w.hi = w.merge({ branch: "fix/docs-2", files: { "docs/tier.md": "tier: high\n" }, mergedBy: MAINT, number: 30 });
  w.d = w.merge({ branch: "d1/2026-02-01-2", files: D1_FILES, mergedBy: MAINT, number: 31 });
  w.mi = w.merge({ branch: "fix/docs-3", files: { "docs/tier.md": "tier: minimal\n" }, mergedBy: MAINT, number: 32 });
  w.s2 = w.merge({ branch: "module/storefront", files: { "src/features/storefront/b.ts": "export const b = 1;\n" } });
  const valid = chain(w, w.s2.sha);
  assert.equal(valid.ok, true, valid.message);
  assert.equal(valid.releases.length, 6);
  w.list = valid.releases;
  w.oldList = valid.releases.map(({ policy, ...rest }) => rest);
  w.schemaStatus(w.mi.sha, { runId: 900 });
  // 产物是到基点 MI 为止的前缀（基点之后的 S2 要重新验证）。
  w.publish = (list) => { w.artifacts[ARTIFACT_KEY] = list.slice(0, 5); };
  return w;
}
const VIOLATIONS = {
  // 修复 2 之前，发布链对读到 high 的历史 D1 认机器账号（有可信审查就通过）。
  "高保障档机器账号合并（审查可信）": (w) => {
    w.routes[routeKeys.pulls(w.d.sha)][0][0].merged_by = { login: MACHINE };
    w.review(w.d.head, w.d.number);
  },
  // 修复 1 之前，发布链不看 D1 的合并者。
  "别人合并": (w) => {
    w.routes[routeKeys.pulls(w.d.sha)][0][0].merged_by = { login: "someone" };
    w.review(w.d.head, w.d.number);
  },
};

// 往返调档的历史（M3-B 1.9b 修复 3，审查发现 2）：B0（极简）→ S1（板块）→ UP（维护者把档位调到 tier）→ D（d1/，两父的合并提交，按 d1 里的选项合并）→ DOWN（维护者调回极简档）。
// tier: "standard"、"high"、"removed"（UP 删掉 docs/tier.md，档位读不出）或 "minimal"（不调档：D 在极简档上合并，没有 UP 与 DOWN）。
const D1_BRANCH = "d1/2026-02-01-2";
function tripHistory(w, { tier = "standard", d1 = {} } = {}) {
  w.s1 = w.merge({ branch: "module/storefront", files: { "src/features/storefront/a.ts": "export const a = 1;\n" } });
  if (tier !== "minimal") w.up = w.merge({ branch: "fix/docs-2", files: { "docs/tier.md": tier === "removed" ? null : "tier: " + tier + "\n" }, mergedBy: MAINT, number: 30 });
  w.d = w.merge({ branch: D1_BRANCH, files: D1_FILES, number: 31, asMergeCommit: true, ...d1 });
  if (tier !== "minimal") w.down = w.merge({ branch: "fix/docs-3", files: { "docs/tier.md": "tier: minimal\n" }, mergedBy: MAINT, number: 32 });
  return w;
}
// 历史之后再加一个板块 S2（机器账号合并）：要核验的目标。
function tripWorld(name, options) {
  const w = tripHistory(bare("one-trip-" + name), options);
  w.s2 = w.merge({ branch: "module/storefront", files: { "src/features/storefront/b.ts": "export const b = 1;\n" }, mergedBy: MACHINE, number: 33 });
  return w;
}

describe("O-1、O-2、O-3：一层结构的链认得出，改动前认不出，两父合并仍被拒", () => {
  test("O-1 main 链：B0、板块 S1（业主 storefront）、报告 S2、地基修订 S3、批准记录 S4、main 维护 S5 六条都认出", () => {
    const w = world("one-o1");
    const result = chain(w, w.s5.sha);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(shas(result), [w.boot, w.s1.sha, w.s2.sha, w.s3.sha, w.s4.sha, w.s5.sha]);
    assert.deepEqual(owners(result), ["foundation", "storefront", null, null, null, null]);
    assert.equal(result.releases[0].reviewedSha, BOOT_HEAD);
  });
  test("O-1 S2 报告：按实际合并身份与头上的检查认出，没有查审查（头上没有 independent-review 状态）", () => {
    const w = world("one-o1-report");
    const result = chain(w, w.s5.sha);
    assert.equal(result.ok, true, result.message);
    assert.equal(w.routes["commits/" + w.s2.head + "/statuses?per_page=100"][0].some(({ context }) => context === "independent-review"), false);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint === "actions/runs/" + (700 + w.s2.number) + "/artifacts?per_page=100"), false);
  });
  test("O-1 S4 批准记录：审查证据来自新增记录回指 H3，没有查记录 PR 自己的头（它没有任何状态与产物）", () => {
    const w = world("one-o1-record");
    const result = chain(w, w.s5.sha);
    assert.equal(result.ok, true, result.message);
    const queried = result.io.api.calls.map(({ endpoint }) => endpoint);
    assert.equal(queried.includes("commits/" + w.s4.head + "/statuses?per_page=100"), false, "记录 PR 的头不查");
    assert.ok(queried.includes("commits/" + w.s3.head + "/statuses?per_page=100"), "回指原地基修订的头");
  });
  test("O-2 同一夹具上用改动前的写法（chainBranch 固定 integration）：认不出，报现状的原句", () => {
    const w = world("one-o2");
    w.repo.setRemote("main", w.repo.rev("main"));
    w.repo.setRemote("integration", w.boot);
    setEnv();
    assert.throws(() => releasesThrough(w.s5.sha, true, ioFor(w), { mode: "full" }), new Error("SHA must be on the integration first-parent chain"));
  });
  test("O-3 链上再加一条两父的合并提交（板块 PR，不是 maintainer-config）：报 Expected a single squash-merged pull request", () => {
    const w = world("one-o3");
    const files = { "src/features/storefront/b.ts": "export const b = 1;\n" };
    const side = w.repo.squashOnto(w.repo.rev("main"), files, "side");
    const merged = w.repo.mergeCommit("main", side, "merge side", files);
    w.setPulls(merged, [w.pr({ sha: merged, number: 40, head: "module/storefront", headSha: side })]);
    w.evidence(side, 40);
    const result = chain(w, merged);
    assert.deepEqual([result.ok, result.message], [false, "Expected a single squash-merged pull request for " + merged]);
  });
  test("两父的 maintainer-config（改档位）可以；机器账号合并的不行", () => {
    const w = world("one-o3-config");
    const files = { "docs/tier.md": "tier: minimal\n", "docs/ops/authorizations.md": "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: 2\n" };
    const side = w.repo.squashOnto(w.repo.rev("main"), files, "config side");
    const merged = w.repo.mergeCommit("main", side, "merge config", files);
    w.setPulls(merged, [w.pr({ sha: merged, number: 41, head: "fix/docs-9", headSha: side })]);
    const accepted = chain(w, merged);
    assert.equal(accepted.ok, true, accepted.message);
    assert.equal(accepted.releases.at(-1).owner, null);
    w.setPulls(merged, [w.pr({ sha: merged, number: 41, head: "fix/docs-9", headSha: side, mergedBy: MACHINE })]);
    const refused = chain(w, merged);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /^Expected a single squash-merged pull request|^Unrecognised integration merge/);
  });
  test("无 PR 的单父提交（镜像提交）在一层结构的链上不适用", () => {
    const w = world("one-mirror");
    const plain = w.repo.squashOnto("main", { ".github/workflows/guard.yml": "name: guard v2\n" }, "mirror");
    w.setPulls(plain, []);
    const result = chain(w, plain);
    assert.deepEqual([result.ok, result.message], [false, "Expected a single squash-merged pull request for " + plain]);
  });
});

describe("O-4：审查不够格或回指对不上，报错", () => {
  test("S5 的审查不是 strict", () => {
    const w = world("one-o4-weak");
    w.review(w.s5.head, w.s5.number, { review: { checklist: "standard" } });
    const result = chain(w, w.s5.sha);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.s5.sha));
    assert.match(result.message, /合并者不是维护者，也没有可信审查/);
  });
  test("S3 的审查状态之后被覆盖为失败：S3 与 S4 都不再被认", () => {
    const w = world("one-o4-overridden");
    w.review(w.s3.head, w.s3.number, { state: "failure", runId: 799 });
    const result = chain(w, w.s5.sha);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.s3.sha));
  });
  test("S4 新增记录的 review.headSha 与 H3 不符：S4 不被认", () => {
    const w = world("one-o4-head");
    const record = recordFor(w.repo, { number: 8, merged: w.s3.sha, head: w.s3.head, review: { context: "independent-review", headSha: hex(99), runId: 708 } });
    const altered = w.repo.squashOnto(w.s3.sha, { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" }, "approval altered");
    w.repo.branch("main", altered);
    w.setPulls(altered, [w.pr({ sha: altered, number: 9, head: "approval/pr-8", headSha: hex(77), mergedBy: MACHINE })]);
    const result = chain(w, altered);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp(w.s3.head), "S3 的记录回指的审查对不上，先在 S3 报错");
  });
  test("S4 新增记录没有 review 字段、机器账号合并：不被认；维护者合并的同一份记录被认", () => {
    const w = world("one-o4-no-review");
    const record = recordFor(w.repo, { number: 8, merged: w.s3.sha, head: w.s3.head });
    const text = JSON.stringify({ approvals: [record] }, null, 2) + "\n";
    const byMachine = w.repo.squashOnto(w.s3.sha, { ".github/release-approvals.json": text }, "approval by machine");
    w.repo.branch("main", byMachine);
    w.setPulls(byMachine, [w.pr({ sha: byMachine, number: 9, head: "approval/pr-8", headSha: hex(77), mergedBy: MACHINE })]);
    assert.equal(chain(w, byMachine).ok, false);
    w.setPulls(byMachine, [w.pr({ sha: byMachine, number: 9, head: "approval/pr-8", headSha: hex(77), mergedBy: MAINT })]);
    const byMaintainer = chain(w, byMachine);
    assert.equal(byMaintainer.ok, true, byMaintainer.message);
  });
  test("记录还没落地：地基修订之后的链报认不出，原因含 approval-record-missing（预期的等记录落地状态）", () => {
    const w = world("one-o4-wait");
    w.repo.branch("main", w.s3.sha);
    const result = chain(w, w.s3.sha);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.s3.sha + " \\(PR #8, branch fix/foundation-8"));
    assert.match(result.message, /approval-record-missing pr=8/);
  });
});

describe("板块合并带严格路径时要审查（极简档的 module 复核），正常交付的开关翻转不触发", () => {
  const flag = (value) => '{"delivered":' + value + "}\n";
  function addModule(name, files, { review, mergedBy } = {}) {
    const w = bare(name);
    const m = w.merge({ branch: "module/storefront", files, review, mergedBy });
    return { w, m };
  }
  test("本板块把开关由 false 改为 true：不要审查，认出", () => {
    const { w, m } = addModule("one-flag-ok", { "src/features/storefront/a.ts": "x\n", "e2e/acceptance/delivered/storefront.json": flag(true) });
    const result = chain(w, m.sha);
    assert.equal(result.ok, true, result.message);
  });
  test("反向翻转（true 改 false）：要 strict 审查，没有就报错", () => {
    const w = bare("one-flag-reverse");
    const flipped = w.repo.squashOnto("main", { "e2e/acceptance/delivered/storefront.json": flag(true) }, "flag on");
    w.setPulls(flipped, [w.pr({ sha: flipped, number: 5, head: "module/storefront", headSha: hex(5) })]);
    w.evidence(hex(5), 5);
    const back = w.merge({ branch: "module/storefront", files: { "e2e/acceptance/delivered/storefront.json": flag(false) } });
    const result = chain(w, back.sha);
    assert.equal(result.ok, false);
    assert.equal(result.message, "Missing trusted independent review on " + back.head);
  });
  test("别的板块的开关、改守卫目录：要 strict 审查；有 strict 审查就认", () => {
    const { w, m } = addModule("one-strict-none", { "src/features/storefront/a.ts": "x\n", "e2e/acceptance/delivered/none.json": flag(true) });
    assert.equal(chain(w, m.sha).message, "Missing trusted independent review on " + m.head);
    const reviewed = addModule("one-strict-reviewed", { "src/features/storefront/a.ts": "x\n", "e2e/acceptance/delivered/none.json": flag(true) }, { review: STRICT });
    assert.equal(chain(reviewed.w, reviewed.m.sha).ok, true);
    const standard = addModule("one-strict-standard", { "src/features/storefront/a.ts": "x\n", "e2e/acceptance/delivered/none.json": flag(true) }, { review: { review: { checklist: "standard" } } });
    assert.equal(chain(standard.w, standard.m.sha).ok, false, "standard 清单不够");
  });
});

describe("一层结构的增量模式：前缀取自可信运行的产物", () => {
  test("S1 有可信 integration-schema 与产物：只验证之后的提交，前缀项带 trusted，结果与全量逐项相同", () => {
    const w = world("one-incremental");
    const full = chain(w, w.s5.sha);
    assert.equal(full.ok, true, full.message);
    w.schemaStatus(w.s2.sha, { runId: 900 });
    w.artifacts["900/verified-integration-input"] = full.releases.slice(0, 3);
    const inc = chain(w, w.s5.sha, { mode: "incremental" });
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted, ...rest }) => rest), full.releases);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted === true), [true, true, true, false, false, false]);
    // 基点之前的 S1、S2 不再查 PR。
    assert.equal(inc.io.api.calls.filter(({ endpoint }) => endpoint === "commits/" + w.s1.sha + "/pulls?per_page=100").length, 0);
  });
});

describe("O-5 到 O-9、O-11：manual 生产迁移，极简档", () => {
  const saved = {};
  const keys = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
  for (const key of keys) saved[key] = process.env[key];
  after(() => keys.forEach((key) => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))));

  // B0 + 一次直接合并 S（含一份迁移，PR 头 H）；S 有可信 integration-schema。actor：机器账号或维护者。
  // prepare(w)：在 S 之前先往 B0 之后的链上造一段历史（往返调档的用例用）。
  function production(name, { cap = 1, tier = "minimal", actor = MACHINE, evidence = {}, rules, files = SHOP, branch = "module/storefront", review = false, prepare } = {}) {
    const w = bare(name, { tier, cap, rules });
    prepare?.(w);
    const m = w.merge({ branch, files, evidence, review, mergedBy: MACHINE });
    w.schemaStatus(m.sha);
    w.routes["pulls/" + m.number] = {
      number: m.number, state: "closed", base: { ref: "main" }, head: { ref: branch, sha: m.head, repo: { full_name: REPO } }, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: m.sha,
    };
    w.routes["pulls/" + m.number + "/reviews?per_page=100"] = [[]];
    w.repo.setRemote("main", m.sha);
    Object.assign(process.env, {
      GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE, GITHUB_REF: "refs/heads/main",
      GITHUB_ACTOR: actor === "maintainer" ? MAINT : actor, GITHUB_TRIGGERING_ACTOR: actor === "maintainer" ? MAINT : actor, REVIEWED_SHA: m.head,
    });
    const io = holdingOrigin(ioFor(w));
    const run = () => {
      try {
        return { releases: manual({ inputs: { mode: "production", ref: m.sha, pull_request: String(m.number) } }, io), io, m, w };
      } catch (error) {
        return { message: error.message, io, m, w };
      }
    };
    return { w, m, io, run };
  }

  test("O-5 机器账号触发，上限 1、新增迁移 1 份，e2e 与规则集名单在 H1 上都绿：通过，清单是 B0、S1；没有对 S1 查审查（普通板块不要审查，审查不绑 ref）", () => {
    const { run, m } = production("one-o5");
    const result = run();
    assert.equal(result.message, undefined);
    assert.deepEqual(result.releases.map(({ sha }) => sha).length, 2);
    assert.equal(result.releases.at(-1).sha, m.sha);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.includes("independent-review") || endpoint.includes("review-")), false);
    assert.deepEqual(result.io.downloadArtifact.calls, []);
  });
  test("O-6 同上、上限 0：报超限（1 > 0）；旧的三点写法对已合并的 S1 返回 0（证明修的是真问题）", () => {
    const { run, w, m } = production("one-o6", { cap: 0 });
    assert.equal(run().message, "Production migrations exceed the pre-authorized file count (1 > 0)");
    assert.equal(w.repo.git("diff", "--name-only", "--diff-filter=A", "refs/remotes/origin/main..." + m.sha, "--", "db/migrations/").trim(), "");
  });
  test("O-7 档位改为标准：manual 报需要 integration 发布头", () => {
    assert.equal(production("one-o7", { tier: "standard" }).run().message, "Use the maintainer-reviewed integration release SHA");
  });
  test("O-9 严格类：机器账号触发，审查只绑在 squash 提交上：报错；绑在 PR 头且 strict：通过；清单是 standard：报错", () => {
    const files = { "e2e/acceptance/home.spec.ts": "// label v2\n" };
    const onMerge = production("one-o9-merge", { files, branch: "fix/foundation-9", review: false });
    onMerge.w.review(onMerge.m.sha, onMerge.m.number, STRICT);
    assert.equal(onMerge.run().message?.startsWith("Unrecognised integration merge " + onMerge.m.sha), true, "审查要绑 PR 头，不绑 squash 提交");
    const bound = production("one-o9-head", { files, branch: "fix/foundation-9" });
    bound.w.review(bound.m.head, bound.m.number, STRICT);
    assert.equal(bound.run().message, undefined);
    const weak = production("one-o9-standard", { files, branch: "fix/foundation-9" });
    weak.w.review(weak.m.head, weak.m.number, { review: { checklist: "standard" } });
    assert.equal(weak.run().message?.startsWith("Unrecognised integration merge " + weak.m.sha), true);
  });
  test("O-11 规则集只有 verify、guard、H1 上没有 e2e 与 Vercel：生产迁移报缺 e2e（同一提交的 e2e 单独核验）；补上可信 e2e 与 Vercel 后通过", () => {
    const missing = production("one-o11", { evidence: { e2e: { present: false }, vercel: { present: false } } });
    assert.equal(missing.run().message, "Missing trusted E2E or Vercel result on " + missing.m.head);
    assert.equal(production("one-o11-ok").run().message, undefined);
  });
  test("维护者本人触发：不比上限，批准绑 PR 头（REVIEWED_MIGRATION_SHA 等于 H）", () => {
    const { run } = production("one-maint", { cap: 0, actor: "maintainer" });
    assert.equal(run().message, undefined);
  });
  // 修复 3（审查发现 2）：往返调档的历史里有升档期间合规的双父 D1，极简档的生产迁移（全量核验）照常通过；同档违规的双父 D1 拒绝，报那一条。
  test("往返调档（极简 → 标准 → 极简）的历史里有合规的双父 D1（机器账号合并、审查可信）：生产迁移通过，清单含这条 D1；没有审查的同一条被拒，报它", () => {
    const ok = production("one-trip-prod", { prepare: (w) => tripHistory(w, { tier: "standard", d1: { mergedBy: MACHINE, review: true } }) });
    const accepted = ok.run();
    assert.equal(accepted.message, undefined);
    assert.deepEqual(accepted.releases.map(({ sha }) => sha), [ok.w.boot, ok.w.s1.sha, ok.w.up.sha, ok.w.d.sha, ok.w.down.sha, ok.m.sha]);
    const bad = production("one-trip-prod-bad", { prepare: (w) => tripHistory(w, { tier: "standard", d1: { mergedBy: MACHINE } }) });
    const refused = bad.run();
    assert.match(refused.message, new RegExp("^Unrecognised integration merge " + bad.w.d.sha + " \\(PR #31, branch " + D1_BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
  });
  test("直接合并的 PR 必须已合并且 ref 是它的合并提交", () => {
    const { w, m, io } = production("one-notmerged");
    w.routes["pulls/" + m.number].merged_at = null;
    assert.throws(() => manual({ inputs: { mode: "production", ref: m.sha, pull_request: String(m.number) } }, io), /merge commit of the directly merged pull request/);
  });
});

describe("O-8：规则集决定回落证据；口径与 merge-gate 一致", () => {
  test("规则集只有 verify、guard，S1 没有 integration-schema、PR 头上只有可信的 verify 与 guard：认出；规则集加上 e2e 后同一夹具报缺 e2e", () => {
    const w = bare("one-o8");
    const m = w.merge({ branch: "module/storefront", files: SHOP, evidence: { e2e: { present: false }, vercel: { present: false } } });
    const first = chain(w, m.sha);
    assert.equal(first.ok, true, first.message);
    w.routes["rules/branches/main"] = rulesFor(["verify", "guard", "e2e"]);
    const second = chain(w, m.sha);
    assert.deepEqual([second.ok, second.message], [false, "Missing trusted E2E or Vercel result on " + m.head]);
  });
  test("读不出规则集：报 Cannot read the required checks of main，不放行", () => {
    const w = bare("one-o8-rules");
    const m = w.merge({ branch: "module/storefront", files: SHOP });
    w.routes["rules/branches/main"] = rulesFor(["verify"]);
    const result = chain(w, m.sha);
    assert.deepEqual([result.ok, result.message], [false, "Cannot read the required checks of main"]);
  });
});

describe("按类别选检查的共用逻辑：固定检查的类别不读规则集；极简档的类型同步在没有可信 integration-schema 时仍回查头上的检查（修复 1，审查发现 7）", () => {
  test("main-maintenance（改工作流，strict 审查，verify 绿）：规则集不合格（只有 verify，读不出名单）时仍认出——它只要 verify；同一夹具上板块要名单，报 Cannot read the required checks of main", () => {
    const w = bare("one-fixed-mm", { rules: ["verify"] });
    const m = w.merge({ branch: "fix/docs-3", number: 10, files: { ".github/workflows/e2e.yml": "name: e2e v2\n" }, mergedBy: MACHINE, review: STRICT });
    const result = chain(w, m.sha);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.releases.at(-1).sha, m.sha);
    const redVerify = bare("one-fixed-mm-red", { rules: ["verify"] });
    const bad = redVerify.merge({ branch: "fix/docs-3", number: 10, files: { ".github/workflows/e2e.yml": "name: e2e v2\n" }, mergedBy: MACHINE, review: STRICT, evidence: { verify: { conclusion: "failure" } } });
    assert.deepEqual([chain(redVerify, bad.sha).ok, chain(redVerify, bad.sha).message], [false, "Missing trusted guard and verify on " + bad.head]);
    const module = bare("one-fixed-module", { rules: ["verify"] });
    const shop = module.merge({ branch: "module/storefront", files: SHOP });
    assert.deepEqual([chain(module, shop.sha).ok, chain(module, shop.sha).message], [false, "Cannot read the required checks of main"]);
  });
  const TYPES = { "src/lib/database.types.ts": "export type Json = string;\n" };
  test("极简档类型同步（fix/foundation-2 只改类型文件，维护者合并），合并提交上没有可信 integration-schema：头上的检查（名单去掉 guard，即 verify）要回查——verify 红：报 Missing trusted guard and verify；verify 绿：认出", () => {
    const red = bare("one-typesync-red");
    const bad = red.merge({ branch: "fix/foundation-2", files: TYPES, evidence: { guard: { state: "failure" }, verify: { conclusion: "failure" } } });
    const refused = chain(red, bad.sha);
    assert.deepEqual([refused.ok, refused.message], [false, "Missing trusted guard and verify on " + bad.head]);
    const green = bare("one-typesync-green");
    const good = green.merge({ branch: "fix/foundation-2", files: TYPES, evidence: { guard: { state: "failure" } } });
    const accepted = chain(green, good.sha);
    assert.equal(accepted.ok, true, accepted.message);
    assert.equal(accepted.releases.at(-1).typeSync, true);
  });
  test("同一个类型同步，合并提交上有可信 integration-schema：不再回查头上的检查（verify 红也认），与改动前一致", () => {
    const w = bare("one-typesync-trusted");
    const m = w.merge({ branch: "fix/foundation-2", files: TYPES, evidence: { verify: { conclusion: "failure" } } });
    w.schemaStatus(m.sha);
    assert.equal(chain(w, m.sha).ok, true);
  });
  // 第二轮审查中 7：确认需要回查头上的证据之后才读规则集。可信 integration-schema 已经担保的历史，规则集接口暂时读不出（接口失败、名单不合格）也认；
  // 没有可信 integration-schema 时仍要读，读不出就报错（上面的"读不出规则集"）。
  test("可信 integration-schema 已存在、规则集接口失败（或名单读不出）：类型同步与板块都照常认，且没有去读规则集；没有可信 integration-schema 时同一夹具仍报 Cannot read the required checks of main", () => {
    for (const [name, breakRules] of [["route", (w) => { delete w.routes["rules/branches/main"]; }], ["list", (w) => { w.routes["rules/branches/main"] = rulesFor(["verify"]); }]]) {
      const w = bare("one-trusted-norules-" + name);
      const sync = w.merge({ branch: "fix/foundation-2", files: TYPES, evidence: { verify: { conclusion: "failure" } } });
      const shop = w.merge({ branch: "module/storefront", files: SHOP, evidence: { verify: { conclusion: "failure" } } });
      w.schemaStatus(sync.sha);
      w.schemaStatus(shop.sha);
      breakRules(w);
      const result = chain(w, shop.sha);
      assert.equal(result.ok, true, name + "：" + result.message);
      assert.deepEqual(shas(result).slice(-2), [sync.sha, shop.sha], name);
      assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.startsWith("rules/branches/main")), false, name + "：有可信 integration-schema 就不读规则集");
      const unvouched = bare("one-untrusted-norules-" + name);
      const bad = unvouched.merge({ branch: "module/storefront", files: SHOP });
      breakRules(unvouched);
      assert.deepEqual([chain(unvouched, bad.sha).ok, chain(unvouched, bad.sha).message], [false, "Cannot read the required checks of main"], name);
    }
  });
  test("批准记录与档位文件（两类都不要头上检查）不查记录 PR 自己的头，也读不到规则集时照常认", () => {
    const w = bare("one-nochecks", { rules: ["verify"] });
    const files = { "docs/tier.md": "tier: minimal\n", "docs/ops/authorizations.md": "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: 2\n" };
    const side = w.repo.squashOnto(w.repo.rev("main"), files, "config side");
    const merged = w.repo.mergeCommit("main", side, "merge config", files);
    w.setPulls(merged, [w.pr({ sha: merged, number: 41, head: "fix/docs-9", headSha: side })]);
    const result = chain(w, merged);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.startsWith("rules/branches/main")), false, "固定不查头上检查的类别不读规则集");
  });
});

describe("O-12：报告与别的维护类的合并者、头上检查", () => {
  test("S2 的合并者是别人：报错；头上 verify 失败：报错", () => {
    const other = bare("one-o12-other");
    const m1 = other.merge({ branch: "report/2026-01-03", files: { "docs/run-report.md": "# r\n" }, mergedBy: "someone" });
    assert.equal(chain(other, m1.sha).ok, false);
    const red = bare("one-o12-red");
    const m2 = red.merge({ branch: "report/2026-01-03", files: { "docs/run-report.md": "# r\n" }, mergedBy: MACHINE, evidence: { verify: { conclusion: "failure" } } });
    assert.deepEqual([chain(red, m2.sha).ok, chain(red, m2.sha).message], [false, "Missing trusted guard and verify on " + m2.head]);
  });
});

// M3-B 1.9b 修复 1、2：D1 清单 PR（d1/* → main，d1-intake）在发布链上的合并者核验。merge-gate.mjs 对它的规定：极简档机器账号只要头上可信的 guard 就能合，不要独立审查；
// 标准档要另一家族的审查；高保障档只有维护者能合。发布链不读"当前"档位，按合并那一刻目标上的 docs/tier.md（合并提交的第一父）判：极简、读得出才免审；
// 高保障、明确读到 high：机器账号一律不认（审查与 guard 再可信也一样，只有维护者合的才认）；标准、读不出：要可信审查；合并者是别人（不是维护者也不是机器账号）任何档位都不认。
describe("D1 清单合并（d1-intake）的合并者核验：极简档机器账号免审但仍要头上的 guard；别人合并、档位不是极简又没有审查的都拒绝", () => {
  const D1 = { "docs/intake-checklist.json": '{"schema_version": 2}\n', "docs/intake-checklist.md": "# 接入清单\n" };
  const BRANCH = "d1/2026-01-31-1";
  const refusal = (w, m, result) => {
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + m.sha + " \\(PR #" + m.number + ", branch " + BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
  };

  test("极简档：机器账号合并、没有独立审查、头上有可信 guard：认出，条目没有迁移业主", () => {
    const w = bare("one-d1-machine");
    const m = w.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE });
    const result = chain(w, m.sha);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(shas(result), [w.boot, m.sha]);
    assert.deepEqual(owners(result), ["foundation", null]);
    // 没有去查独立审查（极简档的 D1 不要审查）。
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.includes("actions/runs/" + (700 + m.number))), false);
  });
  test("极简档：维护者合并（有无审查都一样）：认出", () => {
    const w = bare("one-d1-maintainer");
    const m = w.merge({ branch: BRANCH, files: D1, mergedBy: MAINT });
    const result = chain(w, m.sha);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(shas(result), [w.boot, m.sha]);
  });
  test("极简档：合并者是别人（不是维护者也不是机器账号）：拒绝，哪怕头上有可信 guard 与可信审查；取不到合并者（pr 没有 merged_by）同样拒绝", () => {
    const w = bare("one-d1-other");
    const m = w.merge({ branch: BRANCH, files: D1, mergedBy: "someone", review: true });
    refusal(w, m, chain(w, m.sha));
    const nobody = bare("one-d1-nobody");
    const n = nobody.merge({ branch: BRANCH, files: D1, mergedBy: null, review: true });
    nobody.routes["pulls/" + n.number] = { number: n.number };
    refusal(nobody, n, chain(nobody, n.sha));
  });
  test("极简档：机器账号免的只是审查，头上的 guard 仍要：没有 guard、guard 失败、guard 不是可信来源，都拒绝", () => {
    for (const [name, guard] of [["absent", { present: false }], ["failed", { state: "failure" }], ["untrusted", { creator: "someone" }], ["no-artifact", { artifact: false }]]) {
      const w = bare("one-d1-guard-" + name);
      const m = w.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE, evidence: { guard } });
      const result = chain(w, m.sha);
      assert.deepEqual([result.ok, result.message], [false, "Missing trusted guard and verify on " + m.head], name);
    }
  });
  test("极简档：D1 清单合并不读规则集，规则集读不出也照常认（固定只要 guard）", () => {
    const w = bare("one-d1-norules", { rules: ["verify"] });
    delete w.routes["rules/branches/main"];
    const m = w.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE });
    const result = chain(w, m.sha);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.startsWith("rules/branches/main")), false);
  });
  test("极简档的链上档位后来被调成标准档（或 docs/tier.md 被删，读不出档位）：此后机器账号合并的 D1 按合并时的档位判——没有审查拒绝，有审查认出；调档之前合并的 D1 不受影响", () => {
    for (const [name, tierText] of [["standard", "tier: standard\n"], ["removed", null]]) {
      const w = bare("one-d1-switched-" + name);
      const early = w.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE });
      const switched = w.merge({ branch: "fix/docs-2", files: { "docs/tier.md": tierText }, mergedBy: MAINT, number: 30 });
      const late = w.merge({ branch: "d1/2026-02-01-2", files: { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n' }, mergedBy: MACHINE, number: 31 });
      const refused = chain(w, late.sha);
      assert.equal(refused.ok, false, name);
      assert.match(refused.message, new RegExp("^Unrecognised integration merge " + late.sha + " \\(PR #31, branch d1/2026-02-01-2, 1 files\\): d1-intake：合并者不是维护者，也没有可信审查"), name);
      assert.equal(chain(w, early.sha).ok, true, name + "：调档之前的合并仍认");
      w.review(late.head, late.number);
      const reviewed = chain(w, late.sha);
      assert.equal(reviewed.ok, true, name + "：" + reviewed.message);
      assert.deepEqual(shas(reviewed), [w.boot, early.sha, switched.sha, late.sha], name);
      // 审查不够格（状态失败、回指别的头）仍拒绝。
      const weak = bare("one-d1-switched-weak-" + name);
      weak.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE });
      weak.merge({ branch: "fix/docs-2", files: { "docs/tier.md": tierText }, mergedBy: MAINT, number: 30 });
      const lateWeak = weak.merge({ branch: "d1/2026-02-01-2", files: { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n' }, mergedBy: MACHINE, number: 31, review: { state: "failure" } });
      assert.equal(chain(weak, lateWeak.sha).ok, false, name + "：审查状态失败");
    }
  });

  // 修复 2（审查发现 1）：高保障档要维护者合并（merge-gate 交给维护者，计划 1.9b），发布链对明确读到 high 的历史 D1 不认机器账号，哪怕头上的 guard 与审查都可信；
  // 档位读不出（docs/tier.md 被删）仍按"要可信审查"（上一条用例），标准档仍是"机器账号要可信审查"。
  // 世界：B0（极简）→ early（D1，机器账号，免审）→ switched（维护者把档位改成 tierText）→ late（D1，按 mergedBy 与 review 合并）。
  const afterSwitch = (name, tierText, { mergedBy, review }) => {
    const w = bare("one-d1-" + name);
    const early = w.merge({ branch: BRANCH, files: D1, mergedBy: MACHINE });
    const switched = w.merge({ branch: "fix/docs-2", files: { "docs/tier.md": tierText }, mergedBy: MAINT, number: 30 });
    const late = w.merge({ branch: "d1/2026-02-01-2", files: { "docs/intake-checklist.json": '{"schema_version": 2, "items": []}\n' }, mergedBy, number: 31, review });
    return { w, early, switched, late };
  };
  const lateRefusal = (late, result, label) => {
    assert.equal(result.ok, false, label);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + late.sha + " \\(PR #31, branch d1/2026-02-01-2, 1 files\\): d1-intake：合并者不是维护者，也没有可信审查"), label);
  };
  test("高保障档：机器账号合并的 D1 拒绝——头上 guard 与审查（默认或 strict）都可信也一样；同一份审查在标准档上认；调档之前合并的仍认", () => {
    for (const [reviewName, review, key] of [["默认审查", true, "plain"], ["strict 审查", STRICT, "strict"]]) {
      const standard = afterSwitch("std-" + key, "tier: standard\n", { mergedBy: MACHINE, review });
      const accepted = chain(standard.w, standard.late.sha);
      assert.equal(accepted.ok, true, reviewName + "（标准档对照）：" + accepted.message);
      const high = afterSwitch("high-" + key, "tier: high\n", { mergedBy: MACHINE, review });
      lateRefusal(high.late, chain(high.w, high.late.sha), reviewName);
      assert.equal(chain(high.w, high.early.sha).ok, true, reviewName + "：调档之前合并的 D1 仍认");
      assert.equal(chain(high.w, high.switched.sha).ok, true, reviewName + "：调档那一条本身仍认");
    }
  });
  test("高保障档：别人合并的 D1 同样拒绝；维护者合并的认出（不要审查，也没有去查审查）", () => {
    const other = afterSwitch("high-other", "tier: high\n", { mergedBy: "someone", review: true });
    lateRefusal(other.late, chain(other.w, other.late.sha), "别人合并");
    const maintainer = afterSwitch("high-maintainer", "tier: high\n", { mergedBy: MAINT, review: false });
    const result = chain(maintainer.w, maintainer.late.sha);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(shas(result), [maintainer.w.boot, maintainer.early.sha, maintainer.switched.sha, maintainer.late.sha]);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.includes("actions/runs/" + (700 + maintainer.late.number))), false);
  });
  test("高保障档的拒绝不被后来的调档洗掉；调回极简档之后机器账号合并的 D1 又按极简档免审", () => {
    const refused = afterSwitch("high-back-refused", "tier: high\n", { mergedBy: MACHINE, review: true });
    const back = refused.w.merge({ branch: "fix/docs-3", files: { "docs/tier.md": "tier: minimal\n" }, mergedBy: MAINT, number: 32 });
    lateRefusal(refused.late, chain(refused.w, back.sha), "调回极简档之后的链上仍有那条");
    const clean = afterSwitch("high-back-clean", "tier: high\n", { mergedBy: MAINT, review: false });
    const minimal = clean.w.merge({ branch: "fix/docs-3", files: { "docs/tier.md": "tier: minimal\n" }, mergedBy: MAINT, number: 32 });
    const again = clean.w.merge({ branch: "d1/2026-03-01-3", files: { "docs/intake-checklist.json": '{"schema_version": 2, "items": [1]}\n' }, mergedBy: MACHINE, number: 33 });
    const result = chain(clean.w, again.sha);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(shas(result), [clean.w.boot, clean.early.sha, clean.switched.sha, clean.late.sha, minimal.sha, again.sha]);
  });
});

// M3-B 1.9b 修复 3（审查发现 2）：项目从极简档起步，升到标准或高保障档，再调回极简档。升档期间 merge-gate 对 D1 清单 PR 用类别行自己的"合并"（只有极简档才 squash），
// 所以那时合规的 D1 是两父的合并提交 [目标, PR 头]。极简档的全量回放按第一父上的历史档位核对 D1 的提交形态与合并者：标准档、高保障档的合并提交形态可以，极简档的两父不行；
// 合并者仍按 mergerAuthorized（标准档机器账号要可信审查、高保障档只有维护者），第二父必须就是 PR 头，档位读不出一律不认。
describe("往返调档（极简 → 标准或高保障 → 极简）：升档期间合规的双父 D1 清单合并，调回极简档后通过；同档违规的双父 D1 拒绝", () => {
  const isMergeCommit = (w, sha) => w.repo.git("rev-list", "--parents", "-n", "1", sha).trim().split(" ").length === 3;
  const mergerRefusal = (w) => new RegExp("^Unrecognised integration merge " + w.d.sha + " \\(PR #31, branch " + D1_BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查");
  const shapeRefusal = (w) => "Expected a single squash-merged pull request for " + w.d.sha;
  const reviewFetched = (result, number) => result.io.api.calls.some(({ endpoint }) => endpoint.includes("actions/runs/" + (700 + number)));

  test("合规：标准档机器账号合并（头上有可信审查）、标准档维护者合并、高保障档维护者合并——调回极简档后全量通过，清单含这条两父提交，没有迁移业主", () => {
    for (const [name, tier, d1, reviewed] of [
      ["std-machine", "standard", { mergedBy: MACHINE, review: true }, true],
      ["std-machine-strict", "standard", { mergedBy: MACHINE, review: STRICT }, true],
      ["std-maintainer", "standard", { mergedBy: MAINT }, false],
      ["high-maintainer", "high", { mergedBy: MAINT }, false],
    ]) {
      const w = tripWorld(name, { tier, d1 });
      assert.equal(isMergeCommit(w, w.d.sha), true, name + "：夹具里的 D 是两父的合并提交");
      const result = chain(w, w.s2.sha);
      assert.equal(result.ok, true, name + "：" + result.message);
      assert.deepEqual(shas(result), [w.boot, w.s1.sha, w.up.sha, w.d.sha, w.down.sha, w.s2.sha], name);
      assert.equal(result.releases[3].owner, null, name);
      assert.equal(reviewFetched(result, 31), reviewed, name + "：机器账号合并要查审查，维护者合并不查");
      // D 本身、调回之前与之后的各个点都是合法的目标。
      for (const target of [w.d.sha, w.down.sha]) assert.equal(chain(w, target).ok, true, name + "：" + target);
    }
  });
  test("合规的双父 D1 在默认增量模式下也通过：基点在调回之后，产物前缀含这条 D1 时被复用（不重验它）；产物策略低于当前时放弃增量、全量重验仍通过", () => {
    const w = tripWorld("incremental", { tier: "standard", d1: { mergedBy: MACHINE, review: true } });
    const full = chain(w, w.s2.sha);
    assert.equal(full.ok, true, full.message);
    w.schemaStatus(w.down.sha, { runId: 900 });
    w.artifacts[ARTIFACT_KEY] = full.releases.slice(0, 5);
    const reused = chain(w, w.s2.sha, { mode: "incremental" });
    assert.equal(reused.ok, true, reused.message);
    assert.deepEqual(reused.releases.map(({ trusted, ...rest }) => rest), full.releases);
    assert.deepEqual(reused.releases.map(({ trusted }) => trusted === true), [true, true, true, true, true, false]);
    assert.ok(!reused.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "前缀不再重验 D");
    w.artifacts[ARTIFACT_KEY] = full.releases.slice(0, 5).map((entry) => ({ ...entry, policy: RELEASE_LIST_POLICY - 1 }));
    const again = chain(w, w.s2.sha, { mode: "incremental" });
    assert.equal(again.ok, true, again.message);
    assert.equal(again.releases.some(({ trusted }) => trusted === true), false, "旧策略的前缀不被复用");
    assert.ok(again.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "全量重验时 D 重新查了 PR");
  });
  test("同档违规（合并者）：标准档机器账号没有审查或审查失败、别人合并；高保障档机器账号（默认或 strict 审查都可信）、别人合并——都拒绝，调回极简档洗不掉", () => {
    for (const [name, tier, d1] of [
      ["std-machine-bare", "standard", { mergedBy: MACHINE }],
      ["std-machine-failed", "standard", { mergedBy: MACHINE, review: { state: "failure" } }],
      ["std-other", "standard", { mergedBy: "someone", review: true }],
      ["high-machine", "high", { mergedBy: MACHINE, review: true }],
      ["high-machine-strict", "high", { mergedBy: MACHINE, review: STRICT }],
      ["high-other", "high", { mergedBy: "someone", review: true }],
    ]) {
      const w = tripWorld(name, { tier, d1 });
      assert.equal(isMergeCommit(w, w.d.sha), true, name);
      const result = chain(w, w.s2.sha);
      assert.equal(result.ok, false, name);
      assert.match(result.message, mergerRefusal(w), name);
      assert.equal(chain(w, w.up.sha).ok, true, name + "：D 之前的历史仍认");
    }
  });
  // 形态上不合规的双父 D1（每种各一个用例，改坏自证时能分别看到）：报 Expected a single squash-merged pull request，不论合并者是谁。
  for (const [label, tier, d1] of [
    ["极简档上的两父 D1（维护者合并）", "minimal", { mergedBy: MAINT }],
    ["极简档上的两父 D1（机器账号合并）", "minimal", { mergedBy: MACHINE }],
    ["标准档、第二父不是 PR 头", "standard", { mergedBy: MAINT, headSha: hex(99) }],
    ["高保障档、第二父不是 PR 头", "high", { mergedBy: MAINT, headSha: hex(99) }],
    ["档位读不出（调档时 docs/tier.md 被删）", "removed", { mergedBy: MAINT }],
  ]) {
    test("同档违规（形态）：" + label + "——报 Expected a single squash-merged pull request", () => {
      const w = tripWorld("shape-" + tier + (d1.headSha ? "-head" : "") + (d1.mergedBy === MACHINE ? "-machine" : ""), { tier, d1 });
      assert.equal(isMergeCommit(w, w.d.sha), true);
      const result = chain(w, w.s2.sha);
      assert.deepEqual([result.ok, result.message], [false, shapeRefusal(w)]);
    });
  }
  test("合规形态不放宽别的条件：两父 D1 改了清单之外的文件、头上没有 guard——照常拒绝，报类别自己的原因", () => {
    const extra = tripWorld("extra-file", { tier: "standard", d1: { mergedBy: MAINT, files: { ...D1_FILES, "src/features/storefront/c.ts": "export const c = 1;\n" } } });
    const refused = chain(extra, extra.s2.sha);
    assert.equal(refused.ok, false);
    assert.match(refused.message, new RegExp("^Unrecognised integration merge " + extra.d.sha + " \\(PR #31, branch " + D1_BRANCH + ", 3 files\\): d1-intake：只能改接入清单：src/features/storefront/c.ts"));
    const noGuard = tripWorld("no-guard", { tier: "high", d1: { mergedBy: MAINT, evidence: { guard: { present: false } } } });
    const missing = chain(noGuard, noGuard.s2.sha);
    assert.deepEqual([missing.ok, missing.message], [false, "Missing trusted guard and verify on " + noGuard.d.head]);
  });
});

// 修复 2（审查发现 2）：增量模式只验基点之后的提交，基点之前的前缀整个取自旧产物。修复前的脚本跑出的产物可能已经收录了现在不认的 D1；
// 产物里每一项都带 policy（RELEASE_LIST_POLICY），只有每一项都不低于当前策略才复用，旧脚本写的（没有 policy 或更低）一律放弃前缀、全量重验。
describe("旧策略产物（没有 policy 标记）不被增量模式复用：修复前错误认证的 D1 由全量重验拒绝", () => {
  const prefixShas = (w) => [w.boot, w.s1.sha, w.hi.sha, w.d.sha, w.mi.sha];
  const stripAt = (list, index) => list.map((entry, at) => { if (at !== index) return entry; const { policy, ...rest } = entry; return rest; });

  for (const [label, violate] of Object.entries(VIOLATIONS)) {
    test(label + "：增量与全量都拒绝同一条违规 D1，报同一句；同一份产物带上当前标记就会被复用（标记是唯一的差别）", () => {
      const w = oldArtifactWorld("one-oldart-" + Object.keys(VIOLATIONS).indexOf(label));
      assert.deepEqual(w.oldList.map((entry) => entry.policy), Array(6).fill(undefined), "旧脚本跑出的列表没有 policy");
      assert.deepEqual(w.list.map((entry) => entry.policy), Array(6).fill(RELEASE_LIST_POLICY), "现在的脚本给每一项都标上当前策略");
      violate(w);
      const all = chain(w, w.s2.sha);
      assert.equal(all.ok, false);
      assert.match(all.message, new RegExp("^Unrecognised integration merge " + w.d.sha + " \\(PR #31, branch d1/2026-02-01-2, 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
      // 旧产物：下载了，但前缀不被接受，D 重新验证，报同一句。
      w.publish(w.oldList);
      const inc = chain(w, w.s2.sha, { mode: "incremental" });
      assert.deepEqual([inc.ok, inc.message], [all.ok, all.message]);
      assert.ok(inc.io.downloadArtifact.calls.includes(ARTIFACT_KEY), "基点找到了，产物也下载了");
      assert.ok(inc.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "前缀里的 D 重新查了 PR");
      // 对照：同一份产物带当前标记，前缀被复用（基点之前不再重验），所以拒绝来自标记，不是别的原因。
      w.publish(w.list);
      const reused = chain(w, w.s2.sha, { mode: "incremental" });
      assert.equal(reused.ok, true, reused.message);
      assert.deepEqual(reused.releases.map(({ trusted }) => trusted === true), [true, true, true, true, true, false]);
      assert.ok(!reused.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "前缀不再重验");
    });
  }

  test("标记不够格的前缀都不被复用（放弃增量、全量拒绝违规 D1）：整份缺失、0、负数、字符串、小数、null、布尔；只有一项缺失（头、中间、基点）也不行", () => {
    const w = oldArtifactWorld("one-oldart-variants");
    VIOLATIONS["高保障档机器账号合并（审查可信）"](w);
    const all = chain(w, w.s2.sha);
    assert.equal(all.ok, false);
    const variants = [
      ["整份缺失", w.oldList],
      ...[0, -1, "1", 1.5, null, true, NaN, Infinity].map((policy) => [JSON.stringify(policy) + " 整份", w.list.map((entry) => ({ ...entry, policy }))]),
      ...[0, 2, 4].map((index) => ["只有第 " + index + " 项缺失", stripAt(w.list, index)]),
      ["只有第 3 项（D）是 0", w.list.map((entry, at) => (at === 3 ? { ...entry, policy: 0 } : entry))],
    ];
    for (const [name, list] of variants) {
      w.publish(list);
      const inc = chain(w, w.s2.sha, { mode: "incremental" });
      assert.deepEqual([inc.ok, inc.message], [all.ok, all.message], name);
    }
  });

  test("标记不低于当前策略的前缀照常复用（当前策略、更高策略）；复用的前缀项保留自己的标记，基点之后新验证的项带当前标记", () => {
    const w = oldArtifactWorld("one-oldart-accepted");
    for (const policy of [RELEASE_LIST_POLICY, RELEASE_LIST_POLICY + 1]) {
      w.publish(w.list.map((entry) => ({ ...entry, policy })));
      const inc = chain(w, w.s2.sha, { mode: "incremental" });
      assert.equal(inc.ok, true, inc.message);
      assert.deepEqual(inc.releases.map(({ trusted }) => trusted === true), [true, true, true, true, true, false]);
      assert.deepEqual(inc.releases.map((entry) => entry.policy), [...Array(5).fill(policy), RELEASE_LIST_POLICY]);
      assert.deepEqual(inc.releases.map(({ sha }) => sha), [...prefixShas(w), w.s2.sha]);
    }
  });

  test("没有可信基点（没有任何带可信 integration-schema 的提交）时本来就是全量：每一项带当前标记，没有 trusted", () => {
    const w = oldArtifactWorld("one-oldart-nobase");
    w.routes[routeKeys.statuses(w.mi.sha)] = [[]];
    const inc = chain(w, w.s2.sha, { mode: "incremental" });
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map((entry) => entry.policy), Array(6).fill(RELEASE_LIST_POLICY));
    assert.ok(inc.releases.every((entry) => entry.trusted === undefined));
  });
});

describe("O-7（入口）：integration 入口按档位选链，收到另一条分支的信号只写 skip", () => {
  const script = fileURLToPath(new URL("../trusted-release.mjs", import.meta.url));
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;
  // origin 是仓库自己（取 main 能成功）；origin: false 时仓库没有 origin，取 main 失败，本地只剩缓存的 origin/main。
  function entry(w, { branch = "main", origin = true } = {}) {
    const dir = scratch("entry");
    const tip = w.repo.rev("main");
    w.repo.setRemote("main", tip);
    if (origin && !w.repo.git("remote").split("\n").includes("origin")) {
      w.repo.git("remote", "add", "origin", w.repo.dir);
      w.repo.git("config", "--unset-all", "remote.origin.fetch");
    }
    const event = {
      repository: { full_name: REPO },
      workflow_run: {
        repository: { full_name: REPO }, head_repository: { full_name: REPO }, workflow_id: 77,
        path: ".github/workflows/integration-merged.yml@refs/heads/" + branch, event: "push", head_sha: tip, head_branch: branch, conclusion: "success",
      },
    };
    writeFileSync(join(dir, "event.json"), JSON.stringify(event));
    writeFileSync(join(dir, "routes.json"), JSON.stringify({ ...w.routes, "actions/workflows/integration-merged.yml": { id: 77 } }));
    writeFileSync(join(dir, "artifacts.json"), JSON.stringify(w.artifacts));
    writeFileSync(join(dir, "output.txt"), "");
    rmSync(join(w.repo.dir, "verified-releases.json"), { force: true });
    const result = spawnSync(process.execPath, ["--import", preload, script, "integration"], {
      cwd: w.repo.dir, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE,
        GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_OUTPUT: join(dir, "output.txt"),
        FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_ARTIFACTS: join(dir, "artifacts.json"), FAKE_GH_LOG: join(dir, "calls.log"),
      },
    });
    const text = readFileSync(join(dir, "output.txt"), "utf8");
    let releases = null;
    try {
      releases = JSON.parse(readFileSync(join(w.repo.dir, "verified-releases.json"), "utf8"));
    } catch {
      // 没有写出列表
    }
    return {
      status: result.status, stderr: result.stderr, releases, tip,
      outputs: Object.fromEntries(text.split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    };
  }
  test("极简档：推送到 main 的信号照常验证，写 signal_verified、signal_sha 与完整清单", () => {
    const w = world("one-entry-minimal");
    const got = entry(w);
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(got.outputs, { signal_verified: "true", signal_sha: got.tip });
    assert.equal(got.releases.length, 6);
  });
  // 修复 3（审查发现 2）：测试库核验的入口（缺省增量，没有产物就全量）在往返调档的历史上：升档期间合规的双父 D1 不再阻断；违规的拒绝，原因指向它。
  test("往返调档（极简 → 标准 → 极简）：合规的双父 D1（机器账号合并、审查可信）不阻断入口，写出含它的清单；没有审查的同一条让入口退出 1，原因指向它", () => {
    const ok = tripWorld("entry", { tier: "standard", d1: { mergedBy: MACHINE, review: true } });
    const got = entry(ok);
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(got.outputs, { signal_verified: "true", signal_sha: got.tip });
    assert.deepEqual(got.releases.map(({ sha }) => sha), [ok.boot, ok.s1.sha, ok.up.sha, ok.d.sha, ok.down.sha, ok.s2.sha]);
    const bad = tripWorld("entry-bad", { tier: "standard", d1: { mergedBy: MACHINE } });
    const refused = entry(bad);
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.releases, null);
    assert.equal(refused.outputs.signal_verified, "true");
    assert.ok(refused.outputs.reason.startsWith("Unrecognised integration merge " + bad.d.sha + " PR #31 branch " + D1_BRANCH + " 2 files"), refused.outputs.reason);
  });
  // 修复 2（审查发现 2）：入口缺省是增量。修复前的脚本写的产物（每一项没有 policy）里收录了现在不认的 D1：入口不复用它，全量重验后拒绝；带当前标记的同一份产物才被复用。
  test("缺省增量：旧脚本写的产物里收录了违规 D1（高保障档机器账号合并）：不复用，退出 1，不写清单，原因指向那条 D1；同一份产物带当前标记就复用，退出 0", () => {
    const w = oldArtifactWorld("one-entry-oldart");
    VIOLATIONS["高保障档机器账号合并（审查可信）"](w);
    w.publish(w.oldList);
    const got = entry(w);
    assert.equal(got.status, 1, got.stderr);
    assert.equal(got.releases, null);
    assert.equal(got.outputs.signal_verified, "true");
    // 写进 GITHUB_OUTPUT 的原因去掉了括号与逗号。
    assert.ok(got.outputs.reason.startsWith("Unrecognised integration merge " + w.d.sha + " PR #31 branch d1/2026-02-01-2 2 files"), got.outputs.reason);
    assert.equal(got.outputs.skip, undefined);
    w.publish(w.list);
    const reused = entry(w);
    assert.equal(reused.status, 0, reused.stderr);
    assert.deepEqual(reused.releases.map(({ trusted }) => trusted === true), [true, true, true, true, true, false]);
    assert.deepEqual(reused.releases.map(({ policy }) => policy), Array(6).fill(RELEASE_LIST_POLICY));
  });
  test("极简档：推送到 integration 的信号不是这个项目的链：只写 skip=true，退出 0，不写清单", () => {
    const w = world("one-entry-minimal-integration");
    const got = entry(w, { branch: "integration" });
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(got.outputs, { skip: "true" });
    assert.equal(got.releases, null);
  });
  test("O-7 标准档：推送到 main 的信号只写 skip=true，退出 0，不写清单、不写 signal_verified", () => {
    const w = world("one-entry-standard");
    const tier = w.repo.squashOnto("main", { "docs/tier.md": "tier: standard\n" }, "tier standard");
    w.repo.branch("main", tier);
    w.setPulls(tier, [w.pr({ sha: tier, number: 50, head: "fix/docs-1", headSha: hex(50) })]);
    const got = entry(w);
    assert.equal(got.status, 0, got.stderr);
    assert.deepEqual(got.outputs, { skip: "true" });
    assert.equal(got.releases, null);
  });
  // 修复 1（审查发现 5）：当前运行读不出档位就拒绝，不再回落成"两层"去继续迁移测试库。升级前的项目（main 上没有 docs/tier.md）要先加上它（`tier: standard` 就是它一直以来的两层行为）；
  // 只有"历史切点探测"（releasesThrough 在旧提交上找哪个提交改成了极简）把读不出当成"不是极简"，见 O-1 之后的旧发布前缀用例。
  test("没有 docs/tier.md（升级前的项目、或文件被删）：拒绝——退出 1，不写 skip，不写清单；信号已验证，所以仍写 signal_verified 与 signal_sha（对该提交发失败状态）和读不出档位的原因", () => {
    const w = world("one-entry-no-tier");
    const gone = w.repo.squashOnto("main", { "docs/tier.md": null }, "remove tier");
    w.repo.branch("main", gone);
    const got = entry(w);
    assert.equal(got.status, 1, got.stderr);
    assert.equal(got.releases, null);
    assert.deepEqual(Object.keys(got.outputs).sort(), ["reason", "signal_sha", "signal_verified"]);
    assert.equal(got.outputs.signal_verified, "true");
    assert.equal(got.outputs.signal_sha, got.tip);
    assert.match(got.outputs.reason, /^Cannot read the tier on the current main/);
    assert.equal(got.outputs.skip, undefined);
  });
  // 第二轮审查中 4：取不到现在的 main 时，不用本地缓存的 origin/main 里的档位继续。
  test("取不到 main（没有 origin），本地缓存的 origin/main 是极简档：拒绝——退出 1，不写清单、不写 skip；信号已验证，仍写 signal_verified、signal_sha 与取不到 main 的原因；取得到时同一夹具正常", () => {
    const w = world("one-entry-offline");
    const got = entry(w, { origin: false });
    assert.equal(w.repo.git("show", "refs/remotes/origin/main:docs/tier.md").trim(), "tier: minimal", "前提：缓存里有极简档");
    assert.equal(got.status, 1, got.stderr);
    assert.equal(got.releases, null, "没有清单：后面的测试库迁移拿不到输入");
    assert.deepEqual(Object.keys(got.outputs).sort(), ["reason", "signal_sha", "signal_verified"]);
    assert.equal(got.outputs.signal_verified, "true");
    assert.equal(got.outputs.skip, undefined);
    assert.match(got.outputs.reason, /^Cannot fetch the current main to check the tier/);
    const online = entry(world("one-entry-online"));
    assert.equal(online.status, 0, online.stderr);
    assert.equal(online.releases.length, 6);
  });
  test("档位文件损坏（行首或行尾有空白、两行、值不认识）：同样拒绝，不当成两层也不当成极简", () => {
    for (const [name, text] of [["lead", " tier: minimal\n"], ["trail", "tier: minimal \n"], ["two", "tier: minimal\ntier: standard\n"], ["unknown", "tier: mostly\n"]]) {
      const w = world("one-entry-damaged-" + name);
      const damaged = w.repo.squashOnto("main", { "docs/tier.md": text }, "damage tier");
      w.repo.branch("main", damaged);
      w.setPulls(damaged, [w.pr({ sha: damaged, number: 60, head: "fix/docs-1", headSha: hex(60) })]);
      const got = entry(w);
      assert.equal(got.status, 1, name + "：" + got.stderr);
      assert.equal(got.releases, null, name);
      assert.equal(got.outputs.signal_verified, "true", name);
      assert.match(got.outputs.reason, /^Cannot read the tier on the current main/, name);
    }
  });
  test("RUN_URL 与产物名没有被改：本文件用的运行链接指向本仓库", () => assert.equal(RUN_URL, "https://github.com/" + REPO + "/actions/runs/"));
});
