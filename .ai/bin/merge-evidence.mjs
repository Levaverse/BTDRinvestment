// 极简档（交付分支 main）的合并凭据：一个 PR 被合并之后，证明"合并时必过检查全绿"的那一份记录。
//   node .ai/bin/merge-evidence.mjs --pr <编号> --sha <40 位合并提交> [--base main]
// 标准输出一行 JSON；退出 0 有凭据，1 没有（why 说明原因），3 读不了（网络、限流、5xx、读不出必过名单），2 用法错。
// 凭据只有一个读取处：batch-state.mjs 的 settleMerged 只收这里返回的结果。检查本身用 trusted-release.mjs 的 checkEvidence（门禁判定同一份代码）。
// 导入本文件没有副作用；外部调用都经可注入的 io。
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { checkEvidence, defaultIo as trustedIo } from "../../.github/scripts/trusted-release.mjs";
import { readRequiredChecks } from "./delivery-base.mjs";

const fullSha = /^[a-f0-9]{40}$/;

// Real connections. trusted-release reads the repository from GITHUB_REPOSITORY, so fill it in from the checkout first.
export function defaultIo(repo = process.cwd()) {
  let ready = false;
  const prepare = () => {
    if (ready) return;
    if (!process.env.GITHUB_REPOSITORY) {
      process.env.GITHUB_REPOSITORY = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
        { cwd: repo, encoding: "utf8", timeout: 30000 }).trim();
    }
    ready = true;
  };
  const api = (endpoint, paginate = false) => {
    prepare();
    return trustedIo.api(endpoint, paginate);
  };
  return {
    ...trustedIo,
    api,
    readPr(pr) {
      return JSON.parse(execFileSync("gh", ["pr", "view", String(pr), "--json", "state,mergeCommit,headRefOid,baseRefName,isCrossRepository,mergedAt"],
        { cwd: repo, encoding: "utf8", timeout: 30000 }));
    },
    commit(sha) {
      return api("commits/" + sha);
    },
    isOnDelivery(sha, base) {
      execFileSync("git", ["fetch", "origin", "refs/heads/" + base + ":refs/remotes/origin/" + base], { cwd: repo, stdio: "ignore", timeout: 60000 });
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/" + base], { cwd: repo, stdio: "ignore", timeout: 30000 });
        return true;
      } catch (error) {
        if (error.status === 1) return false;
        throw error;
      }
    },
    // 必过名单只有一个口径：delivery-base.mjs 的 readRequiredChecks（内部就是 tier.mjs 的 requiredChecksFromRules，门禁判定同一份）。
    requiredChecks(base) {
      return readRequiredChecks(base, { io: { rules: (target) => api("rules/branches/" + target, true).flat() } });
    },
    checkEvidence,
  };
}

// -> { ok: true, evidence } | { ok: false, why, missing? }. why: not-merged, not-on-delivery, merge-shape, tree-differs, checks-missing, unreadable.
// guardExempt：子任务（fix/foundation-<n>，地基修订、勘误、类型同步）的 guard 按类别本来就红，合并入口按类别放行，这里就不再要 guard 绿。
export async function readMergeEvidence({ pr, mergeSha, base = "main", io = defaultIo(), guardExempt = false } = {}) {
  try {
    if (!Number.isSafeInteger(pr) || pr < 1 || !fullSha.test(mergeSha ?? "")) return { ok: false, why: "unreadable" };
    const view = await io.readPr(pr);
    if (view?.isCrossRepository !== false || view.state !== "MERGED" || view.mergeCommit?.oid !== mergeSha || view.baseRefName !== base) {
      return { ok: false, why: "not-merged" };
    }
    const head = view.headRefOid;
    if (!fullSha.test(head ?? "")) return { ok: false, why: "unreadable" };
    // The evidence is the state the head had when the PR merged: results that arrived after that cannot show the merge was green.
    const mergedAt = view.mergedAt;
    if (typeof mergedAt !== "string" || !Number.isFinite(Date.parse(mergedAt))) return { ok: false, why: "unreadable" };
    if (!(await io.isOnDelivery(mergeSha, base))) return { ok: false, why: "not-on-delivery" };
    const merge = await io.commit(mergeSha);
    const parents = merge?.parents;
    if (!Array.isArray(parents) || parents.length !== 1 || !fullSha.test(parents[0]?.sha ?? "")) return { ok: false, why: "merge-shape" };
    const target = parents[0].sha;
    const headCommit = await io.commit(head);
    if (!merge.commit?.tree?.sha || headCommit?.commit?.tree?.sha !== merge.commit.tree.sha) return { ok: false, why: "tree-differs" };
    const names = await io.requiredChecks(base);
    if (!Array.isArray(names) || names.length === 0) return { ok: false, why: "unreadable" };
    const checked = await io.checkEvidence(guardExempt ? { id: "child", guardExempt: true } : { id: "module" }, head, io, { requiredChecks: names, notAfter: mergedAt });
    if (!checked?.ok) return { ok: false, why: "checks-missing", missing: Array.isArray(checked?.missing) ? checked.missing : [] };
    return {
      ok: true,
      evidence: { prNumber: pr, headSha: head, targetSha: target, mergeSha, checks: names, mergedAt, at: new Date().toISOString(), ...(guardExempt ? { guardExempt: true } : {}) },
    };
  } catch {
    return { ok: false, why: "unreadable" };
  }
}

function parse(argv) {
  const opts = { base: "main" };
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) return null;
    if (argv[i] === "--pr") opts.pr = Number(value);
    else if (argv[i] === "--sha") opts.sha = value;
    else if (argv[i] === "--base") opts.base = value;
    else return null;
  }
  return Number.isSafeInteger(opts.pr) && opts.pr > 0 && fullSha.test(opts.sha ?? "") && ["main", "integration"].includes(opts.base) ? opts : null;
}

export async function main(argv = process.argv.slice(2), { io, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text) } = {}) {
  const opts = parse(argv);
  if (!opts) {
    err("Usage: merge-evidence.mjs --pr <number> --sha <40-hex merge commit> [--base main]\n");
    return 2;
  }
  const result = await readMergeEvidence({ pr: opts.pr, mergeSha: opts.sha, base: opts.base, ...(io ? { io } : {}) });
  out(JSON.stringify(result) + "\n");
  if (result.ok) return 0;
  return result.why === "unreadable" ? 3 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
