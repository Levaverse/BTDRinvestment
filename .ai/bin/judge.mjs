#!/usr/bin/env node
// 判断下一步（手册 3.1c"要停下等你之前"、3.4 第 5 条）：返修时每轮审查要求修改之后、熔断之后、要停下等你之前，新开一个会话判断下一步，
// 省掉"你只会回一句照推荐"的等待。用干活这一款命令行（同一家 AI）的另一个型号，只读调用。两条策略的原文在 .ai/prompts/：
// macro-view.md（宏观视角：还值得在这里修吗，只用在返修）、predict-reply.md（预判你的回复：所有要停下等你的地方）。
//
//   node .ai/bin/judge.mjs round --author <家族>   返修时，审查要求修改之后、复现核对之前运行。第 1 次审查要求修改时直接"继续修"，不调用。
//   node .ai/bin/judge.mjs next  --author <家族>   失败熔断、审查熔断、审查结论要人看、复现和仲裁用完之后运行，不直接停下等你。
//
// 在任务分支（stage-0 或驾驶舱给地基返修开的 stage-0-<后缀>、module/<板块ID>、fix/<板块ID>-<序号>）的工作树根目录运行。家族就是干活这一款：Claude Code 写 anthropic，Codex 写 openai。
// 型号：环境变量 JUDGE_MODEL；不设时 Claude Code 用 sonnet，Codex 不指定（用它自己的默认型号，等于同一型号新开会话）【待验证】。
// 读：local/review/<任务>/ 每一轮的回执、latest.md 和分块记录；docs/plan.md、docs/requirements.md、docs/questionnaire.md、docs/tier.md、决策文件；上一次的判断。
// 写：local/judge/<任务>/history.json（每次一条）、instruction.md（给修复的人：照原思路修，或新的修复思路）、stop.md（要停下时给写说明的人：要你定什么、
//   选项；每次运行先删掉上一次的）、每次的提示词和回复。next 选了换个修法、等一等再试、先往前走，round 选了先往前走时，在决策文件末尾"## AI 代你决定"下追加一条
//   （板块 docs/decisions/<板块ID>.md，地基 docs/stage0-report.md）；round 选继续修、换个修法时不动仓库里的文件（复现和仲裁之前工作区要保持干净），
//   换个修法由修复的人照 instruction.md 记进决策文件。做了决定就试着发一条提醒（~/cezar-bin/notify.sh，事件名 ai-decided）；本地版没有它，在终端说。
// 写死的底线（本脚本核对，不靠判断）：
//   - 最近一轮审查还有没关的 P1 必修项，或 risk 为 high 的必修项（钱、权限、真实外呼、迁移、受保护验收）时，不能"先往前走"；
//   - "先往前走"只在被审提交上、工作区干净时可选（本地检查、CI 没过时只能修或问你）；地基里已有 docs/contract-gaps.md（E1b 之后）时，
//     地基不能"先往前走"：合并进 main 之前要审查通过；
//   - next 每个任务最多自己决定 2 次（换个修法、等一等再试、先往前走都算），第 3 次不调用，直接停下问你；
//   - 判断会话两次都起不来或没按格式回：round 照常继续修，next 停下问你（和以前一样）。
// 退出码：round：0 继续修（换个修法也是 0，思路在 instruction.md）；10 先往前走；2 用法错误或不在任务分支；20 出错（按继续修处理）。
//         next：0 换个修法再修一轮；3 等一等再试；10 先往前走；11 停下问你；2 用法错误或不在任务分支；20 出错（按停下问你处理）。
// 导入本文件没有副作用。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ARG_SAFE, CLI_ARGS, CLI_OF_FAMILY, buildCommand, defaultIo, isFoundationBranch, priorRounds, taskOf } from "./review-run.mjs";

export const MAX_DECISIONS = 2;
export const ROUND_CHOICES = Object.freeze(["continue", "change", "move_on"]);
export const NEXT_CHOICES = Object.freeze(["retry", "wait", "move_on", "ask"]);
export const CHOICE_TEXT = Object.freeze({
  continue: "继续修", change: "换个修法", move_on: "先往前走", retry: "换个修法，再修一轮", wait: "等一等再试", ask: "停下问你",
});
export const DEFAULT_MODEL = Object.freeze({ claude: "sonnet", codex: null });
export const LIMITS = Object.freeze({ reason: 400, instruction: 1200, until: 300, novice: 200, question: 300, option: 120 });
export const PROMPTS = Object.freeze({ macro: ".ai/prompts/macro-view.md", reply: ".ai/prompts/predict-reply.md" });
export const EXIT = Object.freeze({ go: 0, usage: 2, wait: 3, moveOn: 10, ask: 11, error: 20 });
const COUNTED = new Set(["retry", "wait", "move_on"]);
const FAMILIES = Object.freeze(Object.keys(CLI_OF_FAMILY));
const CONTROL = /[\u0000-\u001f\u007f]/;
const USAGE = "用法：node .ai/bin/judge.mjs round|next --author anthropic|openai";
const SECTION = "## AI 代你决定";

// ───────── 小工具 ─────────

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
const writeText = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const tryGit = (io, args) => {
  try {
    return io.git(args);
  } catch {
    return null;
  }
};
const short = (sha) => String(sha ?? "").slice(0, 12);
const stamp = (io) => io.now().toISOString().replace(/\.\d+Z$/, "Z");
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

// ───────── 参数与现场 ─────────

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== "round" && cmd !== "next") return { error: "第一个参数是 round 或 next" };
  let author = null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--author" && i + 1 < rest.length) author = rest[(i += 1)];
    else return { error: "不认识的参数 " + rest[i] };
  }
  if (!FAMILIES.includes(author)) return { error: "--author 写 " + FAMILIES.join(" 或 ") };
  return { cmd, author };
}

// 决策文件：地基写进交接说明（驾驶舱里的地基返修分支 stage-0-<后缀> 也是），板块和返修写进各自的决策文件。
export function decisionFileOf(branch) {
  if (isFoundationBranch(branch)) return "docs/stage0-report.md";
  const module = /^module\/([a-z0-9][a-z0-9-]*)$/.exec(branch);
  if (module) return `docs/decisions/${module[1]}.md`;
  const fix = /^fix\/([a-z0-9][a-z0-9-]*)-([1-9][0-9]*)$/.exec(branch);
  if (fix) return `docs/decisions/${fix[1]}.md`;
  return null;
}

// 判断用的型号：JUDGE_MODEL 优先；要能安全拼进命令行，且不以 - 开头。
export function modelFor(cli, env = {}) {
  const chosen = typeof env.JUDGE_MODEL === "string" && env.JUDGE_MODEL.trim() !== "" ? env.JUDGE_MODEL.trim() : DEFAULT_MODEL[cli];
  if (chosen === null) return { model: null };
  if (!ARG_SAFE.test(chosen) || chosen.startsWith("-") || chosen.length > 80) return { error: "JUDGE_MODEL 只能用字母、数字和 . _ - :，不能以 - 开头" };
  return { model: chosen };
}

// 只读调用的参数：审查用的那一套只读参数，再加型号。
export function judgeArgs(cli, model) {
  if (cli === "claude") return [...CLI_ARGS.claude, ...(model ? ["--model", model] : [])];
  const base = [...CLI_ARGS.codex];
  if (!model) return base;
  // 本项目的 CLI_ARGS.codex 固定了审查型号（-m …，E1 的 #21）；判断另指定型号时去掉那一对，命令行里只留一个 -m。
  const at = base.indexOf("-m");
  if (at >= 0) base.splice(at, 2);
  return [...base.slice(0, -1), "-m", model, base.at(-1)];
}

// 测试代码、文档和脚本、其余算核心代码（只为给判断一个粗略的分布）。
export function areaOf(path) {
  const p = String(path ?? "").toLowerCase();
  if (/(^|\/)(e2e|tests?|__tests__|fixtures?|specs?)(\/|$)|\.(test|spec)\.[a-z0-9]+$/.test(p)) return "测试";
  if (/\.(md|txt)$/.test(p) || /^(docs|\.github|\.ai|scripts|stage0)\//.test(p)) return "文档和脚本";
  return "核心代码";
}

// 一轮审查里还没关的必修项：回执里的，加上分块审查记录里（回执放不下而丢掉的也在那里）的，按 id、路径、摘要去重。
export function openMusts(round) {
  const out = new Map();
  const add = (item) => {
    if (!item || typeof item !== "object" || item.kind !== "must") return;
    if (item.disposition !== undefined && item.disposition !== "open") return;
    const key = [item.id, item.path, item.summary].map(String).join("\0");
    if (!out.has(key)) out.set(key, { id: String(item.id ?? ""), severity: String(item.severity ?? ""), risk: String(item.risk ?? ""), path: String(item.path ?? ""), summary: oneLine(item.summary) });
  };
  for (const item of round?.receipt?.findings ?? []) add(item);
  const chunks = round?.dir ? readJson(join(round.dir, "chunks.json")) : null;
  for (const chunk of chunks?.chunks ?? []) for (const item of chunk?.findings ?? []) add(item);
  return [...out.values()];
}

export const blockersOf = (musts) => musts.filter((item) => item.severity === "P1" || item.risk === "high");

// 必修数一轮比一轮少（最近三轮要求修改的，至少两轮）：用来决定停下时给不给"再给 2 轮"。
export function improving(rounds) {
  const counts = rounds.filter((r) => r.receipt.verdict === "changes").slice(-3).map((r) => openMusts(r).length);
  return counts.length >= 2 && counts.every((n, i) => i === 0 || n < counts[i - 1]);
}

function gather(io) {
  const branch = tryGit(io, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() ?? "";
  const head = tryGit(io, ["rev-parse", "HEAD"])?.trim() ?? "";
  const decisionFile = decisionFileOf(branch);
  if (!decisionFile || !/^[0-9a-f]{40}$/.test(head)) return { error: "不在任务分支上（要在 stage-0、module/<板块ID> 或 fix/<板块ID>-<序号> 上运行）" };
  const foundation = isFoundationBranch(branch);
  const task = foundation ? "stage-0" : taskOf(branch);
  const status = tryGit(io, ["status", "--porcelain"]);
  const rounds = priorRounds(io, task, head);
  const latest = rounds.at(-1) ?? null;
  const dir = join(io.root, "local", "judge", task);
  const history = (readJson(join(dir, "history.json"))?.entries ?? [])
    .filter((entry) => entry && (entry.head === head || tryGit(io, ["merge-base", "--is-ancestor", String(entry.head), head]) !== null));
  const tier = /^tier:\s*([a-z]+)\s*$/m.exec(readText(join(io.root, "docs", "tier.md")) ?? "")?.[1] ?? "未选定";
  return {
    branch, head, task, decisionFile, dir, rounds, latest, history, tier,
    kind: foundation ? "foundation" : "module",
    clean: status !== null && status.trim() === "",
    atReviewed: Boolean(latest && latest.receipt.headSha === head),
    hasGaps: tryGit(io, ["cat-file", "-e", head + ":docs/contract-gaps.md"]) !== null,
  };
}

// "先往前走"能不能选：这几条由脚本核对，判断会话说了也不算。
export function moveOnRule(ctx) {
  if (!ctx.atReviewed) return { ok: false, why: "当前提交还没审查过（本地检查、CI 或合并没过），只能修或问使用者" };
  if (!ctx.clean) return { ok: false, why: "工作区有没提交的改动，只能修或问使用者" };
  if (ctx.kind === "foundation" && ctx.hasGaps) return { ok: false, why: "E1b 之后的地基返修要审到通过：合并进 main 之前没有“先往前走”" };
  return { ok: true, why: "" };
}

// ───────── 提示词 ─────────

function roundLines(rounds, now) {
  const lines = rounds.map((r) => {
    const musts = openMusts(r);
    const by = (key, values) => values.map((v) => `${v} ${musts.filter((m) => (key === "area" ? areaOf(m.path) : m[key]) === v).length}`).join("、");
    const verdict = r.receipt.verdict === "changes" ? `要求修改，必修 ${musts.length} 条（${by("severity", ["P1", "P2", "P3"])}；落在 ${by("area", ["核心代码", "测试", "文档和脚本"])}）`
      : r.receipt.verdict === "approve" ? "通过" : r.receipt.verdict === "human" ? "要人看" : String(r.receipt.verdict);
    return `  - 第 ${r.round} 轮（提交 ${short(r.receipt.headSha)}，${r.receipt.createdAt ?? "时间不明"}）：${verdict}`;
  });
  const first = Date.parse(rounds[0]?.receipt?.createdAt ?? "");
  const hours = Number.isFinite(first) ? Math.max(0, Math.round((now.getTime() - first) / 360000) / 10) : null;
  return { lines, hours };
}

function situationOf(ctx) {
  if (!ctx.atReviewed || !ctx.clean) {
    return "失败熔断：本地检查、CI 或合并失败到了上限（失败的原文在修复的人那里；你读不到就按记录判断，选“换个修法”时在指令里让修复的人先读最近一次失败的输出）。";
  }
  if (ctx.latest.receipt.verdict === "human") return "审查结论是“要人看”：审查者认为有事要使用者决定，原因见最近一轮的意见。";
  return "审查熔断（审查第 3 次还要求修改；分块审查按块算，或一共修了 5 轮），或复现核对和仲裁用完了：原因见 latest.md 的最后一行。";
}

const FORMAT = {
  round: [
    "JUDGE: {\"choice\":\"continue\",\"reason\":\"…\",\"until\":\"…\"}",
    "- choice 三选一：",
    "  - continue（继续修）：照原来的思路修下一轮；until 必填：出现什么情况就改判。",
    "  - change（换个修法）：原来的思路在打转；instruction 必填：新的修复思路，给修复的人照做。",
    "  - move_on（先往前走）：剩下的问题不值得现在卡在这里，后面的关卡兜得住；instruction 必填：一句给使用者的话，说先做什么、这些问题什么时候再修。",
    "- reason 必填：一两句理由，写出两边的代价。",
  ],
  next: [
    "JUDGE: {\"choice\":\"retry\",\"novice\":\"…\",\"reason\":\"…\",\"instruction\":\"…\"}",
    "- choice 四选一：",
    "  - retry（换个修法，再修一轮）：instruction 必填：新的修复思路，给修复的人照做。",
    "  - wait（等一等再试）：只用于会自己恢复的环境问题（网络、服务暂时不可用、额度到点重置），等十分钟后重新跑本地检查。",
    "  - move_on（先往前走）：instruction 必填：一句给使用者的话，说先做什么、这些问题什么时候再修。",
    "  - ask（停下问使用者）：只在答案只有他知道、或只有他有权去做时选；question 必填（一句他听得懂的话），options 必填（2～4 个，恰好一个以“★”开头）。",
    "- novice 必填：照预判那一页，设想新手使用者看到这件事会怎么回（一句话）。",
    "- reason 必填：一两句理由，写出两边的代价。",
  ],
};

export function buildPrompt(io, ctx, mode, { musts, blockers, rule, used }) {
  const parts = [readText(join(io.root, PROMPTS.macro))?.trimEnd() ?? "（缺 .ai/prompts/macro-view.md）"];
  if (mode === "next") parts.push(readText(join(io.root, PROMPTS.reply))?.trimEnd() ?? "（缺 .ai/prompts/predict-reply.md）");
  const { lines, hours } = roundLines(ctx.rounds, io.now());
  const last = ctx.history.at(-1);
  const facts = [
    "## 这一次",
    "",
    mode === "round"
      ? `- 你在判断：返修中第 ${ctx.rounds.filter((r) => r.receipt.verdict === "changes").length} 次审查要求修改之后，接下来怎么修。`
      : `- 你在判断：${situationOf(ctx)}接下来怎么走。`,
    `- 任务 ${ctx.task}（${ctx.kind === "foundation" ? "地基" : "板块或返修"}），分支 ${ctx.branch}，当前提交 ${short(ctx.head)}，工作区${ctx.clean ? "干净" : "有没提交的改动"}；档位 ${ctx.tier}。`,
    "- 审查记录（从早到晚）：",
    ...(lines.length ? lines : ["  - 还没有审查记录"]),
    ...(hours === null ? [] : [`- 从第一轮审查到现在过了约 ${hours} 小时。`]),
    `- 最近一轮还没关的必修项 ${musts.length} 条，其中 P1 或 risk 为 high 的 ${blockers.length} 条：`,
    ...musts.slice(0, 20).map((m) => `  - ${m.id} ${m.severity} ${m.risk} ${m.path}：${m.summary}`),
    ...(musts.length > 20 ? [`  - 另有 ${musts.length - 20} 条，见 latest.md`] : []),
    last ? `- 上一次的判断（${last.mode === "round" ? "返修中" : "熔断之后"}）：${CHOICE_TEXT[last.choice] ?? last.choice}。理由：${last.reason ?? ""}${last.until ? "。改判条件：" + last.until : ""}` : "- 这个任务还没有判断过。",
    ...(mode === "next" ? [`- 这个任务已经自己决定了 ${used} 次（上限 ${MAX_DECISIONS} 次，到了就停下问使用者）。`] : []),
    ...(rule.ok ? [] : [`- 这一次不能选“先往前走”：${rule.why}。`]),
    ...(blockers.length && rule.ok ? ["- 这一次不能选“先往前走”：还有 P1 或 risk 为 high 的必修项。"] : []),
    "",
    "## 去读这些文件（只读，不改）",
    "",
    `- local/review/${ctx.task}/latest.md：最近一轮审查意见的原文`,
    "- docs/plan.md（先找第 0 节的“第一版目标”）、docs/requirements.md、docs/questionnaire.md、docs/tier.md",
    `- ${ctx.decisionFile}：之前的决定和进度`,
    "- 需要时用 git log、git diff、git show 看最近的修改",
    "",
    "## 回复格式",
    "",
    "正文先逐条回答上面的问题（每条一两句），最后一行只写下面这样一行（一行 JSON，字符串里不换行）：",
    "",
    ...FORMAT[mode],
    `- 长度：reason 至多 ${LIMITS.reason} 字，instruction 至多 ${LIMITS.instruction} 字，until 至多 ${LIMITS.until} 字，novice 至多 ${LIMITS.novice} 字，question 至多 ${LIMITS.question} 字，每个选项至多 ${LIMITS.option} 字。`,
  ];
  parts.push(facts.join("\n"));
  return parts.join("\n\n") + "\n";
}

// ───────── 回复 ─────────

export function validateJudgement(value, mode) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { errors: ["shape"] };
  const errors = [];
  const allowed = mode === "round" ? ROUND_CHOICES : NEXT_CHOICES;
  if (!allowed.includes(value.choice)) errors.push("choice");
  const text = (key, required) => {
    const v = value[key];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
      if (required) errors.push(key);
      return "";
    }
    if (typeof v !== "string" || CONTROL.test(v) || v.length > LIMITS[key]) {
      errors.push(key);
      return "";
    }
    return v.trim();
  };
  const out = { choice: value.choice, reason: text("reason", true) };
  out.instruction = text("instruction", ["change", "retry", "move_on"].includes(value.choice));
  out.until = text("until", value.choice === "continue");
  out.novice = text("novice", mode === "next");
  out.question = text("question", value.choice === "ask");
  out.options = [];
  if (value.choice === "ask") {
    const options = Array.isArray(value.options) ? value.options : [];
    const bad = options.length < 2 || options.length > 4 || options.some((o) => typeof o !== "string" || o.trim() === "" || CONTROL.test(o) || o.length > LIMITS.option);
    if (bad || options.filter((o) => o.trim().startsWith("★")).length !== 1) errors.push("options");
    else out.options = options.map((o) => o.trim());
  }
  return errors.length ? { errors } : { errors: [], value: out };
}

// 回复的最后一行 JUDGE: {...}。
export function parseJudgeOutput(text, mode) {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse().find((l) => l.startsWith("JUDGE:"));
  if (!line) return { errors: ["missing"] };
  let value;
  try {
    value = JSON.parse(line.slice("JUDGE:".length).trim());
  } catch {
    return { errors: ["json"] };
  }
  return validateJudgement(value, mode);
}

// 写死的底线：不该"先往前走"时改回去（round 改成继续修，next 改成换个修法，指令里点名先修哪几条）。
export function applyRules(judgement, { mode, blockers, rule }) {
  if (judgement.choice !== "move_on" || (blockers.length === 0 && rule.ok)) return { ...judgement, coerced: "" };
  const ids = blockers.map((m) => m.id).join("、");
  const why = blockers.length ? `还有 ${blockers.length} 条 P1 或 risk 为 high 的必修项（${ids}），只能接着修` : rule.why;
  if (mode === "round") return { ...judgement, choice: "continue", instruction: "", until: "必修项里不再有 P1 和 risk 为 high 的", coerced: why };
  return { ...judgement, choice: "retry", instruction: (blockers.length ? `先修这几条：${ids}。` : "") + "照最近一次失败的输出和审查意见修。", coerced: why };
}

async function callJudge(io, ctx, mode, args, prompt, seq) {
  const cli = CLI_OF_FAMILY[args.author];
  const picked = modelFor(cli, io.env);
  if (picked.error) return { failed: picked.error };
  const call = buildCommand(io, cli, judgeArgs(cli, picked.model));
  const timeoutMs = Math.max(1, Number(io.env.JUDGE_TIMEOUT_MINUTES ?? 15) || 15) * 60000;
  const dir = join(ctx.dir, `${String(seq).padStart(3, "0")}-${mode}`);
  writeText(join(dir, "prompt.md"), prompt);
  let hint = "";
  let failed = "命令行没起来";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const input = hint ? prompt + "\n" + hint + "\n" : prompt;
    const result = await (io.spawnAsync ? io.spawnAsync(call.command, call.args, { cwd: io.root, input, timeoutMs, windowsVerbatimArguments: call.windowsVerbatimArguments })
      : Promise.resolve(io.spawn(call.command, call.args, { cwd: io.root, input, timeoutMs, windowsVerbatimArguments: call.windowsVerbatimArguments })));
    if (result.status !== 0 || result.signal || result.error) {
      failed = "命令行没起来或超时";
      hint = "";
      continue;
    }
    writeText(join(dir, `result-${attempt}.md`), result.stdout);
    const parsed = parseJudgeOutput(result.stdout, mode);
    if (parsed.errors.length === 0) return { value: parsed.value, cli, model: picked.model };
    failed = "没按格式回（" + parsed.errors.join("、") + "）";
    hint = `上一次的回复没有按格式收尾（${parsed.errors.join("、")}）。判断不变，只按“回复格式”重写最后一行 JUDGE: {...}。`;
  }
  return { failed, cli, model: picked.model };
}

// ───────── 记录 ─────────

function saveHistory(ctx, entry) {
  const path = join(ctx.dir, "history.json");
  const all = readJson(path)?.entries ?? [];
  writeText(path, JSON.stringify({ schema: 1, entries: [...all, entry] }, null, 2) + "\n");
}

const UNDO = {
  change: "说一句“照原来的意见修”就撤回",
  retry: "说一句“不要这样修，停下来问我”就撤回",
  wait: "说一句“不用等，接着修”就撤回",
  move_on_foundation: "说一句“地基先修到审查通过再进 E1b”就撤回（E1b 的地基返修任务卡里写上这句）",
  move_on_module: "续做时选“重做”，接着修",
};

// 在决策文件末尾的"## AI 代你决定"下追加一条（没有这一节就先加上）。
function appendDecision(io, ctx, decided, musts) {
  const path = join(io.root, ctx.decisionFile);
  const before = readText(path) ?? "";
  const undo = decided.choice === "move_on" ? UNDO[ctx.kind === "foundation" ? "move_on_foundation" : "move_on_module"] : UNDO[decided.choice] ?? UNDO.retry;
  const what = decided.choice === "move_on" ? (ctx.kind === "foundation" ? "先往前走：交出地基草稿，进 E1b" : "先往前走：这一块推迟到下一批，别的板块照常做") : CHOICE_TEXT[decided.choice];
  const lines = [`- AI 代你决定（${stamp(io)}，${decided.mode === "round" ? "返修中的宏观判断" : "熔断之后"}）：${what}。理由：${oneLine(decided.reason)}` +
    (decided.instruction ? `。${decided.choice === "move_on" ? "说明" : "新的修法"}：${oneLine(decided.instruction)}` : "") + `。撤回：${undo}。`];
  if (decided.choice === "move_on" && musts.length) {
    lines.push(`  剩下的必修项（${ctx.kind === "foundation" ? "E1b 的地基返修一起修" : "续做时一起修"}，原文在 local/review/${ctx.task}/latest.md）：`);
    // 只列前 15 条：交接说明每个会话都要读，越长越贵（AGENTS.md 第 7 节"省着读"）；全部的在 latest.md。
    for (const m of musts.slice(0, 15)) lines.push(`  - ${m.id} ${m.severity} ${m.path}：${m.summary}`);
    if (musts.length > 15) lines.push(`  - 另有 ${musts.length - 15} 条，见 local/review/${ctx.task}/latest.md`);
  }
  writeText(path, insertUnderSection(before, lines.join("\n")));
}

// 把一段文字放到"## AI 代你决定"一节的末尾（下一个二级标题之前）；没有这一节就在文件末尾加上。
export function insertUnderSection(text, block) {
  const lines = text === "" ? [] : text.replace(/\n+$/, "").split("\n");
  const at = lines.indexOf(SECTION);
  if (at < 0) return [...lines, ...(lines.length ? [""] : []), SECTION, "", block, ""].join("\n");
  let next = lines.findIndex((line, i) => i > at && line.startsWith("## "));
  if (next < 0) next = lines.length;
  let end = next;
  while (end > at + 1 && lines[end - 1].trim() === "") end -= 1;
  const tail = lines.slice(next);
  const gap = end === at + 1 ? [""] : [];
  return [...lines.slice(0, end), ...gap, block, ...(tail.length ? ["", ...tail] : []), ""].join("\n");
}

function writeInstruction(ctx, text) {
  writeText(join(ctx.dir, "instruction.md"), text.join("\n") + "\n");
}

function writeStop(ctx, { why, question, options, novice }) {
  writeText(join(ctx.dir, "stop.md"), [
    "# 要停下等使用者（judge.mjs 写，给写说明、写人工单的人用）",
    "",
    `- 为什么停：${oneLine(why)}`,
    `- 要使用者定什么：${oneLine(question)}`,
    "- 选项（推荐的以 ★ 开头，人工单的“推荐”一行写它）：",
    ...options.map((o) => "  - " + o),
    ...(novice ? [`- 新手使用者可能怎么回：${oneLine(novice)}`] : []),
    "",
  ].join("\n"));
}

// 自己决定了 2 次还没好时给新手的选项：在变好时多给"再给 2 轮"。
export function cappedOptions(kind, better) {
  const more = "再给 2 轮：必修项一轮比一轮少，还在变好";
  if (kind === "foundation") {
    const base = ["换个简单做法：AI 写出地基可以缩小哪些范围、计划要改哪几处，你同意后再改", "找人看：AI 打包一份给工程师的说明（卡在哪、试过什么、相关文件）"];
    return better ? ["★ " + more, ...base] : ["★ " + base[0], base[1], more.split("：")[0]];
  }
  const base = ["推迟到下一批，先做别的板块", "换个简单做法：AI 写出简化版要改什么，你同意后再改计划", "砍掉这个功能：AI 列出会受影响的板块", "找人看：AI 打包一份给工程师的说明"];
  return better ? ["★ " + more, ...base.slice(0, 3)] : ["★ " + base[0], ...base.slice(1)];
}

// 试着发一条提醒（云端服务器上的转发脚本对不认识的事件名照常转发）；发不出就在终端说。
function notify(io, ctx, text) {
  const home = io.env.HOME ?? io.env.USERPROFILE ?? "";
  const script = home ? join(home, "cezar-bin", "notify.sh") : "";
  const exists = io.exists ?? existsSync;
  if (script && exists(script)) {
    const result = io.spawn("bash", [script, ctx.task, "ai-decided"], { timeoutMs: 30000 });
    if (result.status === 0) return true;
  }
  io.print("judge: 提醒没发出（本地版没有转发脚本，或驾驶舱外读不到通知配置）：把这件事直接告诉使用者：" + text);
  return false;
}

// ───────── 两个子命令 ─────────

async function roundCommand(io, args, ctx) {
  const changes = ctx.rounds.filter((r) => r.receipt.verdict === "changes").length;
  if (!ctx.atReviewed || ctx.latest.receipt.verdict !== "changes") {
    io.print("judge: 当前提交上没有要求修改的审查结果，照常继续修");
    return EXIT.go;
  }
  if (changes < 2) {
    writeInstruction(ctx, ["# 修复思路（judge.mjs 写，给修复的人）", "", "- 第 1 次审查要求修改：照审查意见修，没有做宏观判断。"]);
    io.print("judge: 第 1 次审查要求修改，照审查意见修，不做宏观判断");
    return EXIT.go;
  }
  const musts = openMusts(ctx.latest);
  const blockers = blockersOf(musts);
  const rule = moveOnRule(ctx);
  const prompt = buildPrompt(io, ctx, "round", { musts, blockers, rule, used: 0 });
  const seq = (readJson(join(ctx.dir, "history.json"))?.entries ?? []).length + 1;
  const got = await callJudge(io, ctx, "round", args, prompt, seq);
  const base = { at: stamp(io), mode: "round", head: ctx.head, round: changes, cli: got.cli, model: got.model ?? null };
  if (got.failed) {
    saveHistory(ctx, { ...base, choice: "continue", reason: "判断会话没给出结果：" + got.failed, failed: true });
    writeInstruction(ctx, ["# 修复思路（judge.mjs 写，给修复的人）", "", "- 这一轮的宏观判断没做成，照审查意见修。"]);
    io.print(`judge: 判断会话没给出结果（${got.failed}），照常继续修`);
    return EXIT.error;
  }
  const decided = { ...applyRules(got.value, { mode: "round", blockers, rule }), mode: "round" };
  saveHistory(ctx, { ...base, ...decided });
  if (decided.coerced) io.print("judge: 判断选了先往前走，但" + decided.coerced + "，改成继续修");
  if (decided.choice === "move_on") {
    appendDecision(io, ctx, decided, musts);
    if (ctx.kind === "module") {
      writeStop(ctx, { why: "AI 已经决定先往前走：" + decided.reason, question: "这一块推迟到下一批，别的板块照常做（AI 已经这样定了，不用回复）", options: ["★ 推迟到下一批（不用回复）", "现在就接着修：续做时选“重做”"], novice: "" });
    }
    const note = `${ctx.task}：${decided.instruction}`;
    notify(io, ctx, note);
    io.print(`judge: 先往前走（第 ${changes} 次审查要求修改之后）：${oneLine(decided.reason)}`);
    return EXIT.moveOn;
  }
  writeInstruction(ctx, [
    "# 修复思路（judge.mjs 写，给修复的人）",
    "",
    `- 第 ${changes} 次审查要求修改之后的宏观判断：${CHOICE_TEXT[decided.choice]}。`,
    `- 理由：${oneLine(decided.reason)}`,
    ...(decided.choice === "change" ? [`- 新的修复思路：${oneLine(decided.instruction)}`, `- 修完在 ${ctx.decisionFile} 末尾“${SECTION.slice(3)}”一节下记一行：以“AI 代你决定”开头，写这次的修法和理由，撤回办法写“说一句‘照原来的意见修’就撤回”。`] : []),
    ...(decided.until ? [`- 出现这种情况就改判：${oneLine(decided.until)}`] : []),
  ]);
  io.print(`judge: ${CHOICE_TEXT[decided.choice]}（第 ${changes} 次审查要求修改之后）：${oneLine(decided.reason)}`);
  return EXIT.go;
}

async function nextCommand(io, args, ctx) {
  const used = ctx.history.filter((h) => h.mode === "next" && COUNTED.has(h.choice)).length;
  const base = { at: stamp(io), mode: "next", head: ctx.head };
  if (used >= MAX_DECISIONS) {
    const options = cappedOptions(ctx.kind, improving(ctx.rounds));
    const why = `已经自己换了 ${used} 次办法，还是没过`;
    writeStop(ctx, { why, question: "接下来怎么办？", options, novice: "" });
    saveHistory(ctx, { ...base, choice: "ask", reason: why, capped: true });
    io.print(`judge: ${why}，停下问你（选项见 local/judge/${ctx.task}/stop.md）`);
    return EXIT.ask;
  }
  const musts = ctx.atReviewed ? openMusts(ctx.latest) : [];
  const blockers = blockersOf(musts);
  const rule = moveOnRule(ctx);
  const prompt = buildPrompt(io, ctx, "next", { musts, blockers, rule, used });
  const seq = (readJson(join(ctx.dir, "history.json"))?.entries ?? []).length + 1;
  const got = await callJudge(io, ctx, "next", args, prompt, seq);
  if (got.failed) {
    const why = "判断会话没给出结果：" + got.failed;
    writeStop(ctx, { why, question: "AI 没能自己判断下一步，要你定接下来怎么办", options: cappedOptions(ctx.kind, false), novice: "" });
    saveHistory(ctx, { ...base, cli: got.cli ?? null, model: got.model ?? null, choice: "ask", reason: why, failed: true });
    io.print(`judge: ${why}，停下问你`);
    return EXIT.error;
  }
  const decided = { ...applyRules(got.value, { mode: "next", blockers, rule }), mode: "next" };
  saveHistory(ctx, { ...base, cli: got.cli, model: got.model ?? null, ...decided });
  if (decided.coerced) io.print("judge: 判断选了先往前走，但" + decided.coerced + "，改成换个修法再修一轮");
  if (decided.choice === "ask") {
    writeStop(ctx, { why: decided.reason, question: decided.question, options: decided.options, novice: decided.novice });
    io.print(`judge: 停下问你：${oneLine(decided.question)}（选项见 local/judge/${ctx.task}/stop.md）`);
    return EXIT.ask;
  }
  appendDecision(io, ctx, decided, musts);
  if (decided.choice === "retry") {
    writeInstruction(ctx, [
      "# 修复思路（judge.mjs 写，给修复的人）",
      "",
      `- 熔断之后的判断（第 ${used + 1} 次，上限 ${MAX_DECISIONS} 次）：换个修法，再修一轮。决策文件里已经记了一条“AI 代你决定”，不用再记。`,
      `- 理由：${oneLine(decided.reason)}`,
      `- 新的修复思路：${oneLine(decided.instruction)}`,
    ]);
  }
  if (decided.choice === "move_on" && ctx.kind === "module") {
    writeStop(ctx, { why: "AI 已经决定先往前走：" + decided.reason, question: "这一块推迟到下一批，别的板块照常做（AI 已经这样定了，不用回复）", options: ["★ 推迟到下一批（不用回复）", "现在就接着修：续做时选“重做”"], novice: decided.novice });
  }
  notify(io, ctx, `${ctx.task}：${CHOICE_TEXT[decided.choice]}。${decided.instruction || decided.reason}`);
  io.print(`judge: ${CHOICE_TEXT[decided.choice]}（熔断之后第 ${used + 1} 次自己决定）：${oneLine(decided.reason)}`);
  return decided.choice === "retry" ? EXIT.go : decided.choice === "wait" ? EXIT.wait : EXIT.moveOn;
}

export async function run(argv, io = null) {
  const args = parseArgs(argv);
  const out = io ?? defaultIo();
  if (args.error) {
    out.print("judge: " + args.error);
    out.print(USAGE);
    return EXIT.usage;
  }
  const ctx = gather(out);
  if (ctx.error) {
    out.print("judge: " + ctx.error);
    return EXIT.usage;
  }
  try {
    rmSync(join(ctx.dir, "stop.md"), { force: true });
    return args.cmd === "round" ? await roundCommand(out, args, ctx) : await nextCommand(out, args, ctx);
  } catch (error) {
    out.print("judge: 出错了：" + String(error?.message ?? error));
    return EXIT.error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
