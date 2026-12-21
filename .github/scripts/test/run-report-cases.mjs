// 总报告事实表（2.18）：run-report.mjs 的解析、归一、渲染与命令行，以及 report-facts.sh 的 install、check、reset。R-1 到 R-13。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FACTS_END, FACTS_START, buildFacts, latestAttempts, main, normalizeCloudLedger, parseLocalLedger, renderFacts,
} from "../../../.ai/bin/run-report.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { EARLY, LATE, MERGE, REPORT_PRS, buildFixture, reportLedgers } from "./helpers/m6a-report-fixture.mjs";
import { T0, at, entryOf, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const fixture = (name) => { const dir = makeFixtureDir("m6a-report-" + name); dirs.push(dir); return dir; };
const aiBin = fileURLToPath(new URL("../../../.ai/bin", import.meta.url));
const posix = (path) => path.replaceAll("\\", "/");

const rowsOf = (text) => text.split("\n").filter((line) => line.startsWith("|"));
const unescapedPipes = (line) => (line.match(/(?<!\\)\|/g) ?? []).length;
const build = (extra = {}) => {
  const { a, b } = reportLedgers();
  const ledgers = [normalizeCloudLedger(a), normalizeCloudLedger(b)];
  return buildFacts({
    entries: ledgers.flatMap((ledger) => ledger.entries), modules: ["shop", "blog"], prs: REPORT_PRS,
    onDelivery: { [MERGE]: true }, decisions: { shop: 2 }, meta: { at: LATE, planSha: sha("a"), batches: ledgers.map((ledger) => ledger.batch) }, ...extra,
  });
};

const LOCAL_NEW = (rows) => [
  "# 台账：lb", "计划提交：" + sha("a") + "　开始：2026-12-01T00:00:00Z", "",
  "| 任务 | 状态 | 尝试 | 分支 | PR | 失败次数 | 审查批准的提交号 | 合并提交 | 集成提交 | 等待集成起始 | 备注 |",
  "|---|---|---|---|---|---|---|---|---|---|---|", ...rows, "",
].join("\n");

describe("事实表：归一、取最新一次尝试、渲染", () => {
  test("R-1 同一板块跨两份台账取最新一次尝试；来源一行列出两份台账", () => {
    const facts = build();
    const shop = facts.rows.find((row) => row.ref === "shop");
    assert.equal(shop.outcome, "已合并（第 2 次尝试）");
    assert.match(shop.evidence, /PR #12/);
    assert.match(shop.evidence, /AI 代决 2/);
    const text = renderFacts(facts);
    assert.match(text, /台账 a，b；生成于/);
    assert.ok(text.startsWith(FACTS_START + "\n"));
    assert.ok(text.endsWith(FACTS_END + "\n"));
    assert.deepEqual(facts.gaps, []);
    assert.match(text, /### 缺证据（0）\n无\n/);
  });

  test("R-2 条目顺序打乱后输出逐字节相同", () => {
    const { a, b } = reportLedgers();
    const entries = [...normalizeCloudLedger(a).entries, ...normalizeCloudLedger(b).entries];
    const one = renderFacts(build({ entries }));
    const two = renderFacts(build({ entries: [...entries].reverse() }));
    const three = renderFacts(build({ entries: [entries[2], entries[0], entries[3], entries[1]].filter(Boolean) }));
    assert.equal(one, two);
    assert.equal(one, three);
  });

  test("R-3 本地台账一行状态写成「进行中了」：其余行正常，这一行进缺证据", () => {
    const parsed = parseLocalLedger(LOCAL_NEW([
      "| shop | 已合并 | 1 | module/shop | #12 | 0 | " + sha("e") + " | " + MERGE + " | | | |",
      "| cart | 进行中了 | 1 | module/cart | | 0 | | | | | |",
    ]), "lb", "2026-12-01T01:00:00Z");
    assert.equal(parsed.entries.find((entry) => entry.ref === "cart").status, "unparsed");
    const facts = buildFacts({ entries: parsed.entries, prs: REPORT_PRS, onDelivery: { [MERGE]: true }, meta: { at: LATE, batches: ["lb"] } });
    assert.equal(facts.rows.find((row) => row.ref === "shop").outcome, "已合并");
    assert.deepEqual(facts.gaps.map((gap) => [gap.ref, gap.text]), [["cart", "台账行解析不出"]]);
  });

  test("R-4 台账记 merged，GitHub 给的合并提交不同：缺证据「合并提交与台账不同」", () => {
    const facts = build({ prs: { 12: { state: "MERGED", mergeSha: sha("d") }, 5: REPORT_PRS[5] } });
    assert.deepEqual(facts.gaps.map((gap) => gap.text), ["合并提交与台账不同"]);
    const unreadable = build({ prs: { 5: REPORT_PRS[5] } });
    assert.match(unreadable.gaps[0].text, /GitHub 读不到 PR #12/);
    const offBranch = build({ onDelivery: { [MERGE]: false } });
    assert.deepEqual(offBranch.gaps.map((gap) => gap.text), ["合并提交不在交付分支上"]);
  });

  test("R-5 备注里的竖线：解析出的 reason 含 \\|；输出里每个表格行恰好 4 个未转义的 |", () => {
    const parsed = parseLocalLedger(LOCAL_NEW([
      "| shop | 搁置 | 1 | module/shop | | 0 | | | | | 要你选 a\\|b，不要 x|y |",
      "| cart | 熔断 | 1 | module/cart | | 0 | | | | | 三次失败 |",
    ]), "lb", "2026-12-01T01:00:00Z");
    const shop = parsed.entries.find((entry) => entry.ref === "shop");
    assert.ok(shop.reason.includes("a\\|b"), shop.reason);
    const text = renderFacts(buildFacts({ entries: parsed.entries, prs: {}, meta: { at: LATE, batches: ["lb"] } }));
    for (const line of rowsOf(text)) assert.equal(unescapedPipes(line), 4, line);
    assert.ok(rowsOf(text).some((line) => line.includes("a\\|b")));
  });

  test("R-6 v1 云端台账（needs-human）：结局「搁置，等你决定」，计数进等你", () => {
    const v1 = {
      version: 1, project: "p", batch: "old", planSha: sha("a"), startedAt: EARLY, deadlineAt: LATE,
      modules: [{ id: "admin", dependsOn: ["foundation"], writablePaths: ["src/admin"], key: "k", expectedBranch: "module/admin", status: "needs-human", reason: "要你选方案", runId: "r", prNumber: null }],
    };
    const facts = buildFacts({ entries: normalizeCloudLedger(v1).entries, prs: {}, meta: { at: LATE, batches: ["old"] } });
    assert.equal(facts.rows[0].outcome, "搁置，等你决定");
    assert.equal(facts.counts.waiting, 1);
    assert.match(facts.rows[0].evidence, /原因：要你选方案/);
  });

  test("R-7 2.5 之前的 10 列旧表头：正常解析，attempt 为 1", () => {
    const text = [
      "# 台账：old", "计划提交：" + sha("a") + "　开始：2026-12-01T00:00:00Z", "",
      "| 任务 | 状态 | 分支 | PR | 失败次数 | 审查批准的提交号 | 合并提交 | 集成提交 | 等待集成起始 | 备注 |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| shop | 熔断 | module/shop | #3 | 3 | | | | | 三次失败 |",
    ].join("\n");
    const parsed = parseLocalLedger(text, "old", "2026-12-01T01:00:00Z");
    assert.equal(parsed.entries[0].attempt, 1);
    assert.equal(parsed.entries[0].status, "blocked");
    assert.equal(parsed.entries[0].prNumber, 3);
    assert.throws(() => parseLocalLedger("| 任务 | 备注 |\n|---|---|\n| a | b |", "x", T0), /lacks the column/);
  });

  test("R-8 两个批次都有 shop，较早批次的 updatedAt 更晚：取 updatedAt 更晚的那条", () => {
    const early = { ref: "shop", batch: "a", status: "blocked", attempt: 1, updatedAt: LATE, prNumber: null, mergeSha: null, reason: null };
    const late = { ref: "shop", batch: "b", status: "merged", attempt: 2, updatedAt: EARLY, prNumber: 12, mergeSha: MERGE, reason: null };
    assert.equal(latestAttempts([late, early])[0].batch, "a");
    assert.equal(latestAttempts([early, late])[0].batch, "a");
    const same = { ...late, updatedAt: LATE };
    assert.equal(latestAttempts([early, same])[0].attempt, 2, "同一时刻取尝试号大的");
  });

  test("R-9 台账没有 updatedAt、命令行没给 --at：meta.at 取 startedAt，输出不含当前时间", () => {
    const { a } = reportLedgers();
    delete a.updatedAt;
    const calls = [];
    const io = { read: () => JSON.stringify(a), mtime: () => T0, git: (args) => { calls.push(args.join(" ")); return ""; }, gh: () => { throw new Error("no gh"); }, show: () => { throw new Error("no show"); } };
    const out = [];
    const code = main(["--ledger", "a.json"], { io, out: (text) => out.push(text), err: () => {} });
    assert.equal(code, 0);
    assert.match(out.join(""), new RegExp("生成于 " + EARLY.replaceAll(".", "\\.")));
    assert.equal(out.join("").includes(String(new Date().getFullYear() + 1)), false);
  });

  test("R-10 计划里有 blog，任何台账都没有：结局「尚未启动」", () => {
    const facts = build({ modules: ["shop", "blog", "news"], entries: normalizeCloudLedger(reportLedgers().b).entries.filter((entry) => entry.ref === "shop") });
    assert.equal(facts.rows.find((row) => row.ref === "blog").outcome, "尚未启动");
    assert.equal(facts.rows.find((row) => row.ref === "news").outcome, "尚未启动");
    assert.equal(facts.counts.active, 2);
  });

  test("R-12 在 F-2（2.5）的静止台账上：等你 1，台账 closedAt 仍不存在", () => {
    const ledger = makeLedger({ deps: { admin: [], cart: ["admin"], shop: [] } });
    Object.assign(entryOf(ledger, "shop"), { status: "merged", mergeSha: sha("c"), prNumber: 7 });
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0, reason: "需要决定" });
    entryOf(ledger, "cart").waitReason = "upstream:admin";
    const normalized = normalizeCloudLedger(ledger);
    const facts = buildFacts({ entries: normalized.entries, prs: { 7: { state: "MERGED", mergeSha: sha("c") } }, onDelivery: { [sha("c")]: true }, meta: { at: LATE, batches: ["b"] } });
    assert.equal(facts.counts.waiting, 1);
    assert.equal(facts.counts.active, 1);
    assert.equal(ledger.closedAt, undefined);
  });

  test("R-13a 极简台账（只有 main 的 origin）：命令行只问 origin/main，不碰 integration；integration 台账问 origin/integration", () => {
    const run = (deliveryBase) => {
      const { b } = reportLedgers();
      b.deliveryBase = deliveryBase;
      const calls = [];
      const io = {
        read: () => JSON.stringify(b), mtime: () => T0, show: () => "", gh: () => JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } }),
        git: (args) => {
          calls.push(args.join(" "));
          if (args[0] === "merge-base") return "";
          return "";
        },
      };
      main(["--ledger", "b.json", "--at", LATE], { io, out: () => {}, err: () => {} });
      return calls.filter((call) => call.startsWith("merge-base"));
    };
    assert.deepEqual(run("main"), ["merge-base --is-ancestor " + MERGE + " origin/main"]);
    assert.deepEqual(run("integration"), ["merge-base --is-ancestor " + MERGE + " origin/integration"]);
  });

  test("R-13b 命令行的交付分支取 io.deliveryBase（delivery-base.mjs 的输出）：本地台账没记交付分支、极简档仓库也问 origin/main；读不出时退回台账里记的", () => {
    const run = (deliveryBase) => {
      const { b } = reportLedgers();
      b.deliveryBase = "integration";
      const calls = [];
      const io = {
        read: () => JSON.stringify(b), mtime: () => T0, show: () => "", gh: () => JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } }),
        git: (args) => { calls.push(args.join(" ")); return ""; },
        deliveryBase,
      };
      main(["--ledger", "b.json", "--at", LATE], { io, out: () => {}, err: () => {} });
      return calls.filter((call) => call.startsWith("merge-base"));
    };
    assert.deepEqual(run(() => "main"), ["merge-base --is-ancestor " + MERGE + " origin/main"]);
    assert.deepEqual(run(() => { throw new Error("tier unreadable"); }), ["merge-base --is-ancestor " + MERGE + " origin/integration"]);
    assert.deepEqual(run(() => "staging"), ["merge-base --is-ancestor " + MERGE + " origin/integration"], "不认识的输出不采用");
  });

  test("GitHub 整体读不了：缺证据写「全部条目（GitHub 读不了）」，报告照出", () => {
    const facts = build({ prs: null });
    assert.deepEqual(facts.gaps.map((gap) => [gap.ref, gap.text]), [["全部条目", "GitHub 读不了"]]);
    assert.match(renderFacts(facts), /- 全部条目：GitHub 读不了/);
  });
});

describe("命令行", () => {
  test("同一批输入换台账顺序，进程内两次输出逐字节相同；退出码 0；读不了任何台账退出 1；用法错退出 2", () => {
    const { a, b } = reportLedgers();
    const files = { "a.json": JSON.stringify(a), "b.json": JSON.stringify(b) };
    const io = {
      read: (file) => { if (!files[file]) throw new Error("missing"); return files[file]; }, mtime: () => T0, git: () => "",
      gh: (args) => JSON.stringify({ state: args[2] === "12" ? "MERGED" : "CLOSED", mergeCommit: args[2] === "12" ? { oid: MERGE } : null }),
      show: (spec) => { if (spec.endsWith("modules.json")) return JSON.stringify({ modules: [{ id: "foundation" }, { id: "shop" }, { id: "blog" }] }); return "- AI 代决：用了方案 B\n"; },
    };
    const run = (argv) => { const out = []; const code = main(argv, { io, out: (text) => out.push(text), err: () => {} }); return { code, text: out.join("") }; };
    const one = run(["--ledger", "a.json", "--ledger", "b.json", "--at", LATE, "--out", "-"]);
    const two = run(["--ledger", "b.json", "--ledger", "a.json", "--at", LATE, "--out", "-"]);
    assert.equal(one.code, 0);
    assert.equal(one.text, two.text);
    assert.match(one.text, /尚未启动/);
    assert.equal(run(["--ledger", "none.json"]).code, 1);
    assert.equal(run([]).code, 2);
    assert.equal(run(["--bogus"]).code, 2);
    assert.equal(run(["--ledger", "a.json", "--at", "later"]).code, 2);
  });

  test("夹具仓库里真实运行（假 gh 在 PATH 最前）：换台账顺序结果相同", { skip: process.platform === "win32" ? "假 gh 在 Windows 上起不来（Node 不经 .cmd 启动）：在 Linux 补跑" : false }, () => {
    const dir = fixture("cli");
    const { repo, bin } = buildFixture(dir);
    const env = { ...process.env, PATH: bin + ":" + process.env.PATH };
    const script = join(aiBin, "run-report.mjs");
    const run = (...files) => execFileSync("node", [script, ...files.flatMap((file) => ["--ledger", file]), "--at", LATE, "--out", "-"], { cwd: repo, env, encoding: "utf8" });
    assert.equal(run("a.json", "b.json"), run("b.json", "a.json"));
  });
});

// ── report-facts.sh（真实的 bash 与 git；缺少时整组 skip） ──
const probe = spawnSync("bash", ["-c", "command -v git >/dev/null && command -v awk >/dev/null && echo ok"], { encoding: "utf8" });
const bashSkip = probe.status === 0 && probe.stdout.trim() === "ok" ? false : "没有可用的 bash、git、awk";

describe("report-facts.sh", { skip: bashSkip }, () => {
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  function world(name) {
    const dir = fixture(name);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "docs"), { recursive: true });
    git(dir, "init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "docs", "plan.md"), "plan\n");
    // delivery.sh 的交付分支读自 origin/main 的 docs/tier.md（delivery-base.mjs）：仓库自己当自己的 origin
    writeFileSync(join(repo, "docs", "tier.md"), "tier: standard\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "remote", "add", "origin", repo);
    git(repo, "checkout", "-q", "-b", "report/2026-12-14");
    mkdirSync(join(repo, ".ai"), { recursive: true });
    cpSync(aiBin, join(repo, ".ai", "bin"), { recursive: true });
    git(repo, "add", ".ai");
    git(repo, "commit", "-q", "-m", "scripts");
    const facts = join(dir, "facts.md");
    writeFileSync(facts, renderFacts(build()));
    const sh = (...args) => spawnSync("bash", [posix(join(repo, ".ai", "bin", "report-facts.sh")), ...args], { cwd: repo, encoding: "utf8" });
    return { repo, facts, sh, status: () => git(repo, "status", "--porcelain", "--untracked-files=all").trim() };
  }

  test("R-11a install 写骨架与事实块；事实块没改时 check 退出 0", () => {
    const w = world("install");
    assert.equal(w.sh("install", "--from", w.facts).status, 0);
    const text = readFileSync(join(w.repo, "docs", "run-report.md"), "utf8");
    assert.ok(text.startsWith("# 总报告：2026-12-14\n\n> 一句话结论：（AI 待写）\n"));
    assert.ok(text.includes(readFileSync(w.facts, "utf8").trimEnd()));
    for (const heading of ["## 需要你决定", "## 替你做的决定里影响最大的 5 条", "## 其余"]) assert.ok(text.includes(heading));
    assert.equal(w.sh("check", "--from", w.facts).status, 0);
    assert.equal(w.status(), "?? docs/run-report.md");
  });

  test("R-11b 改事实块里一个字：check 退出 1；事实块没改但多了 src/x.ts：check 退出 1；reset 之后 check 退出 0，只剩 docs/run-report.md", () => {
    const w = world("reset");
    w.sh("install", "--from", w.facts);
    const file = join(w.repo, "docs", "run-report.md");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, original.replace("已合并 1", "已合并 9"));
    assert.equal(w.sh("check", "--from", w.facts).status, 1);
    writeFileSync(file, original);
    mkdirSync(join(w.repo, "src"), { recursive: true });
    writeFileSync(join(w.repo, "src", "x.ts"), "x\n");
    const extra = w.sh("check", "--from", w.facts);
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /other than docs\/run-report\.md/);
    assert.equal(w.sh("reset", "--from", w.facts).status, 0);
    assert.equal(w.sh("check", "--from", w.facts).status, 0);
    assert.equal(w.status(), "?? docs/run-report.md");
    const text = readFileSync(file, "utf8");
    assert.match(text, /AI 叙述没有生成，以事实表和批次摘要为准。/);
    assert.equal((text.match(/（AI 叙述没有生成）/g) ?? []).length, 3);
  });

  test("R-11c 不在 report/ 分支、事实文件缺失或没有完整事实块：退出 1，不改任何文件", () => {
    const w = world("guard");
    git(w.repo, "checkout", "-q", "-b", "feature/x");
    assert.equal(w.sh("install", "--from", w.facts).status, 1);
    git(w.repo, "checkout", "-q", "report/2026-12-14");
    assert.equal(w.sh("install", "--from", join(w.repo, "missing.md")).status, 1);
    writeFileSync(w.facts, "no block here\n");
    assert.equal(w.sh("install", "--from", w.facts).status, 1);
    assert.equal(w.status(), "");
    assert.equal(w.sh("frobnicate").status, 1);
  });

  // ── ③ AI 自己创建的提交：只看工作区状态看不见，要以 install 记下的起始提交为准 ──
  const head = (w) => git(w.repo, "rev-parse", "HEAD").trim();
  const aiCommit = (w, file, text, message) => {
    mkdirSync(join(w.repo, join(file, "..")), { recursive: true });
    writeFileSync(join(w.repo, file), text);
    git(w.repo, "add", file);
    git(w.repo, "commit", "-q", "-m", message);
  };
  // 从模板里运行 delivery.sh（它旁边有 delivery-base.mjs 和 .github/scripts/tier.mjs），工作目录是夹具仓库
  const delivery = (w, ...args) => spawnSync("bash", [posix(join(aiBin, "delivery.sh")), ...args], {
    cwd: w.repo, encoding: "utf8", env: { ...process.env, CEZ_BRANCH: "report/2026-12-14", CEZ_BASE: "integration" },
  });

  test("R-11d AI 自己 commit 了额外文件、工作区看上去干净：check 退出 1；reset 回到起始提交，额外提交消失，事实表重建", () => {
    const w = world("ai-commit");
    assert.equal(w.sh("install", "--from", w.facts).status, 0);
    const start = head(w);
    assert.equal(readFileSync(join(w.repo, ".git", "cezar-report-start"), "utf8").trim(), start);
    aiCommit(w, "src/x.ts", "x\n", "ai: sneaky");
    assert.equal(w.status(), "?? docs/run-report.md", "工作区状态里看不出额外提交");
    const check = w.sh("check", "--from", w.facts);
    assert.equal(check.status, 1);
    assert.match(check.stderr, /Commits other than docs\/run-report\.md/);
    assert.equal(w.sh("reset", "--from", w.facts).status, 0);
    assert.equal(head(w), start);
    assert.equal(w.sh("check", "--from", w.facts).status, 0);
    assert.equal(w.status(), "?? docs/run-report.md");
    assert.throws(() => readFileSync(join(w.repo, "src", "x.ts")), /ENOENT/);
    assert.match(readFileSync(join(w.repo, "docs", "run-report.md"), "utf8"), /AI 叙述没有生成/);
  });

  test("R-11e 提交历史里出现过额外文件、后来又删了（最终树干净）、或有合并提交：check 与 verify 都退出 1；只改报告的提交放行", () => {
    const w = world("history");
    w.sh("install", "--from", w.facts);
    const start = head(w);
    git(w.repo, "update-ref", "refs/remotes/origin/integration", start);
    const env = { ...process.env, CEZ_BASE: "integration" };
    const verify = () => spawnSync("bash", [posix(join(w.repo, ".ai", "bin", "report-facts.sh")), "verify"], { cwd: w.repo, encoding: "utf8", env });
    // 只改报告的提交：放行
    writeFileSync(join(w.repo, "docs", "run-report.md"), readFileSync(join(w.repo, "docs", "run-report.md"), "utf8").replace("（AI 待写）", "叙述"));
    git(w.repo, "add", "docs/run-report.md");
    git(w.repo, "commit", "-q", "-m", "report");
    assert.equal(w.sh("check", "--from", w.facts).status, 0);
    assert.equal(verify().status, 0, verify().stderr);
    // 加了又删：最终树和起点比只差报告，历史里有 src/x.ts
    aiCommit(w, "src/x.ts", "x\n", "ai: add");
    git(w.repo, "rm", "-q", "src/x.ts");
    git(w.repo, "commit", "-q", "-m", "ai: remove");
    assert.equal(git(w.repo, "diff", "--name-only", start + "...HEAD").trim(), "docs/run-report.md");
    assert.equal(w.sh("check", "--from", w.facts).status, 1);
    assert.equal(verify().status, 1);
    // 合并提交
    assert.equal(w.sh("reset", "--from", w.facts).status, 0);
    git(w.repo, "add", "docs/run-report.md");
    git(w.repo, "commit", "-q", "-m", "report");
    git(w.repo, "branch", "side", start);
    git(w.repo, "checkout", "-q", "side");
    git(w.repo, "commit", "-q", "--allow-empty", "-m", "side");
    git(w.repo, "checkout", "-q", "report/2026-12-14");
    git(w.repo, "merge", "-q", "--no-ff", "-m", "merge", "side");
    assert.equal(git(w.repo, "log", "--no-renames", "--format=", "--name-only", start + "..HEAD").trim(), "docs/run-report.md", "合并提交本身不列文件");
    assert.equal(w.sh("check", "--from", w.facts).status, 1);
    assert.match(verify().stderr, /Merge commits/);
  });

  test("R-11f verify：起始提交不在交付分支上、已提交的事实块被改、没有记录起始提交：都退出 1", () => {
    const w = world("verify");
    const env = { ...process.env, CEZ_BASE: "integration" };
    const run = (...args) => spawnSync("bash", [posix(join(w.repo, ".ai", "bin", "report-facts.sh")), ...args], { cwd: w.repo, encoding: "utf8", env });
    w.sh("install", "--from", w.facts);
    const start = head(w);
    git(w.repo, "update-ref", "refs/remotes/origin/integration", start);
    git(w.repo, "add", "docs/run-report.md");
    git(w.repo, "commit", "-q", "-m", "report");
    assert.equal(run("verify").status, 0);
    git(w.repo, "update-ref", "refs/remotes/origin/integration", git(w.repo, "rev-parse", "main").trim());
    assert.match(run("verify").stderr, /not on the delivery branch/);
    git(w.repo, "update-ref", "refs/remotes/origin/integration", start);
    aiCommit(w, "docs/run-report.md", readFileSync(join(w.repo, "docs", "run-report.md"), "utf8").replace("已合并 1", "已合并 9"), "tamper");
    assert.match(run("verify").stderr, /facts block/);
    rmSync(join(w.repo, ".git", "cezar-report-start"));
    for (const action of ["verify", "check", "reset"]) assert.equal(run(action, ...(action === "verify" ? [] : ["--from", w.facts])).status, 1, action);
    assert.equal(w.sh("install", "--from", w.facts).status, 0, "没有记录时 install 重新记");
    git(w.repo, "reset", "-q", "--hard", start);
  });

  test("R-11g delivery.sh validate report 把历史也核对：加了又删额外文件的分支不通过；干净的报告提交通过", () => {
    const w = world("delivery");
    w.sh("install", "--from", w.facts);
    const start = head(w);
    git(w.repo, "update-ref", "refs/remotes/origin/integration", start);
    aiCommit(w, "src/x.ts", "x\n", "ai: add");
    git(w.repo, "rm", "-q", "src/x.ts");
    git(w.repo, "commit", "-q", "-m", "ai: remove");
    git(w.repo, "add", "docs/run-report.md");
    git(w.repo, "commit", "-q", "-m", "report");
    const bad = delivery(w, "validate", "report");
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /Commits other than docs\/run-report\.md/);
    git(w.repo, "reset", "-q", "--hard", start);
    w.sh("reset", "--from", w.facts);
    git(w.repo, "add", "docs/run-report.md");
    git(w.repo, "commit", "-q", "-m", "report");
    const good = delivery(w, "validate", "report");
    assert.equal(good.status, 0, good.stdout + good.stderr);
  });

  test("没有 --from 时取 <git common dir>/cezar-report/<日期>.md", () => {
    const w = world("default");
    mkdirSync(join(w.repo, ".git", "cezar-report"), { recursive: true });
    cpSync(w.facts, join(w.repo, ".git", "cezar-report", "2026-12-14.md"));
    assert.equal(w.sh("install").status, 0);
    assert.equal(w.sh("check").status, 0);
  });

  test("debt.mjs 存在时文末追加它的输出；它失败就追加一行失败说明、不让命令失败", () => {
    const w = world("debt");
    writeFileSync(join(w.repo, ".ai", "bin", "debt.mjs"), "console.log('## 审查遗留\\n无');\n");
    w.sh("install", "--from", w.facts);
    assert.match(readFileSync(join(w.repo, "docs", "run-report.md"), "utf8"), /## 审查遗留\n无\n$/);
    // 失败的 debt.mjs 在起始提交里（install 之前就提交了）；reset 回到起始提交后它还在。
    const failing = world("debt-failing");
    writeFileSync(join(failing.repo, ".ai", "bin", "debt.mjs"), "console.error('boom'); process.exit(1);\n");
    git(failing.repo, "add", ".ai");
    git(failing.repo, "commit", "-q", "-m", "failing debt");
    assert.equal(failing.sh("install", "--from", failing.facts).status, 0);
    assert.equal(failing.sh("reset", "--from", failing.facts).status, 0);
    assert.match(readFileSync(join(failing.repo, "docs", "run-report.md"), "utf8"), /审查遗留生成失败：boom\n$/);
  });
});

test("图：report.failed → facts_only、facts_kept.fail → facts_only、facts_only.pass → commit，不再有 report.failed → log", async () => {
  const text = readFileSync(join(aiBin, "..", "cezar", "workflows", "final-report.yaml"), "utf8");
  const edges = [...text.matchAll(/\{ from: ([\w.]+), to: (\w+) \}/g)].map((match) => match[1] + " -> " + match[2]);
  for (const edge of ["scope.pass -> facts", "facts.pass -> report", "facts.fail -> log", "report.done -> facts_kept", "report.failed -> facts_only",
    "facts_kept.pass -> commit", "facts_kept.fail -> facts_only", "facts_only.pass -> commit", "facts_only.fail -> log"]) {
    assert.ok(edges.includes(edge), edge);
  }
  for (const gone of ["report.failed -> log", "scope.pass -> report", "report.done -> commit"]) assert.equal(edges.includes(gone), false, gone);
});
