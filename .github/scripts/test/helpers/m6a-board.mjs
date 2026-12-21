// 认领看板的假接口（M6A 2.6）：在内存里实现 GitHub 内容接口的"带 SHA 条件写入"，让 claim.mjs 的 openBoardIo 经注入的 invoke 使用。
// 每次调用先 await setImmediate 再处理，所以两个并发的写入者真的会交错：都先读到同一个 SHA，先写的成功，后写的收到 409。
//   makeFakeBoard({ exists, remote })  → { invoke, state, requests, ... }
//   state.board        看板内容（对象）或 null（ops-board 分支还没建）
//   state.sha          当前文件的 SHA
//   state.remote       Map：远端分支名 → 提交号（git ls-remote origin 与建引用接口读它）
//   state.prs          { 分支: [{ number }] }，gh pr list --head 的应答
//   state.times        { 提交号: ISO 时间 }，gh api .../commits/<sha> 的提交时间
//   fail(match, status, text)  下一次匹配的请求抛带 (HTTP <码>) 的错误（match 是 "METHOD 路径前缀" 字符串或函数）
//   timeoutAfterApply()        下一次写入先生效再抛"超时"（没有状态码）
// 没有带 -f sha= 的写入按"不做条件判断"处理（用来自证：把 write 改成不带 sha，CL-1 必须失败）。
import { createHash } from "node:crypto";

const shaOf = (text) => createHash("sha1").update(text).digest("hex");
const stop = () => new Promise((resolve) => setImmediate(resolve));

export function httpError(status, text = "error") {
  const stderr = "gh: " + text + " (HTTP " + status + ")";
  return Object.assign(new Error("Command failed: gh api\n" + stderr), { stderr, status: 1 });
}

export function makeFakeBoard({ board = null, remote = {}, prs = {}, times = {} } = {}) {
  const state = {
    board: board === null ? null : structuredClone(board), sha: null, branchExists: board !== null,
    remote: new Map(Object.entries(remote)), prs, times, writes: 0, objects: new Map(), ops: [],
  };
  if (board !== null) state.sha = shaOf(JSON.stringify(board));
  const requests = [];
  const failures = [];
  let timeoutOnce = false;

  const flag = (args, name) => {
    const at = args.indexOf(name);
    const found = at < 0 ? null : args[at + 1];
    return found;
  };
  const field = (args, key) => {
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "-f" && args[i + 1].startsWith(key + "=")) return args[i + 1].slice(key.length + 1);
    }
    return undefined;
  };

  async function invoke(file, args, options = {}) {
    await stop();
    const key = file + " " + args.join(" ");
    requests.push({ file, args: [...args], input: options.input });
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    const path = file === "gh" && args[0] === "api" ? args.find((item, index) => index > 0 && !item.startsWith("-") && args[index - 1] !== "--method" && args[index - 1] !== "-f" && args[index - 1] !== "--input").replace(/^repos\/\{owner\}\/\{repo\}\/?/, "") : "";
    const label = method + " " + path;
    for (let i = 0; i < failures.length; i++) {
      const hit = typeof failures[i].match === "function" ? failures[i].match(label, args) : label.startsWith(failures[i].match);
      if (hit) {
        const [item] = failures.splice(i, 1);
        throw item.error;
      }
    }
    if (file === "git" && args[0] === "ls-remote") {
      const pattern = args[2];
      const prefix = pattern.replace(/\*$/, "");
      const lines = [];
      for (const [name, sha] of state.remote) {
        const ref = "refs/heads/" + name;
        if (pattern.endsWith("*") ? ref.startsWith(prefix) : ref === pattern) lines.push(sha + "\t" + ref);
      }
      return lines.join("\n");
    }
    if (file === "gh" && args[0] === "pr" && args[1] === "list") {
      return JSON.stringify(state.prs[flag(args, "--head")] ?? []);
    }
    if (file !== "gh" || args[0] !== "api") throw new Error("fake board: unsupported call " + key);
    if (path === "") return JSON.stringify({ full_name: "o/r" });
    if (path.startsWith("contents/board.json")) {
      if (method === "GET") {
        if (!state.branchExists || state.board === null) throw httpError(404, "Not Found");
        return JSON.stringify({ type: "file", encoding: "base64", sha: state.sha, content: Buffer.from(JSON.stringify(state.board, null, 2) + "\n").toString("base64").replace(/(.{60})/g, "$1\n") });
      }
      if (method === "PUT") {
        if (!state.branchExists) throw httpError(404, "Branch not found");
        const given = field(args, "sha");
        if (given !== undefined && given !== state.sha) throw httpError(409, "Conflict");
        // 没有 sha 的写入：真实的 GitHub 会拒绝覆盖已有文件（422），这里按"不做条件判断"照写，供原子性自证用。
        const text = Buffer.from(field(args, "content"), "base64").toString("utf8");
        state.board = JSON.parse(text);
        state.sha = shaOf(text + state.writes);
        state.writes += 1;
        state.ops.push(state.board.lastOp);
        if (timeoutOnce) {
          timeoutOnce = false;
          throw Object.assign(new Error("Command failed: gh api\ntimeout"), { code: "ETIMEDOUT" });
        }
        return JSON.stringify({ content: { sha: state.sha } });
      }
    }
    if (method === "POST" && path === "git/blobs") {
      const sha = shaOf("blob" + field(args, "content"));
      state.objects.set(sha, { blob: field(args, "content") });
      return JSON.stringify({ sha });
    }
    if (method === "POST" && path === "git/trees") {
      const body = JSON.parse(options.input);
      const sha = shaOf("tree" + options.input);
      state.objects.set(sha, { tree: body.tree });
      return JSON.stringify({ sha });
    }
    if (method === "POST" && path === "git/commits") {
      const body = JSON.parse(options.input);
      const sha = shaOf("commit" + options.input);
      state.objects.set(sha, { commit: body });
      return JSON.stringify({ sha });
    }
    if (method === "POST" && path === "git/refs") {
      const body = JSON.parse(options.input);
      const name = body.ref.replace(/^refs\/heads\//, "");
      if (name === "ops-board") {
        if (state.branchExists) throw httpError(422, "Reference already exists");
        const tree = state.objects.get(state.objects.get(body.sha)?.commit.tree)?.tree;
        const blob = state.objects.get(tree?.[0]?.sha)?.blob;
        state.branchExists = true;
        state.board = JSON.parse(blob);
        state.sha = shaOf(blob);
        return JSON.stringify({ ref: body.ref });
      }
      if (state.remote.has(name)) throw httpError(422, "Reference already exists");
      state.remote.set(name, body.sha);
      return JSON.stringify({ ref: body.ref });
    }
    const commit = /^commits\/([0-9a-f]{40})$/.exec(path);
    if (commit) {
      const at = state.times[commit[1]];
      if (!at) throw httpError(404, "Not Found");
      return JSON.stringify({ sha: commit[1], commit: { committer: { date: at } } });
    }
    throw new Error("fake board: unsupported api " + label);
  }

  return {
    invoke, state, requests,
    // 下一次匹配的请求抛错。match：以 "METHOD 路径" 开头的字符串，或 (label, args) => boolean。
    fail(match, status, text) {
      failures.push({ match, error: status === null ? Object.assign(new Error("Command failed: gh api\ntimeout"), { code: "ETIMEDOUT" }) : httpError(status, text) });
    },
    failAlways(match, status, text) {
      for (let i = 0; i < 20; i++) failures.push({ match, error: httpError(status, text) });
    },
    timeoutAfterApply() {
      timeoutOnce = true;
    },
    writes: () => requests.filter((request) => request.args.includes("PUT") || (request.args.includes("POST") && request.args.includes("--method"))),
    puts: () => requests.filter((request) => request.args.includes("PUT")),
  };
}

// 一个可以放在 io 位置上的、不等待的 openBoardIo（测试用）。
export const noSleep = async () => {};
