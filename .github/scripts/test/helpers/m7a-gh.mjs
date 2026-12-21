// 假 gh（M7A 3.1 的测试用）：一个纯函数 handle(args, state) 加三种入口，状态都是同一份 JSON：
//   · 进程内：classify-failure-cases 直接把 handle 包成注入的 run；
//   · bash 里：脚本目录的 PATH 前面放一个叫 gh 的小脚本，转给 m7a-gh-cli.mjs（它读 M7A_GH_STATE 目录里的 state.json、把每次调用追加进 calls.log）；
//   · node 里：m7a-gh-preload.mjs（NODE_OPTIONS=--import=…）把子进程里 execFileSync("gh") 换成 handle。
//     Windows 上 execFileSync 起不了没有 .exe 的脚本，所以 bash 里的 gh 和 node 里的 gh 要分开接。
// state 的字段（都可省）：
//   pr          { headRefOid, baseRefName, headRefName, state, isCrossRepository, isDraft }，gh pr view 的应答
//   checkRuns   check-runs 列表（一页）；statuses 提交状态列表（一页）
//   runs        { "<运行编号>": 运行对象 }，gh api repos/{owner}/{repo}/actions/runs/<编号> 的应答
//   runList     gh run list 的应答
//   logs        { "<运行编号>": 文本 }，gh run view <编号> --log-failed 的应答；没有这个键就失败
//   rerunFail   为真时 gh run rerun 一律失败；rerunFailIds 里的编号失败
//   prViewFail  为真时 gh pr view 失败；apiFail 为真时 gh api 失败
//   rules       { "<分支>": [规则…] }，gh api [--paginate --slurp] repos/{owner}/{repo}/rules/branches/<分支> 的应答（带 --slurp 时包成一页）
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (message) => ({ code: 1, stdout: "", stderr: "fake gh: " + message + "\n" });

export function handle(args, state) {
  const [a, b] = args;
  if (a === "pr" && b === "view") {
    if (state.prViewFail) return fail("pr view failed");
    const pr = state.pr ?? {};
    const q = args.indexOf("-q");
    if (q >= 0) {
      if (args[q + 1] !== 'select(.state=="OPEN") | .headRefOid') return fail("unsupported -q " + args[q + 1]);
      return ok(pr.state === "OPEN" ? pr.headRefOid + "\n" : "");
    }
    return ok(JSON.stringify(pr) + "\n");
  }
  if (a === "api") {
    if (state.apiFail) return fail("api failed");
    const path = (args.slice(1).find((item) => !item.startsWith("-")) ?? "").replace(/^repos\/\{owner\}\/\{repo\}\//, "");
    const rules = /^rules\/branches\/([a-z-]+)$/.exec(path);
    if (rules) {
      const data = state.rules?.[rules[1]];
      return data === undefined ? fail("no rules for " + rules[1]) : ok(JSON.stringify(args.includes("--slurp") ? [data] : data) + "\n");
    }
    if (/^commits\/[0-9a-f]{40}\/check-runs\?/.test(path)) return ok(JSON.stringify([{ check_runs: state.checkRuns ?? [] }]) + "\n");
    if (/^commits\/[0-9a-f]{40}\/statuses\?/.test(path)) return ok(JSON.stringify([state.statuses ?? []]) + "\n");
    const run = /^actions\/runs\/(\d+)$/.exec(path);
    if (run) {
      const data = state.runs?.[run[1]];
      return data === undefined ? fail("no run " + run[1]) : ok(JSON.stringify(data) + "\n");
    }
    return fail("unsupported api " + path);
  }
  if (a === "run" && b === "list") return ok(JSON.stringify(state.runList ?? []) + "\n");
  if (a === "run" && b === "view") {
    const text = state.logs?.[args[2]];
    return typeof text === "string" ? ok(text) : fail("no logs for " + args[2]);
  }
  if (a === "run" && b === "rerun") {
    if (state.rerunFail || (state.rerunFailIds ?? []).map(String).includes(String(args[2]))) return fail("rerun denied " + args[2]);
    return ok();
  }
  return fail("unsupported call: " + args.join(" "));
}
