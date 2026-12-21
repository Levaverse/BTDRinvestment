// 旧发布前缀与调档历史（2.3a 阶段 4 第 27 项，计划里的 L-1 到 L-11）：两层结构的项目调进极简档之前，先把 integration 发布进 main，
// main 的第一父链上因此留着两层时代的历史。极简档的全量重验把它分成"旧前缀"与"新时代"。
// 夹具（"档位记录取假 main 上各提交的 docs/tier.md"）：
//   B0（tier: standard，stage-0 引导）→ 从 B0 切出 integration：I1（module/storefront squash，带迁移）、I2（report squash，有可信 integration-schema）
//   → 发布 PR 10 的合并提交 R（两父 [B0, I2]，维护者合并）→ X（fix/docs-3 改工作流，main 维护，两父，机器账号合并、strict 审查）
//   → C（docs/tier.md 改为 tier: minimal，两父，维护者合并）→ S1（module/none 目标 main，单父 squash，带迁移，机器账号合并）。
// 计划 L-5 把"混改"写成 src/a.ts；按类别表第 12b 行（路径 ⊆ 两个配置文件 ∪ 只能先改 main 的文件），这里用 docs/plan.md。
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { collectBatches } from "../migrate-schema.mjs";
import { RELEASE_LIST_POLICY, releasesThrough } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts } from "./helpers/fake-api.mjs";
import { BOOT_HEAD, MACHINE, MAINT, REPO, baseFiles, hex, mig, newChain, routeKeys, rulesFor } from "./helpers/chain-world.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const repos = new Set();
after(() => repos.forEach((repo) => repo.dispose()));

const STRICT = { review: { checklist: "strict" } };
const SHOP = { "src/features/storefront/a.ts": "export const a = 1;\n", [mig("20260102000000_storefront_init.sql")]: "create table s (id int);\n" };
const REPORT = { "docs/run-report.md": "# r\n" };
const NONE = { "src/features/none/a.ts": "export const a = 1;\n", [mig("20260103000000_none_init.sql")]: "create table n (id int);\n" };
const NONE_MORE = { "src/features/none/b.ts": "export const b = 1;\n", [mig("20260104000000_none_more.sql")]: "create table n2 (id int);\n" };
const CONFIG = { "docs/tier.md": "tier: minimal\n" };

function setEnv() {
  Object.assign(process.env, { GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: MACHINE });
}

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

// 两层时代的前半（B0 到 X），造一次，每个测试复制。
let seed;
let builds = 0;
// before(w)：main 一侧、R 之前再造一段提交（B0 与 R 之间），返回值放在 w.early（修复 3 的"旧发布之前的 D1"用例用）。
function build({ sneak = false, before } = {}) {
  const repo = createRepo(sneak ? "legacy-sneak" : before ? "legacy-early-" + (builds += 1) : "legacy-seed");
  repos.add(repo);
  const w = newChain(repo, { "rules/branches/main": rulesFor(["verify", "guard"]) });
  w.boot = repo.commit(baseFiles({ tier: "standard" }), "stage-0", "main");
  w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
  repo.branch("integration", w.boot);
  w.i1 = w.merge({ onto: "integration", base: "integration", branch: "module/storefront", files: SHOP });
  w.i2 = w.merge({ onto: "integration", base: "integration", branch: "report/2026-01-03", files: REPORT });
  w.schemaStatus(w.i2.sha, { runId: 901 });
  if (before) w.early = before(w);
  if (sneak) {
    // main 一侧、R 之前偷偷加了一份迁移。
    w.sneak = repo.squashOnto("main", { [mig("20260109000000_storefront_sneak.sql")]: "create table sneaky (id int);\n" }, "sneak");
    w.setPulls(w.sneak, [w.pr({ sha: w.sneak, number: 7, head: "fix/docs-1", headSha: hex(7), mergedBy: MAINT })]);
  }
  const released = { ...SHOP, ...REPORT, ...(sneak ? { [mig("20260109000000_storefront_sneak.sql")]: "create table sneaky (id int);\n" } : {}) };
  w.r = repo.mergeCommit("main", w.i2.sha, "release", released);
  w.setPulls(w.r, [w.pr({ sha: w.r, number: 10, base: "main", head: "integration", headSha: w.i2.sha })]);
  const xFiles = { ".github/workflows/e2e.yml": "name: e2e v2\n" };
  const xHead = repo.squashOnto(repo.rev("main"), xFiles, "x head");
  w.x = repo.mergeCommit("main", xHead, "merge X", xFiles);
  w.setPulls(w.x, [w.pr({ sha: w.x, number: 11, head: "fix/docs-3", headSha: xHead, mergedBy: MACHINE })]);
  w.evidence(xHead, 11);
  w.review(xHead, 11, STRICT);
  w.xHead = xHead;
  return w;
}

function world(name, { sneak = false, before } = {}) {
  let base;
  if (sneak || before) base = build({ sneak, before });
  else base = seed ??= build();
  const repo = base.repo.clone(name);
  repos.add(repo);
  const w = newChain(repo, structuredClone(base.routes), structuredClone(base.artifacts), { start: base.counter() });
  Object.assign(w, { boot: base.boot, i1: base.i1, i2: base.i2, r: base.r, x: base.x, xHead: base.xHead, early: base.early });
  return w;
}

// 调档提交 C（两父，默认维护者合并）。
function switchTier(w, { files = CONFIG, mergedBy = MAINT } = {}) {
  const head = w.repo.squashOnto(w.repo.rev("main"), files, "c head");
  w.c = w.repo.mergeCommit("main", head, "merge C", files);
  w.setPulls(w.c, [w.pr({ sha: w.c, number: 12, head: "fix/docs-2", headSha: head, mergedBy })]);
  return w.c;
}
// 新时代的第一个板块合并 S1（单父 squash）。
const newEra = (w, files = NONE, branch = "module/none") => {
  w.s1 = w.merge({ branch, files, mergedBy: MACHINE, number: 13 });
  return w.s1.sha;
};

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
const full = (w) => {
  switchTier(w);
  return chain(w, newEra(w));
};

describe("L-1、L-8、L-10：旧前缀按两层规则逐个认，加接合条目；不依赖 integration 分支；项目一开始就是极简时没有旧前缀", () => {
  test("L-1 清单依次为 B0、I1、I2、R（join: I2）、X、C、S1；collectBatches 接受，R 不记迁移", () => {
    const w = world("legacy-l1");
    const result = full(w);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, w.i1.sha, w.i2.sha, w.r, w.x, w.c, w.s1.sha]);
    assert.deepEqual(result.releases.map(({ owner }) => owner), ["foundation", "storefront", null, null, null, null, "none"]);
    assert.deepEqual(result.releases.map(({ join }) => join), [undefined, undefined, undefined, w.i2.sha, undefined, undefined, undefined]);
    const before = process.cwd();
    process.chdir(w.repo.dir);
    try {
      const batches = collectBatches(result.releases);
      assert.deepEqual(batches.map(({ files }) => files.map(({ name }) => name)), [
        ["20260101000000_foundation_schema.sql"], ["20260102000000_storefront_init.sql"], [], [], [], [], ["20260103000000_none_init.sql"],
      ]);
    } finally {
      process.chdir(before);
    }
  });
  test("L-1 collectBatches 对 join 条目：第二父必须是上一项，且迁移目录与上一项一致；对不上就拒绝", () => {
    const w = world("legacy-l1-join");
    const result = full(w);
    const before = process.cwd();
    process.chdir(w.repo.dir);
    try {
      const wrongJoin = result.releases.map((entry) => (entry.join ? { ...entry, join: w.i1.sha } : entry));
      assert.throws(() => collectBatches(wrongJoin), /verified first-parent release sequence/);
      const skipped = result.releases.filter((entry) => entry.sha !== w.i2.sha);
      assert.throws(() => collectBatches(skipped), /verified first-parent release sequence/);
      const asFirst = [{ ...result.releases[3] }, ...result.releases.slice(4)];
      assert.throws(() => collectBatches(asFirst), /verified first-parent release sequence/);
    } finally {
      process.chdir(before);
    }
  });
  test("L-8 删掉 integration 分支（本地与远端跟踪）：L-1 照常通过，核验沿 P 自己的第一父链", () => {
    const w = world("legacy-l8");
    w.repo.git("update-ref", "-d", "refs/heads/integration");
    assert.equal(w.repo.git("show-ref").includes("integration"), false);
    const result = full(w);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.releases.length, 7);
  });
  test("L-10 项目一开始就是极简（B0 上 tier: minimal）：没有旧前缀，不出现 join 条目", () => {
    const repo = createRepo("legacy-l10");
    repos.add(repo);
    const w = newChain(repo, { "rules/branches/main": rulesFor(["verify", "guard"]) });
    w.boot = repo.commit(baseFiles({ tier: "minimal" }), "stage-0", "main");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    const s1 = newEra(w);
    const result = chain(w, s1);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, s1]);
    assert.equal(result.releases.some(({ join }) => join !== undefined), false);
  });
  test("没有两层发布（旧前缀里只有 B0 与维护类合并）：清单从 B0 起，B0 之后每个提交一项", () => {
    const repo = createRepo("legacy-no-release");
    repos.add(repo);
    const w = newChain(repo, { "rules/branches/main": rulesFor(["verify", "guard"]) });
    w.boot = repo.commit(baseFiles({ tier: "standard" }), "stage-0", "main");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    const files = { ".github/workflows/e2e.yml": "name: e2e v2\n" };
    const head = repo.squashOnto(repo.rev("main"), files, "x head");
    w.x = repo.mergeCommit("main", head, "merge X", files);
    w.setPulls(w.x, [w.pr({ sha: w.x, number: 11, head: "fix/docs-3", headSha: head, mergedBy: MACHINE })]);
    w.evidence(head, 11);
    w.review(head, 11, STRICT);
    switchTier(w);
    const s1 = newEra(w);
    const result = chain(w, s1);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, w.x, w.c, s1]);
  });
});

describe("L-2、L-3、L-9：旧发布合并 R 的核验", () => {
  test("L-2 I2 没有可信的 integration-schema：报 legacy-prefix-unverifiable", () => {
    const w = world("legacy-l2");
    w.routes["commits/" + w.i2.sha + "/statuses?per_page=100"] = [[]];
    const result = full(w);
    assert.equal(result.ok, false);
    assert.match(result.message, /^legacy-prefix-unverifiable/);
  });
  test("L-2 R 的第二父不是发布 PR 的头、R 不是 integration 的发布合并：同样不可核验", () => {
    const w = world("legacy-l2-head");
    w.routes["commits/" + w.r + "/pulls?per_page=100"][0][0].head.sha = hex(88);
    assert.match(full(w).message, /^legacy-prefix-unverifiable/);
  });
  test("L-2 R 的合并者不是维护者也没有可信审查：不可核验", () => {
    const w = world("legacy-l2-merger");
    w.routes["commits/" + w.r + "/pulls?per_page=100"][0][0].merged_by = { login: "someone" };
    assert.match(full(w).message, /^legacy-prefix-unverifiable/);
  });
  test("L-3 在 main 一侧、R 之前偷偷加了一份迁移：报 legacy-prefix-mismatch", () => {
    const w = world("legacy-l3", { sneak: true });
    const result = full(w);
    assert.equal(result.ok, false);
    assert.match(result.message, /^legacy-prefix-mismatch/);
  });
  test("L-9 I1 换成一条不属任何类别的合并：报两层规则的原消息（旧前缀逐个认，不是白名单）", () => {
    const w = world("legacy-l9");
    w.routes["commits/" + w.i1.sha + "/pulls?per_page=100"][0][0].head.ref = "feature/x";
    const result = full(w);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.i1.sha + " \\(PR #\\d+, branch feature/x"));
  });
});

describe("L-4、L-5：旧前缀里的维护类合并与调档提交", () => {
  test("L-4 X 的合并者是别人：报错", () => {
    const w = world("legacy-l4-other");
    w.routes["commits/" + w.x + "/pulls?per_page=100"][0][0].merged_by = { login: "someone" };
    const result = full(w);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.x));
  });
  test("L-4 X 由机器账号合并但审查不是 strict：报错", () => {
    const w = world("legacy-l4-weak");
    w.review(w.xHead, 11, { review: { checklist: "standard" }, runId: 777 });
    const result = full(w);
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.x));
  });
  test("旧前缀里的维护类合并不许改迁移", () => {
    const w = world("legacy-x-migration");
    const files = { "docs/plan.md": "# p\n", [mig("20260107000000_storefront_x.sql")]: "create table x (id int);\n" };
    const head = w.repo.squashOnto(w.repo.rev("main"), files, "y head");
    const y = w.repo.mergeCommit("main", head, "merge Y", files);
    w.setPulls(y, [w.pr({ sha: y, number: 14, head: "fix/docs-4", headSha: head, mergedBy: MAINT })]);
    w.evidence(head, 14);
    w.review(head, 14, STRICT);
    const result = full(w);
    assert.equal(result.ok, false);
  });
  test("L-5 C 由机器账号合并：报错（机器账号永远不能合改档位的提交）", () => {
    const w = world("legacy-l5-machine");
    switchTier(w, { mergedBy: MACHINE });
    const result = chain(w, newEra(w));
    assert.equal(result.ok, false);
    assert.equal(result.message, "Expected a single squash-merged pull request for " + w.c, "两父提交只有 maintainer-config 才认，机器账号合并的不成立");
  });
  test("L-5 C 还改了别的文件（docs/plan.md）：release 阶段照认（混改历史）", () => {
    const w = world("legacy-l5-mixed");
    switchTier(w, { files: { ...CONFIG, "docs/plan.md": "# plan\n" } });
    const result = chain(w, newEra(w));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.releases.length, 7);
  });
  test("L-5 C 混进了 src/ 下的文件：不属配置类，调档提交不被认", () => {
    const w = world("legacy-l5-src");
    switchTier(w, { files: { ...CONFIG, "src/lib/a.ts": "x\n" } });
    const result = chain(w, newEra(w));
    assert.equal(result.ok, false);
    assert.equal(result.message, "Expected a single squash-merged pull request for " + w.c);
  });
  test("调档提交不是 maintainer-config（例如只是个普通的 main 维护合并）：报找不到调档提交的类别", () => {
    const w = world("legacy-switch-not-config");
    // tier 文件改成 minimal 的那次合并，路径里没有任何配置文件以外的东西，但头分支名让它落到 main 维护之外：用没有 PR 的单父提交模拟。
    const direct = w.repo.squashOnto("main", CONFIG, "switch without a PR");
    w.setPulls(direct, []);
    const result = chain(w, newEra(w));
    assert.equal(result.ok, false);
    assert.match(result.message, /Expected a single squash-merged pull request/);
  });
  test("main 上始终没有 tier: minimal：报 Tier switch to minimal not found", () => {
    const w = world("legacy-never-minimal");
    const result = chain(w, w.x);
    assert.deepEqual([result.ok, result.message], [false, "Tier switch to minimal not found"]);
  });
});

describe("L-6、L-7：新时代里的两父合并仍被拒", () => {
  test("L-6 C 之后又有一个两层式的发布合并 R2：报 Expected a single squash-merged pull request", () => {
    const w = world("legacy-l6");
    switchTier(w);
    const head = w.repo.squashOnto(w.repo.rev("main"), { "src/features/none/z.ts": "x\n" }, "late release");
    const r2 = w.repo.mergeCommit("main", head, "release again", { "src/features/none/z.ts": "x\n" });
    w.setPulls(r2, [w.pr({ sha: r2, number: 20, base: "main", head: "integration", headSha: head })]);
    const result = chain(w, r2);
    assert.deepEqual([result.ok, result.message], [false, "Expected a single squash-merged pull request for " + r2]);
  });
  test("L-7 C 之后的板块 PR 用两父合并提交合入：同样报错", () => {
    const w = world("legacy-l7");
    switchTier(w);
    const files = { "src/features/none/z.ts": "x\n" };
    const head = w.repo.squashOnto(w.repo.rev("main"), files, "module head");
    const merged = w.repo.mergeCommit("main", head, "merge module", files);
    w.setPulls(merged, [w.pr({ sha: merged, number: 21, head: "module/none", headSha: head })]);
    w.evidence(head, 21);
    const result = chain(w, merged);
    assert.deepEqual([result.ok, result.message], [false, "Expected a single squash-merged pull request for " + merged]);
  });
});

describe("L-11：增量与全量一致，前缀核对接受 join 条目", () => {
  test("L-1 之后再加 S2，S1 有可信状态，产物含 join 条目：增量与全量结果一致，前缀项带 trusted", () => {
    const w = world("legacy-l11");
    const first = full(w);
    assert.equal(first.ok, true, first.message);
    w.schemaStatus(w.s1.sha, { runId: 902 });
    w.artifacts["902/verified-integration-input"] = first.releases;
    const s2 = w.merge({ branch: "module/none", files: NONE_MORE, mergedBy: MACHINE, number: 14 }).sha;
    const all = chain(w, s2);
    const inc = chain(w, s2, { mode: "incremental" });
    assert.equal(all.ok, true, all.message);
    assert.equal(inc.ok, true, inc.message);
    assert.deepEqual(inc.releases.map(({ trusted, ...rest }) => rest), all.releases);
    assert.deepEqual(inc.releases.map(({ trusted }) => trusted === true), [true, true, true, true, true, true, true, false]);
    assert.ok(inc.releases.some(({ join }) => join === w.i2.sha), "join 条目原样保留");
    // 基点之前（含旧前缀）不再查 PR。
    assert.equal(inc.io.api.calls.filter(({ endpoint }) => endpoint === "commits/" + w.r + "/pulls?per_page=100").length, 0);
  });
  test("产物里的 join 条目对不上（第二父不是上一项）：放弃增量，走全量", () => {
    const w = world("legacy-l11-bad");
    const first = full(w);
    w.schemaStatus(w.s1.sha, { runId: 902 });
    w.artifacts["902/verified-integration-input"] = first.releases.map((entry) => (entry.join ? { ...entry, join: w.i1.sha } : entry));
    const s2 = w.merge({ branch: "module/none", files: NONE_MORE, mergedBy: MACHINE, number: 14 }).sha;
    const inc = chain(w, s2, { mode: "incremental" });
    assert.equal(inc.ok, true, inc.message);
    assert.equal(inc.releases.some(({ trusted }) => trusted === true), false, "没有任何前缀项被当作可信");
  });
});

// M3-B 1.9b 修复 1：旧前缀（两层、标准档时代）里的 D1 清单合并（d1-intake）。那时 merge-gate.mjs 要机器账号合并的 D1 带另一家族的审查，发布链回放历史时同样要：
// 合并者是维护者才免审；机器账号要头上可信的审查；别人合并一概不认。极简档时代的对照（机器账号免审）在 release-one-layer-cases.mjs。
describe("旧前缀里的 D1 清单合并（d1-intake）：标准档时代缺审查、合并者是别人的都拒绝", () => {
  const D1 = { "docs/intake-checklist.json": '{"schema_version": 2}\n', "docs/intake-checklist.md": "# 接入清单\n" };
  const BRANCH = "d1/2026-01-31-1";
  const NUMBER = 20;
  // X 之后、调档之前合入的 D1：单父 squash，目标 main。
  const legacyD1 = (w, options = {}) => w.merge({ branch: BRANCH, files: D1, number: NUMBER, ...options });
  const refusalOf = (d, result) => {
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + d.sha + " \\(PR #" + NUMBER + ", branch " + BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
  };

  test("机器账号合并、没有独立审查：拒绝（头上有可信 guard 也一样）", () => {
    const w = world("legacy-d1-machine-no-review");
    const d = legacyD1(w, { mergedBy: MACHINE });
    switchTier(w);
    refusalOf(d, chain(w, newEra(w)));
  });
  test("机器账号合并、头上有可信的独立审查：认出，清单依次为 B0、I1、I2、R、X、D、C、S1，D 没有迁移业主", () => {
    const w = world("legacy-d1-machine-reviewed");
    const d = legacyD1(w, { mergedBy: MACHINE, review: true });
    switchTier(w);
    const result = chain(w, newEra(w));
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, w.i1.sha, w.i2.sha, w.r, w.x, d.sha, w.c, w.s1.sha]);
    assert.equal(result.releases[5].owner, null);
  });
  test("机器账号合并、审查不可信（状态失败、回指别的头、没有产物）：拒绝", () => {
    for (const [name, review] of [["failed", { state: "failure" }], ["other-head", { review: { headSha: hex(99) } }], ["no-artifact", { listed: false }], ["no-status", { status: false }]]) {
      const w = world("legacy-d1-weak-" + name);
      const d = legacyD1(w, { mergedBy: MACHINE, review });
      switchTier(w);
      refusalOf(d, chain(w, newEra(w)));
    }
  });
  test("维护者合并：不要审查，认出", () => {
    const w = world("legacy-d1-maintainer");
    const d = legacyD1(w, { mergedBy: MAINT });
    switchTier(w);
    const result = chain(w, newEra(w));
    assert.equal(result.ok, true, result.message);
    assert.ok(result.releases.some(({ sha }) => sha === d.sha));
  });
  test("合并者是别人：拒绝，哪怕头上有可信的独立审查", () => {
    const w = world("legacy-d1-other");
    const d = legacyD1(w, { mergedBy: "someone", review: true });
    switchTier(w);
    refusalOf(d, chain(w, newEra(w)));
  });
  test("旧前缀里允许两父的合并提交：两父的 D1 同样——机器账号没有审查拒绝，有审查认出，维护者认出", () => {
    const merged = (name, mergedBy, review) => {
      const w = world("legacy-d1-two-parents-" + name);
      const head = w.repo.squashOnto(w.repo.rev("main"), D1, "d1 head");
      const sha = w.repo.mergeCommit("main", head, "merge D1", D1);
      w.setPulls(sha, [w.pr({ sha, number: NUMBER, head: BRANCH, headSha: head, mergedBy })]);
      w.evidence(head, NUMBER);
      if (review) w.review(head, NUMBER);
      switchTier(w);
      return { d: { sha }, result: chain(w, newEra(w)) };
    };
    const refused = merged("machine", MACHINE, false);
    refusalOf(refused.d, refused.result);
    assert.equal(merged("machine-reviewed", MACHINE, true).result.ok, true);
    assert.equal(merged("maintainer", MAINT, false).result.ok, true);
  });
});

// M3-B 1.9b 修复 2：旧前缀里高保障档时代的 D1 清单合并。高保障档要维护者合并（merge-gate 把这类 PR 交给维护者），发布链按合并那一刻目标上的档位判：
// 明确读到 high，机器账号一律拒绝（审查与 guard 再可信也一样）；维护者合并的认出。标准档时代的机器账号要审查（上面的 describe）不变。
describe("旧前缀里高保障档时代的 D1 清单合并（d1-intake）：机器账号一律拒绝，维护者合并的认出", () => {
  const D1 = { "docs/intake-checklist.json": '{"schema_version": 2}\n', "docs/intake-checklist.md": "# 接入清单\n" };
  const BRANCH = "d1/2026-01-31-1";
  const NUMBER = 20;
  // X 之后、调到极简档之前，维护者先把档位调到高保障档（两父的合并提交），D1 在它之后合入。
  const retier = (w, text, number) => {
    const files = { "docs/tier.md": text };
    const head = w.repo.squashOnto(w.repo.rev("main"), files, "tier head " + number);
    const sha = w.repo.mergeCommit("main", head, "merge tier " + number, files);
    w.setPulls(sha, [w.pr({ sha, number, head: "fix/docs-" + number, headSha: head, mergedBy: MAINT })]);
    return sha;
  };
  const highD1 = (w, options = {}) => {
    w.hi = retier(w, "tier: high\n", 15);
    return w.merge({ branch: BRANCH, files: D1, number: NUMBER, ...options });
  };
  const refusalOf = (d, result) => {
    assert.equal(result.ok, false);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + d.sha + " \\(PR #" + NUMBER + ", branch " + BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
  };

  test("机器账号合并、头上有可信的独立审查（默认或 strict）：拒绝；同一份审查在标准档时代（不调档）认", () => {
    for (const [name, review, key] of [["默认审查", true, "plain"], ["strict 审查", STRICT, "strict"]]) {
      const w = world("legacy-high-machine-" + key);
      const d = highD1(w, { mergedBy: MACHINE, review });
      switchTier(w);
      refusalOf(d, chain(w, newEra(w)));
      const standard = world("legacy-high-control-" + key);
      standard.merge({ branch: BRANCH, files: D1, number: NUMBER, mergedBy: MACHINE, review });
      switchTier(standard);
      const accepted = chain(standard, newEra(standard));
      assert.equal(accepted.ok, true, name + "（标准档对照）：" + accepted.message);
    }
  });
  test("机器账号合并、没有审查：同样拒绝；合并者是别人（有审查）：拒绝", () => {
    const bare = world("legacy-high-machine-no-review");
    const noReview = highD1(bare, { mergedBy: MACHINE });
    switchTier(bare);
    refusalOf(noReview, chain(bare, newEra(bare)));
    const other = world("legacy-high-other");
    const d = highD1(other, { mergedBy: "someone", review: true });
    switchTier(other);
    refusalOf(d, chain(other, newEra(other)));
  });
  test("维护者合并：不要审查，认出，清单依次为 B0、I1、I2、R、X、调档、D、C、S1", () => {
    const w = world("legacy-high-maintainer");
    const d = highD1(w, { mergedBy: MAINT });
    switchTier(w);
    const result = chain(w, newEra(w));
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, w.i1.sha, w.i2.sha, w.r, w.x, w.hi, d.sha, w.c, w.s1.sha]);
    assert.equal(result.releases[6].owner, null);
  });
  test("两父的 D1 同样：机器账号合并（审查可信）拒绝，维护者合并认出", () => {
    const merged = (name, mergedBy) => {
      const w = world("legacy-high-two-parents-" + name);
      w.hi = retier(w, "tier: high\n", 15);
      const head = w.repo.squashOnto(w.repo.rev("main"), D1, "d1 head");
      const sha = w.repo.mergeCommit("main", head, "merge D1", D1);
      w.setPulls(sha, [w.pr({ sha, number: NUMBER, head: BRANCH, headSha: head, mergedBy })]);
      w.evidence(head, NUMBER);
      w.review(head, NUMBER);
      switchTier(w);
      return { d: { sha }, result: chain(w, newEra(w)) };
    };
    const refused = merged("machine", MACHINE);
    refusalOf(refused.d, refused.result);
    assert.equal(merged("maintainer", MAINT).result.ok, true);
  });
});

// M3-B 1.9b 修复 2（审查发现 2）：产物含接合条目（旧前缀）也一样——没有 policy 的旧产物不被增量复用。
describe("旧策略产物（没有 policy 标记）：旧前缀的增量也不复用，全量重验后拒绝旧前缀里违规的 D1", () => {
  const D1 = { "docs/intake-checklist.json": '{"schema_version": 2}\n', "docs/intake-checklist.md": "# 接入清单\n" };
  const KEY = "902/verified-integration-input";
  function oldWorld(name) {
    const w = world(name);
    const head = w.repo.squashOnto(w.repo.rev("main"), { "docs/tier.md": "tier: high\n" }, "tier head 15");
    w.hi = w.repo.mergeCommit("main", head, "merge tier 15", { "docs/tier.md": "tier: high\n" });
    w.setPulls(w.hi, [w.pr({ sha: w.hi, number: 15, head: "fix/docs-15", headSha: head, mergedBy: MAINT })]);
    w.d = w.merge({ branch: "d1/2026-01-31-1", files: D1, number: 20, mergedBy: MAINT });
    switchTier(w);
    newEra(w);
    const valid = chain(w, w.s1.sha);
    assert.equal(valid.ok, true, valid.message);
    w.list = valid.releases;
    w.oldList = valid.releases.map(({ policy, ...rest }) => rest);
    w.schemaStatus(w.s1.sha, { runId: 902 });
    w.s2 = w.merge({ branch: "module/none", files: NONE_MORE, mergedBy: MACHINE, number: 14 }).sha;
    return w;
  }
  test("旧脚本写的产物（含 join 条目）收录了高保障档机器账号合并的 D1：增量与全量都拒绝同一条，报同一句；带当前标记的同一份产物才被复用", () => {
    const w = oldWorld("legacy-oldart");
    assert.ok(w.oldList.some(({ join }) => join === w.i2.sha), "产物里有 join 条目");
    assert.equal(w.oldList.length, 9);
    w.routes[routeKeys.pulls(w.d.sha)][0][0].merged_by = { login: MACHINE };
    w.review(w.d.head, 20);
    const all = chain(w, w.s2);
    assert.equal(all.ok, false);
    assert.match(all.message, new RegExp("^Unrecognised integration merge " + w.d.sha + " \\(PR #20, branch d1/2026-01-31-1, 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
    w.artifacts[KEY] = w.oldList;
    const inc = chain(w, w.s2, { mode: "incremental" });
    assert.deepEqual([inc.ok, inc.message], [all.ok, all.message]);
    assert.ok(inc.io.downloadArtifact.calls.includes(KEY), "产物下载了，只是没有被复用");
    assert.ok(inc.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "旧前缀里的 D 重新查了 PR");
    w.artifacts[KEY] = w.list;
    const reused = chain(w, w.s2, { mode: "incremental" });
    assert.equal(reused.ok, true, reused.message);
    assert.deepEqual(reused.releases.map(({ trusted }) => trusted === true), [...Array(9).fill(true), false]);
    assert.deepEqual(reused.releases.map(({ policy }) => policy), Array(10).fill(RELEASE_LIST_POLICY));
    assert.ok(!reused.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.d.sha)), "前缀不再重验");
  });
});

// M3-B 1.9b 修复 3（审查发现 1）：两层项目的 main 第一父链是 B0 … R1 … Rn（最近一次旧发布，接合条目）… C。发布链只核验了 Rn 的第二父那条 integration 链、Rn 本身与 Rn 之后的提交，
// Rn 之前、main 一侧的合并没有经过 verifyMerge，所以那里的 D1 清单合并（d1-intake）不论谁合并、档位是什么都不会被拒——全量核验也一样。现在那一段里每个 PR 头是 d1/* 的提交，
// 按 Rn 之后同一套规则核验（合并时目标上的档位、合并者、头上的 guard）；清单仍然不收这些提交，接合结构不变。夹具：B0 → [integration：I1、I2] → main 上 R 之前的提交（可选调到高保障档的 HI，再 D）→ R → X → C → S1。
describe("旧发布之前（main 一侧）的 D1 清单合并（d1-intake）：高保障档机器账号、标准档缺审查、别人合并都拒绝；全量与拒收旧产物后的回退都定位到它；清单的接合结构不变", () => {
  const D1 = { "docs/intake-checklist.json": '{"schema_version": 2}\n', "docs/intake-checklist.md": "# 接入清单\n" };
  const BRANCH = "d1/2026-01-31-1";
  const NUMBER = 20;
  const KEY = "902/verified-integration-input";
  // 维护者合并的调档（两父的合并提交）。
  const retier = (w, text, number) => {
    const files = { "docs/tier.md": text };
    const head = w.repo.squashOnto(w.repo.rev("main"), files, "tier head " + number);
    const sha = w.repo.mergeCommit("main", head, "merge tier " + number, files);
    w.setPulls(sha, [w.pr({ sha, number, head: "fix/docs-" + number, headSha: head, mergedBy: MAINT })]);
    return sha;
  };
  // R 之前的 D1：tier 是 "standard"（B0 的档位不动）或 "high"（先调到高保障档）；d1 里放合并选项（mergedBy、review、evidence、asMergeCommit……）。
  const earlyWorld = (name, { tier = "standard", d1 = {} } = {}) => world(name, {
    before: (w) => {
      const early = {};
      if (tier === "high") early.hi = retier(w, "tier: high\n", 15);
      early.d = w.merge({ branch: BRANCH, files: D1, number: NUMBER, ...d1 });
      return early;
    },
  });
  const refusalOf = (w, result) => {
    assert.equal(result.ok, false, result.message);
    assert.match(result.message, new RegExp("^Unrecognised integration merge " + w.early.d.sha + " \\(PR #" + NUMBER + ", branch " + BRANCH + ", 2 files\\): d1-intake：合并者不是维护者，也没有可信审查"));
  };
  const isBefore = (w, ancestor, descendant) => { try { w.repo.git("merge-base", "--is-ancestor", ancestor, descendant); return true; } catch { return false; } };

  test("高保障档、机器账号合并、头上有可信的独立审查（默认或 strict）、位于旧发布 R 之前：拒绝，报那一条；同一份审查在标准档（不调档）认", () => {
    for (const [name, review, key] of [["默认审查", true, "plain"], ["strict 审查", STRICT, "strict"]]) {
      const w = earlyWorld("legacy-early-high-" + key, { tier: "high", d1: { mergedBy: MACHINE, review } });
      assert.equal(isBefore(w, w.early.d.sha, w.r), true, "夹具：D 在 R 之前");
      refusalOf(w, full(w));
      const standard = earlyWorld("legacy-early-std-control-" + key, { tier: "standard", d1: { mergedBy: MACHINE, review } });
      const accepted = full(standard);
      assert.equal(accepted.ok, true, name + "（标准档对照）：" + accepted.message);
    }
  });
  test("标准档、机器账号合并没有审查（头上有可信 guard）、审查不可信、合并者是别人：拒绝；有可信审查的机器账号、维护者合并：认出", () => {
    for (const [key, d1] of [
      ["no-review", { mergedBy: MACHINE }],
      ["review-failed", { mergedBy: MACHINE, review: { state: "failure" } }],
      ["review-other-head", { mergedBy: MACHINE, review: { review: { headSha: hex(99) } } }],
      ["other-merger", { mergedBy: "someone", review: true }],
    ]) {
      const w = earlyWorld("legacy-early-std-" + key, { d1 });
      refusalOf(w, full(w));
    }
    for (const [name, d1] of [["机器账号有可信审查", { mergedBy: MACHINE, review: true }], ["维护者合并", { mergedBy: MAINT }]]) {
      const w = earlyWorld("legacy-early-ok-" + (d1.review ? "reviewed" : "maintainer"), { d1 });
      const result = full(w);
      assert.equal(result.ok, true, name + "：" + result.message);
    }
  });
  test("高保障档、合并者是别人（有可信审查）：拒绝；维护者合并：认出，没有去查审查；清单依次为 B0、I1、I2、R（join: I2）、X、C、S1，不收 HI 与 D", () => {
    const other = earlyWorld("legacy-early-high-other", { tier: "high", d1: { mergedBy: "someone", review: true } });
    refusalOf(other, full(other));
    const w = earlyWorld("legacy-early-high-maintainer", { tier: "high", d1: { mergedBy: MAINT } });
    const result = full(w);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(result.releases.map(({ sha }) => sha), [w.boot, w.i1.sha, w.i2.sha, w.r, w.x, w.c, w.s1.sha]);
    assert.deepEqual(result.releases.map(({ join }) => join), [undefined, undefined, undefined, w.i2.sha, undefined, undefined, undefined]);
    assert.equal(result.releases.some(({ sha }) => [w.early.hi, w.early.d.sha].includes(sha)), false);
    assert.equal(result.io.api.calls.some(({ endpoint }) => endpoint.includes("actions/runs/" + (700 + NUMBER))), false, "维护者合并不查审查");
    assert.ok(result.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.early.d.sha)), "D 的 PR 查了");
  });
  test("两父的合并提交形式的 D1（旧前缀里允许两父）：高保障档机器账号拒绝，维护者认出；头上没有 guard 拒绝", () => {
    const machine = earlyWorld("legacy-early-two-machine", { tier: "high", d1: { mergedBy: MACHINE, review: true, asMergeCommit: true } });
    assert.equal(machine.repo.git("rev-list", "--parents", "-n", "1", machine.early.d.sha).trim().split(" ").length, 3, "夹具：D 是两父提交");
    refusalOf(machine, full(machine));
    const maintainer = earlyWorld("legacy-early-two-maintainer", { tier: "high", d1: { mergedBy: MAINT, asMergeCommit: true } });
    assert.equal(full(maintainer).ok, true);
    const noGuard = earlyWorld("legacy-early-two-noguard", { tier: "standard", d1: { mergedBy: MAINT, evidence: { guard: { present: false } } } });
    const missing = full(noGuard);
    assert.deepEqual([missing.ok, missing.message], [false, "Missing trusted guard and verify on " + noGuard.early.d.head]);
  });

  // 拒收旧产物后的回退：增量模式下，没有 policy 或低于当前的产物前缀整份放弃，全量重验，所以同样定位到 R 之前的 D。policy 1 是修复 2 的脚本写的值：那时脚本还不核验 R 之前的 D1，
  // 所以当前策略必须高于 1，否则这份产物会被原样复用、拒绝不了。
  describe("增量模式：旧脚本写的产物（含 join 条目）收录了 R 之前违规的 D1", () => {
    function artifactWorld(name) {
      const w = earlyWorld(name, { tier: "high", d1: { mergedBy: MAINT } });
      switchTier(w);
      newEra(w);
      const valid = chain(w, w.s1.sha);
      assert.equal(valid.ok, true, valid.message);
      assert.equal(valid.releases.length, 7);
      w.list = valid.releases;
      w.schemaStatus(w.s1.sha, { runId: 902 });
      w.s2 = w.merge({ branch: "module/none", files: NONE_MORE, mergedBy: MACHINE, number: 14 }).sha;
      return w;
    }
    // 把 D 的合并改成高保障档机器账号合并（审查可信）：修复 2 的脚本认它，现在不认。
    const violate = (w) => {
      w.routes[routeKeys.pulls(w.early.d.sha)][0][0].merged_by = { login: MACHINE };
      w.review(w.early.d.head, NUMBER);
    };
    const stamped = (w, policy) => w.list.map(({ policy: _drop, ...rest }) => (policy === undefined ? rest : { ...rest, policy }));

    test("当前策略高于修复 2 的 1；没有 policy、policy 为 0 或 1 的产物前缀不被复用：增量与全量拒绝同一条 D，报同一句，且重新查了 D 的 PR；带当前标记的同一份产物才被复用", () => {
      const w = artifactWorld("legacy-early-artifact");
      violate(w);
      const all = chain(w, w.s2);
      refusalOf(w, all);
      for (const [name, policy] of [["没有 policy", undefined], ["policy 0", 0], ["policy 1（修复 2 的脚本）", 1]]) {
        w.artifacts[KEY] = stamped(w, policy);
        const inc = chain(w, w.s2, { mode: "incremental" });
        assert.deepEqual([inc.ok, inc.message], [all.ok, all.message], name);
        assert.ok(inc.io.downloadArtifact.calls.includes(KEY), name + "：产物下载了，只是没有被复用");
        assert.ok(inc.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.early.d.sha)), name + "：R 之前的 D 重新查了 PR");
      }
      w.artifacts[KEY] = stamped(w, RELEASE_LIST_POLICY);
      const reused = chain(w, w.s2, { mode: "incremental" });
      assert.equal(reused.ok, true, reused.message);
      assert.deepEqual(reused.releases.map(({ trusted }) => trusted === true), [...Array(7).fill(true), false]);
      assert.ok(!reused.io.api.calls.some(({ endpoint }) => endpoint === routeKeys.pulls(w.early.d.sha)), "前缀不再重验");
    });
    test("合规的历史（维护者合并的高保障档 D1）在回退全量重验后照常通过：旧产物被拒收不等于历史被拒", () => {
      const w = artifactWorld("legacy-early-artifact-valid");
      w.artifacts[KEY] = stamped(w, 1);
      const inc = chain(w, w.s2, { mode: "incremental" });
      assert.equal(inc.ok, true, inc.message);
      assert.equal(inc.releases.some(({ trusted }) => trusted === true), false, "旧策略的前缀没有被复用");
      assert.deepEqual(inc.releases.map(({ policy }) => policy), Array(8).fill(RELEASE_LIST_POLICY));
    });
  });
});
