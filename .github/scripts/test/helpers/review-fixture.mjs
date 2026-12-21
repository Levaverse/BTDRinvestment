// 独立审查（independent-review）的假证据：PR 头上的 independent-review 状态、它指向的 main 上的 independent-review.yml 运行、
// 运行带的 review-<头> 产物（review.json，恰八个键）。每个字段都可以单独改坏。M6 的签发工作流合入之前，M5 的测试都靠它。
export const REVIEW_KEYS = ["pr", "headSha", "verdict", "reviewerFamily", "authorFamily", "checklist", "round", "recordUrl"];

// review.json 的内容；omit 去掉某个键，extra 多加键。
export function reviewJson(pr, head, { omit = [], extra = {}, ...overrides } = {}) {
  const value = {
    pr, headSha: head, verdict: "approve", reviewerFamily: "codex", authorFamily: "claude", checklist: "standard", round: 1, recordUrl: "https://example.invalid/review/1",
    ...overrides,
  };
  for (const key of omit) delete value[key];
  return { ...value, ...extra };
}

// 在 routes（假接口）与 artifacts（假产物）里登记 PR 头 head 上的审查。返回 { runId }。
// 选项：state、creator、path、event、branch、conclusion、runRepo、artifact（有没有 review-<头> 产物）、listed（运行的产物清单里有没有它）、
// review（传给 reviewJson 的覆盖项，含 omit、extra；传 null 表示读不到产物）、status（false 表示不登记状态）、runId。
export function giveReview({
  routes, artifacts, repository, pr, head, runId = 700 + pr, state = "success", creator = "github-actions[bot]",
  path = ".github/workflows/independent-review.yml", event = "workflow_dispatch", branch = "main", conclusion = "success", runRepo = repository,
  listed = true, review = {}, status = true, url,
}) {
  const key = "commits/" + head + "/statuses?per_page=100";
  if (status) {
    const entry = { context: "independent-review", state, creator: { login: creator }, target_url: url ?? "https://github.com/" + repository + "/actions/runs/" + runId };
    if (routes[key]) routes[key] = [[entry, ...routes[key][0]], ...routes[key].slice(1)];
    else routes[key] = [[entry]];
  }
  routes["actions/runs/" + runId] = { id: runId, path: path + "@refs/heads/" + branch, event, head_branch: branch, conclusion, repository: { full_name: runRepo } };
  routes["actions/runs/" + runId + "/artifacts?per_page=100"] = [{ artifacts: listed ? [{ name: "review-" + head }, { name: "receipt-" + head }] : [] }];
  if (review !== null) artifacts[runId + "/review-" + head] = reviewJson(pr, head, review);
  return { runId };
}
