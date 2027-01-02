// 云端版谁开发、谁审查：Cezar 的四张工作流图里写代码的节点用哪款 AI 命令行，审查和代决用另一款。只用 Node 标准库，不联网。
//   node .ai/bin/set-agents.mjs                 看现在的分工（读 .ai/cezar/agents.json，并核对五张图）
//   node .ai/bin/set-agents.mjs claude|codex    定开发用哪款；审查和代决自动用另一款
//   node .ai/bin/set-agents.mjs --check         只核对五张图和 agents.json 对不对得上
//   node .ai/bin/set-agents.mjs --print-paths   打印提交这次改动要暂存的那一行 git add
// 模板默认 Claude Code 开发、Codex 审查和代决。C2 末尾定云端版时 AI 用一道选择题和你确认（prompts/P-C2-executor.md），
//   你要倒过来，它就运行 node .ai/bin/set-agents.mjs codex。
// 改的是：agents.json；五张图里每一行 runner（decide 节点、smoke 的 review 节点用审查那款，其余用开发那款）；
//   审查命令里的 --author <家族>（claude 写 anthropic，codex 写 openai；review-run.mjs 按它找另一家来审），判断命令（judge.mjs）里的 --author 同样改
//   （判断用干活这一款的另一个型号）。别的字一个不动。
// 提交脚本按 agents.json 的 worker 提交任务（batch-io.mjs），开跑前核对 Cezar 项目的默认 runner 和命名模型也是它（submit-modules.mjs）。
// 提交和推送：C2 定型时改的，跟定型提交走，D1 推模板时 set-executor.mjs --print-paths 会带上；D1 之后、D2 之前改的，D2 推文档时
//   再运行本脚本 --print-paths 打印的 git add（手册 D2 动作 1）。五张图在受保护路径里：D2 锁了 main 以后再改，要走 main 上的维护 PR（手册 B.2），
//   改完让服务器副本快进。
// 退出码：0 成功（--check：对得上）；1 对不上或文件有问题；2 用法错误。导入本文件没有副作用。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CLIS = Object.freeze(["claude", "codex"]);
export const FAMILY = Object.freeze({ claude: "anthropic", codex: "openai" });
export const NAMES = Object.freeze({ claude: "Claude Code", codex: "Codex" });
export const AGENTS_FILE = ".ai/cezar/agents.json";
export const WORKFLOWS = Object.freeze([
  ".ai/cezar/workflows/final-report.yaml",
  ".ai/cezar/workflows/foundation-delivery.yaml",
  ".ai/cezar/workflows/foundation-revision.yaml",
  ".ai/cezar/workflows/module-delivery.yaml",
  ".ai/cezar/workflows/smoke.yaml",
]);
// set-executor.mjs 定型时把这几个也放进提交（它不导入本文件：本地版没有它）。两边要一致，测试会核对。
export const FILES = Object.freeze([AGENTS_FILE, ...WORKFLOWS]);
// 这些节点里的 runner 用审查那款：decide 是代决，smoke 的 review 是冒烟时的审查。
const REVIEWER_NODES = new Set(["decide", "review"]);
const NOTE = "云端版谁开发、谁审查。worker 写代码、返修、写说明；reviewer 审查和代决。两款必须不同，目前支持 claude、codex。" +
  "只用 node .ai/bin/set-agents.mjs <claude 或 codex> 改，它会同时改 .ai/cezar/workflows/ 的五张图；提交脚本按 worker 提交任务。";

export const otherOf = (cli) => CLIS.find((c) => c !== cli);

// 按开发那款改写一张图：只动 runner 行和审查命令的 --author，其余逐字不变。
export function rewrite(text, worker) {
  const reviewer = otherOf(worker);
  let node = "";
  return text.split("\n").map((line) => {
    const block = /^\s*-\s+id:\s*"?([\w-]+)"?\s*$/.exec(line);
    if (block) node = block[1];
    else if (/^\s*-\s+\{/.test(line)) node = "";
    const r = /^(\s*runner:\s*)("?)([\w-]+)("?)(\s*)$/.exec(line);
    if (r) return r[1] + r[2] + (REVIEWER_NODES.has(node) ? reviewer : worker) + r[4] + r[5];
    return line.replace(/((?:review-run\.mjs (?:review|arbitrate)|judge\.mjs (?:round|next))\b[^"\n]*?--author )(openai|anthropic|google|other)/g, "$1" + FAMILY[worker]);
  }).join("\n");
}

// 一张图现在写的分工：{ workers, reviewers, authors }（各是出现过的值的集合）。
export function describe(text) {
  const out = { workers: new Set(), reviewers: new Set(), authors: new Set() };
  let node = "";
  for (const line of text.split("\n")) {
    const block = /^\s*-\s+id:\s*"?([\w-]+)"?\s*$/.exec(line);
    if (block) node = block[1];
    else if (/^\s*-\s+\{/.test(line)) node = "";
    const r = /^\s*runner:\s*"?([\w-]+)"?\s*$/.exec(line);
    if (r) (REVIEWER_NODES.has(node) ? out.reviewers : out.workers).add(r[1]);
    for (const m of line.matchAll(/(?:review-run\.mjs (?:review|arbitrate)|judge\.mjs (?:round|next))\b[^"\n]*?--author ([\w-]+)/g)) out.authors.add(m[1]);
  }
  return out;
}

export function readAgentsFile(root) {
  let json;
  try {
    json = JSON.parse(readFileSync(join(root, AGENTS_FILE), "utf8"));
  } catch (error) {
    return { error: "读不到 " + AGENTS_FILE + "：" + error.message };
  }
  if (!CLIS.includes(json?.worker) || !CLIS.includes(json?.reviewer) || json.worker === json.reviewer) {
    return { error: AGENTS_FILE + " 里 worker 和 reviewer 要是 " + CLIS.join("、") + " 里不同的两款" };
  }
  return { worker: json.worker, reviewer: json.reviewer };
}

// 核对五张图和 agents.json：返回问题列表（空 = 对得上）。
export function check(root) {
  const agents = readAgentsFile(root);
  if (agents.error) return [agents.error];
  const problems = [];
  for (const file of WORKFLOWS) {
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch (error) {
      problems.push("读不到 " + file + "：" + error.message);
      continue;
    }
    const d = describe(text);
    const bad = (set, want) => [...set].filter((v) => v !== want);
    if (bad(d.workers, agents.worker).length) problems.push(file + "：写代码的节点有 runner " + bad(d.workers, agents.worker).join("、") + "，应是 " + agents.worker);
    if (bad(d.reviewers, agents.reviewer).length) problems.push(file + "：审查或代决节点有 runner " + bad(d.reviewers, agents.reviewer).join("、") + "，应是 " + agents.reviewer);
    if (bad(d.authors, FAMILY[agents.worker]).length) problems.push(file + "：审查命令写着 --author " + bad(d.authors, FAMILY[agents.worker]).join("、") + "，应是 " + FAMILY[agents.worker]);
  }
  return problems;
}

const summary = (worker) => "开发 " + worker + "（" + NAMES[worker] + "），审查和代决 " + otherOf(worker) + "（" + NAMES[otherOf(worker)] + "）";

// 返回 { code, message }。
export function setAgents(root, worker) {
  if (!CLIS.includes(worker)) return { code: 2, message: "开发只能是 " + CLIS.join(" 或 ") + "（审查自动用另一款）" };
  const texts = [];
  for (const file of WORKFLOWS) {
    try {
      texts.push([file, readFileSync(join(root, file), "utf8")]);
    } catch (error) {
      return { code: 1, message: "读不到 " + file + "，什么都没改：" + error.message };
    }
  }
  const changed = [];
  for (const [file, text] of texts) {
    const next = rewrite(text, worker);
    if (next !== text) {
      writeFileSync(join(root, file), next, "utf8");
      changed.push(file);
    }
  }
  const before = readAgentsFile(root);
  if (before.error || before.worker !== worker) {
    writeFileSync(join(root, AGENTS_FILE), JSON.stringify({ _说明: NOTE, worker, reviewer: otherOf(worker) }, null, 2) + "\n", "utf8");
    changed.push(AGENTS_FILE);
  }
  const problems = check(root);
  if (problems.length) return { code: 1, message: "改完核对不过：\n" + problems.join("\n") };
  return { code: 0, message: (changed.length ? "已改 " + changed.length + " 个文件。" : "本来就是这样，没有改动。") + summary(worker) };
}

export function run(argv, { root }) {
  if (argv.length > 1) return { code: 2, message: "用法：node .ai/bin/set-agents.mjs [claude | codex | --check | --print-paths]" };
  const [arg] = argv;
  if (arg === "--print-paths") return { code: 0, message: "git add -- " + FILES.join(" ") };
  if (arg === undefined || arg === "--check") {
    const problems = check(root);
    if (problems.length) return { code: 1, message: "对不上：\n" + problems.join("\n") + "\n用 node .ai/bin/set-agents.mjs <claude 或 codex> 统一改。" };
    const { worker } = readAgentsFile(root);
    return { code: 0, message: summary(worker) + "；五张图对得上。" };
  }
  if (arg.startsWith("--")) return { code: 2, message: "不认识的参数：" + arg };
  return setAgents(root, arg);
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const r = run(process.argv.slice(2), { root });
  (r.code === 0 ? console.log : console.error)(r.message);
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
