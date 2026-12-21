// 假链世界（一层结构与旧发布前缀的测试用）：在假仓库的某个分支上造提交，同时登记 PR、头上的证据、审查、可信状态与规则集。
// 与 release-current-cases.mjs 里的 newWorld 同一套路，但目标分支可选（main 或 integration），并带独立审查的假证据。
import { giveReview } from "./review-fixture.mjs";
import { deliveredFiles } from "./shape-world.mjs";

export const REPO = "acme/shop";
export const MAINT = "maint-login";
export const MACHINE = "robot";
export const BOT = "github-actions[bot]";
export const RUN_URL = "https://github.com/" + REPO + "/actions/runs/";
export const hex = (n) => String(n).padStart(40, "c");
export const mig = (name) => "db/migrations/" + name;
export const BOOT_HEAD = hex(1);

const key = {
  pulls: (sha) => "commits/" + sha + "/pulls?per_page=100",
  statuses: (sha) => "commits/" + sha + "/statuses?per_page=100",
  checks: (sha) => "commits/" + sha + "/check-runs?filter=latest&per_page=100",
};
export { key as routeKeys };

// main 的规则集：给出的检查名各配一个真实的集成号。
export function rulesFor(names) {
  return [[{ type: "required_status_checks", parameters: { required_status_checks: names.map((context) => ({ context, integration_id: 15368 })) } }]];
}

// 目标分支上"地基已交接"的文件，加档位与授权文件、空的批准记录。
export function baseFiles({ tier = "minimal", cap = 1, extra = {} } = {}) {
  return {
    ...deliveredFiles(),
    "docs/tier.md": "tier: " + tier + "\n",
    "docs/ops/authorizations.md": "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: " + cap + "\n\n## 降级动作\n",
    ".github/release-approvals.json": '{"approvals": []}\n',
    ...extra,
  };
}

export function newChain(repo, routes = {}, artifacts = {}, { start = 1 } = {}) {
  let counter = start;
  const w = {
    repo, routes, artifacts,
    counter: () => counter,
    setPulls(sha, prs) {
      routes[key.pulls(sha)] = [prs];
      if (!routes[key.statuses(sha)]) routes[key.statuses(sha)] = [[]];
    },
    pr({ sha, number, base = "main", head, headSha, mergedBy = MAINT, headRepo = REPO }) {
      const value = {
        number, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: sha, base: { ref: base },
        head: { ref: head, sha: headSha, repo: { full_name: headRepo } }, state: "closed",
      };
      if (mergedBy) value.merged_by = { login: mergedBy };
      return value;
    },
    // 给 PR 头登记证据；每个字段都可单独改坏（present: false 去掉，state、creator 等改坏）。
    evidence(head, n, { guard = {}, verify = {}, e2e = {}, vercel = {} } = {}) {
      const g = { present: true, creator: BOT, state: "success", runId: 100 + n, path: ".github/workflows/guard.yml", event: "pull_request_target", conclusion: "success", artifact: true, ...guard };
      const e = { present: true, creator: BOT, state: "success", runId: 200 + n, path: ".github/workflows/e2e-status.yml", event: "workflow_run", conclusion: "success", artifact: true, ...e2e };
      const v = { present: true, creator: "vercel[bot]", state: "success", ...vercel };
      const statuses = [];
      if (g.present) statuses.push({ context: "guard", state: g.state, creator: { login: g.creator }, target_url: RUN_URL + g.runId, ...(g.description ? { description: g.description } : {}) });
      if (e.present) statuses.push({ context: "e2e", state: e.state, creator: { login: e.creator }, target_url: RUN_URL + e.runId });
      if (v.present) statuses.push({ context: "Vercel", state: v.state, creator: { login: v.creator } });
      routes[key.statuses(head)] = [statuses];
      const checks = verify === false ? null : { name: "verify", head_sha: head, app: { slug: "github-actions" }, conclusion: "success", ...verify };
      routes[key.checks(head)] = [{ check_runs: checks ? [checks] : [] }];
      routes["actions/runs/" + g.runId] = { id: g.runId, path: g.path + "@refs/heads/main", event: g.event, conclusion: g.conclusion, repository: { full_name: REPO } };
      routes["actions/runs/" + g.runId + "/artifacts?per_page=100"] = [{ artifacts: g.artifact ? [{ name: "guard-" + head }] : [] }];
      routes["actions/runs/" + e.runId] = { id: e.runId, path: e.path + "@refs/heads/main", event: e.event, conclusion: e.conclusion, repository: { full_name: REPO } };
      routes["actions/runs/" + e.runId + "/artifacts?per_page=100"] = [{ artifacts: e.artifact ? [{ name: "e2e-" + head }] : [] }];
    },
    // 头上的独立审查（假）。
    review(head, number, options = {}) {
      return giveReview({ routes, artifacts, repository: REPO, pr: number, head, ...options });
    },
    // 在 onto 分支上造一次 squash 合并，登记 PR、证据与审查。返回 { sha, head, number }。
    // asMergeCommit: 造两父的合并提交（"创建合并提交"的形状：第一父是目标，第二父是 PR 头，一个真实存在的提交）；PR 与证据登记在这个真实的头上，headSha 给了就改登记它（造"第二父不是 PR 头"）。
    merge({ onto = "main", base = onto, branch, files, mergedBy = MAINT, number, headSha, noEvidence = false, evidence = {}, review = false, message, headRepo, asMergeCommit = false }) {
      counter += 1;
      const realHead = asMergeCommit ? repo.squashOnto(repo.rev(onto), files, "head of " + branch) : null;
      const head = headSha ?? realHead ?? hex(counter);
      const n = number ?? 10 + counter;
      const sha = asMergeCommit ? repo.mergeCommit(onto, realHead, message ?? "merge " + branch, files) : repo.squashOnto(onto, files, message ?? "merge " + branch);
      w.setPulls(sha, [w.pr({ sha, number: n, base, head: branch, headSha: head, mergedBy, headRepo })]);
      if (!noEvidence) w.evidence(head, counter, evidence);
      if (review) w.review(head, n, review === true ? {} : review);
      return { sha, head, number: n };
    },
    // 给合并提交本身登记 integration-schema 状态（可信时整组头证据都不用查）。
    schemaStatus(sha, { creator = BOT, state = "success", runId = 900, path = ".github/workflows/migrate-integration.yml", event = "workflow_run", branch = "main", conclusion = "success" } = {}) {
      routes[key.statuses(sha)] = [[{ context: "integration-schema", state, creator: { login: creator }, target_url: RUN_URL + runId }]];
      routes["actions/runs/" + runId] = { id: runId, repository: { full_name: REPO }, head_branch: branch, event, path: path + "@refs/heads/main", conclusion };
    },
  };
  return w;
}

// 批准记录（地基修订 pr 在目标 target 上合并后追加）：与 release-preview --print-approval --merged 打印的同一形状。
export function recordFor(repo, { number, merged, head, review, paths = ["src/lib/helper.ts"], migrationMode = "none" }) {
  const target = repo.git("rev-parse", merged + "^").trim();
  return {
    approvalId: "pr" + number + "-" + target.slice(0, 12), kind: "foundation-repair", pr: number, targetSha: target, baseSha: target, headSha: head,
    mergedTree: repo.tree(merged), allowedPaths: [...paths].sort(), migrationMode, ...(review ? { review } : {}),
  };
}
