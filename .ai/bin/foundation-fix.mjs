#!/usr/bin/env node
// 云端地基返修的后备路（手册 E1b"地基返修任务卡"的"驾驶舱外的后备"）：在服务器上、驾驶舱之外替它走一遍 foundation-delivery 图。
// 平常的地基返修在驾驶舱里提交：Cezar 0.20.0 每次运行都开新分支，已有 stage-0 时起成 stage-0-<运行号前 8 位>，delivery.sh scope
// 把它对到 origin/stage-0 上、land 再快进推回 stage-0（手册 E1b）。只有驾驶舱提交不了、或那条路实测走不通时才用这里：这里直接在
// stage-0 上做，推送和开 PR 用 agent 自己的 gh 登录（D3 动作 1 的开发令牌），提醒靠 ~/cezar-bin/notify.env（手册 3.5.4）。
//
//   node .ai/bin/foundation-fix.mjs prepare --card <任务卡文件> [--dir <返修工作树>] [--project <项目名>]
//   node .ai/bin/foundation-fix.mjs run [--dir <返修工作树>] [--project <项目名>] [--from <节点>]
//   node .ai/bin/foundation-fix.mjs status [--dir <返修工作树>] [--project <项目名>]
//
// 都以 agent 在服务器的项目副本根目录运行（就是 Cezar 登记的那份；返修工作树默认 ~/cezar-fix/<项目名>/stage-0，在 Cezar 的工作树目录之外，
// 免得 Cezar 重启时当成孤儿清掉）。项目名默认取项目副本的目录名。
// prepare：git fetch；占着本地分支 stage-0 的旧工作树（上一次 Cezar 运行留下的）先把它的 local/ 备份到 ~/cezar-archive/<项目名>/stage-0-<时间>/
//   （上一次审查者写出的意见原文 local/review/stage-0/ 也在里面），再删掉它（有没提交的已跟踪改动就停下，什么也不删）；
//   服务器本地的 stage-0 有远端没有的提交也停下；然后建返修工作树，本地 stage-0 对到 origin/stage-0；复制 ~/secrets/<项目名>.env.local；
//   任务卡存进返修工作树的 local/foundation-fix/card.md。返修工作树已经在了就停下：接着 run，或者先 git worktree remove 它再 prepare。
// run：读项目副本里的 foundation-delivery.yaml，从 start 起按节点和连线走：check 节点照原命令用 bash -lc 运行；agent 节点用它的 runner 跑同一段
//   提示词（{{task}} 换成任务卡），带 session.continue 的续用那个节点的会话；if、loop、git.commit、git.push、github.draft-pr（已有 PR 就复用）
//   同图，end 节点结束。环境带 CEZ_BRANCH=stage-0、CEZ_BASE=main、CEZ_PROJECT_ID、CEZ_RUN_ID。用 set-agents.mjs 换了分工，图变了，这里自动跟着变。
//   每一步的命令和输出存进返修工作树的 local/foundation-fix/，走过的路、会话号、循环计数记在 state.json；--from <节点> 从某个节点接着走。
//   发提醒的那几步（delivery.sh notify）在驾驶舱外常常发不出（转发脚本读不到只配在 Cezar 服务里的通知地址）：没发出就记一句"提醒没发出"、照通过走，
//   不让已经成功的交接（或已经落好的受阻说明）因此判成失败；运行结束时把这件事说出来。转发脚本自己读 ~/cezar-bin/ 下的配置文件时，驾驶舱外也能发（手册 3.5.4）。
// 退出码：0 走到成功的 end（交接完成）；10 走到失败的 end、交付模式是 needs-human（要你决定，人工单在 docs/stage0-report.md）；
//         20 走到失败的 end（受阻，原因在 docs/stage0-report.md 和受阻 PR 正文）或某一步出错；2 用法错误或现场不对。
// agent 命令行的参数【待验证】：以所装版本的 --help 为准，和 Cezar 跑 agent 节点时一致（同一个登录、权限，模型与推理强度按 Cezar 的项目配置）。
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const GRAPH_FILE = ".ai/cezar/workflows/foundation-delivery.yaml";
// 非登录的 SSH 会话（ssh 主机 '命令'）里 PATH 常常没有 ~/.local/bin，pnpm、codex 就找不到：子进程的 PATH 前面补上它（已有就不重复）。
export function withLocalBin(path, home) {
  const dir = String(home ?? "").replace(/\/+$/, "") + "/.local/bin";
  const parts = String(path ?? "").split(":").filter(Boolean);
  return home && !parts.includes(dir) ? [dir, ...parts].join(":") : parts.join(":");
}
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MAX_STEPS = 300;
const OUTPUT_CHARS = 20000;
const TOOLS = "Bash,Read,Write,Edit,Glob,Grep";
const NOTIFY_STEP = /\bdelivery\.sh notify\b/;
export const NOTICE_LOST = "提醒没发出：驾驶舱外读不到通知配置。把 PR 编号和结果直接告诉使用者；要让返修也能发提醒，按手册 3.5.4 让转发脚本自己读 ~/cezar-bin/notify.env";
// 【待验证】claude 用固定的会话号，返修节点 --resume 接着上一段；codex 每次新开会话（提示词里已有任务卡和上一步的输出）。
export const AGENT_ARGS = Object.freeze({
  claude: Object.freeze({
    first: (session) => ["-p", "--permission-mode", "dontAsk", "--allowedTools", TOOLS, "--session-id", session],
    resume: (session) => ["-p", "--permission-mode", "dontAsk", "--allowedTools", TOOLS, "--resume", session],
  }),
  codex: Object.freeze({
    first: () => ["exec", "--sandbox", "workspace-write", "-"],
    resume: () => ["exec", "--sandbox", "workspace-write", "-"],
  }),
});

class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- 读图

function scalar(raw) {
  const text = raw.trim();
  if (text.startsWith('"')) return JSON.parse(text);
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text);
    } catch {
      // 不带引号的流式写法：[approve, changes]、{ a: b }
      if (text.startsWith("{")) return flowMap(text.slice(1, -1), text);
      return text.slice(1, -1).split(",").map((item) => item.trim()).filter(Boolean).map(scalar);
    }
  }
  if (/^-?[0-9]+$/.test(text)) return Number(text);
  if (text === "true" || text === "false") return text === "true";
  return text;
}

// 一行写完的节点 "{ id: x, type: check, command: "…" }"：逗号分隔的 键: 值，值是带引号的字符串、JSON 对象或数组、数字、不带引号的词。
function flowMap(inner, line) {
  const out = {};
  let k = 0;
  const skipString = (at) => {
    let end = at + 1;
    while (end < inner.length && inner[end] !== '"') end += inner[end] === "\\" ? 2 : 1;
    return end + 1;
  };
  while (k < inner.length) {
    while (k < inner.length && /[\s,]/.test(inner[k])) k += 1;
    if (k >= inner.length) break;
    const key = /^([A-Za-z_]+):\s*/.exec(inner.slice(k));
    if (!key) throw new Error("读不懂的节点行：" + line.trim());
    k += key[0].length;
    let end = k;
    if (inner[k] === '"') end = skipString(k);
    else if (inner[k] === "{" || inner[k] === "[") {
      let depth = 0;
      for (; end < inner.length; end += 1) {
        if (inner[end] === '"') end = skipString(end) - 1;
        else if (inner[end] === "{" || inner[end] === "[") depth += 1;
        else if ((inner[end] === "}" || inner[end] === "]") && --depth === 0) break;
      }
      end += 1;
    } else while (end < inner.length && inner[end] !== ",") end += 1;
    out[key[1]] = scalar(inner.slice(k, end));
    k = end;
  }
  return out;
}

// 只认模板图文件用的那一小套 YAML：顶层 nodes: 与 edges:；节点是 "  - id: ..." 开头、"    键: 值" 的块（值是带引号的字符串、JSON 对象、
// 数字、不带引号的词或 "|" 起头的多行文字，内容缩进 6 格），或一行写完的 "  - { id: …, … }"；连线是 "  - { from: 节点[.出口], to: 节点 }"。
// 读不懂的行直接报错，不猜。
export function parseGraph(text) {
  const nodes = new Map();
  const edges = [];
  const lines = String(text).split(/\r?\n/);
  let section = null;
  let current = null;
  for (let k = 0; k < lines.length; k += 1) {
    const line = lines[k];
    if (/^nodes:\s*$/.test(line)) section = "nodes";
    else if (/^edges:\s*$/.test(line)) section = "edges";
    else if (/^\S/.test(line)) section = null;
    else if (line.trim() === "" || line.trim().startsWith("#")) continue;
    else if (section === "edges") {
      const m = /^ {2}- \{ *from: *([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)?) *, *to: *([A-Za-z0-9_]+) *\}\s*$/.exec(line);
      if (!m) throw new Error("读不懂的连线：" + line.trim());
      edges.push({ from: m[1], to: m[2] });
    } else if (section === "nodes" && /^ {2}- \{.*\}\s*$/.test(line)) {
      current = flowMap(line.trim().slice(3, -1), line);
      if (typeof current.id !== "string" || nodes.has(current.id)) throw new Error("节点没有 id 或重复：" + line.trim());
      nodes.set(current.id, current);
    } else if (section === "nodes") {
      const item = /^ {2}- ([A-Za-z_]+): (.*)$/.exec(line);
      const field = item ? null : /^ {4}([A-Za-z_]+): (.*)$/.exec(line);
      const [, key, raw] = item ?? field ?? [];
      if (!key) throw new Error("读不懂的节点行：" + line.trim());
      if (item) {
        if (key !== "id") throw new Error("节点要以 id 开头：" + line.trim());
        current = {};
      } else if (!current) throw new Error("节点字段前面没有节点：" + line.trim());
      if (raw.trim() === "|") {
        const block = [];
        while (k + 1 < lines.length && (lines[k + 1].trim() === "" || /^ {6}/.test(lines[k + 1]))) {
          k += 1;
          block.push(lines[k].slice(6));
        }
        while (block.length > 0 && block[block.length - 1].trim() === "") block.pop();
        current[key] = block.join("\n") + "\n";
      } else current[key] = scalar(raw);
      if (item) {
        if (nodes.has(current.id)) throw new Error("节点重复：" + current.id);
        nodes.set(current.id, current);
      }
    }
  }
  for (const node of nodes.values()) if (typeof node.type !== "string") throw new Error("节点没有 type：" + node.id);
  for (const edge of edges) {
    if (!nodes.has(edge.from.split(".")[0]) || !nodes.has(edge.to)) throw new Error("连线指向不存在的节点：" + edge.from + " → " + edge.to);
  }
  if (!nodes.has("start")) throw new Error("图里没有 start 节点");
  return { nodes, edges };
}

// ---------------------------------------------------------------- 走图

const clipTail = (text, max = OUTPUT_CHARS) => (text.length > max ? text.slice(-max) : text);

// {{task}}、{{nodes.<节点>.output|exitCode|number}}；别的占位符换成空。
export function fill(text, ctx) {
  return String(text ?? "").replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_, path) => {
    if (path === "task") return ctx.task;
    const m = /^nodes\.([A-Za-z0-9_]+)\.(output|exitCode|number)$/.exec(path);
    return m ? String(ctx.results[m[1]]?.[m[2]] ?? "") : "";
  });
}

function nextNode(graph, id, outcome) {
  const from = outcome === null ? id : id + "." + outcome;
  const targets = graph.edges.filter((edge) => edge.from === from).map((edge) => edge.to);
  if (targets.length !== 1) throw new Stop(20, `节点 ${id} 的出口 ${outcome ?? "（无）"} 有 ${targets.length} 条连线，走不下去`);
  return targets[0];
}

function evaluate(condition, results) {
  if (!condition || condition.kind !== "output" || condition.op !== "equals") throw new Stop(20, "不认识的条件：" + JSON.stringify(condition));
  const [node, key] = String(condition.ref).split(".");
  return results[node]?.[key] === condition.value;
}

// 跑一个节点，返回 { outcome, result }。result 存进 ctx.results[节点]，供后面的占位符和条件用。
function runNode(node, ctx) {
  const { io, cwd, env } = ctx;
  const shell = (command, timeoutMs) => io.spawn("bash", ["-lc", command], { cwd, env, timeoutMs });
  const git = (args) => io.spawn("git", args, { cwd, env, timeoutMs: 10 * 60000 });
  const ok = (r) => r.status === 0 && !r.error && !r.signal;
  switch (node.type) {
    case "start":
      return { outcome: null, result: {} };
    case "check": {
      const command = fill(node.command, ctx);
      const r = shell(command, ctx.checkMs);
      const result = { exitCode: r.status ?? -1, output: clipTail(String(r.stdout ?? "").trim()), log: { command, ...r } };
      if (!ok(r) && NOTIFY_STEP.test(command)) {
        ctx.state.notices = [...(ctx.state.notices ?? []), { node: node.id, at: ctx.io.now() }];
        return { outcome: "pass", result: { ...result, notice: "提醒没发出" } };
      }
      return { outcome: ok(r) ? "pass" : "fail", result };
    }
    case "agent": {
      const cli = node.runner;
      if (!AGENT_ARGS[cli]) throw new Stop(20, `节点 ${node.id} 的 runner 不认识：${cli}`);
      const prompt = fill(node.prompt, ctx);
      const from = node.session?.continue;
      const known = from ? ctx.state.sessions[from] : null;
      const session = known ?? io.uuid();
      const args = known ? AGENT_ARGS[cli].resume(session) : AGENT_ARGS[cli].first(session);
      ctx.state.sessions[node.id] = session;
      const r = io.spawn(cli, args, { cwd, env, input: prompt, timeoutMs: ctx.agentMs });
      return { outcome: ok(r) ? "done" : "failed", result: { exitCode: r.status ?? -1, output: clipTail(String(r.stdout ?? "").trim()), log: { command: cli + " " + args.join(" "), prompt, ...r } } };
    }
    case "if":
      return { outcome: evaluate(node.condition, ctx.results) ? "true" : "false", result: {} };
    case "loop": {
      const count = ctx.state.loops[node.id] ?? 0;
      if (count >= Number(node.max ?? 0)) return { outcome: "exhausted", result: {} };
      ctx.state.loops[node.id] = count + 1;
      return { outcome: "repeat", result: {} };
    }
    case "git.commit": {
      if (!ok(git(["add", "-A"]))) return { outcome: "failed", result: {} };
      if (git(["diff", "--cached", "--quiet"]).status === 0) return { outcome: "nothing", result: {} };
      const r = git(["commit", "-q", "-m", fill(node.message, ctx)]);
      return { outcome: ok(r) ? "done" : "failed", result: { log: { command: "git commit", ...r } } };
    }
    case "git.push": {
      const r = git(["push", "origin", "HEAD:refs/heads/stage-0"]);
      return { outcome: ok(r) ? "done" : "failed", result: { log: { command: "git push origin HEAD:refs/heads/stage-0", ...r } } };
    }
    case "github.draft-pr": {
      // 和 Cezar 一样：分支已有打开的 PR 就复用（Cezar 0.20.0 实测返回 updated: true），没有才新开草稿。
      const listed = io.spawn("gh", ["pr", "list", "--head", "stage-0", "--base", "main", "--state", "open", "--json", "number", "--jq", ".[].number"], { cwd, env, timeoutMs: 60000 });
      if (!ok(listed)) return { outcome: "failed", result: { log: { command: "gh pr list", ...listed } } };
      const numbers = String(listed.stdout).split(/\s+/).filter((v) => /^[1-9][0-9]*$/.test(v));
      if (numbers.length > 1) return { outcome: "failed", result: { log: { command: "gh pr list", stdout: "stage-0 上有不止一个打开的 PR" } } };
      if (numbers.length === 1) return { outcome: "created", result: { number: Number(numbers[0]) } };
      const created = io.spawn("gh", ["pr", "create", "--draft", "--base", "main", "--head", "stage-0", "--title", fill(node.title, ctx) || "Stage 0 foundation draft", "--body", "正文更新中。"], { cwd, env, timeoutMs: 60000 });
      const number = /\/pull\/([1-9][0-9]*)/.exec(String(created.stdout ?? ""))?.[1];
      return ok(created) && number ? { outcome: "created", result: { number: Number(number) } } : { outcome: "failed", result: { log: { command: "gh pr create", ...created } } };
    }
    case "end":
      return { outcome: null, result: { status: node.status } };
    default:
      throw new Stop(20, `节点 ${node.id} 的类型不认识：${node.type}`);
  }
}

// 从 start（或 from）走到 end。ctx：{ io, cwd, env, task, state: { sessions, loops, trail }, checkMs, agentMs, record(step) }。返回 end 节点的 status。
export function walk(graph, ctx, from = "start") {
  ctx.results = ctx.results ?? {};
  let id = from;
  for (let steps = 0; steps < MAX_STEPS; steps += 1) {
    const node = graph.nodes.get(id);
    if (!node) throw new Stop(20, "图里没有节点 " + id);
    const { outcome, result } = runNode(node, ctx);
    ctx.results[id] = { ...(ctx.results[id] ?? {}), ...result };
    ctx.state.trail.push({ node: id, outcome, at: ctx.io.now() });
    ctx.record?.(id, outcome, result);
    if (node.type === "end") return node.status;
    id = nextNode(graph, id, outcome);
  }
  throw new Stop(20, `走了 ${MAX_STEPS} 步还没到终点，停下`);
}

// ---------------------------------------------------------------- 准备

export function worktreesOf(porcelain) {
  const out = [];
  let current = null;
  for (const line of String(porcelain ?? "").split(/\r?\n/)) {
    if (line.startsWith("worktree ")) out.push((current = { path: line.slice("worktree ".length), branch: null }));
    else if (line.startsWith("branch ") && current) current.branch = line.slice("branch ".length);
  }
  return out;
}

function projectOf(root, given, env) {
  const name = given ?? env.CEZAR_PROJECT_NAME ?? basename(root);
  if (!SLUG.test(name)) throw new Stop(2, "项目名不合规：" + name + "（用 --project 指定）");
  return name;
}

const stamp = (iso) => iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const fixDirOf = (io, project, given) => (given ? resolve(io.root, given) : join(io.home, "cezar-fix", project, "stage-0"));

function checkRoot(io) {
  const executor = io.read(join(io.root, ".ai", "executor"))?.trim();
  if (executor !== "cloud") throw new Stop(2, "这个脚本只属于云端版：本地版的地基返修照手册在执行副本里启动 .ai/goals/foundation.md");
  if (io.read(join(io.root, GRAPH_FILE)) === null) throw new Stop(2, "这里没有 " + GRAPH_FILE + "：请在服务器的项目副本根目录运行");
}

export function prepare(io, { card, dir, project }) {
  checkRoot(io);
  if (!card) throw new Stop(2, "prepare 要 --card <任务卡文件>");
  const cardText = io.read(resolve(io.root, card));
  if (!cardText || !cardText.trim()) throw new Stop(2, "任务卡读不到或是空的：" + card);
  const name = projectOf(io.root, project, io.env);
  const target = fixDirOf(io, name, dir);
  const inside = relative(join(io.root, ".ai", "cezar"), target);
  if (!inside.startsWith("..") && !isAbsolute(inside)) throw new Stop(2, "返修工作树不能放在 .ai/cezar/ 里（Cezar 重启时会当成孤儿清掉）");
  if (io.exists(target)) throw new Stop(2, "返修工作树已经在了：" + target + "。接着运行 run；要重新准备，先 git worktree remove 它");
  const git = (args) => io.spawn("git", args, { cwd: io.root, timeoutMs: 10 * 60000 });
  const must = (r, what) => {
    if (r.status !== 0) throw new Stop(2, what + "：" + String(r.stderr ?? "").trim().slice(0, 300));
    return String(r.stdout ?? "");
  };
  must(git(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", "+refs/heads/stage-0:refs/remotes/origin/stage-0"]),
    "取不到 origin 上的 main 和 stage-0（第一次交付地基照常在驾驶舱提交 foundation-delivery，不用这个脚本）");
  const lines = [];
  const archive = join(io.home, "cezar-archive", name, "stage-0-" + stamp(io.now()));
  for (const tree of worktreesOf(must(git(["worktree", "list", "--porcelain"]), "读不到工作树列表"))) {
    if (tree.branch !== "refs/heads/stage-0") continue;
    const dirty = must(io.spawn("git", ["-C", tree.path, "status", "--porcelain", "--untracked-files=no"], { timeoutMs: 60000 }), "读不到旧工作树的状态：" + tree.path);
    if (dirty.trim()) throw new Stop(2, "占着 stage-0 的旧工作树里有没提交的已跟踪改动，什么也没删：" + tree.path + "。先看清这些改动要不要，再删它");
    if (io.exists(join(tree.path, "local"))) {
      io.copyDir(join(tree.path, "local"), join(archive, "local"));
      lines.push("旧工作树的 local/ 已备份到：" + join(archive, "local"));
    }
    must(git(["worktree", "remove", "--force", tree.path]), "删不掉旧工作树 " + tree.path);
    lines.push("已删掉占着 stage-0 的旧工作树：" + tree.path);
  }
  if (git(["rev-parse", "-q", "--verify", "refs/heads/stage-0"]).status === 0 &&
      git(["merge-base", "--is-ancestor", "refs/heads/stage-0", "refs/remotes/origin/stage-0"]).status !== 0) {
    throw new Stop(2, "服务器本地的 stage-0 有远端没有的提交，没有动它：先看清这些提交（git log origin/stage-0..stage-0），推上去或丢掉之后再来");
  }
  io.mkdir(dirname(target));
  must(git(["worktree", "add", "-B", "stage-0", target, "refs/remotes/origin/stage-0"]), "建不了返修工作树");
  must(io.spawn("git", ["-C", target, "branch", "--set-upstream-to=origin/stage-0"], { timeoutMs: 60000 }), "设不了上游分支");
  lines.push("返修工作树：" + target + "（stage-0，对到 origin/stage-0）");
  const envFile = join(io.home, "secrets", name + ".env.local");
  if (io.exists(envFile)) {
    io.copyPrivate(envFile, join(target, ".env.local"));
    lines.push("已复制环境文件 ~/secrets/" + name + ".env.local");
  } else lines.push("没有 ~/secrets/" + name + ".env.local：本地检查要用的环境变量可能不全");
  const work = join(target, "local", "foundation-fix");
  io.mkdir(work);
  io.write(join(work, "card.md"), cardText);
  io.write(join(work, "state.json"), JSON.stringify({ schema: 1, project: name, root: io.root, preparedAt: io.now(), sessions: {}, loops: {}, trail: [] }, null, 2) + "\n");
  lines.push("下一步：node .ai/bin/foundation-fix.mjs run" + (dir ? " --dir " + dir : "") + (project ? " --project " + project : ""));
  return lines;
}

// ---------------------------------------------------------------- 运行

function loadFix(io, { dir, project }) {
  checkRoot(io);
  const name = projectOf(io.root, project, io.env);
  const target = fixDirOf(io, name, dir);
  const work = join(target, "local", "foundation-fix");
  const card = io.read(join(work, "card.md"));
  const stateText = io.read(join(work, "state.json"));
  if (card === null || stateText === null) throw new Stop(2, "没有准备好的返修工作树：" + target + "。先运行 prepare --card <任务卡文件>");
  return { name, target, work, card, state: JSON.parse(stateText) };
}

export function runFix(io, { dir, project, from }) {
  const { name, target, work, card, state } = loadFix(io, { dir, project });
  const branch = io.spawn("git", ["-C", target, "branch", "--show-current"], { timeoutMs: 60000 });
  if (String(branch.stdout ?? "").trim() !== "stage-0") throw new Stop(2, "返修工作树当前不在 stage-0 上：" + target);
  const graph = parseGraph(io.read(join(io.root, GRAPH_FILE)));
  if (from && !graph.nodes.has(from)) throw new Stop(2, "图里没有节点 " + from);
  const runId = "fix-" + stamp(io.now()).toLowerCase().replace(/[^a-z0-9]/g, "");
  const env = { ...io.env, PATH: withLocalBin(io.env.PATH, io.home), CEZ_BRANCH: "stage-0", CEZ_BASE: "main", CEZ_PROJECT_ID: name, CEZ_RUN_ID: runId };
  const minutes = (key, fallback) => Math.max(1, Number(io.env[key] ?? fallback) || fallback) * 60000;
  let seq = state.trail.length;
  const save = () => io.write(join(work, "state.json"), JSON.stringify(state, null, 2) + "\n");
  const ctx = {
    io, cwd: target, env, task: card.trim(), state, checkMs: minutes("FOUNDATION_FIX_CHECK_MINUTES", 120), agentMs: minutes("FOUNDATION_FIX_AGENT_MINUTES", 240),
    record(id, outcome, result) {
      seq += 1;
      if (result.log) {
        const { command, prompt, status, stdout, stderr, error, signal } = result.log;
        const text = ["$ " + command, "exit: " + (status ?? "-") + (signal ? " signal: " + signal : "") + (error ? " error: " + (error.code ?? error.message) : ""),
          ...(prompt ? ["--- prompt", prompt] : []), "--- stdout", String(stdout ?? ""), "--- stderr", String(stderr ?? "")].join("\n");
        io.write(join(work, String(seq).padStart(3, "0") + "-" + id + ".log"), text + "\n");
      }
      io.say(id + (outcome === null ? "" : " → " + outcome) + (result.notice ? "（" + result.notice + "）" : ""));
      save();
    },
  };
  const noticesBefore = (state.notices ?? []).length;
  let status;
  try {
    status = walk(graph, ctx, from ?? "start");
  } finally {
    save();
  }
  if ((state.notices ?? []).length > noticesBefore) io.say(NOTICE_LOST);
  if (status === "success") return 0;
  const mode = io.spawn("git", ["-C", target, "rev-parse", "--git-path", "cezar-delivery-mode"], { timeoutMs: 60000 });
  const modeFile = resolve(target, String(mode.stdout ?? "").trim());
  return io.read(modeFile)?.trim() === "needs-human" ? 10 : 20;
}

export function statusLines(io, { dir, project }) {
  const { target, state } = loadFix(io, { dir, project });
  const head = io.spawn("git", ["-C", target, "log", "-1", "--format=%h %s"], { timeoutMs: 60000 });
  return ["返修工作树：" + target, "当前提交：" + String(head.stdout ?? "").trim(), "准备于：" + state.preparedAt,
    "最近走过的节点：" + (state.trail.slice(-12).map((t) => t.node + (t.outcome ? "→" + t.outcome : "")).join("，") || "（还没有运行）")];
}

// ---------------------------------------------------------------- 命令行

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!["prepare", "run", "status"].includes(cmd)) throw new Stop(2, "用法：foundation-fix.mjs prepare --card <文件> | run [--from <节点>] | status（都可带 --dir、--project）");
  const flags = {};
  for (let k = 0; k < rest.length; k += 1) {
    const key = rest[k];
    if (!["--card", "--dir", "--project", "--from"].includes(key) || rest[k + 1] === undefined) throw new Stop(2, "不认识的参数：" + key);
    flags[key.slice(2)] = rest[(k += 1)];
  }
  if (flags.card && cmd !== "prepare") throw new Stop(2, "--card 只用于 prepare");
  if (flags.from && cmd !== "run") throw new Stop(2, "--from 只用于 run");
  return { cmd, ...flags };
}

export function defaultIo(env = process.env) {
  return {
    root: process.cwd(),
    home: homedir(),
    env,
    now: () => new Date().toISOString(),
    uuid: () => randomUUID(),
    say: (line) => process.stdout.write(line + "\n"),
    read: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    write: (path, text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, "utf8");
    },
    exists: (path) => existsSync(path),
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    copyDir: (from, to) => cpSync(from, to, { recursive: true, preserveTimestamps: true }),
    copyPrivate: (from, to) => {
      copyFileSync(from, to);
      chmodSync(to, 0o600);
    },
    spawn: (command, args, { cwd, env: childEnv, input, timeoutMs } = {}) => {
      const r = spawnSync(command, args, { cwd, env: childEnv ?? env, input, encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ?? null, signal: r.signal ?? null };
    },
  };
}

export function main(argv, io = defaultIo()) {
  try {
    const args = parseArgs(argv);
    if (args.cmd === "prepare") {
      for (const line of prepare(io, args)) io.say(line);
      return 0;
    }
    if (args.cmd === "status") {
      for (const line of statusLines(io, args)) io.say(line);
      return 0;
    }
    const code = runFix(io, args);
    io.say(code === 0 ? "交接完成：地基 PR 已更新，审查回执已交" : code === 10 ? "停下了：要你决定，人工单在返修工作树的 docs/stage0-report.md" : "停下了：受阻，原因在返修工作树的 docs/stage0-report.md 和受阻 PR 正文");
    return code;
  } catch (error) {
    if (error instanceof Stop) {
      io.say(error.message);
      return error.code;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
