// merge-pr.sh 测试用的假 gh（M6A 2.6 阶段 3）：状态是一份 JSON（<世界目录>/gh-state.json），每次调用读、改、写；合并是在真实的裸仓库 origin 上做的
// （commit-tree 造合并提交并移动目标分支），所以合并提交号、第一父、祖先关系都是真的。bash 脚本里的 gh 是 PATH 里的小脚本，转到 m6a-merge-gh-cli.mjs。
// state 字段：
//   origin       裸仓库目录（绝对路径）
//   nextPr       下一个新建 PR 的编号；mergeCount 已发生的合并次数
//   put          合并请求的行为：ok 合并并返回；fail 不合并，退出 1；timeout 合并了但没有输出、退出 1
//   prs          { "<编号>": { number, state, baseRefName, headRefName, headRefOid, isCrossRepository, isDraft, title, body, mergeCommit, mergeStateStatus } }
//   statuses     { "<提交>": [ { id, context, state, afterMerges? } ] }：afterMerges 为 n 的状态要等第 n 次合并之后才看得见；键 "*" 对任何提交都生效
//   failures     { prView: 接下来 N 次 pr view 失败, viewAfterPut: PUT 之后 N 次 pr view 失败, edit: true 时 pr edit 失败, ready: true 时 pr ready 失败, titleRead: true 时按 title 读失败 }
//   deleteHeadOnMerge  为真时合并之后删掉 PR 的头分支（模拟"合并后自动删除头分支"）
//   advanceOnPut       分支名：下一次合并请求到达时先把这个分支推进一格再合并（模拟目标在最后一次核对之后、合并请求之前前进；GitHub 的合并接口约束不了目标）
//   onReady      { "<编号>": "<提交>" }：该 PR 在 pr ready（不带 --undo）之后头变成这个提交
const fail = (message, status) => ({ code: 1, stdout: "", stderr: "gh: " + message + (status ? " (HTTP " + status + ")" : "") + "\n" });
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const OWNER = "https://github.com/o/r/pull/";

function fieldsOf(args, flag) {
  const index = args.indexOf(flag);
  return index < 0 ? null : args[index + 1];
}

// -f / --field key=value
function formFields(args) {
  const found = {};
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "-f" || args[i] === "--field") {
      const text = args[i + 1];
      const at = text.indexOf("=");
      found[text.slice(0, at)] = text.slice(at + 1);
    }
  }
  return found;
}

const bodyOf = (pr, names) => {
  const out = {};
  for (const name of names) {
    if (name === "mergeCommit") out.mergeCommit = pr.mergeCommit ? { oid: pr.mergeCommit } : null;
    else if (name === "autoMergeRequest") out.autoMergeRequest = null;
    else if (name === "mergeStateStatus") out.mergeStateStatus = pr.mergeStateStatus ?? "CLEAN";
    else if (name === "url") out.url = OWNER + pr.number;
    else out[name] = pr[name] ?? null;
  }
  return out;
};

// io.git(...args) 在裸仓库 origin 里运行 git 并返回去掉首尾空白的输出；失败抛错。
export function handle(args, state, io) {
  const [a, b] = args;
  const failures = (state.failures ??= {});
  if (a === "repo" && b === "view") return ok("o/r\n");
  if (a === "pr" && b === "view") {
    if (failures.prView > 0) { failures.prView -= 1; return fail("pr view failed"); }
    if (failures.viewAfterPut > 0 && state.putDone) { failures.viewAfterPut -= 1; return fail("pr view failed after the merge request"); }
    const pr = state.prs?.[args[2]];
    if (!pr) return fail("Could not resolve to a PullRequest", 404);
    const names = (fieldsOf(args, "--json") ?? "number").split(",");
    const jq = fieldsOf(args, "--jq") ?? fieldsOf(args, "-q");
    if (names.length === 1 && names[0] === "title" && failures.titleRead) return fail("title unreadable");
    if (jq !== null) {
      if (jq === ".baseRefName") return ok(pr.baseRefName + "\n");
      if (jq !== ".title") return fail("unsupported --jq " + jq);
      return ok(pr.title + "\n");
    }
    return ok(JSON.stringify(bodyOf(pr, names)) + "\n");
  }
  if (a === "pr" && b === "ready") {
    const pr = state.prs?.[args[2]];
    if (!pr) return fail("no PR", 404);
    if (failures.ready) return fail("ready failed");
    if (args.includes("--undo")) {
      pr.isDraft = true;
    } else {
      pr.isDraft = false;
      if (state.onReady?.[pr.number]) pr.headRefOid = state.onReady[pr.number];
    }
    return ok();
  }
  if (a === "pr" && b === "edit") {
    const pr = state.prs?.[args[2]];
    if (!pr) return fail("no PR", 404);
    if (failures.edit) return fail("edit failed");
    const title = fieldsOf(args, "--title");
    if (title !== null) pr.title = title;
    if (fieldsOf(args, "--body-file") !== null) pr.bodyEdited = true;
    return ok();
  }
  if (a === "pr" && b === "list") {
    const head = fieldsOf(args, "--head");
    const wanted = (fieldsOf(args, "--state") ?? "open").toUpperCase();
    const list = Object.values(state.prs ?? {}).filter((pr) => pr.headRefName === head && (wanted === "ALL" || pr.state === wanted));
    return ok(JSON.stringify(list.map((pr) => ({ number: pr.number }))) + "\n");
  }
  if (a === "pr" && b === "create") {
    const base = fieldsOf(args, "--base");
    const head = fieldsOf(args, "--head");
    let sha;
    try {
      sha = io.git("rev-parse", "--verify", "refs/heads/" + head);
    } catch {
      return fail("head branch " + head + " is not on origin");
    }
    const number = state.nextPr ?? 100;
    state.nextPr = number + 1;
    (state.prs ??= {})[number] = {
      number, state: "OPEN", baseRefName: base, headRefName: head, headRefOid: sha, isCrossRepository: false, isDraft: false,
      title: fieldsOf(args, "--title") ?? "", body: fieldsOf(args, "--body") ?? "", mergeCommit: null,
    };
    return ok(OWNER + number + "\n");
  }
  if (a === "pr" && b === "close") {
    const pr = state.prs?.[args[2]];
    if (!pr) return fail("no PR", 404);
    pr.state = "CLOSED";
    return ok();
  }
  if (a === "pr" && b === "merge") return ok();
  if (a === "api") {
    const path = (args.slice(1).find((item, index, list) => !item.startsWith("-") && list[index - 1] !== "--method" && list[index - 1] !== "-f" && list[index - 1] !== "--field" && list[index - 1] !== "--jq") ?? "")
      .replace(/^repos\/\{owner\}\/\{repo\}\//, "");
    // compare/<目标>...<头>：按裸仓库算出的改动文件，一行一个（调用方的 --jq 只取文件名）
    const compare = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path);
    if (compare) {
      if (failures.compare) return fail("compare failed");
      return ok(io.git("diff", "--name-only", compare[1] + "..." + compare[2]) + "\n");
    }
    const merge = /^pulls\/(\d+)\/merge$/.exec(path);
    if (merge && args.includes("PUT")) {
      const pr = state.prs?.[merge[1]];
      if (!pr) return fail("Not Found", 404);
      const form = formFields(args);
      state.calledPut = (state.calledPut ?? 0) + 1;
      state.lastPut = form;
      if (state.put === "fail") return fail("Pull Request is not mergeable", 405);
      if (pr.state !== "OPEN") return fail("Pull Request is not open", 405);
      if (form.sha !== pr.headRefOid) return fail("Head branch was modified. Review and try the merge again.", 409);
      // 合并接口只核对头（sha=），不核对目标：别人在这一刻把目标推进了一格，合并照样发生在新的目标上（GitHub 的真实行为；advanceOnPut 模拟它）
      if (state.advanceOnPut) {
        const moved = state.advanceOnPut;
        state.advanceOnPut = null;
        const tip = io.git("rev-parse", "--verify", "refs/heads/" + moved);
        io.git("update-ref", "refs/heads/" + moved, io.git("commit-tree", io.git("rev-parse", "--verify", tip + "^{tree}"), "-p", tip, "-m", "moved during the merge request"));
      }
      const parent = io.git("rev-parse", "--verify", "refs/heads/" + pr.baseRefName);
      const tree = io.git("rev-parse", "--verify", pr.headRefOid + "^{tree}");
      const parents = form.merge_method === "merge" ? ["-p", parent, "-p", pr.headRefOid] : ["-p", parent];
      const commit = io.git("commit-tree", tree, ...parents, "-m", form.commit_title ?? "merge");
      io.git("update-ref", "refs/heads/" + pr.baseRefName, commit);
      pr.state = "MERGED";
      pr.mergeCommit = commit;
      state.mergeCount = (state.mergeCount ?? 0) + 1;
      state.putDone = true;
      if (state.deleteHeadOnMerge) io.git("update-ref", "-d", "refs/heads/" + pr.headRefName);
      if (state.put === "timeout") return { code: 1, stdout: "", stderr: "gh: timeout\n" };
      return fieldsOf(args, "--jq") === ".merged" ? ok("true\n") : ok(JSON.stringify({ sha: commit, merged: true, message: "merged" }) + "\n");
    }
    const statuses = /^commits\/([0-9a-f]{40})\/statuses/.exec(path);
    if (statuses) {
      // 键 "*" 的状态对任何提交都看得见（合并提交号事先不知道时用）
      const visible = [...(state.statuses?.[statuses[1]] ?? []), ...(state.statuses?.["*"] ?? [])].filter((entry) => (entry.afterMerges ?? 0) <= (state.mergeCount ?? 0));
      return ok(JSON.stringify([...visible].sort((x, y) => (y.id ?? 0) - (x.id ?? 0))) + "\n");
    }
    return fail("unsupported api " + path);
  }
  return fail("unsupported call: " + args.join(" "));
}
