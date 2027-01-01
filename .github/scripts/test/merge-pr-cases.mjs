// merge-pr.sh（M6A 2.6 阶段 3）：统一合并入口。夹具见 helpers/m6a-merge-world.mjs：真实的 git（裸仓库 origin、任务工作树、主副本）、真实的 trusted-run.sh、merge-pr.sh、
// automerge.sh 等（原样放进 origin/main，由 trusted-run.sh 导出后运行）；假的是 merge-gate.mjs、release-preview.mjs、审查与认领桩，以及 PATH 里的假 gh（合并在裸仓库上真做）。
// MP-1 到 MP-38 对应计划里的用例表（编号写在用例名里）；MP-39 起是补充反例。找不到 bash、jq、timeout 或 tar 时整组 skip 并打印原因（skip 不算通过）。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTrustedCopy } from "../../../.ai/bin/trusted-export.mjs";
import { TRUSTED_COPY_PATHS } from "../merge-gate.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { removeFixtureDir } from "./helpers/fixture-root.mjs";
import { bashReason, cleanupWorlds, git, posix, record, world } from "./helpers/m6a-merge-world.mjs";

const skip = bashReason();
if (skip) console.log("# 跳过 merge-pr-cases：" + skip);
const extraDirs = [];
after(() => {
  cleanupWorlds();
  extraDirs.splice(0).forEach(removeFixtureDir);
});

const TEMPLATE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// 把真实模板的 .ai/bin 与 .github/scripts（不含 test/、node_modules）做成一个假仓库的 main 提交，再用 trusted-export 真导出；omit 里的路径不放进提交。
function exportRealCopy(name, { omit = [] } = {}) {
  const files = {};
  for (const folder of [".ai/bin", ".github/scripts"]) {
    for (const entry of readdirSync(join(TEMPLATE_ROOT, ...folder.split("/")), { recursive: true })) {
      const path = folder + "/" + String(entry).replaceAll("\\", "/");
      if (path.startsWith(".github/scripts/test/") || path.split("/").includes("node_modules") || omit.includes(path)) continue;
      if (statSync(join(TEMPLATE_ROOT, ...path.split("/"))).isFile()) files[path] = readFileSync(join(TEMPLATE_ROOT, ...path.split("/")), "utf8");
    }
  }
  const repo = createRepo(name);
  extraDirs.push(repo.dir);
  const mainSha = repo.commit(files, "real template scripts", "main");
  const runGit = (args) => execFileSync("git", ["-C", repo.dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] });
  return { repo, mainSha, copy: ensureTrustedCopy({ git: runGit, base: join(repo.dir, ".git", "review-trusted"), mainSha }) };
}

// 目录里所有 .mjs/.js 的相对导入（import … from、import()、new URL(…, import.meta.url)）里，指向目录之外或不存在的文件
function missingRelativeImports(root) {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']|new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url/g;
  const missing = [];
  for (const entry of readdirSync(root, { recursive: true })) {
    const path = String(entry).replaceAll("\\", "/");
    if (!/\.m?js$/.test(path)) continue;
    const file = join(root, ...path.split("/"));
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const match of code.matchAll(pattern)) {
      const target = resolve(dirname(file), match[1] ?? match[2]);
      if (!target.startsWith(resolve(root)) || !existsSync(target)) missing.push(path + " → " + (match[1] ?? match[2]));
    }
  }
  return missing;
}

const sha = (char) => char.repeat(40);
const puts = (w) => w.puts().map((line) => /pulls\/(\d+)\/merge/.exec(line)[1]);
const field = (line, key) => new RegExp("(?:-f|--field) " + key + "=(.+?)(?= (?:-f|--field|--jq) |$)").exec(line)?.[1];
const noAs = (w) => w.gateLog().every((argv) => !argv.includes("--as"));
const index = (list, prefix) => list.findIndex((line) => line.startsWith(prefix));
const SHOP_TITLE = "[未通过] shop";

describe("merge-pr.sh：门禁路径正要合并时交给可信入口；入口里不合改护栏的 PR", { skip }, () => {
  // 假的可信入口和 sudo（放进夹具自己的 bin，PATH 里它在最前面；不另改 PATH：Windows 上环境变量名不分大小写，另写一个 PATH 会和 Path 打架）。
  // sudo 把调用记进 $MP_STATE/sudo.log；has 按 FAKE_TRUST_HAS 退出，merge 打印一行结果 JSON
  function withEntry(w) {
    const stateDir = w.env().MP_STATE;
    const entry = join(stateDir, "cezar-trust");
    writeFileSync(entry, "#!/usr/bin/env bash\n");
    const bin = join(dirname(stateDir), "bin");
    writeFileSync(join(bin, "sudo"), '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$MP_STATE/sudo.log"\ncase "$5" in\n  has) exit "${FAKE_TRUST_HAS:-0}" ;;\n  merge) printf \'{"result":"merged","pr":%s,"reason":"via-entry"}\\n\' "$7"; exit 0 ;;\nesac\nexit 2\n');
    execFileSync("chmod", ["+x", join(bin, "sudo")]);
    return entry;
  }
  const sudoLog = (w) => { const file = join(w.env().MP_STATE, "sudo.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []; };

  test("MP-T1 门禁允许（foundation-repair，守卫为红的修订也要机器账号越过）：正要合并时整个交给入口（sudo -n -u cezar-trust <入口> merge o/r <PR>），透传它的结果，自己不发合并请求", () => {
    const w = world("mp-t1");
    w.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const entry = withEntry(w);
    const got = w.run([12], { cwd: "home", env: { CEZAR_TRUST_ENTRY: posix(entry) } });
    assert.equal(got.code, 0, JSON.stringify(got.json) + " " + got.err);
    assert.deepEqual([got.json.result, got.json.reason], ["merged", "via-entry"]);
    assert.deepEqual(sudoLog(w), ["-n -u cezar-trust " + posix(entry) + " has o/r", "-n -u cezar-trust " + posix(entry) + " merge o/r 12"]);
    assert.deepEqual(w.puts(), [], "没有用自己的登录发合并请求");
  });

  test("MP-T2 入口没存令牌（退出 3）：照旧自己合；入口坏了（退出 1）：停下说清楚，不合；等待中（审查、检查）的不转", () => {
    const none = world("mp-t2a");
    none.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    none.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const entry = withEntry(none);
    const merged = none.run([12], { cwd: "home", env: { CEZAR_TRUST_ENTRY: posix(entry), FAKE_TRUST_HAS: "3" } });
    assert.equal(merged.code, 0, merged.err);
    assert.deepEqual(puts(none), ["12"]);
    assert.ok(sudoLog(none).some((line) => line.endsWith(" has o/r")), "问过入口");
    const broken = world("mp-t2b");
    broken.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    broken.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const got = broken.run([12], { cwd: "home", env: { CEZAR_TRUST_ENTRY: posix(withEntry(broken)), FAKE_TRUST_HAS: "1" } });
    assert.deepEqual([got.code, got.json.reason], [1, "trust-entry"]);
    assert.deepEqual(broken.puts(), []);
    const waiting = world("mp-t2c");
    waiting.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    waiting.gate("default", { decision: "wait", reason: "checks-pending", classId: "foundation-repair" }, { pr: 12 });
    waiting.run([12], { cwd: "home", env: { CEZAR_TRUST_ENTRY: posix(withEntry(waiting)) } });
    assert.deepEqual(sudoLog(waiting), [], "还在等的不转");
  });

  test("MP-T3 在入口里（CEZAR_TRUST_INSIDE）：不再转回入口；PR 改了护栏文件（.ai/…）退出 6 交给你，不发合并请求；只改批准记录那一个文件的照常合", () => {
    const guard = world("mp-t3a");
    guard.edit("fix/foundation-2", { ".ai/bin/evil.sh": "echo evil\n" }, "touch a guardrail");
    guard.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    guard.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const refused = guard.run([12], { cwd: "home", env: { CEZAR_TRUST_ENTRY: posix(withEntry(guard)), CEZAR_TRUST_INSIDE: "1" } });
    assert.deepEqual([refused.code, refused.json.result, refused.json.reason], [6, "maintainer", "guardrail-change"], refused.err);
    assert.deepEqual(guard.puts(), []);
    assert.deepEqual(sudoLog(guard), [], "入口里不再转回入口");
    const fine = world("mp-t3b");
    fine.edit("fix/foundation-2", { "src/lib/shared.ts": "export const x = 1;\n" }, "foundation repair");
    fine.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    fine.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const ok = fine.run([12], { cwd: "home", env: { CEZAR_TRUST_INSIDE: "1" } });
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(puts(fine), ["12"]);
  });
});

describe("merge-pr.sh：普通路径、门禁路径、等待与人工", { skip }, () => {
  test("MP-1 module/shop → integration，门禁 ordinary-path，在任务工作树里：调用可信副本里的 automerge.sh（工作树里改坏的那份没被运行），透传 0、3、5", () => {
    const w = world("mp-1");
    w.addPr(7, { head: "module/shop", title: SHOP_TITLE });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "module" }, { pr: 7 });
    writeFileSync(join(w.task, ".ai", "bin", "automerge.sh"), "#!/usr/bin/env bash\necho TAMPERED-AUTOMERGE >&2\nexit 0\n");
    // 3：已审提交与 PR 头不一致
    const gitDir = git(w.task, "rev-parse", "--git-dir");
    writeFileSync(join(w.task, gitDir, "cezar-ci-head"), sha("f") + "\n");
    const changed = w.run([7]);
    assert.equal(changed.code, 3, changed.err);
    assert.deepEqual([changed.json.result, changed.json.reason], ["sync", "head-changed"]);
    assert.deepEqual(w.puts(), []);
    assert.doesNotMatch(changed.err, /TAMPERED/);
    // 5：审查还没好
    w.taskOn("module/shop", 7);
    writeFileSync(join(w.task, ".ai", "bin", "automerge.sh"), "#!/usr/bin/env bash\necho TAMPERED-AUTOMERGE >&2\nexit 0\n");
    w.write("review-rc", "3");
    const waiting = w.run([7]);
    assert.equal(waiting.code, 5, waiting.err);
    assert.deepEqual([waiting.json.result, waiting.json.reason], ["waiting", "review-pending"]);
    assert.deepEqual(w.puts(), []);
    // 0：合并；锁在 integration 上，取在 automerge 之前、解在之后；automerge 在发合并请求之前核对过锁
    w.write("review-rc", "0");
    const merged = w.run([7]);
    assert.equal(merged.code, 0, merged.err);
    assert.deepEqual([merged.json.result, merged.json.reason, merged.json.classId], ["merged", "ok", "module"]);
    assert.equal(puts(w).length, 1);
    assert.equal(field(w.puts()[0], "merge_method"), "squash");
    assert.equal(field(w.puts()[0], "sha"), w.pr(7).headRefOid);
    const claim = w.log("claim.log");
    assert.match(claim[claim.length - 3], /^lock-merge --base integration --pr 7 --holder tester-1 --head [0-9a-f]{40}$/);
    assert.ok(claim.some((line) => line.startsWith("check-lock --base integration --token ")));
    assert.ok(claim.at(-1).startsWith("unlock-merge --base integration"));
    assert.equal(w.pr(7).state, "MERGED");
    assert.ok(noAs(w));
  });

  test("MP-2 fix/foundation-2 → integration，门禁 allow（foundation-repair）：不调用 automerge.sh；一次 PUT，带 sha=<头>、merge_method 取判定值；退出 0", () => {
    const w = world("mp-2");
    w.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(puts(w), ["12"]);
    assert.equal(field(w.puts()[0], "sha"), w.pr(12).headRefOid);
    assert.equal(field(w.puts()[0], "merge_method"), "merge");
    assert.match(field(w.puts()[0], "commit_title"), /^fix\(foundation\): 返修 foundation-2 \(#12\)$/, "失败标题改成交付标题再带进合并提交");
    assert.equal(w.log("review.log").length, 0);
    assert.equal(w.pr(12).isDraft, false);
    // 合并后核对第一父
    assert.ok(w.gateLog().some((argv) => argv.includes("--post-merge") && argv.includes("--expect-target")));
    assert.ok(noAs(w));
  });

  test("MP-3 fix/shop-3 只改 e2e/acceptance/**，门禁 allow（locked-test-erratum）：走门禁路径，不调用 automerge.sh（没有审查桩调用）", () => {
    const w = world("mp-3");
    w.addPr(13, { head: "fix/shop-3", title: "[未通过] shop" });
    w.gate("default", { decision: "allow", classId: "locked-test-erratum", mergeMethod: "squash" }, { pr: 13 });
    const result = w.run([13], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(puts(w), ["13"]);
    assert.equal(w.log("review.log").length, 0);
    assert.equal(result.json.classId, "locked-test-erratum");
  });

  test("MP-4 门禁 deny maintainer-required、handoff maintainer（改了 docs/tier.md）：不合并；退出 6，result maintainer，next 含 --as-maintainer；没有取锁、转就绪", () => {
    const w = world("mp-4");
    w.addPr(14, { head: "fix/docs-1", base: "main", title: "chore: tier" });
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "maintainer-config", handoff: "maintainer" }, { pr: 14 });
    const result = w.run([14], { cwd: "home" });
    assert.equal(result.code, 6, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["maintainer", "maintainer-required"]);
    assert.match(result.json.next, /--as-maintainer --sha [0-9a-f]{40}/);
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
    assert.ok(!w.calls().some((line) => line.startsWith("pr ready")));
    assert.ok(noAs(w));
  });

  test("MP-5 门禁 wait review-pending：退出 5，后台启动审查（review-run.mjs review <PR> --detached --wait-minutes 0），next 说审查在后台；作者家族不明（退出 20）时 next 给出补 --author 的命令", () => {
    const w = world("mp-5");
    w.addPr(15, { head: "fix/foundation-2" });
    w.gate("default", { decision: "wait", reason: "review-pending", classId: "foundation-repair" }, { pr: 15 });
    const result = w.run([15], { cwd: "home" });
    assert.equal(result.code, 5, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["waiting", "review-pending"]);
    assert.match(result.json.next, /审查已在后台启动/);
    assert.deepEqual(w.log("review-run.log"), ["review 15 --detached --wait-minutes 0"]);
    assert.deepEqual(w.puts(), []);
    w.write("review-run-rc", "20");
    const unknown = w.run([15], { cwd: "home" });
    assert.equal(unknown.code, 5);
    assert.match(unknown.json.next, /--author <作者家族>/);
    // 别的等待（证据还没齐）：不启动审查
    w.write("review-run.log", "");
    w.gate("default", { decision: "wait", reason: "evidence-pending", classId: "foundation-repair" }, { pr: 15 });
    const evidence = w.run([15], { cwd: "home" });
    assert.equal(evidence.code, 5);
    assert.equal(evidence.json.reason, "evidence-pending");
    assert.deepEqual(w.log("review-run.log"), []);
  });

  test("MP-6 门禁 allow，但合并前 ls-remote 显示目标已不是判定的那个，三次都变：退出 5 moving-target，没有 PUT，每次都撤回就绪并解锁", () => {
    const w = world("mp-6");
    w.addPr(16, { head: "fix/foundation-2", draft: true });
    w.gate("default", { decision: "allow", classId: "foundation-repair", target: sha("e") }, { pr: 16 });
    const result = w.run([16], { cwd: "home" });
    assert.equal(result.code, 5, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["waiting", "moving-target"]);
    assert.deepEqual(w.puts(), []);
    assert.equal(w.calls().filter((line) => line === "pr ready 16 --undo").length, 3);
    assert.equal(w.log("claim.log").filter((line) => line.startsWith("lock-merge")).length, 3);
    assert.equal(w.log("claim.log").filter((line) => line.startsWith("unlock-merge")).length, 3);
    assert.equal(w.pr(16).isDraft, true);
  });

  test("MP-7 origin/main 的假门禁返回 deny，工作树里改坏的那个返回 allow、工作树的 merge-pr.sh 被改成“直接合并”：图里的 merge 命令（逐字取自 module-delivery.yaml）运行时不合并，运行的是 origin/main 导出的副本；引导脚本每次用独立临时文件、用后删除，不读也不改旧的固定路径", () => {
    const w = world("mp-7");
    w.addPr(17, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "unclassified" }, { pr: 17 });
    w.tamper();
    // 旧图把引导脚本写在固定路径 <公共目录>/m6a-trusted-run.sh 上，重跑复用这个文件名：预先放一份过期的，新命令既不运行它也不碰它
    const stale = join(w.task, ".git", "m6a-trusted-run.sh");
    const staleText = "#!/usr/bin/env bash\necho STALE-BOOT\nexit 0\n";
    writeFileSync(stale, staleText);
    const result = w.runGraph(17);
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "unclassified");
    assert.deepEqual(w.puts(), []);
    assert.doesNotMatch(result.err + result.out, /TAMPERED|STALE-BOOT/);
    assert.equal(readFileSync(stale, "utf8"), staleText);
    const main = w.tip("main");
    assert.ok(w.ranFrom().length > 0 && w.ranFrom().every((line) => line.endsWith("/review-trusted/" + main + "/.github/scripts/merge-gate.mjs")), w.ranFrom().join("\n"));
    assert.deepEqual(readdirSync(join(w.task, ".git")).filter((name) => name !== "m6a-trusted-run.sh" && (name.startsWith("m6a-trusted-") || name.startsWith("trusted-"))), [], "引导用的临时文件与目录用后都删了（预先放的那份旧文件不算）");
    // 两张图的命令逐字相同，都用 mktemp
    const final = readFileSync(fileURLToPath(new URL("../../../.ai/cezar/workflows/final-report.yaml", import.meta.url)), "utf8");
    assert.match(final, /mktemp .*m6a-trusted-run-XXXXXX/);
    // 对照：直接运行工作树里那份被改坏的脚本，就是合并（所以图必须走 trusted-run，不运行任务分支里的脚本）
    const direct = w.run([17], { cwd: "task" });
    assert.match(direct.err, /TAMPERED-MERGE-PR/);
  });

  test("MP-8 发布 PR（main ← integration）allow、mergeMethod null：merge_method=merge；本地模式 merge-log.md 多一行；合并后 integration 分支不见了：退出 0，integration missing，通知含重建命令", () => {
    const w = world("mp-8");
    w.addPr(30, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    w.setState({ deleteHeadOnMerge: true });
    w.gate("default", { decision: "allow", classId: "release", mergeMethod: null, checks: { debtG2: "pass" }, links: { pr: "https://github.com/o/r/pull/30" } }, { pr: 30 });
    const head = w.pr(30).headRefOid;
    const result = w.run([30], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(field(w.puts()[0], "merge_method"), "merge");
    assert.equal(result.json.integration, "missing");
    assert.match(result.json.next, new RegExp("git push origin " + head + ":refs/heads/integration"));
    const lines = w.mergeLog("home");
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^https:\/\/github\.com\/o\/r\/pull\/30 · release · 头 [0-9a-f]{12} · 合并 [0-9a-f]{12} · 证据：/);
    assert.match(lines[1], /integration 分支不见了.*git push origin [0-9a-f]{40}:refs\/heads\/integration/);
    assert.equal(w.has("integration"), false);
  });

  test("MP-9 发布合并后查询 integration 失败：退出 0，integration unknown，通知一次", () => {
    const w = world("mp-9", { shimGit: true });
    w.addPr(31, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    w.gate("default", { decision: "allow", classId: "release", checks: { debtG2: "pass" } }, { pr: 31 });
    w.write("ls-integration-fails", "1");
    const result = w.run([31], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.json.integration, "unknown");
    assert.equal(w.mergeLog("home").filter((line) => line.includes("读不出 integration")).length, 1);
    assert.equal(w.has("integration"), true);
  });

  test("MP-10 草稿的门禁类 PR allow：pr ready 在 PUT 之前；PUT 失败且读回未合并：pr ready --undo，退出 1 merge-refused", () => {
    const w = world("mp-10");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.setState({ put: "fail" });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "merge-refused");
    const calls = w.calls();
    assert.ok(index(calls, "pr ready 12") < index(calls, "api --method PUT"), calls.join("\n"));
    assert.ok(calls.includes("pr ready 12 --undo"));
    assert.equal(w.pr(12).isDraft, true);
    assert.equal(w.pr(12).state, "OPEN");
  });

  test("MP-11 pr ready 之后头变了：pr ready --undo，退出 3，没有 PUT", () => {
    const w = world("mp-11");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.setState({ onReady: { 12: w.tip("fix/shop-3") } });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 3, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["sync", "head-changed"]);
    assert.deepEqual(w.puts(), []);
    assert.ok(w.calls().includes("pr ready 12 --undo"));
  });

  test("MP-12 PUT 超时、读回已合并：退出 0；再跑同一条命令走“已合并”：不再 PUT，不再重复通知", () => {
    const w = world("mp-12", { tier: "minimal" });
    w.addPr(40, { head: "fix/docs-1", base: "main", draft: false, title: "docs: waivers" });
    w.gate("default", { decision: "allow", classId: "main-maintenance", mergeMethod: "squash" }, { pr: 40 });
    w.setState({ put: "timeout" });
    const first = w.run([40], { cwd: "home" });
    assert.equal(first.code, 0, first.err);
    assert.equal(first.json.result, "merged");
    assert.equal(puts(w).length, 1);
    assert.equal(w.mergeLog("home").length, 1);
    const again = w.run([40], { cwd: "home" });
    assert.equal(again.code, 0, again.err);
    assert.deepEqual([again.json.result, again.json.reason], ["merged", "already-merged"]);
    assert.equal(puts(w).length, 1, "不再发合并请求");
    assert.equal(w.mergeLog("home").length, 1, "不再重复通知");
  });

  test("MP-13 另一个持有者刚拿了锁：退出 5 lock-busy；看板读写故障：退出 5 board-unavailable（不算失败）", () => {
    const w = world("mp-13");
    w.addPr(12, { head: "fix/foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.write("lock-rc", "3");
    const busy = w.run([12], { cwd: "home" });
    assert.equal(busy.code, 5);
    assert.deepEqual([busy.json.result, busy.json.reason], ["waiting", "lock-busy"]);
    w.write("lock-rc", "1");
    const down = w.run([12], { cwd: "home" });
    assert.equal(down.code, 5);
    assert.equal(down.json.reason, "board-unavailable");
    assert.deepEqual(w.puts(), []);
    // 普通路径同样
    w.addPr(7, { head: "module/shop", title: SHOP_TITLE });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "module" }, { pr: 7 });
    const ordinary = w.run([7]);
    assert.equal(ordinary.code, 5);
    assert.equal(ordinary.json.reason, "board-unavailable");
    assert.deepEqual(w.puts(), []);
  });

  test("MP-14 取锁后锁被别人接管（check-lock 不符）：没有 PUT，撤回就绪，退出 5 lock-lost", () => {
    const w = world("mp-14");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.write("check-rc", "3");
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 5, result.err);
    assert.equal(result.json.reason, "lock-lost");
    assert.deepEqual(w.puts(), []);
    assert.ok(w.calls().includes("pr ready 12 --undo"));
    assert.equal(w.pr(12).isDraft, true);
  });

  test("MP-15 标题 [未通过] foundation 的门禁类 PR，改标题失败：退出 1 failure-title，没有 PUT；没有成功标题的分支（d1/…）带失败标题也拒绝", () => {
    const w = world("mp-15");
    w.addPr(12, { head: "fix/foundation-2", title: "[未通过] foundation" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.setState({ failures: { edit: true } });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "failure-title");
    assert.deepEqual(w.puts(), []);
    // 没有成功标题可算的分支（d1/…）：标题仍是失败标题就拒绝，不去乱改
    w.setState({ failures: { edit: false } });
    w.addPr(18, { head: "d1/2026-12-01-1", base: "main", title: "[待验收] d1" });
    w.gate("default", { decision: "allow", classId: "d1-intake" }, { pr: 18 });
    const noTitle = w.run([18], { cwd: "home" });
    assert.equal(noTitle.code, 1);
    assert.equal(noTitle.json.reason, "failure-title");
    assert.deepEqual(w.puts(), []);
    assert.ok(!w.calls().some((line) => line.startsWith("pr edit 18")));
  });
});

describe("merge-pr.sh：批准记录流程", { skip }, () => {
  // 标准档：PR 20 是 fix/foundation-2 → integration。第 1 次判定缺批准记录（审查已通过），记录合进 main 之后第 2 次判定放行。
  function recordWorld(name) {
    const w = world(name);
    w.addPr(20, { head: "fix/foundation-2", draft: true, title: "[未通过] foundation" });
    w.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "pass" } }, { pr: 20, k: 1 });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "squash" }, { pr: 20, k: 2 });
    // 记录 PR（编号 100、101）自己的判定：类别 approval-record，目标 main
    for (const number of [100, 101]) w.gate("default", { decision: "allow", classId: "approval-record", mergeMethod: "merge" }, { pr: number });
    const rec = record(20, { target: w.tip("integration"), head: w.pr(20).headRefOid });
    w.previewDefault({ rc: 0, record: rec });
    return { w, rec };
  }

  test("MP-16 标准档缺批准记录：建 approval/pr-<n> 与记录 PR，对它递归合并之后再合原 PR；两次 PUT 顺序正确；原 PR 在记录合并之前没有持锁；记录 PR 不要求审查", () => {
    const { w, rec } = recordWorld("mp-16");
    const result = w.run([20], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(puts(w), ["100", "20"]);
    assert.equal(w.pr(100).headRefName, "approval/pr-20");
    assert.equal(w.pr(100).baseRefName, "main");
    assert.deepEqual(w.approvals().map((item) => [item.pr, item.headSha]), [[20, rec.headSha]]);
    const locks = w.log("claim.log").filter((line) => line.startsWith("lock-merge")).map((line) => /--pr (\d+)/.exec(line)[1]);
    assert.deepEqual(locks, ["100", "20"], "原 PR 的锁在记录 PR 合并之后才取");
    assert.equal(w.log("review.log").length, 0, "记录 PR 没有审查产物也照样合并");
    assert.deepEqual(w.log("rp.log"), ['["--pr","20","--print-approval","--review"]']);
    assert.equal(result.json.result, "merged");
    assert.equal(result.json.mergeSha, w.tip("integration"));
  });

  test("MP-17 接 MP-16 中途中断（记录 PR 已开，里面的记录与新签发的记录 sameApprovalBinding 为真），重跑：复用已开的记录 PR，不重复建分支、不重复开 PR", () => {
    const { w, rec } = recordWorld("mp-17");
    w.recordBranch(20, rec);
    w.addPr(100, { head: "approval/pr-20", base: "main", draft: false, title: "chore(release): 批准记录 PR #20" });
    const result = w.run([20], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.ok(!w.calls().some((line) => line.startsWith("pr create")), "没有再开 PR");
    assert.ok(!w.calls().some((line) => line.startsWith("pr close")));
    assert.deepEqual(puts(w), ["100", "20"]);
    assert.equal(w.approvals().length, 1);
  });

  test("MP-18、MP-36 已开的记录 PR 里的记录绑定变了（目标变了；或原 PR 头从 H 更新到 H2、目标不变）：关旧记录 PR，带旧值删分支，重新签发；不复用", () => {
    for (const [label, change] of [["目标变了", (rec) => ({ ...rec, targetSha: sha("9") })], ["头变了", (rec) => ({ ...rec, headSha: sha("8"), review: { ...rec.review, headSha: sha("8") } })]]) {
      const { w, rec } = recordWorld("mp-18-" + (label === "目标变了" ? "t" : "h"));
      const oldHead = w.recordBranch(20, change(rec));
      w.addPr(100, { head: "approval/pr-20", base: "main", draft: false, title: "chore(release): 批准记录 PR #20" });
      const result = w.run([20], { cwd: "home" });
      assert.equal(result.code, 0, label + "：" + result.err);
      assert.ok(w.calls().includes("pr close 100"), label);
      assert.equal(w.pr(100).state, "CLOSED", label);
      assert.ok(w.calls().some((line) => line.startsWith("pr create")), label);
      assert.deepEqual(puts(w), ["101", "20"], label + "：合并的是新签发的记录 PR");
      assert.deepEqual(w.approvals().map((item) => item.headSha), [rec.headSha], label + "：main 上只有按当前绑定签发的那一条");
      assert.ok(oldHead.length === 40);
    }
  });

  test("MP-19 缺批准记录但 checks.review 不是 pass：退出 5 review-pending，不建分支、不签发", () => {
    const w = world("mp-19");
    w.addPr(20, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "fail" } }, { pr: 20 });
    const result = w.run([20], { cwd: "home" });
    assert.equal(result.code, 5, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["waiting", "review-pending"]);
    assert.equal(w.has("approval/pr-20"), false);
    assert.deepEqual(w.log("rp.log"), []);
    assert.deepEqual(w.puts(), []);
  });

  test("MP-37 门禁 deny approval-record-conflict；另一例 --print-approval 退出 4：都退出 1 approval-record-conflict，next 含“另开一个新 PR”，不建分支、不开 PR、不重试", () => {
    const w = world("mp-37");
    w.addPr(20, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "approval-record-conflict", classId: "foundation-repair" }, { pr: 20 });
    const gate = w.run([20], { cwd: "home" });
    assert.equal(gate.code, 1, gate.err);
    assert.equal(gate.json.reason, "approval-record-conflict");
    assert.match(gate.json.next, /另开一个新 PR/);
    w.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "pass" } }, { pr: 20 });
    w.previewDefault({ rc: 4 });
    const issue = w.run([20], { cwd: "home" });
    assert.equal(issue.code, 1, issue.err);
    assert.equal(issue.json.reason, "approval-record-conflict");
    assert.match(issue.json.next, /另开一个新 PR/);
    assert.equal(w.has("approval/pr-20"), false);
    assert.ok(!w.calls().some((line) => line.startsWith("pr create")));
    assert.equal(w.log("rp.log").length, 1, "不重试");
  });

  test("MP-40 记录流程转了两轮判定仍报缺记录：退出 1 approval-flow（不循环签发）；--print-approval 出别的错：退出 1 approval-flow", () => {
    const { w } = recordWorld("mp-40");
    // 记录 PR 合并之后第二次判定（recordWorld 里是 allow）仍报缺记录：流程不再循环签发
    for (const k of [2, null]) w.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "pass" } }, { pr: 20, k });
    const result = w.run([20], { cwd: "home" });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "approval-flow");
    assert.equal(puts(w).includes("20"), false);
    const broken = world("mp-40b");
    broken.addPr(20, { head: "fix/foundation-2" });
    broken.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "pass" } }, { pr: 20 });
    broken.previewDefault({ rc: 1 });
    const failed = broken.run([20], { cwd: "home" });
    assert.equal(failed.code, 1);
    assert.equal(failed.json.reason, "approval-flow");
    assert.equal(broken.has("approval/pr-20"), false);
  });
});

describe("merge-pr.sh：极简档", { skip }, () => {
  test("MP-20 极简档板块 PR 目标 main，PR 分支不含 main 最新头：退出 3 behind，没有 PUT；含最新头时 merge_method=squash", () => {
    const w = world("mp-20", { tier: "minimal" });
    w.addPr(50, { head: "module/shop", base: "main", draft: true, title: SHOP_TITLE });
    w.advance("main");
    w.gate("default", { decision: "allow", classId: "module", mergeMethod: "squash" }, { pr: 50 });
    const behind = w.run([50]);
    assert.equal(behind.code, 3, behind.err);
    assert.deepEqual([behind.json.result, behind.json.reason], ["sync", "behind"]);
    assert.deepEqual(w.puts(), []);
    assert.ok(!w.calls().some((line) => line.startsWith("pr ready")), "转就绪之前就停下");
    const ok = world("mp-20b", { tier: "minimal" });
    ok.addPr(50, { head: "module/shop", base: "main", draft: true, title: SHOP_TITLE });
    ok.gate("default", { decision: "allow", classId: "module", mergeMethod: "squash" }, { pr: 50 });
    const merged = ok.run([50]);
    assert.equal(merged.code, 0, merged.err);
    assert.equal(field(ok.puts()[0], "merge_method"), "squash");
    assert.deepEqual(ok.log("review.log").map((line) => line.split(" ")[0]), ["verify"], "极简档的板块 PR 在门禁路径里核对独立审查（门禁不查）");
    assert.equal(ok.mergeLog().length, 1, "合进 main 的通知一条（merged-main）");
  });

  test("MP-41 极简档板块 PR 的审查：没有记录（3）→ 后台启动审查、退出 5；审查无效（1）→ 退出 1 review-invalid；两种都没有取锁、没有 PUT", () => {
    const w = world("mp-41", { tier: "minimal" });
    w.addPr(50, { head: "module/shop", base: "main", title: SHOP_TITLE });
    w.gate("default", { decision: "allow", classId: "module", mergeMethod: "squash" }, { pr: 50 });
    w.write("review-rc", "3");
    const missing = w.run([50]);
    assert.equal(missing.code, 5, missing.err);
    assert.equal(missing.json.reason, "review-pending");
    assert.deepEqual(w.log("review-run.log"), ["review 50 --detached --wait-minutes 0"]);
    w.write("review-rc", "1");
    const invalid = w.run([50]);
    assert.equal(invalid.code, 1);
    assert.equal(invalid.json.reason, "review-invalid");
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("MP-27 极简档，门禁 deny behind：退出 3，reason behind；没有 PUT", () => {
    const w = world("mp-27", { tier: "minimal" });
    w.addPr(50, { head: "module/shop", base: "main" });
    w.gate("default", { decision: "deny", reason: "behind", classId: "module" }, { pr: 50 });
    const result = w.run([50]);
    assert.equal(result.code, 3, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["sync", "behind"]);
    assert.deepEqual(w.puts(), []);
  });

  test("MP-28 极简档总报告 report/2026-12-14 → main，门禁 allow（squash）：走门禁路径，标题改为 docs(report): 2026-12-14 总报告，merge_method=squash；只发 report-merged 一条", () => {
    const w = world("mp-28", { tier: "minimal" });
    w.addPr(61, { head: "report/2026-12-14", base: "main", draft: true, title: "[待验收] report" });
    w.gate("default", { decision: "allow", classId: "report", mergeMethod: "squash", links: { pr: "https://github.com/o/r/pull/61" } }, { pr: 61 });
    const result = w.run([61], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.pr(61).title, "docs(report): 2026-12-14 总报告");
    assert.equal(field(w.puts()[0], "merge_method"), "squash");
    assert.ok(!w.calls().some((line) => line.startsWith("pr edit 61") && line.includes("--body-file")), "报告不换正文");
    const lines = w.mergeLog("home");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^总报告已合入 main：https:\/\/github\.com\/o\/r\/pull\/61 · 合并 [0-9a-f]{12}。请看 docs\/run-report\.md/);
  });

  test("MP-28b 初次地基 stage-0 → main，门禁 allow（merge）：标题改为 feat(foundation): 交付地基，正文不换（是指向 docs/stage0-report.md 的交接说明），merge_method=merge", () => {
    const w = world("mp-28b", { tier: "high" });
    w.addPr(62, { head: "stage-0", base: "main", draft: true, title: "[待验收] foundation" });
    w.gate("default", { decision: "allow", classId: "bootstrap", mergeMethod: "merge", links: { pr: "https://github.com/o/r/pull/62" } }, { pr: 62 });
    const result = w.run([62], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.pr(62).title, "feat(foundation): 交付地基");
    assert.equal(field(w.puts()[0], "merge_method"), "merge");
    assert.ok(!w.calls().some((line) => line.startsWith("pr edit 62") && line.includes("--body-file")), "地基不换正文");
  });

  test("MP-31 同一个 main-maintenance PR 在标准档、极简档：各一次 PUT，merge_method 与判定一致（merge、squash），退出 0，各发一次 merged-main 通知", () => {
    for (const [tier, method] of [["standard", "merge"], ["minimal", "squash"]]) {
      const w = world("mp-31-" + tier, { tier });
      w.addPr(71, { head: "fix/docs-1", base: "main", draft: false, title: "docs: waivers" });
      w.gate("default", { decision: "allow", classId: "main-maintenance", mergeMethod: method }, { pr: 71 });
      const result = w.run([71], { cwd: "home" });
      assert.equal(result.code, 0, tier + "：" + result.err);
      assert.equal(puts(w).length, 1);
      assert.equal(field(w.puts()[0], "merge_method"), method);
      const lines = w.mergeLog("home");
      assert.equal(lines.length, 1, tier);
      assert.match(lines[0], / · main-maintenance · 头 [0-9a-f]{12} · 合并 [0-9a-f]{12} · 证据：/);
    }
  });

  function minimalFoundation(name, statuses) {
    const w = world(name, { tier: "minimal" });
    w.addPr(12, { head: "fix/foundation-4", base: "main", draft: true, title: "[未通过] foundation" });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "squash", followUp: "approval-record" }, { pr: 12 });
    w.gate("default", { decision: "allow", classId: "approval-record", mergeMethod: "squash" }, { pr: 100 });
    w.preview(1, { rc: 0, record: record(12, { target: w.tip("main"), head: w.pr(12).headRefOid }) });
    w.preview(2, { rc: 5 });
    w.setState({ statuses: { "*": statuses } });
    return w;
  }

  test("MP-35 极简档地基修订 fix/foundation-4（followUp approval-record）：先合修订，再对合并提交追加批准记录并合入；等到 S 上 integration-schema 为 success 才退出 0；再跑一次不循环签发", () => {
    const w = minimalFoundation("mp-35", [{ id: 1, context: "integration-schema", state: "failure" }, { id: 2, context: "integration-schema", state: "success", afterMerges: 2 }]);
    const first = w.run([12], { cwd: "home" });
    assert.equal(first.code, 0, first.err);
    assert.deepEqual(puts(w), ["12", "100"]);
    assert.match(w.log("rp.log")[0], new RegExp('"--merged","' + first.json.mergeSha + '"'));
    assert.deepEqual(w.approvals().map((item) => item.pr), [12]);
    const stateFile = join(w.homeRepo(), ".git", "merge-pr", "12.json");
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.deepEqual([saved.followUp, saved.recordPhase, saved.phase], ["approval-record", "done", "merged"]);
    // 状态文件里的 recordPhase 退回 pending，模拟"记录已合并但没来得及写 done"：重跑走已合并，--merged 退出 5，不再签发
    saved.recordPhase = "pending";
    writeFileSync(stateFile, JSON.stringify(saved));
    const again = w.run([12], { cwd: "home" });
    assert.equal(again.code, 0, again.err);
    assert.deepEqual([again.json.result, again.json.reason], ["merged", "already-merged"]);
    assert.deepEqual(puts(w), ["12", "100"], "不再 PUT");
    assert.equal(w.calls().filter((line) => line.startsWith("pr create")).length, 1, "不再开 PR");
    assert.equal(w.log("rp.log").length, 2);
    assert.equal(w.approvals().length, 1, "恰一条记录");
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).recordPhase, "done");
  });

  test("MP-38 极简档接 MP-35：记录 PR 已合并，但 S 上 integration-schema 一直不是 success：退出 5 approval-record-pending，recordPhase 仍是 pending；等到 success 后重跑退出 0", () => {
    const w = minimalFoundation("mp-38", [{ id: 1, context: "integration-schema", state: "failure" }]);
    const waiting = w.run([12], { cwd: "home" });
    assert.equal(waiting.code, 5, waiting.err);
    assert.deepEqual([waiting.json.result, waiting.json.reason], ["waiting", "approval-record-pending"]);
    const stateFile = join(w.homeRepo(), ".git", "merge-pr", "12.json");
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).recordPhase, "pending");
    w.setState({ statuses: { "*": [{ id: 1, context: "integration-schema", state: "failure" }, { id: 3, context: "integration-schema", state: "success" }] } });
    const done = w.run([12], { cwd: "home" });
    assert.equal(done.code, 0, done.err);
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).recordPhase, "done");
    assert.deepEqual(puts(w), ["12", "100"]);
  });
});

describe("merge-pr.sh：维护者路径与高保障档", { skip }, () => {
  test("MP-21 --as-maintainer：非交互终端退出 2；在（假）终端里 --sha 不等于头：1 head-changed；默认判定交给你、--as maintainer 判 allow、--sha 正确：一次 PUT（sha=<头>，merge_method 取 --as maintainer 的输出），退出 0", () => {
    const w = world("mp-21");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    const head = w.pr(12).headRefOid;
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    const noTerminal = w.run([12, "--as-maintainer", "--sha", head], { cwd: "home" });
    assert.equal(noTerminal.code, 2);
    assert.deepEqual(w.puts(), []);
    w.gate("maintainer", { decision: "deny", reason: "head-changed", classId: "foundation-repair" }, { pr: 12 });
    const wrong = w.run([12, "--as-maintainer", "--sha", sha("c")], { cwd: "home", tty: true });
    assert.equal(wrong.code, 1, wrong.err);
    assert.equal(wrong.json.reason, "head-changed");
    assert.deepEqual(w.puts(), []);
    w.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const merged = w.run([12, "--as-maintainer", "--sha", head], { cwd: "home", tty: true });
    assert.equal(merged.code, 0, merged.err);
    assert.deepEqual(puts(w), ["12"]);
    assert.equal(field(w.puts()[0], "sha"), head);
    assert.equal(field(w.puts()[0], "merge_method"), "merge");
    assert.equal(JSON.parse(readFileSync(join(w.homeRepo(), ".git", "merge-pr", "12.json"), "utf8")).via, "maintainer");
  });

  test("MP-29 merge-gate.mjs 被调用时的参数：默认路径一次也不带 --as；MP-21 正例恰有两次判定调用，第一次不带 --as，第二次带 --as maintainer 且同一行带 --expect-head <--sha 的值> 与 --expect-target <目标>；默认判定同样钉住头与目标", () => {
    const w = world("mp-29");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    const head = w.pr(12).headRefOid;
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    w.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const target = w.tip(w.base);
    const result = w.run([12, "--as-maintainer", "--sha", head], { cwd: "home", tty: true });
    assert.equal(result.code, 0, result.err);
    const calls = w.gateLog().filter((argv) => argv.includes("--pr") && !argv.includes("--post-merge"));
    assert.equal(calls.length, 2, "判定调用恰两次（另有一次合并后的 --post-merge 核对）");
    assert.ok(!calls[0].includes("--as"));
    assert.deepEqual(calls[0], ["--pr", "12", "--expect-head", head, "--expect-target", target], "默认判定钉住头和目标");
    assert.deepEqual(calls[1], ["--pr", "12", "--as", "maintainer", "--expect-head", head, "--expect-target", target], "维护者判定钉住 --sha 与默认判定读到的目标");
    const plain = world("mp-29b");
    plain.addPr(13, { head: "fix/shop-3" });
    plain.gate("default", { decision: "allow", classId: "locked-test-erratum" }, { pr: 13 });
    assert.equal(plain.run([13], { cwd: "home" }).code, 0);
    assert.ok(noAs(plain));
  });

  test("MP-22 可信副本自检失败（--self-check 非 0）：退出 1 trusted-copy，没有任何写请求（只读了 PR），不问判定", () => {
    const w = world("mp-22");
    w.addPr(12, { head: "fix/foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.write("gate/selfcheck-fails", "1");
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "trusted-copy");
    assert.ok(w.calls().every((line) => line.startsWith("pr view")), w.calls().join("\n"));
    assert.equal(w.log("claim.log").length, 0);
    assert.deepEqual(w.gateLog().filter((argv) => argv.includes("--pr")), []);
  });

  test("MP-23 不在任务工作树里对普通板块 PR 运行：退出 1 needs-task-worktree；在别的分支的工作树里也一样", () => {
    const w = world("mp-23");
    w.addPr(7, { head: "module/shop", title: SHOP_TITLE });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "module" }, { pr: 7 });
    const home = w.run([7], { cwd: "home" });
    assert.equal(home.code, 1, home.err);
    assert.equal(home.json.reason, "needs-task-worktree");
    w.taskOn("fix/shop-3", 13);
    const other = w.run([7]);
    assert.equal(other.code, 1);
    assert.equal(other.json.reason, "needs-task-worktree");
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("MP-24 真实模板文件做成一个提交、经 trusted-export 真导出：TRUSTED_COPY_PATHS 每一项都在副本里；副本里所有 .mjs 的相对导入都落在副本内；副本自己的 merge-gate.mjs --self-check 通过；缺 .ai/bin/debt.mjs 的提交导出后自检失败", () => {
    assert.ok(TRUSTED_COPY_PATHS.length > 0);
    const real = exportRealCopy("mp-24");
    for (const item of TRUSTED_COPY_PATHS) assert.ok(existsSync(join(real.copy, ...item.split("/"))), "副本里没有 " + item);
    assert.deepEqual(missingRelativeImports(real.copy), [], "副本里有 .mjs 导入了副本之外的文件");
    const check = spawnSync(process.execPath, [join(real.copy, ".github", "scripts", "merge-gate.mjs"), "--self-check"], { encoding: "utf8", cwd: real.repo.dir });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    // 对照：提交里没有债务门脚本，导出的副本自检就报缺文件（自检测的是副本里真的有什么）
    const broken = exportRealCopy("mp-24b", { omit: [".ai/bin/debt.mjs"] });
    const failed = spawnSync(process.execPath, [join(broken.copy, ".github", "scripts", "merge-gate.mjs"), "--self-check"], { encoding: "utf8", cwd: broken.repo.dir });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /debt\.mjs/);
    assert.ok(missingRelativeImports(broken.copy).some((item) => item.endsWith("→ ../../.ai/bin/debt.mjs")), "导入扫描对缺文件是灵敏的");
  });

  test("MP-25 报告 → integration，门禁 ordinary-path（report），在报告任务工作树里、cezar-ci-* 为绿：调用可信副本里的 automerge.sh；退出 0 后发一次 report-merged，不发 merged-main；再跑同一条命令走“已合并”不再通知；不在任务工作树里 → needs-task-worktree；高保障档先发 exempt", () => {
    const w = world("mp-25");
    w.addPr(60, { head: "report/2026-12-14", draft: true, title: "[待验收] report" });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "report", links: { pr: "https://github.com/o/r/pull/60" } }, { pr: 60 });
    w.taskOn("report/2026-12-14", 60);
    const away = w.run([60], { cwd: "home" });
    assert.equal(away.code, 1);
    assert.equal(away.json.reason, "needs-task-worktree");
    const merged = w.run([60]);
    assert.equal(merged.code, 0, merged.err);
    assert.deepEqual([merged.json.result, merged.json.classId], ["merged", "report"]);
    assert.equal(w.pr(60).title, "docs(report): 2026-12-14 总报告");
    assert.equal(w.pr(60).state, "MERGED");
    const lines = w.mergeLog();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^总报告已合入 integration：https:\/\/github\.com\/o\/r\/pull\/60 · 合并 [0-9a-f]{12}。请看 docs\/run-report\.md/);
    assert.ok(!lines.some((line) => line.includes("证据：")), "没有 merged-main");
    const again = w.run([60]);
    assert.equal(again.code, 0, again.err);
    assert.equal(again.json.reason, "already-merged");
    assert.equal(w.mergeLog().length, 1);
    assert.equal(puts(w).length, 1);
    const high = world("mp-25-high");
    high.addPr(60, { head: "report/2026-12-14", draft: true, title: "[待验收] report" });
    high.gate("default", { decision: "deny", reason: "ordinary-path", classId: "report" }, { pr: 60 });
    high.taskOn("report/2026-12-14", 60);
    high.write("review-tier", "high");
    assert.equal(high.run([60]).code, 0);
    assert.deepEqual(high.log("review-run.log"), ["exempt 60"]);
    const stuck = world("mp-25-stuck");
    stuck.addPr(60, { head: "report/2026-12-14", draft: true, title: "[待验收] report" });
    stuck.gate("default", { decision: "deny", reason: "ordinary-path", classId: "report" }, { pr: 60 });
    stuck.taskOn("report/2026-12-14", 60);
    stuck.write("review-tier", "high");
    stuck.write("review-run-rc", "21");
    assert.equal(stuck.run([60]).code, 5);
    assert.deepEqual(stuck.puts(), []);
  });

  test("MP-26 报告 PR 带 --as-maintainer（假终端、--sha 正确）；门禁 allow 的 fix/foundation-2 带 --as-maintainer：都退出 1 not-maintainer-item，没有 PUT", () => {
    const w = world("mp-26");
    w.addPr(60, { head: "report/2026-12-14", title: "[待验收] report" });
    w.addPr(12, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "ordinary-path", classId: "report" }, { pr: 60 });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    for (const number of [60, 12]) {
      const result = w.run([number, "--as-maintainer", "--sha", w.pr(number).headRefOid], { cwd: "home", tty: true });
      assert.equal(result.code, 1, result.err);
      assert.equal(result.json.reason, "not-maintainer-item");
    }
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("MP-30 高保障档只改 docs/waivers.md 的 fix/docs-1 → main，门禁默认 deny maintainer-required、handoff maintainer：退出 6，没有 PUT、没有 pr ready、没有取锁，没有 merged-main 通知", () => {
    const w = world("mp-30");
    w.addPr(70, { head: "fix/docs-1", base: "main", draft: true, title: "docs: waivers" });
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "main-maintenance", tier: "high", handoff: "maintainer" }, { pr: 70 });
    const result = w.run([70], { cwd: "home" });
    assert.equal(result.code, 6, result.err);
    assert.deepEqual([result.json.result, result.json.reason], ["maintainer", "maintainer-required"]);
    assert.ok(w.calls().every((line) => line.startsWith("pr view")), w.calls().join("\n"));
    assert.equal(w.log("claim.log").length, 0);
    assert.deepEqual(w.mergeLog("home"), []);
  });

  test("MP-32 标准档发布 PR：默认判定 deny migration-cap → 退出 6，next 含 migrate.yml，没有 PUT；随后 --as-maintainer --sha <头> 判 allow（migrationCap maintainer）→ 一次 PUT（merge），退出 0，next 含“生产迁移不会自动触发”", () => {
    const w = world("mp-32");
    w.addPr(80, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    const head = w.pr(80).headRefOid;
    w.gate("default", { decision: "deny", reason: "migration-cap", classId: "release", handoff: "maintainer" }, { pr: 80 });
    const first = w.run([80], { cwd: "home" });
    assert.equal(first.code, 6, first.err);
    assert.equal(first.json.reason, "migration-cap");
    assert.match(first.json.next, /migrate\.yml/);
    assert.deepEqual(w.puts(), []);
    w.gate("maintainer", { decision: "allow", classId: "release", mergeMethod: "merge", checks: { migrationCap: "maintainer", debtG2: "pass" } }, { pr: 80 });
    const mainTip = w.tip("main");
    const second = w.run([80, "--as-maintainer", "--sha", head], { cwd: "home", tty: true });
    assert.equal(second.code, 0, second.err);
    assert.deepEqual(puts(w), ["80"]);
    assert.equal(field(w.puts()[0], "merge_method"), "merge");
    assert.match(second.json.next, /生产迁移不会自动触发/);
    assert.equal(second.json.integration, "present");
    assert.deepEqual(w.gateLog().filter((argv) => argv.includes("--as")).at(-1), ["--pr", "80", "--as", "maintainer", "--expect-head", head, "--expect-target", mainTip]);
    assert.match(w.mergeLog("home")[0], /生产迁移不会自动触发/, "随合进 main 的通知一并发出");
  });

  test("MP-33 --as maintainer 依次返回 deny maintainer-config-mixed、deny approval-record-missing、wait review-pending、deny head-changed、deny bad-migration、allow 但头不等于 --sha：依次退出 1、1（next 含 release-preview.mjs）、5、1、1、1（gate-output）；都没有 PUT、没有取锁", () => {
    const w = world("mp-33");
    w.addPr(12, { head: "fix/foundation-2" });
    const head = w.pr(12).headRefOid;
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    const answers = [
      { decision: "deny", reason: "maintainer-config-mixed" }, { decision: "deny", reason: "approval-record-missing" }, { decision: "wait", reason: "review-pending" },
      { decision: "deny", reason: "head-changed" }, { decision: "deny", reason: "bad-migration" }, { decision: "allow", head: sha("d") },
    ];
    answers.forEach((answer, k) => w.gate("maintainer", { classId: "foundation-repair", ...answer }, { pr: 12, k: k + 1 }));
    const results = answers.map(() => w.run([12, "--as-maintainer", "--sha", head], { cwd: "home", tty: true }));
    assert.deepEqual(results.map((item) => item.code), [1, 1, 5, 1, 1, 1], results.map((item) => item.err).join("\n"));
    assert.deepEqual(results.map((item) => item.json.reason), ["maintainer-config-mixed", "approval-record-missing", "review-pending", "head-changed", "bad-migration", "gate-output"]);
    assert.match(results[1].json.next, /release-preview\.mjs/);
    assert.deepEqual(w.log("review-run.log"), ["review 12 --detached --wait-minutes 0"]);
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("MP-34 维护者路径：--as maintainer 判 allow 之后、PUT 之前目标已前进：回到判定重来，三次都变 → 5 moving-target，没有 PUT；第三次对上时成功，PUT 的 sha 等于输出的头", () => {
    const stale = sha("e");
    const w = world("mp-34");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    const head = w.pr(12).headRefOid;
    w.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    w.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge", target: stale }, { pr: 12, k: 1 });
    w.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge", target: stale }, { pr: 12, k: 2 });
    w.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12, k: 3 });
    const result = w.run([12, "--as-maintainer", "--sha", head], { cwd: "home", tty: true });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.gateLog().filter((argv) => argv.includes("--as")).length, 3);
    assert.deepEqual(puts(w), ["12"]);
    assert.equal(field(w.puts()[0], "sha"), head);
    const never = world("mp-34b");
    never.addPr(12, { head: "fix/foundation-2", draft: true });
    never.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    never.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge", target: stale }, { pr: 12 });
    const stuck = never.run([12, "--as-maintainer", "--sha", never.pr(12).headRefOid], { cwd: "home", tty: true });
    assert.equal(stuck.code, 5, stuck.err);
    assert.deepEqual([stuck.json.result, stuck.json.reason], ["waiting", "moving-target"]);
    assert.deepEqual(never.puts(), []);
    assert.equal(never.pr(12).isDraft, true);
  });
});

describe("merge-pr.sh：补充反例", { skip }, () => {
  test("MP-39 用法错：没有 PR 编号、编号不是正整数、未知选项、--sha 没有 --as-maintainer、--as-maintainer 没有 40 位 --sha、两个编号：都退出 2，没有调用 gh", () => {
    const w = world("mp-39");
    for (const args of [[], ["abc"], ["0"], ["12", "--bogus"], ["12", "--sha", sha("a")], ["12", "--as-maintainer"], ["12", "--as-maintainer", "--sha", "abc"], ["12", "13"]]) {
      const result = w.run(args, { cwd: "home", tty: true });
      assert.equal(result.code, 2, JSON.stringify(args) + result.err);
    }
    assert.deepEqual(w.calls(), []);
  });

  test("MP-42 跨仓库的 PR 退出 1 cross-repository；已关闭的 PR 退出 1 closed；读不出 PR 退出 1 pr-unreadable；都不会跑判定", () => {
    const w = world("mp-42");
    w.addPr(12, { head: "fix/foundation-2" });
    w.setPr(12, { isCrossRepository: true });
    assert.equal(w.run([12], { cwd: "home" }).json.reason, "cross-repository");
    w.setPr(12, { isCrossRepository: false, state: "CLOSED" });
    assert.equal(w.run([12], { cwd: "home" }).json.reason, "closed");
    w.setState({ failures: { prView: 99 } });
    const unreadable = w.run([12], { cwd: "home" });
    assert.equal(unreadable.code, 1);
    assert.equal(unreadable.json.reason, "pr-unreadable");
    assert.deepEqual(w.gateLog(), []);
  });

  test("MP-43 门禁输出不是一行合法 JSON、decision 与退出码对不上、allow 缺 40 位的头、退出码 2：都退出 1 gate-output，没有 PUT", () => {
    const w = world("mp-43");
    w.addPr(12, { head: "fix/foundation-2" });
    const cases = [
      () => w.gateRaw("default", 0, "not json"),
      () => w.gateRaw("default", 0, '{"decision":"allow"}\n{"decision":"allow"}'),
      () => w.gate("default", { decision: "allow", classId: "foundation-repair", rc: 1 }, { pr: 12 }),
      () => w.gate("default", { decision: "allow", classId: "foundation-repair", head: "abc" }, { pr: 12 }),
      () => w.gate("default", { decision: "deny", reason: "unclassified", rc: 0 }, { pr: 12 }),
      () => w.gateRaw("default", 2, ""),
    ];
    for (const prepare of cases) {
      prepare();
      const result = w.run([12], { cwd: "home" });
      assert.equal(result.code, 1, result.err);
      assert.equal(result.json.reason, "gate-output");
    }
    assert.deepEqual(w.puts(), []);
    assert.equal(w.log("claim.log").length, 0);
  });

  test("MP-44 取不到 origin/main（可信副本导出不了）：退出 1 trusted-copy，不退回运行工作树里的脚本", () => {
    const w = world("mp-44");
    w.addPr(12, { head: "fix/foundation-2" });
    git(w.homeRepo(), "remote", "set-url", "origin", join(w.dir, "gone.git"));
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 1);
    assert.equal(result.json.reason, "trusted-copy");
    assert.deepEqual(w.calls(), []);
  });

  test("MP-45 合并请求发出后读不回 PR：退出 1 merge-unconfirmed，状态文件留着；原样重跑走“已合并”，不再发合并请求", () => {
    const w = world("mp-45");
    w.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.setState({ put: "timeout", failures: { viewAfterPut: 3 } });
    const first = w.run([12], { cwd: "home" });
    assert.equal(first.code, 1, first.err);
    assert.equal(first.json.reason, "merge-unconfirmed");
    assert.equal(puts(w).length, 1);
    const again = w.run([12], { cwd: "home" });
    assert.equal(again.code, 0, again.err);
    assert.equal(again.json.reason, "already-merged");
    assert.equal(puts(w).length, 1);
  });

  test("MP-45b PUT 成功但首次读回失败，目标又恰好在合并请求到达时前进了：第一次退出 1 merge-unconfirmed（还没做第一父核对，状态文件记 postMerge=pending）；原样重跑走“已合并”，按状态文件里存的判定时目标补做 --post-merge：告警、通知照发，退出 0，不再发合并请求；之后再重跑不重复核对", () => {
    const w = world("mp-45b");
    w.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    const judged = w.tip("integration");
    w.setState({ put: "timeout", failures: { viewAfterPut: 3 }, advanceOnPut: "integration" });
    const first = w.run([12], { cwd: "home" });
    assert.equal(first.code, 1, first.err);
    assert.equal(first.json.reason, "merge-unconfirmed");
    assert.equal(puts(w).length, 1);
    assert.equal(w.gateLog().filter((argv) => argv.includes("--post-merge")).length, 0, "读不回的这一次没有做第一父核对");
    const stateFile = join(w.homeRepo(), ".git", "merge-pr", "12.json");
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).postMerge, "pending");
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).target, judged);
    assert.equal(w.mergeLog("home").length, 0);
    const again = w.run([12], { cwd: "home" });
    assert.equal(again.code, 0, again.err);
    assert.equal(again.json.reason, "already-merged");
    assert.equal(puts(w).length, 1, "不再发合并请求");
    assert.deepEqual(w.gateLog().filter((argv) => argv.includes("--post-merge")), [["--post-merge", "--pr", "12", "--expect-target", judged]]);
    assert.match(again.err, /first parent is not the target/);
    assert.ok(w.mergeLog("home").some((line) => line.includes("第一父不是判定时的目标")));
    assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).postMerge, "target-moved");
    const third = w.run([12], { cwd: "home" });
    assert.equal(third.code, 0, third.err);
    assert.equal(third.json.reason, "already-merged");
    assert.equal(w.gateLog().filter((argv) => argv.includes("--post-merge")).length, 1, "补做过一次就不再重复");
    assert.equal(w.mergeLog("home").filter((line) => line.includes("第一父不是判定时的目标")).length, 1);
  });

  test("MP-45c 同上但目标没动：补做的 --post-merge 核对通过，没有告警，状态文件记 postMerge=ok；没有状态文件的已合并 PR（别人合的）不做这项核对", () => {
    const w = world("mp-45c");
    w.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    const judged = w.tip("integration");
    w.setState({ put: "timeout", failures: { viewAfterPut: 3 } });
    assert.equal(w.run([12], { cwd: "home" }).json.reason, "merge-unconfirmed");
    const again = w.run([12], { cwd: "home" });
    assert.equal(again.code, 0, again.err);
    assert.equal(again.json.reason, "already-merged");
    assert.deepEqual(w.gateLog().filter((argv) => argv.includes("--post-merge")), [["--post-merge", "--pr", "12", "--expect-target", judged]]);
    assert.doesNotMatch(again.err, /first parent is not the target/);
    assert.equal(JSON.parse(readFileSync(join(w.homeRepo(), ".git", "merge-pr", "12.json"), "utf8")).postMerge, "ok");
    // 没有状态文件：这个 PR 不是本入口合的，没有判定时的目标可比，不做第一父核对
    const other = world("mp-45d");
    other.addPr(13, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    other.setPr(13, { state: "MERGED", mergeCommit: other.tip("integration") });
    const seen = other.run([13], { cwd: "home" });
    assert.equal(seen.code, 0, seen.err);
    assert.equal(seen.json.reason, "already-merged");
    assert.equal(other.gateLog().filter((argv) => argv.includes("--post-merge")).length, 0);
  });

  test("MP-46 合并后第一父不是判定时的目标（--post-merge 报不一致）：合并已发生，退出码仍是 0，告警写进标准错误并发通知", () => {
    const w = world("mp-46");
    w.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    w.gate("postmerge", { decision: "deny", rc: 1 }, { pr: 12 });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /first parent is not the target/);
    assert.ok(w.mergeLog("home").some((line) => line.includes("第一父不是判定时的目标")));
  });

  test("MP-47 云端模式（~/cezar-bin/notify.sh 在）：合进 main 的通知走转发脚本（事件 merged-main），不写 merge-log.md", () => {
    const w = world("mp-47", { tier: "minimal" });
    w.cloud();
    w.addPr(40, { head: "fix/docs-1", base: "main", draft: false, title: "docs: waivers" });
    w.gate("default", { decision: "allow", classId: "main-maintenance", mergeMethod: "squash" }, { pr: 40 });
    const result = w.run([40], { cwd: "home", env: { CEZAR_PROJECT_NAME: "demo" } });
    assert.equal(result.code, 0, result.err);
    const notified = w.notifyLog();
    assert.match(notified[0], /^demo merged-main$/);
    assert.match(notified[1], / · main-maintenance · 头 /);
    assert.deepEqual(w.mergeLog("home"), []);
  });
});

describe("merge-pr.sh：目标钉住与最后一次核对（M6A 2.6 修复 1 高①）", { skip }, () => {
  test("MP-48 发布 PR 的默认判定带着 --expect-head <PR 头> --expect-target <目标分支现在的提交>；判定读到的头或目标已变（deny head-changed、target-changed）不算拒绝，回到判定重来，三次都变退出 5 moving-target；读不出目标分支时退出 1 target-unreadable，不问判定", () => {
    const w = world("mp-48");
    w.addPr(30, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    const head = w.pr(30).headRefOid;
    const main = w.tip("main");
    w.gate("default", { decision: "allow", classId: "release", checks: { debtG2: "pass" } }, { pr: 30 });
    assert.equal(w.run([30], { cwd: "home" }).code, 0);
    assert.deepEqual(w.gateLog().find((argv) => argv.includes("--pr")), ["--pr", "30", "--expect-head", head, "--expect-target", main]);
    // 判定回 target-changed、head-changed 各一次，第三次对上：合并，判定调用共三次，PUT 一次
    const retry = world("mp-48b");
    retry.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    retry.gate("default", { decision: "deny", reason: "target-changed", classId: "foundation-repair" }, { pr: 12, k: 1 });
    retry.gate("default", { decision: "deny", reason: "head-changed" }, { pr: 12, k: 2 });
    retry.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12, k: 3 });
    const merged = retry.run([12], { cwd: "home" });
    assert.equal(merged.code, 0, merged.err);
    assert.equal(retry.gateLog().filter((argv) => !argv.includes("--post-merge") && argv.includes("--pr")).length, 3);
    assert.equal(retry.puts().length, 1);
    // 一直变：退出 5，没有 PUT、没有取锁
    const stuck = world("mp-48c");
    stuck.addPr(12, { head: "fix/foundation-2", draft: false });
    stuck.gate("default", { decision: "deny", reason: "target-changed", classId: "foundation-repair" }, { pr: 12 });
    const waiting = stuck.run([12], { cwd: "home" });
    assert.equal(waiting.code, 5, waiting.err);
    assert.deepEqual([waiting.json.result, waiting.json.reason], ["waiting", "moving-target"]);
    assert.deepEqual(stuck.puts(), []);
    assert.equal(stuck.log("claim.log").length, 0);
    // 读不出目标分支：没有目标可钉，不问判定、不合并
    const blind = world("mp-48d", { shimGit: true });
    blind.addPr(12, { head: "fix/foundation-2", draft: false });
    blind.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    blind.write("ls-remote-fails", "1");
    const refused = blind.run([12], { cwd: "home" });
    assert.equal(refused.code, 1, refused.err);
    assert.equal(refused.json.reason, "target-unreadable");
    assert.deepEqual(blind.gateLog().filter((argv) => argv.includes("--pr")), [], "没有问判定（只做过可信副本自检）");
    assert.deepEqual(blind.puts(), []);
  });

  test("MP-49 目标在锁核对之后、最后一次读目标之前真的前进了一格：这一次不发合并请求（撤回就绪、解锁），重新判定，第二轮钉在新目标上、合并发生在新目标上；一直前进则退出 5 moving-target，始终没有 PUT；维护者路径同样", () => {
    const w = world("mp-49");
    w.addPr(12, { head: "fix/foundation-2", draft: true });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const before = w.tip("integration");
    w.write("advance-on-check-lock", "integration");
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    const judged = w.gateLog().filter((argv) => argv.includes("--pr") && !argv.includes("--post-merge")).map((argv) => argv[argv.indexOf("--expect-target") + 1]);
    assert.equal(judged.length, 2, "移动之后重新判定了一次");
    assert.equal(judged[0], before);
    assert.notEqual(judged[1], before);
    assert.deepEqual(puts(w), ["12"], "只在目标对上之后发了一次合并请求");
    assert.equal(git(w.origin, "rev-parse", w.pr(12).mergeCommit + "^1"), judged[1], "合并落在第二轮钉住的目标上");
    assert.equal(w.calls().filter((line) => line === "pr ready 12 --undo").length, 1, "第一轮撤回了就绪");
    assert.equal(w.log("claim.log").filter((line) => line.startsWith("lock-merge")).length, 2);
    assert.equal(w.log("claim.log").filter((line) => line.startsWith("unlock-merge")).length, 2);
    // 每次核对锁的时候目标都前进：三轮都不合并，退出 5
    const never = world("mp-49b");
    never.addPr(12, { head: "fix/foundation-2", draft: true });
    never.gate("default", { decision: "allow", classId: "foundation-repair" }, { pr: 12 });
    never.write("advance-on-check-lock-always", "integration");
    const stuck = never.run([12], { cwd: "home" });
    assert.equal(stuck.code, 5, stuck.err);
    assert.deepEqual([stuck.json.result, stuck.json.reason], ["waiting", "moving-target"]);
    assert.deepEqual(never.puts(), []);
    assert.equal(never.pr(12).state, "OPEN");
    assert.equal(never.pr(12).isDraft, true);
    assert.equal(never.calls().filter((line) => line === "pr ready 12 --undo").length, 3);
    assert.equal(never.log("claim.log").filter((line) => line.startsWith("unlock-merge")).length, 3);
    // 维护者路径：同样的移动，第二轮判定（默认、维护者各一次新的）钉在新目标上
    const maintainer = world("mp-49c");
    maintainer.addPr(12, { head: "fix/foundation-2", draft: true });
    const head = maintainer.pr(12).headRefOid;
    maintainer.gate("default", { decision: "deny", reason: "maintainer-required", classId: "foundation-repair", handoff: "maintainer" }, { pr: 12 });
    maintainer.gate("maintainer", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const first = maintainer.tip("integration");
    maintainer.write("advance-on-check-lock", "integration");
    const done = maintainer.run([12, "--as-maintainer", "--sha", head], { cwd: "home", tty: true });
    assert.equal(done.code, 0, done.err);
    const asked = maintainer.gateLog().filter((argv) => argv.includes("--as")).map((argv) => argv[argv.indexOf("--expect-target") + 1]);
    assert.equal(asked.length, 2);
    assert.equal(asked[0], first);
    assert.notEqual(asked[1], first);
    assert.deepEqual(puts(maintainer), ["12"]);
    assert.equal(git(maintainer.origin, "rev-parse", maintainer.pr(12).mergeCommit + "^1"), asked[1]);
  });

  test("MP-49d 发布 PR 的债务门后备检查（门禁没给 debtG2=pass 时运行，最长 30 秒）排在最后一次读目标之前：检查期间目标前进了一格，这一轮不发合并请求，第二轮再合并；门禁给了 debtG2=pass 时没有这一步", () => {
    const w = world("mp-49d");
    w.addPr(30, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    w.gate("default", { decision: "allow", classId: "release" }, { pr: 30 });
    const before = w.tip("main");
    w.write("advance-on-debt", "main");
    const result = w.run([30], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.log("debt.log").length, 2, "两轮都跑了债务门后备");
    assert.deepEqual(puts(w), ["30"], "只有目标稳定下来之后的那一轮发了合并请求");
    const asked = w.gateLog().filter((argv) => argv.includes("--pr") && !argv.includes("--post-merge")).map((argv) => argv[argv.indexOf("--expect-target") + 1]);
    assert.equal(asked.length, 2);
    assert.equal(asked[0], before);
    assert.equal(git(w.origin, "rev-parse", w.pr(30).mergeCommit + "^1"), asked[1]);
    const passed = world("mp-49e");
    passed.addPr(30, { head: "integration", base: "main", draft: false, title: "chore(release): 发布" });
    passed.gate("default", { decision: "allow", classId: "release", checks: { debtG2: "pass" } }, { pr: 30 });
    assert.equal(passed.run([30], { cwd: "home" }).code, 0);
    assert.deepEqual(passed.log("debt.log"), []);
  });

  test("MP-50 已知限制：GitHub 的合并接口只认 PR 头，目标在最后一次核对之后、合并请求到达的那一刻前进时，合并照样发生在新的目标上；入口靠合并后的 --post-merge 发现，退出码仍是 0，告警与通知都发出", () => {
    const w = world("mp-50");
    w.addPr(12, { head: "fix/foundation-2", draft: false, title: "fix(foundation): 返修 foundation-2" });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "merge" }, { pr: 12 });
    const judged = w.tip("integration");
    w.setState({ advanceOnPut: "integration" });
    const result = w.run([12], { cwd: "home" });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.pr(12).state, "MERGED");
    assert.deepEqual(puts(w), ["12"]);
    const parents = git(w.origin, "rev-list", "--parents", "-n", "1", w.pr(12).mergeCommit).split(" ").slice(1);
    assert.notEqual(parents[0], judged, "合并落在了比判定时更新的目标上");
    assert.match(result.err, /first parent is not the target/);
    assert.ok(w.mergeLog("home").some((line) => line.includes("第一父不是判定时的目标")));
    const post = w.gateLog().filter((argv) => argv.includes("--post-merge")).at(-1);
    assert.deepEqual(post, ["--post-merge", "--pr", "12", "--expect-target", judged]);
  });
});

describe("merge-pr.sh：可信副本的来源（M6A 2.6 修复 1 高②）", { skip }, () => {
  const M = (w) => w.tip("main");
  const bootstrapped = (w) => w.log("git.log").some((line) => /^show [0-9a-f]{40}:\.ai\/bin\/trusted-run\.sh$/.test(line));
  const verified = (w, sha) => w.log("git.log").some((line) => line === "show " + sha + ":.ai/bin/trusted-export.mjs");
  const denied = (w, id = 12) => {
    w.addPr(id, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "unclassified" }, { pr: id });
  };
  // 第一次运行（没有继承环境）：导出 <公共目录>/review-trusted/<main 提交>，之后清空 git 调用记录
  const warm = (w, id = 12, where = "home") => {
    w.write("git-log-on", "1");
    const first = w.run([id], { cwd: where });
    assert.equal(first.code, 1, first.err);
    assert.equal(first.json.reason, "unclassified");
    const dir = w.trustedDir(M(w), where);
    assert.ok(existsSync(join(dir, ".complete")));
    w.write("git.log", "");
    return dir;
  };
  const lastGateRan = (w) => w.ranFrom().at(-1);

  test("MP-51 正常复用：在导出的副本里运行本脚本、环境变量与它完全吻合（目录名 = 提交号 = 刚 fetch 到的 origin/main、清单校验过）：不再经 trusted-run.sh 引导，改用 git 对象里的校验工具核对一遍，运行的就是这份副本", () => {
    const w = world("mp-51", { shimGit: true });
    denied(w);
    const dir = warm(w);
    const result = w.run([12], { cwd: "home", script: join(dir, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: M(w) } });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "unclassified");
    assert.equal(bootstrapped(w), false, "没有重新引导");
    assert.ok(verified(w, M(w)), "核对用的是 origin/main 那个提交里的 trusted-export.mjs");
    assert.ok(lastGateRan(w).endsWith("/review-trusted/" + M(w) + "/.github/scripts/merge-gate.mjs"));
  });

  test("MP-52 旧目录：导出过的副本对应的 main 已经前进（目录名 = TRUSTED_MAIN_SHA，内容完好，但不是现在的 origin/main）：不复用，改从现在的 origin/main 引导并导出新目录，旧目录原样留着", () => {
    const w = world("mp-52", { shimGit: true });
    denied(w);
    const oldDir = warm(w);
    const oldSha = M(w);
    w.edit("main", { "README.md": "# fixture v2\n" });
    assert.notEqual(M(w), oldSha);
    const result = w.run([12], { cwd: "home", script: join(oldDir, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(oldDir), TRUSTED_MAIN_SHA: oldSha } });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "unclassified");
    assert.ok(bootstrapped(w), "重新引导了");
    assert.ok(lastGateRan(w).endsWith("/review-trusted/" + M(w) + "/.github/scripts/merge-gate.mjs"), lastGateRan(w));
    assert.ok(existsSync(join(oldDir, ".complete")), "旧目录没动");
  });

  test("MP-53 继承来的 TRUSTED_DIR/TRUSTED_MAIN_SHA 不可信：只有目录没有提交号、只有提交号没有目录、提交号对不上目录名、变量全对但脚本是任务工作树里被改过的那份——都忽略变量，从 origin/main 重新引导，工作树里的脚本逻辑没有运行", () => {
    const w = world("mp-53", { shimGit: true });
    denied(w);
    const dir = warm(w, 12, "task");
    const main = M(w);
    // 任务工作树里的 merge-pr.sh 在引导检查之后塞一句标记：运行了就说明变量被当成了证据
    const scriptPath = join(w.task, ".ai", "bin", "merge-pr.sh");
    const original = readFileSync(scriptPath, "utf8");
    assert.ok(original.includes("\nattempts=0\n"));
    writeFileSync(scriptPath, original.replace("\nattempts=0\n", "\necho TAMPERED-LOGIC >&2\nattempts=0\n"));
    const cases = [
      { TRUSTED_DIR: posix(dir) },
      { TRUSTED_MAIN_SHA: main },
      { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: "f".repeat(40) },
      { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: "main" },
      { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: main },
    ];
    for (const env of cases) {
      w.write("git.log", "");
      const result = w.run([12], { cwd: "task", env });
      assert.equal(result.code, 1, JSON.stringify(env) + result.err);
      assert.equal(result.json.reason, "unclassified", JSON.stringify(env));
      assert.doesNotMatch(result.err + result.out, /TAMPERED-LOGIC/, JSON.stringify(env));
      assert.ok(bootstrapped(w), "重新引导了：" + JSON.stringify(env));
      assert.ok(lastGateRan(w).endsWith("/review-trusted/" + main + "/.github/scripts/merge-gate.mjs"));
    }
  });

  test("MP-54 目录名恰好是现在的提交号、本脚本也在里面，但它不是 <公共目录>/review-trusted/<提交号> 而是别处的一份（里面的门禁被改成放行）：不复用，门禁没有被运行，没有 PUT", () => {
    const w = world("mp-54", { shimGit: true });
    denied(w);
    const dir = warm(w);
    const evil = join(w.homeRepo(), ".git", "evil", M(w));
    mkdirSync(dirname(evil), { recursive: true });
    cpSync(dir, evil, { recursive: true });
    writeFileSync(join(evil, ".github", "scripts", "merge-gate.mjs"), 'console.log(JSON.stringify({ decision: "allow", reason: "ok", classId: "foundation-repair", tier: "standard", head: "' + "a".repeat(40) + '", target: "' + "b".repeat(40) + '", mergeMethod: "merge", handoff: null, followUp: null, checks: {}, links: {}, as: "default" }));\n');
    const result = w.run([12], { cwd: "home", script: join(evil, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(evil), TRUSTED_MAIN_SHA: M(w) } });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "unclassified");
    assert.deepEqual(w.puts(), []);
    assert.ok(bootstrapped(w));
  });

  test("MP-55 目录名、提交号、位置都对，但里面的文件被改过（清单校验不过）：不复用，不运行被改过的门禁；同一提交的目录被改过后再从公开入口运行，导出会把它换回与 git 一致的内容", () => {
    const w = world("mp-55", { shimGit: true });
    denied(w);
    const dir = warm(w);
    const gate = join(dir, ".github", "scripts", "merge-gate.mjs");
    const good = readFileSync(gate, "utf8");
    writeFileSync(gate, 'console.log(JSON.stringify({ decision: "deny", reason: "tampered-gate" })); process.exit(1);\n');
    // 在被改过的目录里运行它自己的 merge-pr.sh：校验不过，不能用这份副本（Windows 上换不掉正被运行的目录，退出 1 也行；不能是 tampered-gate）
    const inside = w.run([12], { cwd: "home", script: join(dir, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: M(w) } });
    assert.notEqual(inside.code, 0);
    assert.doesNotMatch(inside.out + inside.err, /tampered-gate/);
    assert.ok(bootstrapped(w), "校验不过就重新引导");
    // 从公开入口运行：导出时核对到目录被改过，换回好的
    writeFileSync(gate, 'console.log(JSON.stringify({ decision: "deny", reason: "tampered-gate" })); process.exit(1);\n');
    const outside = w.run([12], { cwd: "home" });
    assert.equal(outside.code, 1, outside.err);
    assert.equal(outside.json.reason, "unclassified");
    assert.equal(readFileSync(gate, "utf8"), good);
  });

  test("MP-55b 可信副本里的 .github/scripts 是联接（指向内容逐字相同的外部拷贝，经联接读到的字节都对得上清单）：不复用，重新引导，导出把联接换成真目录，外部拷贝一个字节不动；被改过的门禁没有被运行", () => {
    const w = world("mp-55b", { shimGit: true });
    denied(w);
    const dir = warm(w);
    const twin = join(w.dir, "twin-scripts");
    cpSync(join(dir, ".github", "scripts"), twin, { recursive: true });
    rmSync(join(dir, ".github", "scripts"), { recursive: true });
    symlinkSync(twin, join(dir, ".github", "scripts"), "junction");
    assert.ok(existsSync(join(dir, ".github", "scripts", "merge-gate.mjs")), "前提：经联接看得到每个文件");
    // 在这份副本里运行它自己的 merge-pr.sh：校验不过，不能用它（Windows 上换不掉正被运行的目录，退出 1 也行）；重新引导了
    const inside = w.run([12], { cwd: "home", script: join(dir, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: M(w) } });
    assert.ok(bootstrapped(w), "联接指向的内容再一致也不复用：重新引导了");
    assert.notEqual(inside.json?.reason, "tampered-gate");
    // 从公开入口运行：导出时核对到根目录下有联接，换成真目录
    const outside = w.run([12], { cwd: "home" });
    assert.equal(outside.code, 1, outside.err);
    assert.equal(outside.json.reason, "unclassified");
    assert.ok(lstatSync(join(dir, ".github", "scripts")).isDirectory() && !lstatSync(join(dir, ".github", "scripts")).isSymbolicLink(), "联接被换成真目录");
    assert.ok(existsSync(join(twin, "merge-gate.mjs")), "外部拷贝没被动");
    const verify = spawnSync(process.execPath, [join(w.homeRepo(), ".ai", "bin", "trusted-export.mjs"), "--verify", M(w)], { cwd: w.homeRepo(), encoding: "utf8" });
    assert.equal(verify.status, 0, verify.stderr);
  });

  test("MP-56 并发启动：同一个提交还没有导出时，四份公开入口同时启动，都在完整的副本上运行（各自得到门禁的应答），公共目录里只有这一个导出目录，没有临时目录残留，副本通过校验", async () => {
    const w = world("mp-56");
    for (const id of [12, 13, 14, 15]) denied(w, id);
    const results = await Promise.all([12, 13, 14, 15].map((id) => w.runAsync([id], { cwd: "home" })));
    for (const result of results) {
      assert.equal(result.code, 1, result.err);
      assert.equal(result.json.reason, "unclassified", result.err);
    }
    const base = join(w.homeRepo(), ".git", "review-trusted");
    assert.deepEqual(readdirSync(base), [M(w)]);
    assert.deepEqual(readdirSync(join(w.homeRepo(), ".git")).filter((name) => name.startsWith("m6a-trusted-") || name.startsWith("trusted-")), []);
    const verify = spawnSync(process.execPath, [join(w.homeRepo(), ".ai", "bin", "trusted-export.mjs"), "--verify", M(w)], { cwd: w.homeRepo(), encoding: "utf8" });
    assert.equal(verify.status, 0, verify.stderr);
  });

  test("MP-57 origin/main 上没有 trusted-export.mjs：退出 1，什么也没运行（没有判定、没有 gh 调用）；导出的副本一直校验不过时重新引导最多 3 层，之后拒绝 trusted-copy，不会无限引导", () => {
    const w = world("mp-57", { shimGit: true });
    denied(w);
    w.edit("main", { ".ai/bin/trusted-export.mjs": null });
    const missing = w.run([12], { cwd: "home" });
    assert.equal(missing.code, 1, missing.err);
    assert.match(missing.err, /no \.ai\/bin\/trusted-export\.mjs/);
    assert.deepEqual(w.gateLog(), []);
    assert.deepEqual(w.calls(), []);
    // 校验工具永远报"不完整"（模拟系统性的校验失败）：从深度 1 开始只允许再引导两层，到 3 层拒绝
    const broken = world("mp-57b", { shimGit: true });
    denied(broken);
    const real = readFileSync(fileURLToPath(new URL("../../../.ai/bin/trusted-export.mjs", import.meta.url)), "utf8");
    const patched = real.replace("if (expected.length === 0 || !verifyCopy(directory, verifySha, expected)) {", "if (true) {");
    assert.notEqual(patched, real);
    broken.edit("main", { ".ai/bin/trusted-export.mjs": patched });
    broken.write("git-log-on", "1");
    const result = broken.run([12], { cwd: "home", env: { MERGE_PR_BOOT_DEPTH: "1" }, timeout: 120000 });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "trusted-copy");
    assert.equal(broken.log("git.log").filter((line) => /^show [0-9a-f]{40}:\.ai\/bin\/trusted-run\.sh$/.test(line)).length, 2, "深度 1 → 2 → 3，第三次拒绝");
    assert.deepEqual(broken.puts(), []);
  });
});

// S8 简写引用：origin 的 main 只按 refs/remotes/origin/main 精确读并固定提交号（merge-pr.sh 的引导、复用核对、批准记录流程）。
// 简写 origin/main 会先匹配 refs/tags/origin/main、refs/heads/origin/main，同仓库的写入者推一个叫 origin/main 的标签就能顶替掉真正的 main。
// decoy 分支在 main 之上只改了 merge-gate.mjs：它一旦被运行就会在门禁目录里留下 decoy.log（并给出放行）。
describe("merge-pr.sh：同名的标签、本地分支顶替不了刚抓取的 main（S8 简写引用）", { skip }, () => {
  const DECOY_GATE = 'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.FAKE_GATE_DIR + "/decoy.log", "ran\\n");\nconsole.log(JSON.stringify({ decision: "allow", reason: "ok", classId: "foundation-repair", tier: "standard", head: "' + "a".repeat(40) + '", target: "' + "b".repeat(40) + '", mergeMethod: "merge", handoff: null, followUp: null, checks: {}, links: {}, as: "default" }));\n';
  const decoyRan = (w) => existsSync(w.file("gate/decoy.log"));
  // origin 上从 main 起 decoy 分支改了门禁，主副本取回它，再在主副本里造同名的标签（或本地分支）origin/main 指向它。
  function plantDecoy(w, kind) {
    const home = w.homeRepo();
    git(w.origin, "branch", "decoy", "main");
    w.edit("decoy", { ".github/scripts/merge-gate.mjs": DECOY_GATE }, "decoy gate");
    git(home, "fetch", "-q", "origin", "+refs/heads/decoy:refs/remotes/origin/decoy");
    const decoy = git(home, "rev-parse", "--verify", "refs/remotes/origin/decoy");
    if (kind === "tag") git(home, "tag", "origin/main", decoy);
    else git(home, "branch", "origin/main", decoy);
    assert.equal(git(home, "rev-parse", "--verify", "origin/main^{commit}"), decoy, "前提：简写确实被顶替了，否则本例什么也没证明");
    return decoy;
  }
  const denied = (w) => {
    w.addPr(12, { head: "fix/foundation-2" });
    w.gate("default", { decision: "deny", reason: "unclassified" }, { pr: 12 });
  };

  for (const kind of ["tag", "branch"]) {
    test("MP-59 公开入口引导：同名" + (kind === "tag" ? "标签" : "本地分支") + " origin/main 指向 decoy：导出并运行的是刚抓取的 main，decoy 的门禁没有运行，没有任何 git 调用用到 decoy 的提交号，没有导出 decoy 的目录，没有 PUT", () => {
      const w = world("mp-59-" + kind, { shimGit: true });
      denied(w);
      const decoy = plantDecoy(w, kind);
      const main = w.tip("main");
      w.write("git-log-on", "1");
      const result = w.run([12], { cwd: "home", timeout: 900000 });
      assert.equal(result.code, 1, result.err);
      assert.equal(result.json.reason, "unclassified");
      assert.ok(w.ranFrom().at(-1).endsWith("/review-trusted/" + main + "/.github/scripts/merge-gate.mjs"), w.ranFrom().at(-1));
      assert.equal(decoyRan(w), false);
      assert.deepEqual(w.log("git.log").filter((line) => line.includes(decoy)), [], "没有任何 git 调用用到 decoy 的提交号");
      assert.equal(existsSync(w.trustedDir(decoy, "home")), false);
      assert.deepEqual(w.puts(), []);
    });
  }

  test("MP-60 继承来的 TRUSTED_DIR 是 decoy 提交的完好导出（本脚本就在里面、清单校验也过），同名标签 origin/main 指向 decoy：提交号不等于刚抓取的 main，不复用，从 main 重新引导，decoy 的门禁没有运行", () => {
    const w = world("mp-60", { shimGit: true });
    denied(w);
    const decoy = plantDecoy(w, "tag");
    const main = w.tip("main");
    const home = w.homeRepo();
    const dir = ensureTrustedCopy({
      git: (args) => execFileSync("git", ["-C", home, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] }),
      base: join(home, ".git", "review-trusted"), mainSha: decoy,
    });
    const verify = spawnSync(process.execPath, [join(home, ".ai", "bin", "trusted-export.mjs"), "--verify", decoy], { cwd: home, encoding: "utf8" });
    assert.equal(verify.status, 0, "前提：decoy 的导出本身是完好的、能通过清单校验：" + verify.stderr);
    const result = w.run([12], { cwd: "home", script: join(dir, ".ai", "bin", "merge-pr.sh"), env: { TRUSTED_DIR: posix(dir), TRUSTED_MAIN_SHA: decoy }, timeout: 900000 });
    assert.equal(result.code, 1, result.err);
    assert.equal(result.json.reason, "unclassified");
    assert.equal(decoyRan(w), false, "decoy 的门禁没有运行");
    assert.ok(w.ranFrom().at(-1).endsWith("/review-trusted/" + main + "/.github/scripts/merge-gate.mjs"), w.ranFrom().at(-1));
    assert.deepEqual(w.puts(), []);
  });

  test("MP-61 批准记录流程：同名标签 origin/main 指向 decoy：记录分支的父提交是刚抓取的 main，不是 decoy", () => {
    const w = world("mp-61");
    w.addPr(20, { head: "fix/foundation-2", draft: true, title: "[未通过] foundation" });
    w.gate("default", { decision: "deny", reason: "approval-record-missing", classId: "foundation-repair", checks: { review: "pass" } }, { pr: 20, k: 1 });
    w.gate("default", { decision: "allow", classId: "foundation-repair", mergeMethod: "squash" }, { pr: 20, k: 2 });
    for (const number of [100, 101]) w.gate("default", { decision: "allow", classId: "approval-record", mergeMethod: "merge" }, { pr: number });
    w.previewDefault({ rc: 0, record: record(20, { target: w.tip("integration"), head: w.pr(20).headRefOid }) });
    const decoy = plantDecoy(w, "tag");
    const main = w.tip("main");
    const result = w.run([20], { cwd: "home", timeout: 900000 });
    assert.equal(result.code, 0, result.err);
    assert.equal(w.has("approval/pr-20"), true);
    const parent = git(w.origin, "rev-parse", "--verify", "refs/heads/approval/pr-20^1");
    assert.notEqual(parent, decoy, "记录分支建在了 decoy 上");
    assert.equal(parent, main);
    assert.equal(decoyRan(w), false);
  });
});
