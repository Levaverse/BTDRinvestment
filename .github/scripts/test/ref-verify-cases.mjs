// ref-verify.mjs（M4B 2.4b，E1c 与勘误证据）：RV-1 起。用真 git（fake-repo.mjs 造仓库，git worktree 造候选树），Playwright 与守卫默认注入。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseReport } from "../../../.ai/bin/acceptance-lib.mjs";
import { buildEnv, checkPlan, judgeMutation, judgePositive, main, makeGuard, makePlaywrightRunner, playwrightCommand, prepareReport, readBoundReport, realGit, runErratum, runVerify, suggest } from "../../../.ai/bin/ref-verify.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const GUARD_PATH = join(here, "..", "guard.mjs");
const PROTECTED = readFileSync(join(here, "..", "..", "protected-paths.txt"), "utf8");
const SAMPLE = JSON.parse(readFileSync(join(here, "helpers", "playwright-report-sample.json"), "utf8"));
const EXITED = { kind: "exited", code: 1 };
const FLAG_FALSE = '{"delivered": false}\n';
const NOW = () => new Date("2026-12-20T10:20:30Z");
const OK_GUARD = async () => ({ ok: true, message: "" });
const CASES = ["payments:a", "payments:b", "payments:c", "payments:d"];
const repos = [];
after(() => repos.forEach((r) => r.dispose()));

// ---- 报告构造：按 Playwright JSON 报告的结构手写，每个值是 "pass" | "skip" | "flaky" | "timeout" | { fail: "报错文字" } | { dup: true }
function entry(project, v) {
  const result = (status, extra = {}) => ({ status, ...extra });
  if (v === "pass") return [{ projectName: project, status: "expected", results: [result("passed")] }];
  if (v === "skip") return [{ projectName: project, status: "skipped", results: [result("skipped")] }];
  if (v === "flaky") return [{ projectName: project, status: "flaky", results: [result("failed"), result("passed")] }];
  if (v === "timeout") return [{ projectName: project, status: "unexpected", results: [result("timedOut", { error: { message: "Test timeout of 30000ms exceeded." } })] }];
  if (v && v.fail !== undefined) return [{ projectName: project, status: "unexpected", results: [result("failed", { error: { message: "\u001b[31mError: " + v.fail + "\u001b[39m\n  at x" } })] }];
  if (v && v.dup) return [entry(project, "pass")[0], entry(project, "pass")[0]];
  return [];
}
function mkReport(table) {
  const specs = [];
  for (const [id, per] of Object.entries(table)) {
    const tests = [];
    for (const project of ["desktop", "mobile"]) if (project in per) tests.push(...entry(project, per[project]));
    specs.push({ title: id + " 标题", tests });
  }
  return { suites: [{ title: "payments.spec.ts", specs: [], suites: [{ title: "group", specs }] }] };
}
const allPass = () => mkReport(Object.fromEntries(CASES.map((id) => [id, { desktop: "pass", mobile: "pass" }])));
function failingOn(target, text) {
  const t = Object.fromEntries(CASES.map((id) => [id, { desktop: "pass", mobile: "pass" }]));
  t[target] = { desktop: { fail: text }, mobile: { fail: text } };
  return mkReport(t);
}

// ---- 夹具：真仓库 + 附属 worktree
const REGISTRY = {
  version: 1,
  viewports: ["desktop", "mobile"],
  cases: [
    ...CASES.map((id, i) => ({ id, module: "payments", intent: "plan", contracts: i === 0 ? ["W-01"] : [], routes: [], verified: { state: "unverified", at: null, by: null, evidence: null } })),
    { id: "checkout:x", module: "checkout", intent: "plan", contracts: [], routes: [], verified: { state: "unverified", at: null, by: null, evidence: null } },
    { id: "foundation:home-health", module: "foundation", intent: "plan", contracts: [], routes: [], verified: { state: "unverified", at: null, by: null, evidence: null } },
  ],
};
const BASE_FILES = {
  "docs/modules.json": JSON.stringify({
    modules: [
      { id: "foundation", dependsOn: [], writablePaths: ["src/features/foundation/**"] },
      { id: "payments", dependsOn: ["foundation"], writablePaths: ["src/features/payments/**"] },
      { id: "checkout", dependsOn: ["foundation"], writablePaths: ["src/features/checkout/**"] },
    ],
  }),
  ".github/protected-paths.txt": PROTECTED,
  ".gitignore": "ignored.log\n",
  "e2e/support/required-tests.json": JSON.stringify(REGISTRY, null, 2) + "\n",
  "e2e/acceptance/payments.spec.ts": "// v0\n",
  "e2e/acceptance/delivered/foundation.json": '{"delivered": true}\n',
  "e2e/acceptance/delivered/payments.json": FLAG_FALSE,
  "e2e/acceptance/delivered/checkout.json": FLAG_FALSE,
  "src/features/payments/a.ts": "export const a = 1;\n",
  "src/features/checkout/b.ts": "export const b = 1;\n",
  "playwright.config.ts": "export default {};\n",
};
const TREE = "local/ref/payments/tree";
const PLAN = "local/ref/payments/ref-plan.json";

function sh(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { encoding: "utf8" });
}

// 在树里改文件，取暂存区的 diff 作补丁，再还原。
function makePatch(treeAbs, edits) {
  for (const [path, text] of Object.entries(edits)) {
    mkdirSync(dirname(join(treeAbs, path)), { recursive: true });
    writeFileSync(join(treeAbs, path), text);
  }
  sh(treeAbs, "add", "-A");
  const diff = sh(treeAbs, "diff", "--cached");
  sh(treeAbs, "reset", "-q", "--hard", "HEAD");
  sh(treeAbs, "clean", "-fdq");
  return diff;
}

function mutationEntry(i, caseId = "payments:a", match = "payment failed") {
  const id = "M-0" + i;
  return { id, patch: "mutations/" + id + ".patch", targets: [{ case: caseId, match }] };
}

// 造候选仓库：stage-0（base）、参考实现（head）、树、补丁、plan。overrides.headFiles 改参考实现，overrides.plan 改 plan。
function world(name, overrides = {}) {
  const repo = createRepo(name);
  repos.push(repo);
  // trustedFirst：main 指向更早的提交（含原始保护清单），base 自己已经带着被改过的清单——"候选基线已经含有的变动"。
  const first = overrides.trustedFirst ? repo.commit(BASE_FILES, "trusted-main") : null;
  const base = repo.commit(overrides.baseFiles ?? BASE_FILES, "stage-0");
  const head = repo.commit(overrides.headFiles ?? { "src/features/payments/a.ts": "export const a = 2;\n" }, "reference");
  // 远端跟踪引用：可信 main 与已审的地基基线（origin/stage-0）。overrides.refs === false 时一个都不建。
  if (overrides.refs !== false) {
    sh(repo.dir, "update-ref", "refs/remotes/origin/main", first ?? base);
    sh(repo.dir, "update-ref", "refs/remotes/origin/stage-0", overrides.stageAtFirst ? first : base);
  }
  sh(repo.dir, "worktree", "add", "--detach", TREE, head);
  const treeAbs = join(repo.dir, TREE);
  const planDir = join(repo.dir, dirname(PLAN));
  mkdirSync(join(planDir, "mutations"), { recursive: true });
  const n = overrides.mutations ?? 3;
  const mutations = [];
  for (let i = 1; i <= n; i++) {
    mutations.push(mutationEntry(i));
    const edit = overrides.patchEdits?.[i - 1] ?? { "src/features/payments/a.ts": "export const a = " + (10 + i) + ";\n" };
    writeFileSync(join(planDir, "mutations", "M-0" + i + ".patch"), makePatch(treeAbs, edit));
  }
  const plan = { version: 1, module: "payments", base, head, skip: [], mutations, ...(overrides.plan ?? {}) };
  writeFileSync(join(repo.dir, PLAN), JSON.stringify(plan, null, 2) + "\n");
  return { repo, base, head, treeAbs, planDir, plan, root: repo.dir };
}

// 注入的 Playwright：按调用序号返回预置报告；也记下每次调用时的环境与开关文件。
function scripted(reports, hook) {
  const calls = [];
  async function runPlaywright(call) {
    const index = calls.length;
    calls.push({ env: call.env, runId: call.runId, flag: readFileSync(join(call.tree, "e2e/acceptance/delivered/payments.json"), "utf8"), spec: call.spec });
    if (hook) await hook(call, index);
    const r = reports[Math.min(index, reports.length - 1)];
    return r === null ? { exit: EXITED, report: null, problem: "missing" } : r === "timeout" ? { timedOut: true, report: null } : { exit: EXITED, report: r };
  }
  runPlaywright.calls = calls;
  return runPlaywright;
}

const baseOpts = (w, extra = {}) => ({
  root: w.root, tree: TREE, plan: PLAN, guard: OK_GUARD, now: NOW, freePortFn: async () => 43210,
  parentEnv: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" }, ...extra,
});
const lastLine = (r) => r.lines[r.lines.length - 1];
// 这棵树自己的锁：放在树的 git 管理目录里（按树加锁，与计划目录无关）。
const lockOf = (w) => join(sh(w.treeAbs, "rev-parse", "--absolute-git-dir").trim(), "ref-verify.lock");
const treeObject = (w) => sh(w.treeAbs, "rev-parse", "HEAD^{tree}").trim();

describe("RV-1 正例与变异的逐项判定", () => {
  test("样例报告里缺失、重复、跳过、flaky、failed、timedOut 各得到对应的码", () => {
    const report = parseReport(SAMPLE);
    const ids = ["foundation:fixture-auth", "foundation:delete-grant", "foundation:table-rw", "payments:reject", "payments:dup", "checkout:cn-address", "nobody:here"];
    const codes = new Map(judgePositive({ report, cases: ids }).map((f) => [f.id + "@" + f.project, f.code]));
    assert.equal(codes.get("foundation:fixture-auth@desktop"), undefined);
    assert.equal(codes.get("foundation:delete-grant@mobile"), "failed");
    assert.equal(codes.get("foundation:table-rw@mobile"), "skipped");
    assert.equal(codes.get("payments:reject@desktop"), "flaky");
    assert.equal(codes.get("payments:dup@desktop"), "duplicate");
    assert.equal(codes.get("checkout:cn-address@desktop"), "timeout");
    assert.equal(codes.get("nobody:here@desktop"), "missing");
  });
  test("变异：目标仍通过、失败但不含 match、含 match、超时、缺失", () => {
    const report = parseReport(mkReport({
      "payments:a": { desktop: "pass", mobile: { fail: "payment failed" } },
      "payments:b": { desktop: { fail: "something else" }, mobile: "timeout" },
    }));
    const v = judgeMutation({ report, targets: [{ case: "payments:a", match: "payment failed" }, { case: "payments:b", match: "payment failed" }, { case: "payments:c", match: "abc" }] });
    const by = (c, p) => v.find((x) => x.case === c && x.project === p);
    assert.equal(by("payments:a", "desktop").verdict, "mutation-survived");
    assert.equal(by("payments:a", "mobile").verdict, "caught");
    assert.equal(by("payments:b", "desktop").verdict, "wrong-failure");
    assert.equal(by("payments:b", "mobile").verdict, "inconclusive");
    assert.equal(by("payments:b", "mobile").code, "timeout");
    assert.equal(by("payments:c", "desktop").code, "missing");
  });
});

describe("RV-2 ~ RV-4 run 的判定", () => {
  test("RV-2 正例全过、三个变异各在目标断言失败：退出 0，counted=yes，caught=3", async () => {
    const w = world("rv2");
    const reports = [allPass(), failingOn("payments:a", "payment failed"), failingOn("payments:a", "payment failed"), failingOn("payments:a", "payment failed")];
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted(reports) }));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.match(lastLine(r), /^REF-VERIFY module=payments base=[0-9a-f]{12} head=[0-9a-f]{12} cases=4 verified=4 skipped=0 pass=4 mutations=3 caught=3 survived=0 wrong=0 inconclusive=0 counted=yes$/);
    assert.equal(sh(w.treeAbs, "rev-parse", "HEAD").trim(), w.head);
    assert.equal(sh(w.treeAbs, "status", "--porcelain").trim(), "");
  });
  test("RV-3 正例里 skipped、flaky、重复、缺失各一条 positive-fail，退出 1，变异不跑", async () => {
    const w = world("rv3");
    const table = Object.fromEntries(CASES.map((id) => [id, { desktop: "pass", mobile: "pass" }]));
    table["payments:a"].desktop = "skip";
    table["payments:b"].desktop = "flaky";
    table["payments:c"].desktop = { dup: true };
    delete table["payments:d"].desktop;
    const run = scripted([mkReport(table)]);
    const r = await runVerify(baseOpts(w, { runPlaywright: run }));
    assert.equal(r.code, 1);
    const text = r.lines.join("\n");
    for (const code of ["skipped", "flaky", "duplicate", "missing"]) assert.ok(text.includes(":" + code), code);
    assert.equal(run.calls.length, 1);
    assert.match(lastLine(r), /counted=no$/);
  });
  test("RV-4 变异下目标仍通过、目标超时、失败但不含 match：survived、inconclusive、wrong 各一，退出 1", async () => {
    const w = world("rv4");
    const survived = allPass();
    const timedOut = allPass();
    timedOut.suites[0].suites[0].specs[0].tests[0] = entry("desktop", "timeout")[0];
    timedOut.suites[0].suites[0].specs[0].tests[1] = entry("mobile", "timeout")[0];
    const wrong = failingOn("payments:a", "something unrelated");
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass(), survived, timedOut, wrong]) }));
    assert.equal(r.code, 1);
    assert.match(lastLine(r), /caught=0 survived=1 wrong=1 inconclusive=1 counted=no$/);
    const text = r.lines.join("\n");
    assert.ok(text.includes("mutation-survived:M-01"));
    assert.ok(text.includes("inconclusive:M-02:payments:a@desktop:timeout"));
    assert.ok(text.includes("wrong-failure:M-03"));
  });
});

describe("RV-5 真守卫", () => {
  const real = () => makeGuard({ guardPath: GUARD_PATH });
  test("参考实现提交里多一个 .github/workflows/x.yml：退出 2 guard-rejected", async () => {
    const w = world("rv5a", { headFiles: { "src/features/payments/a.ts": "export const a = 2;\n", ".github/workflows/x.yml": "name: x\n" } });
    const r = await runVerify(baseOpts(w, { guard: real(), runPlaywright: scripted([allPass()]) }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /^REF-VERIFY setup guard-rejected:/);
  });
  test("补丁改 playwright.config.ts 或别的板块的文件：退出 2 guard-rejected；只改本板块文件的补丁通过", async () => {
    for (const [name, edit, expectCode] of [
      ["rv5b", { "playwright.config.ts": "export default { x: 1 };\n" }, 2],
      ["rv5c", { "src/features/checkout/b.ts": "export const b = 2;\n" }, 2],
      ["rv5d", { "src/features/payments/a.ts": "export const a = 3;\n" }, 0],
    ]) {
      const w = world(name, { patchEdits: [edit] });
      const reports = [allPass(), failingOn("payments:a", "payment failed")];
      const r = await runVerify(baseOpts(w, { guard: real(), runPlaywright: scripted(reports) }));
      if (expectCode === 2) {
        assert.equal(r.code, 2, name + "\n" + r.lines.join("\n"));
        assert.match(lastLine(r), /guard-rejected/);
      } else {
        assert.ok(r.code === 0 || r.code === 1, name + "\n" + r.lines.join("\n"));
        assert.match(lastLine(r), /^REF-VERIFY module=payments/);
      }
      assert.equal(sh(w.treeAbs, "rev-parse", "HEAD").trim(), w.head, name + " 树已还原");
    }
  });
});

describe("RV-6 前提", () => {
  test("base 不是 head 的祖先、补丁 apply --check 不过、树不干净、HEAD 不等于 head：都退出 2，原因各不同", async () => {
    const reasons = new Set();
    {
      const w = world("rv6a");
      const stray = w.repo.commit(BASE_FILES, "stray", "other");
      writeFileSync(join(w.root, PLAN), JSON.stringify({ ...w.plan, base: stray }));
      const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
      assert.equal(r.code, 2);
      reasons.add(lastLine(r));
      assert.match(lastLine(r), /base-not-ancestor-of-head/);
    }
    {
      const w = world("rv6b");
      writeFileSync(join(w.planDir, "mutations", "M-01.patch"), "diff --git a/nope.txt b/nope.txt\n--- a/nope.txt\n+++ b/nope.txt\n@@ -1 +1 @@\n-x\n+y\n");
      const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
      assert.equal(r.code, 2);
      reasons.add(lastLine(r));
      assert.match(lastLine(r), /patch-check-failed:M-01/);
    }
    {
      const w = world("rv6c");
      writeFileSync(join(w.treeAbs, "stray.txt"), "x");
      const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
      assert.equal(r.code, 2);
      reasons.add(lastLine(r));
      assert.match(lastLine(r), /tree-dirty/);
    }
    {
      const w = world("rv6d");
      writeFileSync(join(w.root, PLAN), JSON.stringify({ ...w.plan, head: w.base }));
      const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
      assert.equal(r.code, 2);
      reasons.add(lastLine(r));
      assert.match(lastLine(r), /head-mismatch/);
      assert.ok(r.lines.some((l) => l.includes(w.base) && l.includes("git reset --hard") && l.includes("git clean -fdq")), "打印恢复办法");
    }
    assert.equal(reasons.size, 4);
  });
});

describe("RV-7 还原", () => {
  test("未跟踪文件、改过的已跟踪文件被清掉，被忽略的文件保留，树对象与开跑前相同", async () => {
    const w = world("rv7a");
    const before = treeObject(w);
    const reports = [allPass(), failingOn("payments:a", "payment failed")];
    const run = scripted(reports, (call) => {
      writeFileSync(join(call.tree, "scratch.txt"), "x");
      writeFileSync(join(call.tree, "src/features/payments/a.ts"), "export const a = 99;\n");
      writeFileSync(join(call.tree, "ignored.log"), "keep");
    });
    const r = await runVerify(baseOpts(w, { runPlaywright: run }));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.equal(treeObject(w), before);
    assert.ok(!existsSync(join(w.treeAbs, "scratch.txt")));
    assert.ok(existsSync(join(w.treeAbs, "ignored.log")));
    assert.equal(sh(w.treeAbs, "status", "--porcelain").trim(), "");
  });
  test("reset 之后树对象不同：退出 2 revert-failed，不再跑下一个变异", async () => {
    const w = world("rv7b");
    const run = scripted([allPass(), failingOn("payments:a", "payment failed")]);
    let seen = 0;
    const git = (args, opts) => {
      const out = realGit(args, opts);
      if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") {
        seen += 1;
        if (seen >= 2) return { status: 0, stdout: "0".repeat(40) + "\n", stderr: "" };
      }
      return out;
    };
    const r = await runVerify(baseOpts(w, { runPlaywright: run, git }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /revert-failed/);
    assert.equal(run.calls.length, 1);
  });
});

describe("RV-8 suggest", () => {
  test("按带 contracts 的用例数降序；count；只有 foundation 时 none", async () => {
    const cases = [
      { id: "payments:a", module: "payments", contracts: ["W-01"] }, { id: "payments:b", module: "payments", contracts: ["W-02"] }, { id: "payments:c", module: "payments", contracts: ["W-03"] },
      { id: "checkout:x", module: "checkout", contracts: ["W-01"] }, { id: "checkout:y", module: "checkout", contracts: [] },
      { id: "foundation:h", module: "foundation", contracts: ["W-09"] },
    ];
    assert.deepEqual(suggest({ cases }), ["payments"]);
    assert.deepEqual(suggest({ cases, count: 2 }), ["payments", "checkout"]);
    assert.deepEqual(suggest({ cases: [{ id: "foundation:h", module: "foundation", contracts: [] }] }), []);
    const w = world("rv8");
    mkdirSync(join(w.root, "e2e/support"), { recursive: true });
    writeFileSync(join(w.root, "e2e/support/required-tests.json"), JSON.stringify(REGISTRY));
    const r1 = await main(["suggest", "--count", "2"], { root: w.root });
    assert.equal(r1.code, 0);
    assert.equal(r1.lines[0], "SUGGEST payments,checkout");
    writeFileSync(join(w.root, "e2e/support/required-tests.json"), JSON.stringify({ version: 1, cases: [{ id: "foundation:h", module: "foundation", contracts: [] }] }));
    const r2 = await main(["suggest"], { root: w.root });
    assert.equal(r2.lines[0], "SUGGEST none");
    assert.equal(r2.code, 0);
  });
});

function eWorld(name) {
  const repo = createRepo(name);
  repos.push(repo);
  const files = { ...BASE_FILES, "e2e/acceptance/payments.spec.ts": "// IMPL\n", "e2e/support/labels.ts": "export const labels = {};\n" };
  const impl = repo.commit(files, "impl");
  repo.branch("oldb", impl);
  repo.branch("newb", impl);
  const oldC = repo.commit({ "e2e/acceptance/payments.spec.ts": "// OLD\n" }, "old", "oldb");
  const newC = repo.commit({ "e2e/acceptance/payments.spec.ts": "// NEW\n", "e2e/support/labels.ts": "export const labels = { a: 1 };\n", "e2e/fixtures/f.json": "{}\n" }, "new", "newb");
  const tree = "local/erratum/x/tree";
  sh(repo.dir, "worktree", "add", "--detach", tree, impl);
  return { repo, impl, oldC, newC, tree, treeAbs: join(repo.dir, tree), root: repo.dir };
}
describe("RV-9 erratum", () => {
  // 按树里 spec 的内容决定报告：OLD 在桌面和手机都失败，NEW 都通过，IMPL 都通过
  const byAssets = (oldMode) => (async (call) => {
    const spec = readFileSync(join(call.tree, "e2e/acceptance/payments.spec.ts"), "utf8");
    if (spec.includes("OLD")) return { exit: EXITED, report: mkReport({ "payments:a": oldMode === "fail" ? { desktop: { fail: "wrong label" }, mobile: { fail: "wrong label" } } : oldMode === "pass" ? { desktop: "pass", mobile: "pass" } : { desktop: "timeout", mobile: "timeout" } }) };
    return { exit: EXITED, report: mkReport({ "payments:a": { desktop: "pass", mobile: "pass" } }) };
  });
  const opts = (e, runPlaywright, extra = {}) => ({ root: e.root, tree: e.tree, impl: e.impl, case: "payments:a", old: e.oldC, new: e.newC, runPlaywright, now: NOW, freePortFn: async () => 43211, parentEnv: { PATH: process.env.PATH ?? "" }, guard: OK_GUARD, ...extra });
  test("旧版失败、新版两个视口都过：old=fail new=pass，退出 0，树回到 impl", async () => {
    const e = eWorld("rv9a");
    const r = await runErratum(opts(e, byAssets("fail")));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.match(lastLine(r), /^ERRATUM case=payments:a old=fail new=pass mutations=0\/0 impl=[0-9a-f]{12} old=[0-9a-f]{12} new=[0-9a-f]{12}$/);
    assert.equal(sh(e.treeAbs, "rev-parse", "HEAD").trim(), e.impl);
    assert.equal(sh(e.treeAbs, "status", "--porcelain").trim(), "");
  });
  test("旧版也过：old=pass 退出 1；旧版超时：old=inconclusive 退出 1", async () => {
    const e1 = eWorld("rv9b");
    const r1 = await runErratum(opts(e1, byAssets("pass")));
    assert.equal(r1.code, 1);
    assert.match(lastLine(r1), /old=pass new=pass/);
    const e2 = eWorld("rv9c");
    const r2 = await runErratum(opts(e2, byAssets("timeout")));
    assert.equal(r2.code, 1);
    assert.match(lastLine(r2), /old=inconclusive new=pass/);
    for (const e of [e1, e2]) assert.equal(sh(e.treeAbs, "rev-parse", "HEAD").trim(), e.impl);
  });
});

describe("RV-10 ~ RV-12 命令、结果文件、plan", () => {
  test("RV-10 playwrightCommand：两个平台 file、args 相同，shell 不同；坏 spec 抛错", () => {
    const a = playwrightCommand({ spec: "e2e/acceptance/payments.spec.ts", outFile: "local/ref/payments/pw-1.json", platform: "linux" });
    const b = playwrightCommand({ spec: "e2e/acceptance/payments.spec.ts", outFile: "local/ref/payments/pw-1.json", platform: "win32" });
    assert.deepEqual([a.file, a.args], [b.file, b.args]);
    assert.equal(a.shell, false);
    assert.equal(b.shell, true);
    assert.ok(a.envExtra.PLAYWRIGHT_JSON_OUTPUT_NAME.replace(/\\/g, "/").includes("/local/ref/payments/"));
    assert.ok(a.args.includes("--reporter=json"));
    for (const spec of ["e2e/acceptance/pay ments.spec.ts", "e2e/acceptance/a;b.spec.ts", "e2e/acceptance/../x.spec.ts", "e2e/acceptance/x.spec.ts && echo"]) {
      assert.throws(() => playwrightCommand({ spec, outFile: "x", platform: "win32" }), /bad spec/);
    }
    assert.deepEqual(playwrightCommand({ spec: "e2e/acceptance/p.spec.ts", outFile: "x", platform: "linux", useConfigReporter: true }).args.includes("--reporter=json"), false);
  });
  test("RV-11 result.json 不含 http、环境变量的值、.env", async () => {
    const w = world("rv11");
    const secret = "sekret-value-12345";
    const bad = failingOn("payments:a", "fetch http://127.0.0.1:43210/x failed, see .env.local");
    const r = await runVerify(baseOpts(w, { parentEnv: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", LANG: secret }, runPlaywright: scripted([bad]) }));
    assert.equal(r.code, 1);
    const text = readFileSync(join(w.planDir, "result.json"), "utf8");
    assert.ok(!text.includes("http"));
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes(".env"));
    assert.ok(!r.lines.join("\n").includes("http"));
  });
  test("RV-12 ref-plan.json：变异数不足、targets 为空、match 太短、target 属别的板块或在 skip 里、skip.reason 无前缀或太长", () => {
    const ids = CASES;
    const ok = { version: 1, module: "payments", base: "a".repeat(40), head: "b".repeat(40), skip: [], mutations: [1, 2, 3].map((i) => mutationEntry(i)) };
    assert.deepEqual(checkPlan(ok, { registryCases: ids }), []);
    const reasons = (patch) => checkPlan({ ...ok, ...patch }, { registryCases: ids });
    assert.ok(reasons({ mutations: [mutationEntry(1)] }).includes("too-few-mutations"));
    assert.ok(reasons({ mutations: [1, 2, 3].map((i) => ({ ...mutationEntry(i), targets: i === 1 ? [] : mutationEntry(i).targets })) }).some((x) => x.startsWith("mutation-targets-empty")));
    assert.ok(reasons({ mutations: [1, 2, 3].map((i) => mutationEntry(i, "payments:a", i === 1 ? "ab" : "payment failed")) }).some((x) => x.startsWith("target-match-too-short")));
    assert.ok(reasons({ mutations: [1, 2, 3].map((i) => mutationEntry(i, i === 1 ? "checkout:x" : "payments:a")) }).some((x) => x.startsWith("target-case-not-in-module")));
    assert.ok(reasons({ skip: [{ case: "payments:a", reason: "needs-db: x" }] }).some((x) => x.startsWith("target-case-in-skip")));
    assert.ok(reasons({ skip: [{ case: "payments:d", reason: "no prefix" }] }).some((x) => x.startsWith("skip-reason-prefix")));
    assert.ok(reasons({ skip: [{ case: "payments:d", reason: "other:" + "字".repeat(80) }] }).some((x) => x.startsWith("skip-reason-too-long")));
    assert.ok(reasons({ module: "foundation" }).includes("module-is-foundation"));
    assert.ok(reasons({ base: "xyz" }).includes("base-not-40-hex"));
    assert.ok(reasons({ mutations: [{ ...mutationEntry(1), patch: "../x.patch" }, mutationEntry(2), mutationEntry(3)] }).some((x) => x.startsWith("patch-path-unsafe")));
  });
  test("RV-12b run 把不合格的 plan 当退出 2 plan", async () => {
    const w = world("rv12", { plan: { mutations: [] } });
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /^REF-VERIFY plan too-few-mutations/);
  });
});

describe("RV-13 开关", () => {
  test("运行时开关是 true，结束后字节回到原值且 status 为空；开关为 false 时 spec 会跳过，夹具分得出来", async () => {
    const w = world("rv13");
    const run = scripted([allPass(), failingOn("payments:a", "payment failed")]);
    const r = await runVerify(baseOpts(w, { runPlaywright: run }));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.deepEqual(run.calls.map((c) => c.flag), Array(4).fill('{"delivered": true}\n'));
    assert.equal(readFileSync(join(w.treeAbs, "e2e/acceptance/delivered/payments.json"), "utf8"), FLAG_FALSE);
    assert.equal(sh(w.treeAbs, "status", "--porcelain").trim(), "");
    const w2 = world("rv13b");
    const skipping = async () => ({ exit: EXITED, report: mkReport(Object.fromEntries(CASES.map((id) => [id, { desktop: "skip", mobile: "skip" }]))) });
    const r2 = await runVerify(baseOpts(w2, { runPlaywright: skipping }));
    assert.equal(r2.code, 1);
    assert.ok(r2.lines.join("\n").includes("positive-fail:payments:a@desktop:skipped"));
  });
  test("开关在树里已提交的内容不是 false：退出 2", async () => {
    const w = world("rv13c", { headFiles: { "e2e/acceptance/delivered/payments.json": '{"delivered": true}\n' } });
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /flag-not-false/);
  });
});

describe("RV-14 ~ RV-18 环境、锁、报告、覆盖、路径", () => {
  test("RV-14 子进程环境从零构造：没有 BASE_URL、VERCEL_*、密钥；有 PORT、E2E_RUN_ID、PATH；运行编号每次不同", async () => {
    const w = world("rv14");
    const run = scripted([allPass(), failingOn("payments:a", "payment failed")]);
    await runVerify(baseOpts(w, {
      runPlaywright: run,
      parentEnv: { PATH: "/bin", BASE_URL: "https://x.example", VERCEL_AUTOMATION_BYPASS_SECRET: "s1", SUPABASE_SERVICE_KEY: "s2", HOME: "/home/x", USERPROFILE: "C:\\Users\\x", APPDATA: "C:\\Users\\x\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" },
    }));
    assert.ok(run.calls.length >= 2);
    for (const c of run.calls) {
      for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) assert.equal(c.env[name], undefined, name + " 不应被继承");
      assert.equal(c.env.BASE_URL, undefined);
      assert.equal(c.env.VERCEL_AUTOMATION_BYPASS_SECRET, undefined);
      assert.equal(c.env.SUPABASE_SERVICE_KEY, undefined);
      assert.equal(c.env.PATH, "/bin");
      assert.equal(c.env.PORT, "43210");
      assert.match(c.env.E2E_RUN_ID, /^ref-payments-20261220102030-\d+$/);
      assert.equal(c.env.E2E_RUN_ID, c.runId);
    }
    assert.equal(new Set(run.calls.map((c) => c.runId)).size, run.calls.length);
  });
  test("RV-15 已有树锁退出 2 且不删它；正常结束与运行中抛错后锁都不在；计划目录里的 .lock 不再是锁", async () => {
    const w = world("rv15a");
    writeFileSync(lockOf(w), "{}");
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]) }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /locked/);
    assert.ok(existsSync(lockOf(w)), "别人的锁不能被我们删");
    const w2 = world("rv15b");
    await runVerify(baseOpts(w2, { runPlaywright: scripted([allPass(), failingOn("payments:a", "payment failed")]) }));
    assert.ok(!existsSync(lockOf(w2)));
    const w3 = world("rv15c");
    const r3 = await runVerify(baseOpts(w3, { runPlaywright: async () => { throw new Error("boom"); } }));
    assert.equal(r3.code, 2);
    assert.ok(!existsSync(lockOf(w3)));
    assert.equal(sh(w3.treeAbs, "rev-parse", "HEAD").trim(), w3.head);
    const w4 = world("rv15d");
    writeFileSync(join(w4.planDir, ".lock"), "{}");
    const r4 = await runVerify(baseOpts(w4, { runPlaywright: scripted([allPass(), failingOn("payments:a", "payment failed")]) }));
    assert.equal(r4.code, 0, "旧位置的 .lock 与这棵树无关：" + r4.lines.join("\n"));
  });
  test("RV-16 Playwright 不写报告：退出 2 report-missing 并提示 --report-file；--report-file ../x 退出 2", async () => {
    const w = world("rv16");
    const r = await runVerify(baseOpts(w, { runPlaywright: scripted([null]) }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /report-missing/);
    assert.match(lastLine(r), /--report-file/);
    const r2 = await runVerify(baseOpts(w, { runPlaywright: scripted([allPass()]), reportFile: "../x" }));
    assert.equal(r2.code, 2);
    assert.match(lastLine(r2), /^REF-VERIFY setup unsafe|bad path|setup/);
  });
  test("RV-17 覆盖：skip 一条 verified=3 计数；skip 三条 verified=1 不计数；全部 skip verified=0 退出 1；没有用例退出 2 plan", async () => {
    const all = (list) => list.map((id) => ({ case: id, reason: "needs-db: 本板块的新表本机没有一次性数据库" }));
    const w1 = world("rv17a", { plan: { skip: all(["payments:d"]) } });
    const pass3 = mkReport(Object.fromEntries(CASES.slice(0, 3).map((id) => [id, { desktop: "pass", mobile: "pass" }])));
    const r1 = await runVerify(baseOpts(w1, { runPlaywright: scripted([pass3, failingOn("payments:a", "payment failed")]) }));
    assert.equal(r1.code, 0, r1.lines.join("\n"));
    assert.match(lastLine(r1), /verified=3 skipped=1 .* counted=yes$/);
    const w2 = world("rv17b", { plan: { skip: all(["payments:b", "payments:c", "payments:d"]), mutations: [mutationEntry(1)] }, mutations: 1 });
    const pass1 = mkReport({ "payments:a": { desktop: "pass", mobile: "pass" } });
    const r2 = await runVerify(baseOpts(w2, { runPlaywright: scripted([pass1, failingOn("payments:a", "payment failed")]) }));
    assert.equal(r2.code, 1);
    assert.match(lastLine(r2), /verified=1 skipped=3 .* counted=no$/);
    const w3 = world("rv17c", { plan: { skip: all(CASES), mutations: [] }, mutations: 0 });
    const r3 = await runVerify(baseOpts(w3, { runPlaywright: scripted([allPass()]) }));
    assert.equal(r3.code, 1);
    assert.match(lastLine(r3), /verified=0 skipped=4 .* counted=no$/);
    const w4 = world("rv17d", { plan: { module: "checkout" }, mutations: 0 });
    // checkout 在登记里有 1 条用例，换成没有用例的板块
    writeFileSync(join(w4.root, PLAN), JSON.stringify({ ...w4.plan, module: "billing", mutations: [] }));
    const r4 = await runVerify(baseOpts(w4, { runPlaywright: scripted([allPass()]) }));
    assert.equal(r4.code, 2);
    assert.match(lastLine(r4), /^REF-VERIFY plan .*module-has-no-cases/);
  });
  test("RV-18 --tree 不能是 .、local/ 之外、不是附属 worktree", async () => {
    const w = world("rv18");
    mkdirSync(join(w.root, "local/plain"), { recursive: true });
    for (const tree of [".", "elsewhere/tree", "local/plain", "../outside"]) {
      const r = await runVerify(baseOpts(w, { tree, runPlaywright: scripted([allPass()]) }));
      assert.equal(r.code, 2, tree);
      assert.match(lastLine(r), /^REF-VERIFY setup /, tree);
    }
    const r = await runVerify(baseOpts(w, { tree: "local", runPlaywright: scripted([allPass()]) }));
    assert.equal(r.code, 2);
  });
});

describe("命令行", () => {
  test("在 ref-verify.mjs 上直接运行：run --tree . 退出 2 且含 REF-VERIFY setup；suggest 在只有 foundation 用例的仓库里输出 SUGGEST none", () => {
    const script = fileURLToPath(new URL("../../../.ai/bin/ref-verify.mjs", import.meta.url));
    const w = world("rvcli");
    mkdirSync(join(w.root, "e2e/support"), { recursive: true });
    writeFileSync(join(w.root, "e2e/support/required-tests.json"), JSON.stringify({ version: 1, cases: [{ id: "foundation:h", module: "foundation", contracts: [] }] }));
    let out = "";
    try {
      execFileSync(process.execPath, [script, "run", "--tree", ".", "--plan", PLAN], { cwd: w.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      assert.equal(e.status, 2);
      out = String(e.stdout);
    }
    assert.match(out, /REF-VERIFY setup/);
    const s = execFileSync(process.execPath, [script, "suggest"], { cwd: w.root, encoding: "utf8" });
    assert.equal(s.trim(), "SUGGEST none");
  });
});

// ---- M4B 批2 审查修复：② 拒绝场景不还原、③ 守卫锚定可信 main、④ 报告与进程绑定、① 环境变量 ----
const NAMES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

describe("RV-19 拒绝场景（锁冲突、树不干净、HEAD 不匹配）不动这棵树", () => {
  // 在树里造"别的会话的工作"：已跟踪文件的未暂存改动、暂存的改动、未跟踪文件。
  function dirty(treeAbs, tracked, staged) {
    writeFileSync(join(treeAbs, tracked), "export const mine = 1; // 别的会话的工作\n");
    writeFileSync(join(treeAbs, staged), "export const staged = 1;\n");
    sh(treeAbs, "add", staged);
    writeFileSync(join(treeAbs, "stray-work.txt"), "unsaved\n");
  }
  const snap = (treeAbs, files) => ({
    head: sh(treeAbs, "rev-parse", "HEAD").trim(),
    status: sh(treeAbs, "status", "--porcelain=v1", "-uall"),
    diff: sh(treeAbs, "diff"),
    cached: sh(treeAbs, "diff", "--cached"),
    files: files.map((f) => readFileSync(join(treeAbs, f), "utf8")),
  });
  const FILES = ["src/features/payments/a.ts", "src/features/checkout/b.ts", "stray-work.txt"];

  test("run：锁冲突、tree-dirty、head-mismatch 各一次，HEAD、暂存区、未暂存改动、未跟踪文件逐字节不变", async () => {
    for (const scenario of ["locked", "dirty", "head-mismatch"]) {
      const w = world("rv19-" + scenario);
      dirty(w.treeAbs, "src/features/payments/a.ts", "src/features/checkout/b.ts");
      if (scenario === "locked") writeFileSync(lockOf(w), '{"pid":1}');
      if (scenario === "head-mismatch") writeFileSync(join(w.root, PLAN), JSON.stringify({ ...w.plan, head: w.base }));
      const before = snap(w.treeAbs, FILES);
      const run = scripted([allPass()]);
      const r = await runVerify(baseOpts(w, { runPlaywright: run }));
      assert.equal(r.code, 2, scenario + "\n" + r.lines.join("\n"));
      assert.match(lastLine(r), scenario === "locked" ? /locked/ : scenario === "dirty" ? /tree-dirty/ : /head-mismatch/);
      assert.deepEqual(snap(w.treeAbs, FILES), before, scenario + "：树被动过");
      assert.equal(run.calls.length, 0);
      if (scenario === "locked") assert.ok(existsSync(lockOf(w)), "别人的锁还在");
    }
  });
  test("erratum：同样三个拒绝场景不动树", async () => {
    for (const scenario of ["locked", "dirty", "head-mismatch"]) {
      const e = eWorld("rv19e-" + scenario);
      writeFileSync(join(e.treeAbs, "e2e/acceptance/payments.spec.ts"), "// 别的会话的改动\n");
      writeFileSync(join(e.treeAbs, "src/features/checkout/b.ts"), "export const staged = 1;\n");
      sh(e.treeAbs, "add", "src/features/checkout/b.ts");
      writeFileSync(join(e.treeAbs, "stray-work.txt"), "unsaved\n");
      const gitDir = sh(e.treeAbs, "rev-parse", "--absolute-git-dir").trim();
      if (scenario === "locked") writeFileSync(join(gitDir, "ref-verify.lock"), '{"pid":1}');
      const files = ["e2e/acceptance/payments.spec.ts", "src/features/checkout/b.ts", "stray-work.txt"];
      const before = snap(e.treeAbs, files);
      const run = scripted([allPass()]);
      const impl = scenario === "head-mismatch" ? e.oldC : e.impl;
      const r = await runErratum({ root: e.root, tree: e.tree, impl, case: "payments:a", old: e.oldC, new: e.newC, runPlaywright: run, now: NOW, freePortFn: async () => 43211, parentEnv: { PATH: process.env.PATH ?? "" }, guard: OK_GUARD });
      assert.equal(r.code, 2, scenario + "\n" + r.lines.join("\n"));
      assert.match(lastLine(r), scenario === "locked" ? /locked/ : scenario === "dirty" ? /tree-dirty/ : /head-mismatch/);
      assert.deepEqual(snap(e.treeAbs, files), before, scenario + "：树被动过");
      assert.equal(run.calls.length, 0);
    }
  });
  test("RV-20 锁按树而不按计划目录：第二个计划目录对同一棵树的 run 在第一个运行中被拒，且没有还原第一个的现场", async () => {
    const w = world("rv20");
    const otherPlanDir = join(w.root, "local/ref/other");
    mkdirSync(join(otherPlanDir, "mutations"), { recursive: true });
    for (const m of w.plan.mutations) writeFileSync(join(otherPlanDir, "mutations", m.id + ".patch"), readFileSync(join(w.planDir, "mutations", m.id + ".patch")));
    writeFileSync(join(otherPlanDir, "ref-plan.json"), JSON.stringify(w.plan));
    let nested = null;
    let flagDuring = null;
    const run = scripted([allPass(), failingOn("payments:a", "payment failed")], async (call, index) => {
      if (index !== 0) return;
      nested = await runVerify(baseOpts(w, { plan: "local/ref/other/ref-plan.json", runPlaywright: scripted([allPass()]) }));
      flagDuring = readFileSync(join(call.tree, "e2e/acceptance/delivered/payments.json"), "utf8");
    });
    const r = await runVerify(baseOpts(w, { runPlaywright: run }));
    assert.equal(r.code, 0, r.lines.join("\n"));
    assert.equal(nested.code, 2);
    assert.match(lastLine(nested), /locked/);
    assert.equal(flagDuring, '{"delivered": true}\n', "第二个运行被拒时不能把第一个运行的开关还原掉");
  });
});

describe("RV-21 守卫的规则取自可信 main 提交", () => {
  const real = (git) => makeGuard({ guardPath: GUARD_PATH, ...(git ? { git } : {}) });
  const wrapGit = (fn) => (args, opts) => fn(args, opts) ?? realGit(args, opts);
  const run = (w, guard) => runVerify(baseOpts(w, { guard, runPlaywright: scripted([allPass(), failingOn("payments:a", "payment failed")]) }));
  const reasonOf = (r) => lastLine(r);

  test("对照：refs 齐全、清单没动的正常候选通过（守卫代码路径可用）", async () => {
    const w = world("rv21ok");
    const r = await run(w, real());
    assert.equal(r.code, 0, r.lines.join("\n"));
  });
  test("参考实现提交修改了 protected-paths.txt：拒绝，原因是与可信 main 的清单不同", async () => {
    const w = world("rv21a", { headFiles: { "src/features/payments/a.ts": "export const a = 2;\n", ".github/protected-paths.txt": PROTECTED + "^src/features/payments/secret\\.ts$\n" } });
    const r = await run(w, real());
    assert.equal(r.code, 2);
    assert.match(reasonOf(r), /guard-rejected:.*differs from trusted main/);
  });
  test("候选的基线自己已经带着被改过的清单（base..head 的差异里没有它）：仍然拒绝", async () => {
    const weaker = PROTECTED.split("\n").filter((l) => !l.includes("playwright")).join("\n");
    assert.notEqual(weaker, PROTECTED, "夹具：清单里本来有 playwright 一行");
    const w = world("rv21b", { trustedFirst: true, baseFiles: { ...BASE_FILES, ".github/protected-paths.txt": weaker } });
    const diff = sh(w.treeAbs, "diff", "--name-only", w.base, w.head, "--", ".github/protected-paths.txt").trim();
    assert.equal(diff, "", "夹具：base..head 里没有清单的差异");
    const r = await run(w, real());
    assert.equal(r.code, 2);
    assert.match(reasonOf(r), /differs from trusted main/);
  });
  test("读清单差异失败（git diff 非零退出）：拒绝", async () => {
    const w = world("rv21c");
    const git = wrapGit((args) => (args[0] === "diff" ? { status: 128, stdout: "", stderr: "fatal" } : null));
    const r = await run(w, real(git));
    assert.equal(r.code, 2);
    assert.match(reasonOf(r), /protected-paths-diff-unreadable/);
  });
  test("可信 main 上读不到清单、候选上读不到清单：各拒绝", async () => {
    const w = world("rv21d");
    const noTrusted = wrapGit((args) => (args[0] === "rev-parse" && String(args[3] ?? args[2]).includes(":.github/protected-paths.txt") && !String(args.at(-1)).startsWith(w.head) ? { status: 128, stdout: "", stderr: "" } : null));
    const r1 = await run(w, real(noTrusted));
    assert.equal(r1.code, 2);
    assert.match(reasonOf(r1), /protected-paths-unreadable-on-main/);
    const w2 = world("rv21e");
    const noCandidate = wrapGit((args) => (args[0] === "rev-parse" && String(args.at(-1)).startsWith(w2.head + ":") ? { status: 128, stdout: "", stderr: "" } : null));
    const r2 = await run(w2, real(noCandidate));
    assert.equal(r2.code, 2);
    assert.match(reasonOf(r2), /protected-paths-unreadable-on-candidate/);
  });
  test("origin/main 引用缺失（只有同名标签和本地分支）：拒绝；用 show-ref 取精确引用，不被简写名顶替", async () => {
    const w = world("rv21f", { refs: false });
    sh(w.root, "tag", "origin/main", w.head);
    sh(w.root, "update-ref", "refs/heads/origin/main", w.head);
    const r = await run(w, real());
    assert.equal(r.code, 2);
    assert.match(reasonOf(r), /trusted-main-unreadable/);
    const seen = [];
    const spy = wrapGit((args) => {
      seen.push(args.join(" "));
      return null;
    });
    const w2 = world("rv21g");
    await run(w2, real(spy));
    assert.ok(seen.some((a) => a === "show-ref --verify refs/remotes/origin/main"), seen.join("\n"));
  });
  test("plan 的 base 不在 origin/stage-0、origin/main、origin/integration 的历史里：拒绝", async () => {
    const w = world("rv21h", { trustedFirst: true, stageAtFirst: true });
    const r = await run(w, real());
    assert.equal(r.code, 2);
    assert.match(reasonOf(r), /base-not-on-reviewed-baseline/);
  });
});

describe("RV-22 每轮报告排他创建，进程结果、报告与本轮绑定", () => {
  const freshStats = () => ({ startTime: new Date().toISOString(), duration: 5 });
  const withStats = (report, stats) => ({ ...report, ...(stats === undefined ? {} : { stats }) });

  test("prepareReport：默认模式每轮一个随机名、空的新文件；--report-file 模式开跑前删掉旧文件，符号链接与目录拒绝", () => {
    const w = world("rv22a");
    const a = prepareReport({ dir: w.planDir, tree: w.treeAbs, runIndex: 1 });
    const b = prepareReport({ dir: w.planDir, tree: w.treeAbs, runIndex: 1 });
    assert.notEqual(a.file, b.file);
    assert.match(a.file.replace(/\\/g, "/"), /\/playwright-1-[0-9a-f]{16}\.json$/);
    assert.equal(readFileSync(a.file, "utf8"), "");
    // 旧命名的报告留在计划目录里，不是这一轮的位置
    writeFileSync(join(w.planDir, "playwright-1.json"), JSON.stringify(withStats(allPass(), freshStats())));
    assert.notEqual(a.file, join(w.planDir, "playwright-1.json"));
    mkdirSync(join(w.treeAbs, "out"), { recursive: true });
    writeFileSync(join(w.treeAbs, "out/report.json"), JSON.stringify(allPass()));
    prepareReport({ dir: w.planDir, tree: w.treeAbs, reportFile: "out/report.json", runIndex: 1 });
    assert.ok(!existsSync(join(w.treeAbs, "out/report.json")), "旧报告开跑前被删掉");
    mkdirSync(join(w.treeAbs, "out/dir.json"), { recursive: true });
    assert.throws(() => prepareReport({ dir: w.planDir, tree: w.treeAbs, reportFile: "out/dir.json", runIndex: 1 }), /report-path-not-a-plain-file/);
    try {
      symlinkSync(join(w.treeAbs, "src"), join(w.treeAbs, "out/link.json"), "junction");
      assert.throws(() => prepareReport({ dir: w.planDir, tree: w.treeAbs, reportFile: "out/link.json", runIndex: 1 }), /report-path-not-a-plain-file/);
    } catch (e) {
      if (!/EPERM|EACCES|EEXIST/.test(String(e.code))) throw e;
    }
  });

  test("readBoundReport：缺失、空、不是 JSON、没有 stats、开始时间早于本轮、时间合格各得其码", () => {
    const w = world("rv22b");
    const file = join(w.planDir, "r.json");
    const t0 = Date.now();
    assert.equal(readBoundReport(file, { startedAtMs: t0 }).problem, "missing");
    writeFileSync(file, "");
    assert.equal(readBoundReport(file, { startedAtMs: t0 }).problem, "empty");
    writeFileSync(file, "{oops");
    assert.equal(readBoundReport(file, { startedAtMs: t0 }).problem, "unreadable");
    writeFileSync(file, JSON.stringify(allPass()));
    assert.equal(readBoundReport(file, { startedAtMs: t0 }).problem, "unbound");
    writeFileSync(file, JSON.stringify(withStats(allPass(), { startTime: new Date(t0 - 3600_000).toISOString() })));
    assert.equal(readBoundReport(file, { startedAtMs: t0 }).problem, "stale");
    writeFileSync(file, JSON.stringify(withStats(allPass(), { startTime: new Date(t0 + 50).toISOString() })));
    assert.ok(readBoundReport(file, { startedAtMs: t0 }).report);
    mkdirSync(join(w.planDir, "d"), { recursive: true });
    assert.equal(readBoundReport(join(w.planDir, "d"), { startedAtMs: t0 }).problem, "not-a-plain-file");
  });

  test("进程结果与报告同时成立才采信：没启动、被信号杀、退出码 3、缺 exit，各自退出 2", async () => {
    const cases = [
      [{ exit: { kind: "spawn-error", message: "ENOENT" }, report: allPass() }, /runner-start-failed/],
      [{ exit: { kind: "signal", signal: "SIGKILL" }, report: allPass() }, /runner-abnormal-exit:SIGKILL/],
      [{ exit: { kind: "exited", code: 3 }, report: allPass() }, /runner-abnormal-exit:3/],
      [{ report: allPass() }, /runner-start-failed/],
      [{ exit: EXITED, report: null, problem: "stale" }, /report-stale/],
      [{ exit: EXITED, report: null, problem: "unbound" }, /report-unbound/],
    ];
    for (const [i, [result, pattern]] of cases.entries()) {
      const w = world("rv22c" + i);
      const r = await runVerify(baseOpts(w, { runPlaywright: async () => result }));
      assert.equal(r.code, 2, i + "\n" + r.lines.join("\n"));
      assert.match(lastLine(r), pattern, String(i));
      assert.equal(sh(w.treeAbs, "rev-parse", "HEAD").trim(), w.head);
    }
  });

  test("每一轮拿到的 outFile 各不相同、开跑时是空文件、结束后被清掉；计划目录里旧名字的报告不被读到", async () => {
    const w = world("rv22d");
    const seen = [];
    writeFileSync(join(w.planDir, "playwright-1.json"), JSON.stringify(withStats(allPass(), freshStats())));
    const run = scripted([null], (call) => {
      seen.push({ file: call.outFile, size: readFileSync(call.outFile).length });
    });
    const r = await runVerify(baseOpts(w, { runPlaywright: run }));
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /report-missing/, "旧位置上有一份能读的报告，也不能被当成本轮的");
    assert.deepEqual(seen.map((x) => x.size), [0]);
    assert.ok(!existsSync(seen[0].file));
    assert.match(readdirSync(w.planDir).join(","), /playwright-1\.json/, "旧文件没被碰");
  });

  // ---- 真实启动：假的 corepack 放在 PATH 最前面，Windows 上走 shell:true 的 cmd.exe 与 .cmd，其余平台走普通 spawn ----
  function fakeBin(name) {
    const root = makeFixtureDir(name);
    const dir = join(root, "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, "source.json"), JSON.stringify(allPass()));
    writeFileSync(join(dir, "fake-pw.mjs"), [
      'import { mkdirSync, writeFileSync, readFileSync } from "node:fs";',
      'import { dirname } from "node:path";',
      'const mode = process.env.FAKE_MODE ?? "pass";',
      'const out = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ?? process.env.FAKE_REPORT_FILE;',
      'const report = JSON.parse(readFileSync(process.env.FAKE_REPORT_SOURCE, "utf8"));',
      'if (mode === "none") process.exit(1);',
      'if (mode === "pass" || mode === "crash") report.stats = { startTime: new Date().toISOString(), duration: 3 };',
      'if (mode === "stale") report.stats = { startTime: "2020-01-01T00:00:00.000Z", duration: 3 };',
      'mkdirSync(dirname(out), { recursive: true });',
      'writeFileSync(out, JSON.stringify(report));',
      'process.exit(mode === "crash" ? 3 : 1);',
    ].join("\n") + "\n");
    writeFileSync(join(dir, "corepack.cmd"), '@echo off\r\nnode "%~dp0fake-pw.mjs" %*\r\n');
    writeFileSync(join(dir, "corepack"), '#!/bin/sh\nexec node "$(dirname "$0")/fake-pw.mjs" "$@"\n');
    chmodSync(join(dir, "corepack"), 0o755);
    fakeRoots.push(root);
    return { dir, source: join(root, "source.json") };
  }
  const fakeRoots = [];
  after(() => fakeRoots.forEach((r) => removeFixtureDir(r)));
  const realRun = (fake, mode) => {
    const real = makePlaywrightRunner();
    return async (call) => real({
      ...call,
      env: { ...call.env, FAKE_MODE: mode, FAKE_REPORT_SOURCE: fake.source, FAKE_REPORT_FILE: join(call.tree, "ignored.log"), PATH: fake.dir + (process.platform === "win32" ? ";" : ":") + (call.env.PATH ?? "") },
    });
  };
  const hostEnv = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ComSpec: process.env.ComSpec ?? "" };

  test("真实启动（Windows 经 cmd.exe 与 corepack.cmd）：本轮写出的报告被读到；报告太旧、不写报告、异常退出都不被采信", async () => {
    const fake = fakeBin("rv22e");
    // pass：正例四条通过；三个变异下目标仍通过（假进程每次写同一份报告）→ survived=3，退出 1。关键是进程真的被启动、本轮报告真的被读回
    const w = world("rv22e-w");
    const rPass = await runVerify(baseOpts(w, { parentEnv: hostEnv, runPlaywright: realRun(fake, "pass") }));
    assert.equal(rPass.code, 1, rPass.lines.join("\n"));
    assert.match(lastLine(rPass), /verified=4 .* pass=4 .* survived=3 .* counted=no$/);
    assert.equal(sh(w.treeAbs, "status", "--porcelain").trim(), "");
    for (const [mode, pattern] of [["stale", /report-stale/], ["none", /report-empty/], ["crash", /runner-abnormal-exit:3/]]) {
      const w2 = world("rv22f-" + mode);
      const r = await runVerify(baseOpts(w2, { parentEnv: hostEnv, runPlaywright: realRun(fake, mode) }));
      assert.equal(r.code, 2, mode + "\n" + r.lines.join("\n"));
      assert.match(lastLine(r), pattern, mode);
      assert.equal(sh(w2.treeAbs, "rev-parse", "HEAD").trim(), w2.head);
    }
  });

  test("没有这个命令：Windows 上 cmd 报找不到（退出 1、没报告），其余平台 spawn 报 ENOENT：都是 runner 失败，不是成功", async () => {
    const w = world("rv22i");
    const real = makePlaywrightRunner();
    const run = async (call) => real({ ...call, env: { ...call.env, PATH: join(w.root, "no-such-dir") } });
    const r = await runVerify(baseOpts(w, { parentEnv: hostEnv, runPlaywright: run }));
    assert.equal(r.code, 2, r.lines.join("\n"));
    assert.match(lastLine(r), /runner-start-failed|report-(missing|empty)/);
  });

  test("--report-file 模式：树里（被忽略的）旧报告带着合格的 stats，本轮没写报告 → report-missing，旧报告被删而不是被读", async () => {
    const fake = fakeBin("rv22g");
    const w = world("rv22g-w");
    writeFileSync(join(w.treeAbs, "ignored.log"), JSON.stringify(withStats(allPass(), freshStats())));
    const r = await runVerify(baseOpts(w, { parentEnv: hostEnv, reportFile: "ignored.log", runPlaywright: realRun(fake, "none") }));
    assert.equal(r.code, 2, r.lines.join("\n"));
    assert.match(lastLine(r), /report-missing/);
    assert.ok(!existsSync(join(w.treeAbs, "ignored.log")), "旧报告开跑前被删掉");
  });
});

describe("RV-23 ① 环境变量白名单", () => {
  test("buildEnv：宿主目录变量一个都不继承；只带 PATH、SystemRoot 等白名单与缓存路径；缓存路径显式设置优先，没设时从 HOME/LOCALAPPDATA 推出", () => {
    const parent = {
      PATH: "/bin", Path: "/ignored", SystemRoot: "C:\\Windows", TEMP: "/t", TMP: "/t", LANG: "C", CI: "1", NODE_ENV: "test",
      HOME: "/home/x", USERPROFILE: "C:\\Users\\x", APPDATA: "C:\\Users\\x\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
      XDG_CONFIG_HOME: "/home/x/.config", NPM_TOKEN: "t0k3n", SSH_AUTH_SOCK: "/s", GITHUB_TOKEN: "g", NODE_OPTIONS: "--require /evil.js", VERCEL_TOKEN: "v",
    };
    for (const platform of ["linux", "win32", "darwin"]) {
      const env = buildEnv(parent, { port: 1, runId: "r", platform });
      for (const name of [...NAMES, "XDG_CONFIG_HOME", "NPM_TOKEN", "SSH_AUTH_SOCK", "GITHUB_TOKEN", "NODE_OPTIONS", "VERCEL_TOKEN"]) assert.equal(env[name], undefined, platform + " " + name);
      assert.equal(env.PATH, "/bin");
      assert.equal(env.CI, "1");
      assert.equal(env.PORT, "1");
    }
    assert.equal(buildEnv(parent, { port: 1, runId: "r", platform: "linux" }).COREPACK_HOME, "/home/x/.cache/node/corepack");
    assert.equal(buildEnv(parent, { port: 1, runId: "r", platform: "linux" }).PLAYWRIGHT_BROWSERS_PATH, "/home/x/.cache/ms-playwright");
    assert.equal(buildEnv(parent, { port: 1, runId: "r", platform: "win32" }).PLAYWRIGHT_BROWSERS_PATH, "C:\\Users\\x\\AppData\\Local\\ms-playwright");
    assert.equal(buildEnv(parent, { port: 1, runId: "r", platform: "darwin" }).PLAYWRIGHT_BROWSERS_PATH, "/home/x/Library/Caches/ms-playwright");
    const explicit = buildEnv({ ...parent, PLAYWRIGHT_BROWSERS_PATH: "/opt/pw", COREPACK_HOME: "/opt/cp" }, { port: 1, runId: "r", platform: "linux" });
    assert.equal(explicit.PLAYWRIGHT_BROWSERS_PATH, "/opt/pw");
    assert.equal(explicit.COREPACK_HOME, "/opt/cp");
    const bare = buildEnv({ PATH: "/bin" }, { port: 1, runId: "r", platform: "linux" });
    assert.equal(bare.COREPACK_HOME, undefined);
  });
});
