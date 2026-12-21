// 审查结论的核验（2.3a 阶段 4 第 20 项）：verifyReview 与 inspectEvidence 的 pending 判断。假接口、假产物，不联网、不建仓库。
// M6 的 independent-review.yml 合入之前，状态与产物都是 helpers/review-fixture.mjs 造的假的。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspectEvidence, verifyReview } from "../trusted-release.mjs";
import { fixtureRoot } from "./helpers/fixture-root.mjs";
import { fakeApi, fakeArtifacts } from "./helpers/fake-api.mjs";
import { REVIEW_KEYS, giveReview } from "./helpers/review-fixture.mjs";

const REPO = "acme/shop";
const hex = (n) => String(n).padStart(40, "e");
const HEAD = hex(5);

function setup(options = {}, { pr = 12, head = HEAD } = {}) {
  process.env.GITHUB_REPOSITORY = REPO;
  const routes = {};
  const artifacts = {};
  giveReview({ routes, artifacts, repository: REPO, pr, head, ...options });
  if (options.status === false && !routes["commits/" + head + "/statuses?per_page=100"]) routes["commits/" + head + "/statuses?per_page=100"] = [[]];
  return { io: { api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts) }, routes, artifacts };
}
const verify = (options, { strict = false, pr = 12, head = HEAD } = {}) => {
  const { io } = setup(options, { pr, head });
  return verifyReview(pr, head, { strict }, io);
};

describe("verifyReview：可信的审查结论", () => {
  test("合规：状态、运行、产物、八个键、不同家族、清单够格", () => {
    const result = verify({});
    assert.equal(result.ok, true);
    assert.equal(result.reason, "ok");
    assert.equal(result.runId, 712);
    assert.equal(result.review.reviewerFamily, "codex");
  });
  test("strict 要求清单是 strict；standard 清单满足不要求 strict 的", () => {
    assert.equal(verify({ review: { checklist: "strict" } }, { strict: true }).ok, true);
    const weak = verify({ review: { checklist: "standard" } }, { strict: true });
    assert.deepEqual([weak.ok, weak.reason], [false, "review-invalid"]);
    assert.equal(verify({ review: { checklist: "strict" } }, { strict: false }).ok, true);
  });
  test("还没有结论：没有状态、状态是 pending → review-pending", () => {
    assert.deepEqual(verify({ status: false }).reason, "review-pending");
    assert.deepEqual(verify({ state: "pending" }).reason, "review-pending");
    assert.equal(verify({ state: "pending" }).ok, false);
  });
  test("有结论但不合格 → review-invalid：状态失败或出错", () => {
    for (const state of ["failure", "error"]) assert.deepEqual([verify({ state }).ok, verify({ state }).reason], [false, "review-invalid"], state);
  });
  test("取最新一条状态：旧的成功被新的失败覆盖（头没变也一样）", () => {
    const { io, routes } = setup({});
    const key = "commits/" + HEAD + "/statuses?per_page=100";
    routes[key] = [[{ context: "independent-review", state: "failure", creator: { login: "github-actions[bot]" }, target_url: "x" }, ...routes[key][0]]];
    assert.equal(verifyReview(12, HEAD, {}, io).reason, "review-invalid");
  });
  for (const [name, options] of [
    ["状态创建者不是 github-actions[bot]", { creator: "someone" }],
    ["目标链接不是本仓库的运行", { url: "https://github.com/evil/shop/actions/runs/712" }],
    ["目标链接不是运行链接", { url: "https://example.invalid/x" }],
    ["运行的工作流不是 independent-review.yml", { path: ".github/workflows/guard.yml" }],
    ["运行的事件不是 workflow_dispatch", { event: "pull_request_target" }],
    ["运行不在 main 上", { branch: "feature" }],
    ["运行没有成功", { conclusion: "failure" }],
    ["运行属于别的仓库", { runRepo: "evil/shop" }],
    ["运行没有 review-<头> 产物", { listed: false }],
    ["读不到产物（过期或不是单文件 review.json）", { review: null }],
    ["review.json 多一个键", { review: { extra: { receipt: "full" } } }],
    ["review.json 少一个键", { review: { omit: ["round"] } }],
    ["review.json 的 pr 不对", { review: { pr: 13 } }],
    ["review.json 的 headSha 不对", { review: { headSha: hex(6) } }],
    ["verdict 不是 approve", { review: { verdict: "reject" } }],
    ["审查者与作者同一家族", { review: { reviewerFamily: "claude", authorFamily: "claude" } }],
    ["同一家族只差大小写和空白", { review: { reviewerFamily: " Claude ", authorFamily: "claude" } }],
    ["审查者家族为空", { review: { reviewerFamily: "" } }],
    ["清单取值不认识", { review: { checklist: "light" } }],
    ["round 不是正整数", { review: { round: 0 } }],
    ["recordUrl 不是字符串", { review: { recordUrl: 5 } }],
  ]) {
    test("反例：" + name, () => {
      const result = verify(options);
      assert.equal(result.ok, false);
      assert.equal(result.reason, "review-invalid");
    });
  }
  test("输入不对：头不是完整提交号、PR 号不是正整数 → review-invalid，不查接口", () => {
    const { io } = setup();
    assert.equal(verifyReview(12, "abc", {}, io).reason, "review-invalid");
    assert.equal(verifyReview(0, HEAD, {}, io).reason, "review-invalid");
    assert.equal(io.api.calls.length, 0);
  });
  test("八个键恰是约定的那八个", () => assert.deepEqual([...REVIEW_KEYS].sort(), ["authorFamily", "checklist", "headSha", "pr", "recordUrl", "reviewerFamily", "round", "verdict"]));
});

describe("inspectEvidence：缺的证据是还没出结果（pending）还是已经不行（failed）", () => {
  const BOT = "github-actions[bot]";
  const run = (id, path, event) => ({ id, path: path + "@refs/heads/main", event, conclusion: "success", repository: { full_name: REPO } });
  // 头上的状态：每一项可以是 "ok" | "absent" | "pending" | "failed" | "forged"
  function evidence({ guard = "ok", verify = "ok", e2e = "ok", vercel = "ok" } = {}) {
    process.env.GITHUB_REPOSITORY = REPO;
    const head = hex(8);
    const statuses = [];
    const routes = {};
    const add = (kind, context, creator, runId, name) => {
      if (kind === "absent") return;
      statuses.push({
        context, state: kind === "pending" ? "pending" : kind === "failed" ? "failure" : "success", creator: { login: kind === "forged" ? "someone" : creator },
        ...(runId ? { target_url: "https://github.com/" + REPO + "/actions/runs/" + runId } : {}),
      });
      if (runId) {
        routes["actions/runs/" + runId] = run(runId, name === "guard" ? ".github/workflows/guard.yml" : ".github/workflows/e2e-status.yml", name === "guard" ? "pull_request_target" : "workflow_run");
        routes["actions/runs/" + runId + "/artifacts?per_page=100"] = [{ artifacts: [{ name: name + "-" + head }] }];
      }
    };
    add(guard, "guard", BOT, 101, "guard");
    add(e2e, "e2e", BOT, 201, "e2e");
    add(vercel, "Vercel", "vercel[bot]", 0, "vercel");
    routes["commits/" + head + "/statuses?per_page=100"] = [statuses];
    const checks = verify === "absent" ? [] : [{ name: "verify", head_sha: head, app: { slug: verify === "forged" ? "other-app" : "github-actions" }, conclusion: verify === "pending" ? null : verify === "failed" ? "failure" : "success" }];
    routes["commits/" + head + "/check-runs?filter=latest&per_page=100"] = [{ check_runs: checks }];
    return { head, io: { api: fakeApi(routes) } };
  }
  const headChecks = { evidence: "head-checks", guardExempt: false };
  const inspect = (options, cls = headChecks, opts) => {
    const { head, io } = evidence(options);
    return inspectEvidence(cls, head, io, opts);
  };

  test("全齐：ok", () => assert.deepEqual(inspect({}), { ok: true, missing: [], pending: false }));
  test("还没有结果（状态没出现、还在跑）：pending", () => {
    for (const options of [{ guard: "absent" }, { guard: "pending" }, { verify: "absent" }, { verify: "pending" }, { e2e: "absent" }, { e2e: "pending" }, { vercel: "absent" }, { vercel: "pending" }]) {
      const result = inspect(options);
      assert.equal(result.ok, false, JSON.stringify(options));
      assert.equal(result.pending, true, JSON.stringify(options));
    }
  });
  test("失败或来源不可信：pending 为假", () => {
    for (const options of [{ guard: "failed" }, { guard: "forged" }, { verify: "failed" }, { verify: "forged" }, { e2e: "failed" }, { e2e: "forged" }, { vercel: "failed" }]) {
      const result = inspect(options);
      assert.equal(result.ok, false, JSON.stringify(options));
      assert.equal(result.pending, false, JSON.stringify(options));
    }
  });
  test("一项在跑、另一项已经失败：失败为准，pending 为假", () => {
    assert.equal(inspect({ guard: "pending", e2e: "failed" }).pending, false);
    assert.equal(inspect({ verify: "failed", e2e: "absent" }).pending, false);
    assert.equal(inspect({ guard: "pending", e2e: "absent" }).pending, true);
  });
  test("名单（requiredChecks）：只核验名单里的项；免 guard 的类别照旧不看 guard", () => {
    assert.equal(inspect({ e2e: "absent", vercel: "absent" }, headChecks, { requiredChecks: ["verify", "guard"] }).ok, true);
    assert.equal(inspect({ guard: "absent" }, headChecks, { requiredChecks: ["verify", "guard"] }).pending, true);
    assert.equal(inspect({ guard: "absent" }, { evidence: "head-checks", guardExempt: true }, { requiredChecks: ["verify", "guard"] }).ok, true);
    assert.equal(inspect({ guard: "absent", verify: "absent" }, headChecks, { requiredChecks: ["guard"] }).pending, true);
    assert.equal(inspect({ e2e: "absent" }, headChecks, { requiredChecks: ["verify", "guard", "e2e"] }).missing.at(-1).startsWith("Missing trusted E2E or Vercel result on "), true);
    assert.equal(inspect({ vercel: "absent" }, headChecks, { requiredChecks: ["verify", "guard", "e2e"] }).ok, true, "名单里没有 Vercel 就不看它");
    assert.deepEqual(inspect({ guard: "failed", verify: "failed" }, headChecks, { requiredChecks: [] }), { ok: true, missing: [], pending: false });
  });
  test("名单也适用于 evidence 为 none 的类别（极简档的类型同步要名单去掉 guard 的检查）；不给名单仍是不查", () => {
    const none = { evidence: "none", guardExempt: true };
    assert.deepEqual(inspect({ verify: "failed" }, none), { ok: true, missing: [], pending: false });
    assert.equal(inspect({ verify: "failed" }, none, { requiredChecks: ["verify", "e2e"] }).ok, false);
  });
});

// 修复 1（审查发现 9）：真实的 downloadArtifact 对"压缩包里只有一个指定文件"的校验。其余测试都用假的下载器，替掉了这一段；这里在子进程里把 gh 换成假的，跑真实的实现。
describe("真实的 downloadArtifact：压缩包里只能有一个指定名字的 JSON 文件", () => {
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;
  const driver = fileURLToPath(new URL("./helpers/download-driver.mjs", import.meta.url));
  const dirs = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  function download(artifacts, name, fileName) {
    const dir = join(fixtureRoot(), "download-" + dirs.length + "-" + process.pid);
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    writeFileSync(join(dir, "artifacts.json"), JSON.stringify(artifacts));
    const result = spawnSync(process.execPath, ["--import", preload, driver, "900", name, ...(fileName ? [fileName] : [])], {
      cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, FAKE_GH_ARTIFACTS: join(dir, "artifacts.json"), FAKE_GH_ROUTES: join(dir, "routes.json") },
    });
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  }
  const body = { pr: 12, headSha: HEAD };
  test("只有 review.json 一个文件：读出内容", () => {
    assert.deepEqual(download({ ["900/review-" + HEAD]: body }, "review-" + HEAD, "review.json"), { ok: true, value: body });
  });
  test("多一个文件（哪怕是完整回执）、文件名不对、没有 JSON、有两个 JSON：都拒绝", () => {
    for (const [name, files] of [
      ["多一个 receipt.json", { "review.json": body, "receipt.json": {} }],
      ["多一个非 JSON 文件", { "review.json": body, "notes.txt": "x" }],
      ["文件名不对", { "other.json": body }],
      ["没有 JSON", { "notes.txt": "x" }],
      ["两个 JSON", { "review.json": body, "second.json": body }],
    ]) {
      const got = download({ ["900/review-" + HEAD]: { __files: files } }, "review-" + HEAD, "review.json");
      assert.equal(got.ok, false, name);
      assert.match(got.message, /^Expected one JSON file in artifact review-/, name);
    }
  });
  test("e2e 证据产物同样只许一个 deployment-evidence.json（playwright 报告绑定用它读运行号）", () => {
    const evidence = { sha: HEAD, e2eRunId: 950 };
    assert.deepEqual(download({ ["900/e2e-" + HEAD]: evidence }, "e2e-" + HEAD, "deployment-evidence.json"), { ok: true, value: evidence });
    const extra = download({ ["900/e2e-" + HEAD]: { __files: { "deployment-evidence.json": evidence, "extra.json": {} } } }, "e2e-" + HEAD, "deployment-evidence.json");
    assert.equal(extra.ok, false);
  });
  test("产物不存在：失败（与 gh 一样非 0）", () => {
    assert.equal(download({}, "review-" + HEAD, "review.json").ok, false);
  });
});
