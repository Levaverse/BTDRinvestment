// judge.mjs：返修时每轮审查要求修改之后的宏观判断（round），熔断之后、要停下等你之前的判断（next）。
// 文件读写用 local/test-fixtures/ 下的临时目录；git 和判断会话用注入的假 io，不起子进程。数据虚构。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CHOICE_TEXT, MAX_DECISIONS, applyRules, areaOf, cappedOptions, decisionFileOf, improving, insertUnderSection, judgeArgs, modelFor, openMusts,
  parseArgs, parseJudgeOutput, run, validateJudgement,
} from "../../../.ai/bin/judge.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const OTHER = "9".repeat(40);
const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

const must = (id, severity, path, extra = {}) => ({ id, kind: "must", severity, risk: "normal", path, summary: "意见 " + id, repro: "corepack pnpm test x", gate: "none", disposition: "open", ...extra });
const receipt = (headSha, verdict, findings, createdAt) => ({ schema: 1, headSha, verdict, findings, createdAt });

// 一个任务现场：rounds 是 [提交号, 结论, 意见] 的列表，按轮次写进 local/review/<任务>/r<k>/receipt.json。
function site(name, { branch = "module/rice-points", head = H2, rounds = [], dirty = "", gaps = false, replies = [], env = {}, files = {}, notifyScript = false, ancestors = [H1, H2, H3] } = {}) {
  const root = makeFixtureDir("judge-" + name);
  dirs.push(root);
  const task = branch.startsWith("stage-0") ? "stage-0" : branch.startsWith("fix/") ? branch.replace(/^fix\/(.+)-(\d+)$/, "$1-fix-$2") : branch.slice("module/".length);
  for (const prompt of ["macro-view.md", "predict-reply.md"]) {
    mkdirSync(join(root, ".ai", "prompts"), { recursive: true });
    writeFileSync(join(root, ".ai", "prompts", prompt), readFileSync(join(TEMPLATE, ".ai", "prompts", prompt), "utf8"));
  }
  rounds.forEach(([sha, verdict, findings], i) => {
    const dir = join(root, "local", "review", task, "r" + (i + 1));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "receipt.json"), JSON.stringify(receipt(sha, verdict, findings, `2026-12-29T0${i}:00:00Z`)));
  });
  for (const [path, text] of Object.entries({ "docs/tier.md": "tier: high\n", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const calls = [];
  const printed = [];
  const queue = [...replies];
  const io = {
    root, platform: "linux", env: { HOME: join(root, "home"), ...env }, now: () => new Date("2026-12-29T06:30:00Z"),
    print: (line) => printed.push(line),
    exists: (p) => notifyScript && p.endsWith(join("cezar-bin", "notify.sh")),
    git(args) {
      const line = args.join(" ");
      if (line === "rev-parse --abbrev-ref HEAD") return branch + "\n";
      if (line === "rev-parse HEAD") return head + "\n";
      if (line === "status --porcelain") return dirty;
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        if (ancestors.includes(args[2]) && args[3] === head) return "";
        throw new Error("not an ancestor");
      }
      if (args[0] === "cat-file") {
        if (gaps) return "";
        throw new Error("missing");
      }
      throw new Error("unexpected git " + line);
    },
    spawn(command, args, opts = {}) {
      calls.push({ command, args, input: opts.input });
      if (command === "bash") return { status: 0, stdout: "", stderr: "", signal: null, error: null };
      const reply = queue.length ? queue.shift() : "";
      return typeof reply === "object" ? reply : { status: 0, stdout: reply, stderr: "", signal: null, error: null };
    },
  };
  const read = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  const history = () => JSON.parse(read(`local/judge/${task}/history.json`) ?? '{"entries":[]}').entries;
  return { io, root, task, calls, printed, read, history, judgeCalls: () => calls.filter((c) => c.command !== "bash") };
}

const reply = (value, prose = "1. 第一版目标：……\n2. ……") => prose + "\nJUDGE: " + JSON.stringify(value) + "\n";
const P2 = [must("C2-F1", "P2", "e2e/acceptance/pay.spec.ts"), must("C3-F1", "P2", "docs/stage0-report.md")];
const twoChanges = [[H1, "changes", [must("F1", "P1", "src/ledger.ts"), ...P2]], [H2, "changes", P2]];

describe("参数、型号、文件位置", () => {
  test("J-01 round|next 加 --author；决策文件按分支定；型号默认 Claude Code 用 sonnet、Codex 不指定，JUDGE_MODEL 优先且要安全", () => {
    assert.deepEqual(parseArgs(["round", "--author", "anthropic"]), { cmd: "round", author: "anthropic" });
    assert.match(parseArgs(["next"]).error, /--author/);
    assert.match(parseArgs(["stop", "--author", "openai"]).error, /round 或 next/);
    assert.match(parseArgs(["next", "--author", "openai", "--x"]).error, /不认识/);
    assert.equal(decisionFileOf("stage-0"), "docs/stage0-report.md");
    assert.equal(decisionFileOf("module/rice-points"), "docs/decisions/rice-points.md");
    assert.equal(decisionFileOf("fix/rice-points-2"), "docs/decisions/rice-points.md");
    assert.equal(decisionFileOf("main"), null);
    assert.deepEqual(modelFor("claude", {}), { model: "sonnet" });
    assert.deepEqual(modelFor("codex", {}), { model: null });
    assert.deepEqual(modelFor("codex", { JUDGE_MODEL: "gpt-small" }), { model: "gpt-small" });
    assert.match(modelFor("claude", { JUDGE_MODEL: "--dangerous" }).error, /不能以 -/);
    assert.match(modelFor("claude", { JUDGE_MODEL: "a;b" }).error, /只能用/);
    const claude = judgeArgs("claude", "sonnet");
    assert.ok(claude.includes("--disallowedTools") && claude.at(-2) === "--model" && claude.at(-1) === "sonnet", "只读参数加型号");
    // 本项目审查调 codex 固定了型号和推理强度（review-run.mjs 的 CLI_ARGS.codex，E1 的 #21）：不另指定型号时照用；另指定时只留一个 -m
    assert.deepEqual(judgeArgs("codex", "gpt-small"), ["exec", "-c", "model_reasoning_effort=high", "--sandbox", "read-only", "-m", "gpt-small", "-"]);
    assert.deepEqual(judgeArgs("codex", null), ["exec", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high", "--sandbox", "read-only", "-"]);
  });
  test("J-02 不在任务分支上 → 退出 2，不调用", async () => {
    const s = site("off-branch", { branch: "main" });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 2);
    assert.match(s.printed.at(-1), /不在任务分支/);
    assert.equal(s.calls.length, 0);
  });
});

describe("round：返修中每轮的宏观判断", () => {
  test("J-03 第 1 次审查要求修改：照意见修，不调用判断会话，退出 0", async () => {
    const s = site("round-first", { head: H1, rounds: [[H1, "changes", P2]] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 0);
    assert.equal(s.judgeCalls().length, 0);
    assert.match(s.read("local/judge/rice-points/instruction.md"), /第 1 次审查要求修改/);
  });
  test("J-04 第 2 次起：新开会话（Claude Code + sonnet，只读）带宏观视角提示词和审查记录；继续修 → 退出 0，改判条件写进 instruction.md，仓库文件不动", async () => {
    const s = site("round-continue", { rounds: twoChanges, replies: [reply({ choice: "continue", reason: "还有核心代码的问题", until: "只剩测试措辞时" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 0);
    const [call] = s.judgeCalls();
    assert.equal(call.command, "claude");
    assert.ok(call.args.includes("--model") && call.args.includes("sonnet"));
    for (const text of ["## 先回答这五个问题", "第 2 次审查要求修改之后", "第 1 轮（提交 111111111111", "必修 3 条（P1 1、P2 2、P3 0；落在 核心代码 1、测试 1、文档和脚本 1）",
      "最近一轮还没关的必修项 2 条，其中 P1 或 risk 为 high 的 0 条", "local/review/rice-points/latest.md", "第 0 节的“第一版目标”", "JUDGE: {\"choice\":\"continue\""]) {
      assert.ok(call.input.includes(text), text);
    }
    assert.ok(!call.input.includes("预判使用者的回复"), "round 只用宏观视角");
    assert.match(s.read("local/judge/rice-points/instruction.md"), /继续修[\s\S]*只剩测试措辞时/);
    assert.equal(s.read("docs/decisions/rice-points.md"), null, "继续修不动仓库里的文件");
    assert.equal(s.history().at(-1).choice, "continue");
  });
  test("J-05 换个修法：思路写进 instruction.md，并让修复的人把这一条记进决策文件；退出 0", async () => {
    const s = site("round-change", { rounds: twoChanges, replies: [reply({ choice: "change", reason: "同一处改来改去", instruction: "先把金额统一成分再改比较" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 0);
    const text = s.read("local/judge/rice-points/instruction.md");
    assert.ok(text.includes("新的修复思路：先把金额统一成分再改比较") && text.includes("docs/decisions/rice-points.md") && text.includes("以“AI 代你决定”开头"));
    assert.equal(s.read("docs/decisions/rice-points.md"), null);
  });
  test("J-06 先往前走（板块，只剩 P2）：退出 10；决策文件加“AI 代你决定”一节和剩余必修；stop.md 写明不用回复；本地发不出提醒就在终端说", async () => {
    const s = site("round-move", { rounds: twoChanges, files: { "docs/decisions/rice-points.md": "# rice-points\n\n## 进度\n\n- 做完了 A\n" },
      replies: [reply({ choice: "move_on", reason: "只剩测试措辞", instruction: "这块推迟到下一批，E1c 会成批检验测试" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 10);
    const file = s.read("docs/decisions/rice-points.md");
    assert.ok(file.startsWith("# rice-points\n\n## 进度\n\n- 做完了 A\n\n## AI 代你决定\n\n- AI 代你决定（2026-12-29T06:30:00Z，返修中的宏观判断）：先往前走：这一块推迟到下一批"), file);
    assert.ok(file.includes("撤回：续做时选“重做”，接着修。") && file.includes("  - C2-F1 P2 e2e/acceptance/pay.spec.ts：意见 C2-F1"));
    assert.ok(s.read("local/judge/rice-points/stop.md").includes("★ 推迟到下一批（不用回复）"));
    assert.ok(s.printed.some((line) => line.includes("提醒没发出")));
  });
  test("J-07 底线：还有 P1（或 risk 为 high）时选先往前走 → 改成继续修，退出 0，决策文件不动", async () => {
    const rounds = [[H1, "changes", P2], [H2, "changes", [must("F9", "P2", "src/pay.ts", { risk: "high" })]]];
    const s = site("round-p1", { rounds, replies: [reply({ choice: "move_on", reason: "差不多了", instruction: "先往前" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 0);
    assert.ok(s.printed.some((line) => line.includes("还有 1 条 P1 或 risk 为 high 的必修项（F9）") && line.includes("改成继续修")));
    assert.equal(s.history().at(-1).choice, "continue");
    assert.equal(s.read("docs/decisions/rice-points.md"), null);
  });
  test("J-08 地基：先往前走 → 退出 10，交接说明里记剩余必修，撤回办法写进 E1b；有 docs/contract-gaps.md（E1b 之后）时改成继续修", async () => {
    const s = site("round-foundation", { branch: "stage-0", rounds: twoChanges, files: { "docs/stage0-report.md": "# 地基报告\n" },
      replies: [reply({ choice: "move_on", reason: "E1b、E1c 还要改地基", instruction: "交出草稿进 E1b" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 10);
    const report = s.read("docs/stage0-report.md");
    assert.ok(report.includes("先往前走：交出地基草稿，进 E1b") && report.includes("E1b 的地基返修一起修") && report.includes("地基先修到审查通过再进 E1b"));
    assert.equal(s.read("local/judge/stage-0/stop.md"), null, "地基先往前走是交接，不是停下");
    const later = site("round-foundation-gaps", { branch: "stage-0", gaps: true, rounds: twoChanges, replies: [reply({ choice: "move_on", reason: "x", instruction: "y" })] });
    assert.equal(await run(["round", "--author", "anthropic"], later.io), 0);
    assert.ok(later.printed.some((line) => line.includes("E1b 之后的地基返修要审到通过")));
    assert.ok(later.judgeCalls()[0].input.includes("这一次不能选“先往前走”：E1b 之后的地基返修要审到通过"), "事先告诉判断会话");
  });
  test("J-08b 驾驶舱里的地基返修分支 stage-0-<后缀>：任务仍是 stage-0，决定记进 docs/stage0-report.md", async () => {
    const s = site("round-repair-branch", { branch: "stage-0-81ab164f", rounds: twoChanges, files: { "docs/stage0-report.md": "# 地基报告\n" },
      replies: [reply({ choice: "move_on", reason: "E1c 还要改地基", instruction: "交出草稿" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 10);
    assert.ok(s.read("docs/stage0-report.md").includes("先往前走：交出地基草稿，进 E1b"));
    assert.ok(s.judgeCalls()[0].input.includes("local/review/stage-0/latest.md"));
  });
  test("J-09 两次都没按格式回（第二次带提示）→ 退出 20，照常继续修；当前提交没被审过时直接继续修", async () => {
    const s = site("round-format", { rounds: twoChanges, replies: ["没有收尾", reply({ choice: "later", reason: "x" })] });
    assert.equal(await run(["round", "--author", "anthropic"], s.io), 20);
    assert.equal(s.judgeCalls().length, 2);
    assert.ok(s.judgeCalls()[1].input.includes("上一次的回复没有按格式收尾（missing）"));
    assert.match(s.read("local/judge/rice-points/instruction.md"), /没做成，照审查意见修/);
    assert.equal(s.history().at(-1).failed, true);
    const stale = site("round-stale", { head: H3, rounds: twoChanges });
    assert.equal(await run(["round", "--author", "anthropic"], stale.io), 0);
    assert.equal(stale.judgeCalls().length, 0);
  });
});

describe("next：熔断之后、要停下等你之前", () => {
  test("J-10 失败熔断（工作区有改动）：提示词带宏观视角和预判回复两页、写明失败熔断；不能先往前走 → 改成换个修法；记进决策文件，退出 0", async () => {
    const s = site("next-failure", { rounds: twoChanges, dirty: " M src/ledger.ts\n",
      replies: [reply({ choice: "move_on", novice: "你看着办", reason: "x", instruction: "y" })] });
    assert.equal(await run(["next", "--author", "openai"], s.io), 0);
    const [call] = s.judgeCalls();
    assert.equal(call.command, "codex");
    for (const text of ["## 先回答这五个问题", "# 预判使用者的回复", "失败熔断", "已经自己决定了 0 次（上限 2 次", "这一次不能选“先往前走”：工作区有没提交的改动"]) assert.ok(call.input.includes(text), text);
    assert.equal(s.history().at(-1).choice, "retry");
    assert.ok(s.read("docs/decisions/rice-points.md").includes("熔断之后）：换个修法，再修一轮"));
    assert.match(s.read("local/judge/rice-points/instruction.md"), /照最近一次失败的输出和审查意见修/);
  });
  test("J-11 审查熔断：换个修法 → 退出 0；等一等再试 → 退出 3；先往前走（地基）→ 退出 10；停下问你 → 退出 11，stop.md 有问题、恰好一个 ★ 和新手的回答", async () => {
    const retry = site("next-retry", { rounds: twoChanges, replies: [reply({ choice: "retry", novice: "好", reason: "思路打转", instruction: "换成先写失败用例" })] });
    assert.equal(await run(["next", "--author", "anthropic"], retry.io), 0);
    assert.ok(retry.judgeCalls()[0].input.includes("审查熔断"));
    assert.match(retry.read("local/judge/rice-points/instruction.md"), /换成先写失败用例/);
    const wait = site("next-wait", { rounds: twoChanges, replies: [reply({ choice: "wait", novice: "好", reason: "测试库连不上" })] });
    assert.equal(await run(["next", "--author", "anthropic"], wait.io), 3);
    assert.ok(wait.read("docs/decisions/rice-points.md").includes("等一等再试") && wait.read("docs/decisions/rice-points.md").includes("不用等，接着修"));
    const move = site("next-move", { branch: "stage-0", rounds: twoChanges, files: { "docs/stage0-report.md": "# 报告\n" },
      replies: [reply({ choice: "move_on", novice: "照推荐", reason: "后面还要改", instruction: "进 E1b" })] });
    assert.equal(await run(["next", "--author", "anthropic"], move.io), 10);
    assert.ok(move.read("docs/stage0-report.md").includes("熔断之后）：先往前走：交出地基草稿，进 E1b"));
    const ask = site("next-ask", { rounds: twoChanges,
      replies: [reply({ choice: "ask", novice: "这个功能不要了", reason: "要不要这个功能查不到", question: "积分要不要能转给别人？", options: ["★ 先不做转让", "要做转让"] })] });
    assert.equal(await run(["next", "--author", "anthropic"], ask.io), 11);
    const stop = ask.read("local/judge/rice-points/stop.md");
    assert.ok(stop.includes("积分要不要能转给别人？") && stop.includes("  - ★ 先不做转让") && stop.includes("新手使用者可能怎么回：这个功能不要了"));
    assert.equal(ask.read("docs/decisions/rice-points.md"), null, "停下问你时不记 AI 代你决定");
  });
  test("J-12 每个任务最多自己决定 2 次：第 3 次不调用，退出 11；在变好时 ★ 是“再给 2 轮”；重做（旧提交不是祖先）不算数", async () => {
    const history = { schema: 1, entries: [{ mode: "next", head: H1, choice: "retry" }, { mode: "round", head: H1, choice: "change" }, { mode: "next", head: H2, choice: "wait" }] };
    const files = { "local/judge/rice-points/history.json": JSON.stringify(history) };
    const s = site("next-capped", { rounds: [[H1, "changes", [must("A", "P2", "a"), must("B", "P2", "b"), must("C", "P2", "c")]], [H2, "changes", [must("A", "P2", "a")]]], files });
    assert.equal(await run(["next", "--author", "anthropic"], s.io), 11);
    assert.equal(s.judgeCalls().length, 0);
    assert.ok(s.read("local/judge/rice-points/stop.md").includes("★ 再给 2 轮"));
    assert.equal(s.history().at(-1).capped, true);
    const redo = site("next-redo", { rounds: twoChanges, files, ancestors: [H2], replies: [reply({ choice: "retry", novice: "好", reason: "x", instruction: "y" })] });
    assert.equal(await run(["next", "--author", "anthropic"], redo.io), 0, "旧尝试的判断不占这一次的次数");
    assert.ok(redo.judgeCalls()[0].input.includes("已经自己决定了 1 次"));
    assert.equal(MAX_DECISIONS, 2);
  });
  test("J-13 判断会话起不来 → 退出 20，stop.md 给新手选项（按停下问你处理）；有转发脚本时用 ai-decided 发提醒", async () => {
    const s = site("next-down", { rounds: twoChanges, replies: [{ status: 1, stdout: "", stderr: "x", signal: null, error: null }, { status: null, stdout: "", stderr: "", signal: "SIGTERM", error: null }] });
    assert.equal(await run(["next", "--author", "anthropic"], s.io), 20);
    assert.ok(s.read("local/judge/rice-points/stop.md").includes("★ 推迟到下一批，先做别的板块"));
    const sent = site("next-notify", { rounds: twoChanges, notifyScript: true, replies: [reply({ choice: "wait", novice: "好", reason: "网络" })] });
    assert.equal(await run(["next", "--author", "anthropic"], sent.io), 3);
    const bash = sent.calls.find((c) => c.command === "bash");
    assert.deepEqual(bash.args.slice(1), ["rice-points", "ai-decided"]);
    assert.ok(!sent.printed.some((line) => line.includes("提醒没发出")));
  });
});

describe("纯函数", () => {
  test("J-14 回复格式：最后一行 JUDGE: {...}；必填字段按选择不同；控制字符、超长、★ 不是恰好一个都算格式不对", () => {
    assert.deepEqual(parseJudgeOutput("无", "round").errors, ["missing"]);
    assert.deepEqual(parseJudgeOutput("JUDGE: {oops", "round").errors, ["json"]);
    assert.deepEqual(parseJudgeOutput(reply({ choice: "continue", reason: "r" }), "round").errors, ["until"]);
    assert.deepEqual(validateJudgement({ choice: "change", reason: "r" }, "round").errors, ["instruction"]);
    assert.deepEqual(validateJudgement({ choice: "retry", reason: "r", instruction: "i" }, "next").errors, ["novice"]);
    assert.deepEqual(validateJudgement({ choice: "ask", reason: "r", novice: "n", question: "q", options: ["★ a", "★ b"] }, "next").errors, ["options"]);
    assert.deepEqual(validateJudgement({ choice: "ask", reason: "r", novice: "n", question: "q", options: ["只有一个"] }, "next").errors, ["options"]);
    assert.deepEqual(validateJudgement({ choice: "wait", reason: "a\nb", novice: "n" }, "next").errors, ["reason"]);
    assert.deepEqual(validateJudgement({ choice: "wait", reason: "x".repeat(401), novice: "n" }, "next").errors, ["reason"]);
    assert.deepEqual(validateJudgement({ choice: "continue", reason: "r", until: "u" }, "next").errors, ["choice", "novice"]);
    const ok = validateJudgement({ choice: "ask", reason: "r", novice: "n", question: "q", options: [" ★ a ", "b"] }, "next");
    assert.deepEqual(ok.value.options, ["★ a", "b"]);
    assert.equal(CHOICE_TEXT.move_on, "先往前走");
  });
  test("J-15 底线、分布、变好、选项、插入一节", () => {
    const rule = { ok: true, why: "" };
    assert.equal(applyRules({ choice: "move_on", reason: "r", instruction: "i" }, { mode: "next", blockers: [], rule }).choice, "move_on");
    assert.equal(applyRules({ choice: "move_on", reason: "r", instruction: "i" }, { mode: "next", blockers: [{ id: "F1" }], rule }).instruction, "先修这几条：F1。照最近一次失败的输出和审查意见修。");
    assert.equal(applyRules({ choice: "move_on", reason: "r" }, { mode: "round", blockers: [], rule: { ok: false, why: "w" } }).coerced, "w");
    assert.deepEqual(["src/a.ts", "e2e/x.spec.ts", "src/a.test.ts", "docs/r.md", ".github/x.yml", "e2e/fixtures/s.json"].map(areaOf), ["核心代码", "测试", "测试", "文档和脚本", "文档和脚本", "测试"]);
    const r = (n, verdict = "changes") => ({ receipt: { verdict, findings: Array.from({ length: n }, (_, i) => must("F" + i, "P2", "a")) } });
    assert.equal(improving([r(5), r(3), r(1)]), true);
    assert.equal(improving([r(4), r(2), r(2)]), false);
    assert.equal(improving([r(4), r(0, "approve"), r(2)]), true, "只看要求修改的轮次");
    assert.equal(cappedOptions("module", false)[0], "★ 推迟到下一批，先做别的板块");
    assert.ok(cappedOptions("foundation", false)[0].startsWith("★ 换个简单做法") && !cappedOptions("foundation", false).some((o) => o.includes("推迟")), "地基没法推迟");
    for (const options of [cappedOptions("module", true), cappedOptions("foundation", true), cappedOptions("foundation", false)]) assert.equal(options.filter((o) => o.startsWith("★")).length, 1);
    assert.equal(insertUnderSection("", "- a"), "## AI 代你决定\n\n- a\n");
    assert.equal(insertUnderSection("# t\n", "- a"), "# t\n\n## AI 代你决定\n\n- a\n");
    assert.equal(insertUnderSection("# t\n\n## AI 代你决定\n\n- old\n\n## 尾\n\ny\n", "- new"), "# t\n\n## AI 代你决定\n\n- old\n- new\n\n## 尾\n\ny\n");
    assert.equal(insertUnderSection("## AI 代你决定\n", "- a"), "## AI 代你决定\n\n- a\n");
  });
  test("J-16 一轮的必修项：回执里的加上分块记录里的（回执放不下丢掉的），去重；不是 open 的不算", () => {
    const dir = makeFixtureDir("judge-open-musts");
    dirs.push(dir);
    const kept = must("C2-F1", "P2", "src/a.ts");
    writeFileSync(join(dir, "chunks.json"), JSON.stringify({ schema: 1, chunks: [{ id: "c2", findings: [kept, must("C2-F2", "P1", "src/b.ts")] }, { id: "c3", findings: [] }] }));
    const musts = openMusts({ dir, receipt: { findings: [kept, must("X", "P3", "c", { disposition: "dismissed" }), { id: "S1", kind: "suggest" }] } });
    assert.deepEqual(musts.map((m) => m.id), ["C2-F1", "C2-F2"]);
  });
});
