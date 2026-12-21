// 预览槽位的工作流入口（M5 3.2 第 5 步）：preview-slots-entry.mjs 的 apply 与 reap。
// 数据库层用假实现记录调用（不连库）；Git 用夹具仓库里的真 Git（候选树、迁移预检、collectBatches 都是真实现），GitHub 接口与产物下载用假的。
// 核心断言：校验不过、不建槽位的情形，假数据库的调用计数为 0（connectPreview 都没调），状态与摘要里有原因。
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { MIGRATIONS_DIR, classify } from "../change-classes.mjs";
import { SEED_FILE, collectBatches } from "../migrate-schema.mjs";
import { slotExitCode } from "../preview-evidence.mjs";
import * as entry from "../preview-slots-entry.mjs";
import { collectPrFacts, migrationProblem } from "../release-preview.mjs";
import { fakeApi, fakeArtifacts } from "./helpers/fake-api.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { modulesJson } from "./helpers/shape-world.mjs";

const REPO = "acme/shop";
const MAIN_SHA = "9".repeat(40);
const NOW = Date.parse("2026-01-10T12:00:00Z");
const MIN = 60000;
const FOUNDATION = "20260101000000_foundation_schema.sql";
const FOUNDATION_SQL = "create table items (id int);\nalter table items enable row level security;\ncreate policy p on items for select to :\"web_role\" using (true);\n";
const SEED = "insert into items (id) values (1) on conflict do nothing;\n";
const STORE = "20260102000000_storefront_add.sql";
const STORE_SQL = "create table s (id int);\n";
// 迁移目录与种子文件取自常量（1.7b 第二段改路径时这里不用动）。
const mig = (name) => MIGRATIONS_DIR + name;

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));

const ENV = { PREVIEW_SCHEMA_MODE: "slots", GITHUB_REPOSITORY: REPO, GITHUB_REF: "refs/heads/main", GITHUB_RUN_ID: "900", GITHUB_SHA: MAIN_SHA, GITHUB_EVENT_NAME: "workflow_run" };

// ───────── 夹具 ─────────

let counter = 0;
// 夹具世界：integration 上的提交序列（第 0 个是引导批），PR 头都是 integration 某个提交之上的分支。
function world(files = {}) {
  const repo = createRepo("pse-" + (counter += 1));
  repos.push(repo);
  const c0 = repo.commit({ "docs/modules.json": modulesJson, "README.md": "base\n", [SEED_FILE]: SEED, [mig(FOUNDATION)]: FOUNDATION_SQL, ...files }, "foundation", "integration");
  repo.setRemote("integration", c0);
  const w = { repo, c0, tip: c0, heads: new Map(), releases: [{ sha: c0, owner: "foundation" }] };
  w.release = (owner, newFiles, message = "release " + owner) => {
    const sha = repo.commit(newFiles, message, "integration");
    repo.setRemote("integration", sha);
    w.tip = sha;
    w.releases.push({ sha, owner });
    return sha;
  };
  w.pr = (number, ref, newFiles, base = w.tip) => {
    repo.branch(ref, base);
    const sha = repo.commit(newFiles, "pr " + number, ref);
    w.heads.set(number, sha);
    return sha;
  };
  return w;
}

function inCwd(dir, action) {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return action();
  } finally {
    process.chdir(before);
  }
}

function makeIo(w, { routes = {}, artifacts = {} } = {}) {
  const io = { statuses: [], summaries: [], gitCalls: [], apiCalls: [] };
  const api = fakeApi(routes);
  io.api = (endpoint, paginate) => {
    io.apiCalls.push(endpoint);
    return api(endpoint, paginate);
  };
  io.git = (...args) => {
    io.gitCalls.push(args);
    if (args[0] === "fetch") {
      const pull = /^\+refs\/pull\/(\d+)\/head:(refs\/preview-slots\/pr-\d+)$/.exec(args.at(-1));
      if (pull) {
        const sha = w.heads.get(Number(pull[1]));
        if (!sha) throw new Error("no such pull request ref");
        w.repo.git("update-ref", pull[2], sha);
      }
      return "";
    }
    return w.repo.git(...args).trim();
  };
  io.show = (spec) => w.repo.git("show", spec);
  io.downloadArtifact = fakeArtifacts(artifacts);
  io.postStatus = (entryStatus) => io.statuses.push(entryStatus);
  io.summary = (text) => io.summaries.push(text);
  return io;
}

// 假数据库层：记录调用顺序；readState 每次返回 state 的副本；applyPlan 记下 plan 结果。
// live 为真时登记表是"活的"：applyPlan 按 expect 条件更新传入的 state 对象（跨多次运行共用同一个对象就能模拟"上一次运行提交后中断"），
// rebuildSlot 在代际与 sha 对得上时才置 ready（对不上返回 superseded），与数据库层同一规则。
function makeDb({ state = { slots: [], pending: [] }, applyResult = { newCapacityEvent: false, wiped: [] }, applyFails = [], rebuild, isolationError, last = null, live = false } = {}) {
  const calls = [];
  const applied = [];
  const rebuilds = [];
  const reaps = [];
  const fails = [...applyFails];
  const client = {
    async connect() { calls.push("client.connect"); },
    async end() { calls.push("client.end"); },
  };
  return {
    calls, applied, rebuilds, reaps,
    db: {
      async connectPreview(options) { calls.push("connectPreview"); assert.deepEqual(Object.keys(options), ["env"]); return client; },
      async assertPreviewIsolation() { calls.push("assertPreviewIsolation"); if (isolationError) throw isolationError; },
      async readState() { calls.push("readState"); return structuredClone(state); },
      async applyPlan(_client, result, options) {
        calls.push("applyPlan");
        applied.push({ result, options });
        const failure = fails.shift();
        if (failure) throw failure;
        if (live) {
          for (const { slot, expect, set } of result.updates ?? []) {
            const row = state.slots.find((entryRow) => entryRow.slot === slot);
            if (!row || row.state !== expect.state || row.generation !== expect.generation) throw Object.assign(new Error("Preview slot registry was modified concurrently"), { name: "RegistryConflict" });
            Object.assign(row, set);
          }
          for (const op of result.pending ?? []) {
            state.pending = state.pending.filter((entryRow) => entryRow.pr !== op.pr);
            if (op.op === "upsert") state.pending.push({ pr: op.pr, sha: op.sha, requestedAt: options.now });
          }
        }
        return applyResult;
      },
      async rebuildSlot(_client, args) {
        calls.push("rebuildSlot");
        rebuilds.push(args);
        if (live) {
          const row = state.slots.find((entryRow) => entryRow.slot === args.slot);
          if (!row || row.state !== "building" || row.generation !== args.generation || row.sha !== args.sha) return { ok: false, superseded: true, code: "superseded", freed: false };
          Object.assign(row, { state: "ready", baseSha: args.baseSha });
        }
        if (rebuild) return rebuild(args);
        return { ok: true, status: { sha: args.sha, state: "success", description: "slot=" + args.slot.slice(-2) + " gen=" + args.generation + " base=" + args.baseSha.slice(0, 7) } };
      },
      async lastReap() { calls.push("lastReap"); return last; },
      async recordReap(_client, row) { calls.push("recordReap"); reaps.push(row); },
    },
  };
}

const freeSlot = (n) => ({ slot: "pr_slot_" + String(n).padStart(2, "0"), state: "free", pr: null, sha: null, generation: 0, baseSha: null, leaseUntil: null, releasingSince: null });
const slots = (count) => Array.from({ length: count }, (_, index) => freeSlot(index + 1));
const used = (n, state, pr, sha, extra = {}) => ({ ...freeSlot(n), state, pr, sha, generation: 1, baseSha: "c".repeat(40), leaseUntil: NOW + 30 * MIN, releasingSince: null, ...extra });

const request = (over = {}) => ({ pr: 7, action: "synchronize", headSha: "", beforeSha: "", ...over });
const requestEvent = (over = {}) => ({
  repository: { full_name: REPO },
  workflow_run: {
    id: 500, workflow_id: 11, path: ".github/workflows/preview-slots-request.yml", event: "pull_request_target", conclusion: "success",
    repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...over,
  },
});
const statusEvent = (over = {}) => ({
  repository: { full_name: REPO },
  workflow_run: { id: 600, workflow_id: 22, path: ".github/workflows/e2e-status.yml", event: "workflow_run", conclusion: "success", repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...over },
});
const prObject = (sha, over = {}) => ({
  state: "open", head: { sha, ref: "module/storefront", repo: { full_name: REPO } }, base: { ref: "integration", repo: { full_name: REPO } }, ...over,
});
const baseRoutes = (extra = {}) => ({
  "actions/workflows/preview-slots-request.yml": { id: 11 },
  "actions/workflows/e2e-status.yml": { id: 22 },
  "actions/runs/500/artifacts?per_page=100": [{ artifacts: [{ name: "slot-request", expired: false }] }],
  ...extra,
});

// 给 apply 用的完整上下文。found 是假的 findTrustedBase 的返回（null 表示没有可信基线）。
function context(w, { env = ENV, event, routes = {}, artifacts = {}, dbOptions = {}, found, ctxOver = {} } = {}) {
  const io = makeIo(w, { routes, artifacts });
  const fake = makeDb(dbOptions);
  const seen = { chains: [] };
  const deps = {
    findTrustedBase: (chain) => {
      seen.chains.push(chain);
      return found === undefined ? { base: w.tip, runId: 1, prefix: w.releases } : found;
    },
    collectPrFacts,
    classify,
    migrationProblem,
    collectBatches: (prefix) => inCwd(w.repo.dir, () => collectBatches(prefix)),
  };
  const sleeps = [];
  const ctx = { env, event, io, db: fake.db, deps, now: () => NOW, sleep: async (ms) => { sleeps.push(ms); }, config: undefined, ...ctxOver };
  return { ctx, io, fake, seen, sleeps };
}

// 一个常用的合法 build 场景：PR 7 在 module/storefront 上新增一份自己的迁移。
function buildScenario({ files = { [mig(STORE)]: STORE_SQL }, extraRoutes = {}, state = { slots: slots(2), pending: [] }, ...rest } = {}) {
  const w = world();
  const head = w.pr(7, "module/storefront", files);
  const routes = baseRoutes({ "pulls/7": prObject(head), ...extraRoutes });
  const artifacts = { "500/slot-request": request({ headSha: head }) };
  const made = context(w, { event: requestEvent(), routes, artifacts, dbOptions: { state }, ...rest });
  return { w, head, ...made };
}

// ───────── 校验不过：假数据库零调用，不发任何状态 ─────────

describe("apply：上游或 PR 校验不过 → 假数据库零调用、不发状态、不取 Git 对象，作业摘要写原因", () => {
  // 这些用例都在取任何 Git 对象之前被拒绝，夹具仓库只读，所以共用一份（建夹具仓库很慢）。
  let shared;
  const sharedWorld = () => {
    if (!shared) {
      const w = world();
      shared = { w, head: w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL }) };
    }
    return shared;
  };
  function rejected(label, code, { mutate }) {
    test(label + " → " + code, async () => {
      const { w, head } = sharedWorld();
      const setup = { env: { ...ENV }, event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) } };
      mutate(setup, head);
      const { ctx, io, fake } = context(w, setup);
      const result = await entry.runApply(ctx);
      assert.equal(result.outcome, "rejected", JSON.stringify(result));
      assert.equal(result.reason, code);
      assert.deepEqual(fake.calls, [], "假数据库零调用（connectPreview 都没调）");
      assert.deepEqual(io.statuses, [], "没有发状态");
      assert.deepEqual(io.gitCalls, [], "没有取任何 Git 对象");
      assert.match(io.summaries.join("\n"), new RegExp("Rejected \\(" + code + "\\)"));
    });
  }
  rejected("开关没设", "switch-off", { mutate: (s) => { delete s.env.PREVIEW_SCHEMA_MODE; } });
  rejected("开关设成别的值", "switch-off", { mutate: (s) => { s.env.PREVIEW_SCHEMA_MODE = "on"; } });
  rejected("不是 main 上的运行", "not-main", { mutate: (s) => { s.env.GITHUB_REF = "refs/heads/feature"; } });
  rejected("缺运行号", "no-run", { mutate: (s) => { delete s.env.GITHUB_RUN_ID; } });
  rejected("main 头不是 40 位", "no-run", { mutate: (s) => { s.env.GITHUB_SHA = "abc"; } });
  rejected("事件仓库不是本仓库", "foreign-repository", { mutate: (s) => { s.event.repository.full_name = "evil/shop"; } });
  rejected("上游运行的仓库不是本仓库", "foreign-repository", { mutate: (s) => { s.event.workflow_run.repository.full_name = "evil/shop"; } });
  rejected("上游运行的头仓库不是本仓库", "foreign-repository", { mutate: (s) => { s.event.workflow_run.head_repository.full_name = "evil/shop"; } });
  rejected("没有 workflow_run", "no-event", { mutate: (s) => { s.event = { repository: { full_name: REPO } }; } });
  rejected("上游工作流 ID 两个都不是", "unknown-workflow", { mutate: (s) => { s.event.workflow_run.workflow_id = 99; } });
  rejected("上游工作流 ID 缺失", "unknown-workflow", { mutate: (s) => { delete s.event.workflow_run.workflow_id; } });
  rejected("路径不是请求工作流", "wrong-path", { mutate: (s) => { s.event.workflow_run.path = ".github/workflows/other.yml"; } });
  rejected("事件不是 pull_request_target", "wrong-event", { mutate: (s) => { s.event.workflow_run.event = "pull_request"; } });
  rejected("上游结论是 failure", "wrong-conclusion", { mutate: (s) => { s.event.workflow_run.conclusion = "failure"; } });
  rejected("上游结论是 cancelled", "wrong-conclusion", { mutate: (s) => { s.event.workflow_run.conclusion = "cancelled"; } });
  rejected("上游结论缺失", "wrong-conclusion", { mutate: (s) => { s.event.workflow_run.conclusion = null; } });
  rejected("产物缺失", "bad-artifact", { mutate: (s) => { s.routes["actions/runs/500/artifacts?per_page=100"] = [{ artifacts: [] }]; } });
  rejected("产物不止一个", "bad-artifact", { mutate: (s) => { s.routes["actions/runs/500/artifacts?per_page=100"] = [{ artifacts: [{ name: "slot-request" }, { name: "other" }] }]; } });
  rejected("产物分在两页里共两个", "bad-artifact", { mutate: (s) => { s.routes["actions/runs/500/artifacts?per_page=100"] = [{ artifacts: [{ name: "slot-request" }] }, { artifacts: [{ name: "slot-request" }] }]; } });
  rejected("产物名不对", "bad-artifact", { mutate: (s) => { s.routes["actions/runs/500/artifacts?per_page=100"] = [{ artifacts: [{ name: "evidence" }] }]; } });
  rejected("产物已过期", "bad-artifact", { mutate: (s) => { s.routes["actions/runs/500/artifacts?per_page=100"] = [{ artifacts: [{ name: "slot-request", expired: true }] }]; } });
  rejected("产物下载不了", "bad-artifact", { mutate: (s) => { s.artifacts = {}; } });
  rejected("接口读不到工作流", "api-unavailable", { mutate: (s) => { delete s.routes["actions/workflows/e2e-status.yml"]; } });
  for (const [label, patch] of [
    ["多一个键", { extra: 1 }], ["pr 是字符串", { pr: "7" }], ["pr 是 0", { pr: 0 }], ["pr 是负数", { pr: -1 }], ["pr 是小数", { pr: 1.5 }], ["动作是 edited", { action: "edited" }],
    ["头 SHA 太短", { headSha: "abc" }], ["头 SHA 大写", { headSha: "A".repeat(40) }], ["前一个头 SHA 不是 SHA", { beforeSha: "xyz" }],
  ]) {
    rejected("请求内容不合格：" + label, "bad-request", { mutate: (s, head) => { s.artifacts["500/slot-request"] = { ...request({ headSha: head }), ...patch }; } });
  }
  for (const [label, value] of [["数组", []], ["null", null], ["字符串", "x"]]) {
    rejected("请求内容不是对象：" + label, "bad-request", { mutate: (s) => { s.artifacts["500/slot-request"] = value; } });
  }
  rejected("缺 beforeSha 键", "bad-request", { mutate: (s, head) => { s.artifacts["500/slot-request"] = { pr: 7, action: "synchronize", headSha: head }; } });
  rejected("PR 已关闭却收到 build", "not-open", { mutate: (s, head) => { s.routes["pulls/7"] = prObject(head, { state: "closed" }); } });
  rejected("头 SHA 已变（过期请求）", "stale-request", { mutate: (s) => { s.routes["pulls/7"] = prObject("d".repeat(40)); } });
  rejected("PR 来自别的仓库", "fork-pr", { mutate: (s, head) => { s.routes["pulls/7"] = prObject(head, { head: { sha: head, ref: "module/storefront", repo: { full_name: "fork/shop" } } }); } });
  rejected("PR 的头仓库已删除", "fork-pr", { mutate: (s, head) => { s.routes["pulls/7"] = prObject(head, { head: { sha: head, ref: "module/storefront", repo: null } }); } });
  rejected("PR 目标是 main", "wrong-base", { mutate: (s, head) => { s.routes["pulls/7"] = prObject(head, { base: { ref: "main", repo: { full_name: REPO } } }); } });
  rejected("收到 release 但 PR 其实是打开的", "not-closed", { mutate: (s, head) => { s.artifacts["500/slot-request"] = request({ headSha: head, action: "closed" }); } });
  rejected("读不到 PR", "api-unavailable", { mutate: (s) => { delete s.routes["pulls/7"]; } });
  rejected("上游是 e2e 状态工作流但路径不对", "wrong-path", { mutate: (s) => { s.event = statusEvent({ path: ".github/workflows/e2e.yml" }); } });
  rejected("上游是 e2e 状态工作流但事件不对", "wrong-event", { mutate: (s) => { s.event = statusEvent({ event: "push" }); } });

  test("开关没设：连 GitHub 接口也不调（零调用）", async () => {
    const { w } = sharedWorld();
    const { ctx, io, fake } = context(w, { env: { ...ENV, PREVIEW_SCHEMA_MODE: undefined }, event: requestEvent(), routes: baseRoutes(), artifacts: {} });
    await entry.runApply(ctx);
    assert.deepEqual(io.apiCalls, []);
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(io.statuses, []);
  });
});

// ───────── 不建槽位：连库之前，头 SHA 上发 failure 或 pending ─────────

describe("apply：PR 的内容不够格 → 不建槽位，假数据库零调用，头 SHA 上发 failure（描述是原因代码）", () => {
  async function refused(label, { files, ref = "module/storefront", mutateWorld, expect }) {
    test(label, async () => {
      const w = world();
      if (mutateWorld) mutateWorld(w);
      const head = w.pr(7, ref, files);
      const routes = baseRoutes({ "pulls/7": prObject(head, { head: { sha: head, ref, repo: { full_name: REPO } } }) });
      const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) } });
      const result = await entry.runApply(ctx);
      assert.equal(result.outcome, "done");
      assert.deepEqual(fake.calls, [], "假数据库零调用");
      assert.equal(io.statuses.length, 1);
      assert.equal(io.statuses[0].sha, head);
      assert.equal(io.statuses[0].state, "failure");
      assert.equal(io.statuses[0].context, "preview-schema");
      assert.match(io.statuses[0].description, expect, io.statuses[0].description);
      assert.ok(io.summaries.join("\n").includes("No slot built"));
    });
  }
  refused("分支名对不上任何类别（feature/x）→ unclassified", { files: { "README.md": "changed\n" }, ref: "feature/x", expect: /^unclassified target=/ });
  refused("类别的规则拒绝（报告分支夹带迁移）→ report-shape class=report", {
    files: { [mig(STORE)]: STORE_SQL, "docs/run-report.md": "x\n" }, ref: "report/2026-01-02", expect: /^report-shape class=report$/,
  });
  refused("基线已有的迁移被改动 → history-changed", { files: { [mig(FOUNDATION)]: FOUNDATION_SQL + "-- edited\n" }, expect: /^history-changed file=20260101000000_foundation_schema\.sql$/ });
  refused("基线已有的迁移被删除 → history-changed", { files: { [mig(FOUNDATION)]: null }, expect: /^history-changed file=20260101000000_foundation_schema\.sql$/ });
  refused("新迁移的 SQL 不是追加式（drop table）→ bad-migration", { files: { [mig(STORE)]: "drop table items;\n" }, expect: /^bad-migration file=20260102000000_storefront_add\.sql$/ });
  refused("新迁移的时间戳与基线重复 → bad-migration", { files: { [mig("20260101000000_storefront_dup.sql")]: STORE_SQL }, expect: /^bad-migration file=20260101000000_storefront_dup\.sql$/ });
  refused("新迁移的业主不是本板块（module/storefront 加了 none 板块的迁移）→ migration-owner", { files: { [mig("20260102000000_none_add.sql")]: STORE_SQL }, expect: /^migration-owner file=20260102000000_none_add\.sql$/ });
  refused("与可信基线冲突 → merge-conflict", {
    files: { "README.md": "from the pull request\n" },
    mutateWorld: (w) => {
      // PR 从引导提交分出，基线之后在同一行上有别的改动。
      w.late = w.release("storefront", { "README.md": "from the baseline\n" });
      w.pr = ((original) => (number, ref, files) => original(number, ref, files, w.c0))(w.pr);
    },
    expect: /^merge-conflict target=[0-9a-f]{7}$/,
  });

  test("破坏性迁移 PR（fix/storefront-2，带声明的 drop table）：类别开放，照样建槽位，prFiles 带这份文件（预览里不备份）", async () => {
    const name = "20260102000000_storefront_destructive_drop_items.sql";
    const source = "-- destructive: v1\n-- destructive-object: table items\ndrop table items;\n";
    const w = world();
    const head = w.pr(7, "fix/storefront-2", { [mig(name)]: source });
    const routes = baseRoutes({ "pulls/7": prObject(head, { head: { sha: head, ref: "fix/storefront-2", repo: { full_name: REPO } } }) });
    const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state: { slots: slots(1), pending: [] } } });
    const result = await entry.runApply(ctx);
    assert.equal(result.outcome, "done", JSON.stringify(io.statuses));
    assert.deepEqual(fake.rebuilds[0].prFiles, [{ name, source }]);
  });
  test("不建槽位发出的状态经 e2e 的 slot 信号读出来：failure 退出 2（立刻失败，不空等），没有可信基线的 pending 退出 3（等）", async () => {
    const bot = { login: "github-actions[bot]" };
    const signal = (posted) => slotExitCode({
      statuses: [{ context: posted.context, state: posted.state, creator: bot, target_url: "https://github.com/" + REPO + "/actions/runs/900" }],
      repo: REPO, serverUrl: "https://github.com",
      getRun: () => ({ path: ".github/workflows/preview-slots-apply.yml@refs/heads/main", event: "workflow_run", repository: { full_name: REPO }, conclusion: null }),
    });
    const w = world();
    const head = w.pr(7, "feature/x", { "README.md": "changed\n" });
    const routes = baseRoutes({ "pulls/7": prObject(head, { head: { sha: head, ref: "feature/x", repo: { full_name: REPO } } }) });
    const refusedRun = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) } });
    await entry.runApply(refusedRun.ctx);
    assert.equal(signal(refusedRun.io.statuses[0]), 2);
    const feature = w.pr(8, "module/storefront", { [mig(STORE)]: STORE_SQL });
    w.heads.set(7, feature);
    const waiting = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(feature) }), artifacts: { "500/slot-request": request({ headSha: feature }) }, found: null });
    await entry.runApply(waiting.ctx);
    assert.equal(waiting.io.statuses[0].state, "pending");
    assert.equal(signal(waiting.io.statuses[0]), 3);
  });
  test("没有可信基线 → 发 pending（no trusted integration baseline），不连库", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { ctx, io, fake } = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) }, found: null });
    const result = await entry.runApply(ctx);
    assert.equal(result.outcome, "done");
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(io.statuses.map(({ sha, state, description }) => [sha, state, description]), [[head, "pending", "no trusted integration baseline"]]);
  });
  test("PR 头取不回来 → head-not-fetchable；取回来的提交与请求的头 SHA 不同 → stale-head；两种都不连库", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const missing = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) } });
    w.heads.delete(7);
    await entry.runApply(missing.ctx);
    assert.match(missing.io.statuses[0].description, /^head-not-fetchable$/);
    assert.deepEqual(missing.fake.calls, []);
    // 请求的头 SHA 与 API 一致，但取回的引用指向别的提交
    const other = w.pr(8, "module/other", { "README.md": "x\n" });
    w.heads.set(7, other);
    const stale = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) } });
    await entry.runApply(stale.ctx);
    assert.match(stale.io.statuses[0].description, /^stale-head$/);
    assert.deepEqual(stale.fake.calls, []);
  });
});

// ───────── 合法 build ─────────

describe("apply：合法 build 的调用顺序、重放参数与状态", () => {
  test("顺序：connectPreview → connect → assertPreviewIsolation → readState → applyPlan → rebuildSlot → end；状态先 pending（building）后 success", async () => {
    const s = buildScenario();
    const result = await entry.runApply(s.ctx);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.deepEqual(s.fake.calls, ["connectPreview", "client.connect", "assertPreviewIsolation", "readState", "applyPlan", "rebuildSlot", "client.end"]);
    assert.deepEqual(s.io.statuses.map(({ sha, state, context: name, description }) => [sha, state, name, description]), [
      [s.head, "pending", "preview-schema", "building slot=01"],
      [s.head, "success", "preview-schema", "slot=01 gen=1 base=" + s.w.tip.slice(0, 7)],
    ]);
    const { result: plan, options } = s.fake.applied[0];
    assert.equal(plan.rebuilds.length, 1);
    assert.equal(options.now, NOW);
    assert.deepEqual(options.pendingBefore, []);
  });
  test("rebuildSlot 收到的 batches 与 collectBatches(可信前缀) 相同，prFiles 只含本 PR 新增的迁移，seed 是引导批提交里的种子，baseSha 是可信基线", async () => {
    const s = buildScenario();
    await entry.runApply(s.ctx);
    const [args] = s.fake.rebuilds;
    assert.deepEqual(args.batches, inCwd(s.w.repo.dir, () => collectBatches(s.w.releases)));
    assert.deepEqual(args.batches.map((batch) => batch.files.map((file) => file.name)), [[FOUNDATION]]);
    assert.deepEqual(args.prFiles, [{ name: STORE, source: STORE_SQL }]);
    assert.equal(args.seed, SEED);
    assert.equal(args.baseSha, s.w.tip);
    assert.deepEqual([args.slot, args.generation, args.pr, args.sha], ["pr_slot_01", 1, 7, s.head]);
    assert.equal(args.now, NOW);
  });
  test("可信基线从 integration 当前头起找（含它自己）：传给 findTrustedBase 的链第 0、1 项都是当前头", async () => {
    const s = buildScenario();
    await entry.runApply(s.ctx);
    const [chain] = s.seen.chains;
    assert.equal(chain[0], s.w.tip);
    assert.equal(chain[1], s.w.tip);
  });
  test("迁移顺序：基线里某次发布的迁移时间戳晚于下一次发布的 → 重放按发布批次，不按全局文件名排序；PR 的迁移排在最后", async () => {
    const w = world();
    w.release("storefront", { [mig("20260301000000_storefront_late.sql")]: STORE_SQL });
    w.release("none", { [mig("20260201000000_none_early.sql")]: "create table n (id int);\n" });
    const head = w.pr(7, "module/storefront", { [mig("20260401000000_storefront_new.sql")]: "create table s2 (id int);\n" });
    const { ctx, fake } = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state: { slots: slots(1), pending: [] } } });
    await entry.runApply(ctx);
    const [args] = fake.rebuilds;
    const names = args.batches.flatMap((batch) => batch.files.map((file) => file.name));
    assert.deepEqual(names, [FOUNDATION, "20260301000000_storefront_late.sql", "20260201000000_none_early.sql"]);
    assert.notDeepEqual(names, [...names].sort(), "按发布批次，不是全局文件名顺序");
    assert.deepEqual(args.prFiles.map((file) => file.name), ["20260401000000_storefront_new.sql"]);
  });
  test("PR 落后于基线（候选树合入了基线的新迁移）：prFiles 只含 PR 自己新增的，基线的新迁移在 batches 里", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig("20260103000000_storefront_pr.sql")]: STORE_SQL }, w.c0);
    w.release("none", { [mig("20260102000000_none_base.sql")]: "create table n (id int);\n" });
    const { ctx, fake } = context(w, { event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state: { slots: slots(1), pending: [] } } });
    const result = await entry.runApply(ctx);
    assert.equal(result.outcome, "done");
    const [args] = fake.rebuilds;
    assert.deepEqual(args.prFiles.map((file) => file.name), ["20260103000000_storefront_pr.sql"]);
    assert.deepEqual(args.batches.flatMap((batch) => batch.files.map((file) => file.name)), [FOUNDATION, "20260102000000_none_base.sql"]);
  });
  test("PR 没有迁移（只改页面）：照样建槽位（prFiles 为空），因为预览要跑在基线的表上", async () => {
    const s = buildScenario({ files: { "src/app/page.tsx": "export default function P() { return null }\n" } });
    await entry.runApply(s.ctx);
    assert.deepEqual(s.fake.rebuilds[0].prFiles, []);
  });
  test("同一个头已经 ready（重复事件）：不重建，发 success，不调 rebuildSlot", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const state = { slots: [used(1, "ready", 7, head, { baseSha: w.tip, generation: 2 }), freeSlot(2)], pending: [] };
    const routes = baseRoutes({ "pulls/7": prObject(head), ["actions/runs?head_sha=" + head + "&per_page=100"]: { workflow_runs: [] } });
    const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state } });
    await entry.runApply(ctx);
    assert.ok(!fake.calls.includes("rebuildSlot"));
    assert.deepEqual(io.statuses.map(({ state: value, description }) => [value, description]), [["success", "slot=01 gen=2 base=" + w.tip.slice(0, 7)]]);
  });
  test("新头到来、旧头的 e2e 还在跑：旧头所在槽位 releasing 并收到 error released；新头占新槽位", async () => {
    const w = world();
    const oldHead = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const head = w.pr(7, "module/storefront", { [mig("20260103000000_storefront_two.sql")]: STORE_SQL }, oldHead);
    const state = { slots: [used(1, "ready", 7, oldHead), freeSlot(2)], pending: [] };
    const routes = baseRoutes({
      "pulls/7": prObject(head),
      ["actions/runs?head_sha=" + oldHead + "&per_page=100"]: { workflow_runs: [{ path: ".github/workflows/e2e.yml@refs/heads/main", status: "in_progress" }] },
    });
    const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state } });
    await entry.runApply(ctx);
    const posted = io.statuses.map(({ sha, state: value, description }) => [sha, value, description]);
    assert.ok(posted.some(([sha, value, description]) => sha === oldHead && value === "error" && description === "released"));
    assert.equal(fake.rebuilds[0].slot, "pr_slot_02");
    assert.deepEqual(fake.applied[0].result.updates.map(({ slot, set }) => [slot, set.state]), [["pr_slot_01", "releasing"], ["pr_slot_02", "building"]]);
  });
  test("没有空槽：头进 pending（No free preview schema slot），第一次发 preview-slots-capacity 失败状态到 main 头；已经发过（不是新事件）就不再发；不调 rebuildSlot", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const busy = [used(1, "ready", 3, "e".repeat(40)), used(2, "ready", 4, "f".repeat(40))];
    const active = { workflow_runs: [{ path: ".github/workflows/e2e.yml@refs/heads/main", status: "queued" }] };
    const routes = baseRoutes({
      "pulls/7": prObject(head), "pulls/3": prObject("e".repeat(40)), "pulls/4": prObject("f".repeat(40)),
      ["actions/runs?head_sha=" + "e".repeat(40) + "&per_page=100"]: active, ["actions/runs?head_sha=" + "f".repeat(40) + "&per_page=100"]: active,
    });
    for (const fresh of [true, false]) {
      const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head }) }, dbOptions: { state: { slots: busy, pending: [] }, applyResult: { newCapacityEvent: fresh, wiped: [] } } });
      await entry.runApply(ctx);
      assert.ok(!fake.calls.includes("rebuildSlot"));
      assert.deepEqual(fake.applied[0].result.pending, [{ op: "upsert", pr: 7, sha: head }]);
      assert.ok(io.statuses.some(({ sha, state, description }) => sha === head && state === "pending" && description === "No free preview schema slot"));
      const capacity = io.statuses.filter(({ context: name }) => name === "preview-slots-capacity");
      assert.equal(capacity.length, fresh ? 1 : 0, "同一小时只发一次");
      if (fresh) assert.deepEqual([capacity[0].sha, capacity[0].state], [MAIN_SHA, "failure"]);
    }
  });
  test("重放失败（rebuildSlot 返回 failure）：把它的状态发到头 SHA 上；被取代（superseded）不发状态", async () => {
    const failed = buildScenario({ dbOptions: undefined });
    const failing = context(failed.w, {
      event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(failed.head) }), artifacts: { "500/slot-request": request({ headSha: failed.head }) },
      dbOptions: { state: { slots: slots(1), pending: [] }, rebuild: (args) => ({ ok: false, code: "x", status: { sha: args.sha, state: "failure", description: "Migration failed: abcdef1 " + STORE + " SQLSTATE 42P07" }, freed: true }) },
    });
    await entry.runApply(failing.ctx);
    assert.deepEqual(failing.io.statuses.at(-1), { sha: failed.head, state: "failure", context: "preview-schema", description: "Migration failed: abcdef1 " + STORE + " SQLSTATE 42P07" });
    const superseded = context(failed.w, {
      event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(failed.head) }), artifacts: { "500/slot-request": request({ headSha: failed.head }) },
      dbOptions: { state: { slots: slots(1), pending: [] }, rebuild: () => ({ ok: false, superseded: true, code: "superseded", freed: false }) },
    });
    await entry.runApply(superseded.ctx);
    assert.deepEqual(superseded.io.statuses.map(({ state }) => state), ["pending"], "只有 plan 发的那条 pending");
  });
  test("登记表被并发改了（applyPlan 抛 RegistryConflict）：重新读状态再来，最多三次；第二次成功", async () => {
    const conflict = Object.assign(new Error("Preview slot registry was modified concurrently"), { name: "RegistryConflict" });
    const s = buildScenario({ dbOptions: { state: { slots: slots(2), pending: [] }, applyFails: [conflict] } });
    const result = await entry.runApply(s.ctx);
    assert.equal(result.outcome, "done");
    assert.deepEqual(s.fake.calls.filter((call) => call === "readState" || call === "applyPlan"), ["readState", "applyPlan", "readState", "applyPlan"]);
    assert.deepEqual(s.sleeps, [1000]);
    const exhausted = buildScenario({ dbOptions: { state: { slots: slots(2), pending: [] }, applyFails: [conflict, conflict, conflict] } });
    const failed = await entry.runApply(exhausted.ctx);
    assert.equal(failed.outcome, "failed");
    assert.equal(exhausted.fake.calls.filter((call) => call === "applyPlan").length, 3);
    assert.ok(!exhausted.fake.calls.includes("rebuildSlot"));
  });
  test("数据库阶段出错：作业失败，头 SHA 上发 failure；状态与摘要里只有固定句子或 SQLSTATE，不带驱动的错误原文（主机名之类）", async () => {
    const cases = [
      [new Error("Revoke database and shared-schema privileges from the preview roles"), "preview slot error: Revoke database and shared-schema privileges from the preview roles"],
      [Object.assign(new Error("deadlock detected at host db.secret.example"), { code: "40P01" }), "preview slot error: SQLSTATE 40P01"],
      [new Error("connect ECONNREFUSED db.secret.example:5432"), "preview slot error: unexpected error"],
    ];
    for (const [error, description] of cases) {
      const s = buildScenario({ dbOptions: { state: { slots: slots(2), pending: [] }, isolationError: error } });
      const result = await entry.runApply(s.ctx);
      assert.equal(result.outcome, "failed");
      assert.deepEqual(s.io.statuses.map(({ sha, state, description: text }) => [sha, state, text]), [[s.head, "failure", description]]);
      assert.ok(!s.io.summaries.join("\n").includes("secret"));
      assert.deepEqual(s.fake.calls.slice(-1), ["client.end"], "连接总会关掉");
      assert.ok(!s.fake.calls.includes("readState"), "隔离核对没过，不读登记表");
    }
  });
});

// ───────── release 与 drain ─────────

describe("apply：release（PR 关闭）与 drain（e2e 结束）", () => {
  test("PR 关闭：当前槽位 releasing，旧头收到 error released；不取任何 Git 对象、不准备迁移、不调 rebuildSlot", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const state = { slots: [used(1, "ready", 7, head), freeSlot(2)], pending: [] };
    const routes = baseRoutes({ "pulls/7": prObject(head, { state: "closed" }) });
    const { ctx, io, fake } = context(w, { event: requestEvent(), routes, artifacts: { "500/slot-request": request({ headSha: head, action: "closed" }) }, dbOptions: { state } });
    const result = await entry.runApply(ctx);
    assert.equal(result.outcome, "done");
    assert.deepEqual(io.gitCalls, []);
    assert.deepEqual(fake.applied[0].result.updates.map(({ slot, set }) => [slot, set.state]), [["pr_slot_01", "releasing"]]);
    assert.deepEqual(io.statuses.map(({ sha, state: value, description }) => [sha, value, description]), [[head, "error", "released"]]);
    assert.ok(!fake.calls.includes("rebuildSlot"));
  });
  test("e2e 结束触发的 drain：不读产物；排队的头分配到空槽后准备它自己的候选树并重建（rebuildSlot 收到那个 PR）", async () => {
    const w = world();
    const head9 = w.pr(9, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const state = { slots: [freeSlot(1)], pending: [{ pr: 9, sha: head9, requestedAt: NOW - 5 * MIN }] };
    const routes = {
      "actions/workflows/preview-slots-request.yml": { id: 11 }, "actions/workflows/e2e-status.yml": { id: 22 },
      "pulls/9": prObject(head9),
    };
    const { ctx, io, fake } = context(w, { event: statusEvent(), routes, dbOptions: { state } });
    const result = await entry.runApply(ctx);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.ok(!io.apiCalls.some((call) => call.includes("artifacts")), "不读产物");
    assert.equal(fake.rebuilds.length, 1);
    assert.deepEqual([fake.rebuilds[0].slot, fake.rebuilds[0].pr, fake.rebuilds[0].sha], ["pr_slot_01", 9, head9]);
    assert.deepEqual(fake.rebuilds[0].prFiles, [{ name: STORE, source: STORE_SQL }]);
    assert.deepEqual(fake.applied[0].result.pending, [{ op: "delete", pr: 9, sha: head9 }]);
  });
  test("drain 里一次分配多个槽位：每个 rebuild 都落地（不只第一个）", async () => {
    const w = world();
    const head8 = w.pr(8, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const head9 = w.pr(9, "module/storefront", { [mig("20260103000000_storefront_other.sql")]: STORE_SQL });
    const state = { slots: slots(2), pending: [{ pr: 8, sha: head8, requestedAt: NOW - 9 * MIN }, { pr: 9, sha: head9, requestedAt: NOW - 8 * MIN }] };
    const routes = { "actions/workflows/preview-slots-request.yml": { id: 11 }, "actions/workflows/e2e-status.yml": { id: 22 }, "pulls/8": prObject(head8), "pulls/9": prObject(head9) };
    const { ctx, fake } = context(w, { event: statusEvent(), routes, dbOptions: { state } });
    await entry.runApply(ctx);
    assert.deepEqual(fake.rebuilds.map(({ slot, pr }) => [slot, pr]), [["pr_slot_01", 8], ["pr_slot_02", 9]]);
  });
  test("drain 里排队的头准备失败（例如它改了历史迁移）：不重建，槽位置回 free（条件是 building 同一代），头 SHA 上发 failure", async () => {
    const w = world();
    const head9 = w.pr(9, "module/storefront", { [mig(FOUNDATION)]: FOUNDATION_SQL + "-- edited\n" });
    const state = { slots: [freeSlot(1)], pending: [{ pr: 9, sha: head9, requestedAt: NOW - MIN }] };
    const routes = { "actions/workflows/preview-slots-request.yml": { id: 11 }, "actions/workflows/e2e-status.yml": { id: 22 }, "pulls/9": prObject(head9) };
    const { ctx, io, fake } = context(w, { event: statusEvent(), routes, dbOptions: { state } });
    await entry.runApply(ctx);
    assert.ok(!fake.calls.includes("rebuildSlot"));
    assert.equal(fake.applied.length, 2, "plan 一次，置回 free 一次");
    assert.deepEqual(fake.applied[1].result.updates, [{
      slot: "pr_slot_01", expect: { state: "building", generation: 1 }, set: { state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null },
    }]);
    assert.deepEqual(io.statuses.at(-1), { sha: head9, state: "failure", context: "preview-schema", description: "history-changed file=" + FOUNDATION });
  });
  test("drain 里排队的头其实已经过期（PR 头已变）：plan 不分配，登记表里的待建头被清掉", async () => {
    const w = world();
    const newer = w.pr(9, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const old = "d".repeat(40);
    const state = { slots: [freeSlot(1)], pending: [{ pr: 9, sha: old, requestedAt: NOW - MIN }] };
    const routes = { "actions/workflows/preview-slots-request.yml": { id: 11 }, "actions/workflows/e2e-status.yml": { id: 22 }, "pulls/9": prObject(newer) };
    const { ctx, fake } = context(w, { event: statusEvent(), routes, dbOptions: { state } });
    await entry.runApply(ctx);
    assert.ok(!fake.calls.includes("rebuildSlot"));
    assert.deepEqual(fake.applied[0].result.pending, [{ op: "delete", pr: 9, sha: old }]);
  });
});

// ───────── 中断的 building（审查高②） ─────────

describe("提交 building 之后、重建之前中断：登记表里留下已提交的 building，之后能被同 SHA 重试、回收作业（drain）接着重建或释放，不会永久占池", () => {
  const BUILD = 20 * MIN;
  const idleRoute = (sha) => ({ ["actions/runs?head_sha=" + sha + "&per_page=100"]: { workflow_runs: [] } });
  const reapEnv = { ...ENV, GITHUB_EVENT_NAME: "schedule" };
  const later = (ms) => ({ now: () => NOW + ms });

  // 第一次运行：状态接口在 building 提交之后失败（postStatus 抛错），重建没有开始。返回共用的登记表。
  async function interruptedRun(w, head) {
    const registry = { slots: slots(2), pending: [] };
    const first = context(w, {
      event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head) }), artifacts: { "500/slot-request": request({ headSha: head }) },
      dbOptions: { state: registry, live: true },
    });
    let calls = 0;
    first.io.postStatus = (status) => {
      calls += 1;
      if (calls === 1) throw new Error("status api down");
      first.io.statuses.push(status);
    };
    const result = await entry.runApply(first.ctx);
    return { registry, result, first };
  }

  test("反例复现：第一次运行在 building 提交后中断 → 登记表里是 building 第 1 代，rebuildSlot 一次都没调", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry, result, first } = await interruptedRun(w, head);
    assert.equal(result.outcome, "failed");
    assert.deepEqual(first.fake.rebuilds, []);
    assert.deepEqual(registry.slots.map(({ slot, state, generation, sha }) => [slot, state, generation, sha]), [["pr_slot_01", "building", 1, head], ["pr_slot_02", "free", 0, null]]);
  });
  test("同 SHA 重试（请求工作流再来一次）：building 没超期仍是幂等；超期后换新一代接着重建，rebuildSlot 收到新一代与完整重放参数", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry } = await interruptedRun(w, head);
    const retry = (ms) => context(w, {
      event: requestEvent(), routes: baseRoutes({ "pulls/7": prObject(head), ...idleRoute(head) }), artifacts: { "500/slot-request": request({ headSha: head }) },
      dbOptions: { state: registry, live: true }, ctxOver: later(ms),
    });
    const early = retry(5 * MIN);
    await entry.runApply(early.ctx);
    assert.deepEqual(early.fake.rebuilds, [], "还在期限内：当作正在建，不重复建");
    const due = retry(BUILD);
    const result = await entry.runApply(due.ctx);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.equal(due.fake.rebuilds.length, 1);
    const rebuilt = due.fake.rebuilds[0];
    assert.deepEqual([rebuilt.slot, rebuilt.generation, rebuilt.pr, rebuilt.sha, rebuilt.baseSha], ["pr_slot_01", 2, 7, head, w.tip]);
    assert.deepEqual(rebuilt.prFiles, [{ name: STORE, source: STORE_SQL }]);
    assert.deepEqual(due.fake.applied[0].result.updates.map(({ slot, expect, set }) => [slot, expect, Object.keys(set).sort()]), [["pr_slot_01", { state: "building", generation: 1 }, ["generation", "leaseUntil"]]]);
    assert.deepEqual(registry.slots.map(({ slot, state, generation }) => [slot, state, generation]).slice(0, 1), [["pr_slot_01", "ready", 2]]);
    assert.deepEqual(due.io.statuses.map(({ state, description }) => [state, description]), [["pending", "building slot=01 retry"], ["success", "slot=01 gen=2 base=" + w.tip.slice(0, 7)]]);
  });
  test("回收作业（定时 drain）：PR 打开、e2e 已空闲、租约已过期，也不再是零更新——换新一代重建，reap 摘要有 rebuild", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry } = await interruptedRun(w, head);
    const made = context(w, { env: reapEnv, routes: { "pulls/7": prObject(head), ...idleRoute(head) }, dbOptions: { state: registry, live: true }, ctxOver: later(70 * MIN) });
    const result = await entry.runReap(made.ctx);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.ok(made.fake.applied[0].result.updates.length > 0, "drain 不再零更新");
    assert.deepEqual(made.fake.rebuilds.map(({ slot, generation, sha }) => [slot, generation, sha]), [["pr_slot_01", 2, head]]);
    assert.equal(registry.slots[0].state, "ready");
    assert.match(made.io.summaries.join("\n"), /pr_slot_01 .* success/);
  });
  test("完整路径：中断的 building → 定时回收换代重建 → 回收发的成功状态被 e2e 的 slot 信号读成放行（0）；伪造来源、旧代、别的提交的同一状态仍被拒", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry } = await interruptedRun(w, head);
    const made = context(w, { env: { ...reapEnv, GITHUB_RUN_ID: "700" }, routes: { "pulls/7": prObject(head), ...idleRoute(head) }, dbOptions: { state: registry, live: true }, ctxOver: later(70 * MIN) });
    const result = await entry.runReap(made.ctx);
    assert.equal(result.outcome, "done", JSON.stringify(result));
    assert.equal(registry.slots[0].state, "ready");
    // GitHub 的状态列表：新的在前，creator 是 github-actions[bot]，链接指向发它的运行，url 带提交。
    const bot = { login: "github-actions[bot]" };
    const listed = (posted, runId = 700, commit = head) => posted.filter(({ sha, context: name }) => sha === head && name === "preview-schema").reverse().map(({ state, description }) => ({
      context: "preview-schema", state, description, creator: bot, target_url: "https://github.com/" + REPO + "/actions/runs/" + runId, url: "https://api.github.com/repos/" + REPO + "/statuses/" + commit,
    }));
    const reapRun = (over = {}) => ({ path: ".github/workflows/preview-slots-reap.yml@refs/heads/main", event: "schedule", repository: { full_name: REPO }, conclusion: "success", ...over });
    const signal = (statuses, getRun, sha = head) => slotExitCode({ statuses, repo: REPO, serverUrl: "https://github.com", getRun, sha });
    const statuses = listed(made.io.statuses);
    assert.deepEqual(statuses.map(({ state, description }) => [state, description]), [["success", "slot=01 gen=2 base=" + w.tip.slice(0, 7)], ["pending", "building slot=01 retry"]]);
    assert.equal(signal(statuses, () => reapRun()), 0, "回收重建的成功 → e2e 放行");
    assert.equal(signal(statuses, () => reapRun({ conclusion: null })), 3, "回收运行还没结束 → 再等");
    assert.equal(signal(statuses, () => reapRun({ conclusion: "failure" })), 2);
    // 反例：来源不明（运行来自别的工作流 / 别的事件 / 别的仓库）→ 抛错
    for (const forged of [{ path: ".github/workflows/e2e.yml@refs/heads/main" }, { event: "push" }, { repository: { full_name: "evil/shop" } }]) {
      assert.throws(() => signal(statuses, () => reapRun(forged)), /Wrong slot status source/);
    }
    // 反例：代际不符（同一提交上更老的成功代际更大）→ 2；描述被改成不带代际 → 2
    const older = { ...statuses[0], description: "slot=01 gen=3 base=" + w.tip.slice(0, 7) };
    assert.equal(signal([statuses[0], older], () => reapRun()), 2);
    assert.equal(signal([{ ...statuses[0], description: "slot=01 base=" + w.tip.slice(0, 7) }], () => reapRun()), 2);
    // 反例：提交不符（这条成功挂在别的提交上）→ 抛错
    assert.throws(() => signal(listed(made.io.statuses, 700, "e".repeat(40)), () => reapRun()), /another commit/);
  });
  test("同一提交换槽：PR 关闭释放 slot=01 gen=8、原槽被别的 PR 占用，同一 SHA 重开建在 slot=02 gen=1 → e2e 信号放行；同槽旧代仍拒绝，旧槽的成功盖不过新槽", () => {
    const head = "c".repeat(40);
    const bot = { login: "github-actions[bot]" };
    const entryAt = (description, runId, state = "success") => ({
      context: "preview-schema", state, description, creator: bot, target_url: "https://github.com/" + REPO + "/actions/runs/" + runId, url: "https://api.github.com/repos/" + REPO + "/statuses/" + head,
    });
    const applyRun = { path: ".github/workflows/preview-slots-apply.yml@refs/heads/main", event: "workflow_run", repository: { full_name: REPO }, conclusion: "success" };
    const signal = (statuses) => slotExitCode({ statuses, repo: REPO, serverUrl: "https://github.com", getRun: () => applyRun, sha: head });
    const oldSlot = entryAt("slot=01 gen=8 base=abcdef0", 11);
    assert.equal(signal([entryAt("slot=02 gen=1 base=abcdef0", 12), entryAt("error", 11, "error"), oldSlot]), 0, "换槽后的新分配放行（修复前跨槽位比较会得 2）");
    assert.equal(signal([entryAt("slot=02 gen=1 base=abcdef0", 12), oldSlot]), 0);
    assert.equal(signal([entryAt("slot=01 gen=2 base=abcdef0", 12), oldSlot]), 2, "同槽更老的更大代际仍拒绝");
    assert.equal(signal([entryAt("slot=02 gen=1 base=abcdef0", 12), oldSlot, entryAt("slot=02 gen=2 base=abcdef0", 10)]), 2, "新槽自己的更老更大代际仍拒绝");
    assert.equal(signal([entryAt("slot=02 gen=1 base=abcdef0", 12), entryAt("slot=01 gen=9 base=abcdef0", 13), oldSlot]), 0, "旧槽的任何成功都盖不过最新的新槽");
  });
  test("e2e 结束触发的 drain 也一样（trusted preview status → drain）", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry } = await interruptedRun(w, head);
    const made = context(w, {
      event: statusEvent(), routes: { "actions/workflows/preview-slots-request.yml": { id: 11 }, "actions/workflows/e2e-status.yml": { id: 22 }, "pulls/7": prObject(head), ...idleRoute(head) },
      dbOptions: { state: registry, live: true }, ctxOver: later(BUILD + MIN),
    });
    await entry.runApply(made.ctx);
    assert.deepEqual(made.fake.rebuilds.map(({ slot, generation }) => [slot, generation]), [["pr_slot_01", 2]]);
  });
  test("重试的候选树准备失败（例如 PR 现在改了历史迁移）：槽位置回 free（条件是新一代的 building），头 SHA 上发 failure，不空占", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(FOUNDATION)]: FOUNDATION_SQL + "-- edited\n" });
    const registry = { slots: [used(1, "building", 7, head, { generation: 1, leaseUntil: NOW - 50 * MIN + 60 * MIN }), freeSlot(2)], pending: [] };
    const made = context(w, { env: reapEnv, routes: { "pulls/7": prObject(head), ...idleRoute(head) }, dbOptions: { state: registry, live: true }, ctxOver: later(BUILD + MIN) });
    // used() 的 leaseUntil 起点：NOW - 50 分钟分配；now = NOW + 21 分钟 → 已建 71 分钟，超期。
    await entry.runReap(made.ctx);
    assert.ok(!made.fake.calls.includes("rebuildSlot"));
    assert.deepEqual(made.fake.applied[1].result.updates, [{ slot: "pr_slot_01", expect: { state: "building", generation: 2 }, set: { state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null } }]);
    assert.equal(registry.slots[0].state, "free");
    assert.deepEqual(made.io.statuses.at(-1).state === "success" ? null : made.io.statuses.filter(({ context: name }) => name === "preview-schema").at(-1), { sha: head, state: "failure", context: "preview-schema", description: "history-changed file=" + FOUNDATION });
  });
  test("超期的 building 但 PR 已换头：不重试旧头，旧头收到 error released，不调 rebuildSlot；PR 已关闭：releasing", async () => {
    const w = world();
    const oldHead = "d".repeat(40);
    const newer = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const stale = () => ({ slots: [used(1, "building", 7, oldHead, { generation: 3, leaseUntil: NOW + 10 * MIN }), freeSlot(2)], pending: [] });
    const moved = stale();
    const a = context(w, { env: reapEnv, routes: { "pulls/7": prObject(newer), ...idleRoute(oldHead) }, dbOptions: { state: moved, live: true }, ctxOver: later(60 * MIN) });
    await entry.runReap(a.ctx);
    assert.ok(!a.fake.calls.includes("rebuildSlot"));
    assert.ok(a.io.statuses.some(({ sha, state, description }) => sha === oldHead && state === "error" && description === "released"));
    assert.equal(moved.slots[0].state, "free");
    const closed = stale();
    const b = context(w, { env: reapEnv, routes: { "pulls/7": prObject(oldHead, { state: "closed" }), ...idleRoute(oldHead) }, dbOptions: { state: closed, live: true }, ctxOver: later(60 * MIN) });
    await entry.runReap(b.ctx);
    assert.ok(!b.fake.calls.includes("rebuildSlot"));
    assert.equal(closed.slots[0].state, "releasing");
  });
  test("迟到的旧重建不会盖掉新一代：重试换了代际后，旧代际的 rebuildSlot 调用返回 superseded（与数据库层同一核对）", async () => {
    const w = world();
    const head = w.pr(7, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const { registry } = await interruptedRun(w, head);
    const made = context(w, { env: reapEnv, routes: { "pulls/7": prObject(head), ...idleRoute(head) }, dbOptions: { state: registry, live: true }, ctxOver: later(70 * MIN) });
    await entry.runReap(made.ctx);
    const late = await made.fake.db.rebuildSlot(null, { slot: "pr_slot_01", generation: 1, pr: 7, sha: head, baseSha: w.tip });
    assert.equal(late.superseded, true);
  });
});

// ───────── reap ─────────

describe("reap：drain 一次，每次写回执；释放了槽位、跨过告警线或手动触发才发状态", () => {
  const reapEnv = (event, extra = {}) => ({ ...ENV, GITHUB_EVENT_NAME: event, ...extra });
  const idle = { workflow_runs: [] };
  async function reap({ event = "schedule", state, last = null, routes = {}, env = {} }) {
    const w = world();
    const made = context(w, { env: reapEnv(event, env), routes: { ...routes }, dbOptions: { state, last } });
    const result = await entry.runReap(made.ctx);
    return { ...made, result };
  }

  test("定时触发、没有可释放的槽位、没跨过告警线：写一行回执，不发 preview-slots-reap 状态，摘要说明原因", async () => {
    const { fake, io, result } = await reap({ state: { slots: slots(4), pending: [] } });
    assert.equal(result.outcome, "done");
    assert.deepEqual(fake.reaps, [{ now: NOW, trigger: "schedule", released: 0, free: 4, busy: 0, oldestLeaseMinutes: null, runId: "900" }]);
    assert.deepEqual(io.statuses, []);
    assert.match(io.summaries.join("\n"), /no status: nothing released, no threshold crossed/);
    assert.deepEqual(fake.calls.slice(0, 4), ["connectPreview", "client.connect", "assertPreviewIsolation", "readState"]);
  });
  test("手动触发（workflow_dispatch）：即使什么也没释放也发 preview-slots-reap 状态，描述含 event=workflow_dispatch", async () => {
    const { io, fake } = await reap({ event: "workflow_dispatch", state: { slots: slots(4), pending: [] } });
    assert.equal(fake.reaps[0].trigger, "workflow_dispatch");
    assert.deepEqual(io.statuses, [{ sha: MAIN_SHA, state: "success", context: "preview-slots-reap", description: "event=workflow_dispatch released=0 free=4 busy=0 oldest=-m" }]);
  });
  test("定时触发、释放了一个槽位（releasing、运行已结束、过了宽限期）：旧头收到 error released，main 头上发状态，描述含 event=schedule 与释放数", async () => {
    const sha = "e".repeat(40);
    const state = { slots: [used(1, "releasing", 5, sha, { leaseUntil: NOW - 50 * MIN, releasingSince: NOW - 30 * MIN }), freeSlot(2)], pending: [] };
    const { io, fake } = await reap({ state, routes: { ["actions/runs?head_sha=" + sha + "&per_page=100"]: idle, "pulls/5": prObject(sha) } });
    assert.equal(fake.reaps[0].released, 1);
    assert.ok(io.statuses.some((status) => status.sha === sha && status.state === "error" && status.description === "released"));
    const receipt = io.statuses.filter(({ context: name }) => name === "preview-slots-reap");
    assert.equal(receipt.length, 1);
    assert.match(receipt[0].description, /^event=schedule released=1 free=/);
    assert.equal(receipt[0].sha, MAIN_SHA);
  });
  test("运行状态查询失败（unknown）：槽位保留，释放数 0，不发状态", async () => {
    const sha = "e".repeat(40);
    const state = { slots: [used(1, "releasing", 5, sha, { leaseUntil: NOW - 300 * MIN, releasingSince: NOW - 200 * MIN }), freeSlot(2)], pending: [] };
    const { io, fake } = await reap({ state, routes: { "pulls/5": prObject(sha) } });
    assert.equal(fake.reaps[0].released, 0);
    assert.deepEqual(io.statuses, []);
    assert.ok(fake.applied[0].result.updates.length === 0);
  });
  test("空闲数跨过告警线（已用 75%）：上一次回执是 50%、这次 80% → 发状态；两次都在线上或线下不发", async () => {
    const heads = Array.from({ length: 8 }, (_, index) => String(index + 1).repeat(40));
    const state = { slots: [...heads.map((sha, index) => used(index + 1, "ready", 20 + index, sha)), freeSlot(9), freeSlot(10)], pending: [] };
    const routes = {};
    heads.forEach((sha, index) => {
      routes["actions/runs?head_sha=" + sha + "&per_page=100"] = { workflow_runs: [{ path: ".github/workflows/e2e.yml@refs/heads/main", status: "in_progress" }] };
      routes["pulls/" + (20 + index)] = prObject(sha);
    });
    const crossed = await reap({ state, routes, last: { free: 5, busy: 5 } });
    assert.equal(crossed.io.statuses.filter(({ context: name }) => name === "preview-slots-reap").length, 1);
    assert.match(crossed.io.summaries.join("\n"), /crossed 75%/);
    const staying = await reap({ state, routes, last: { free: 1, busy: 9 } });
    assert.deepEqual(staying.io.statuses.filter(({ context: name }) => name === "preview-slots-reap"), []);
    const first = await reap({ state, routes, last: null });
    assert.equal(first.io.statuses.filter(({ context: name }) => name === "preview-slots-reap").length, 1, "没有上一次回执时，已经过线就算跨过");
  });
  test("回收作业里 drain 分配到空槽的排队头也会被重建（每个 rebuild 都落地）", async () => {
    const w = world();
    const head9 = w.pr(9, "module/storefront", { [mig(STORE)]: STORE_SQL });
    const made = context(w, { env: reapEnv("schedule"), routes: { "pulls/9": prObject(head9) }, dbOptions: { state: { slots: slots(1), pending: [{ pr: 9, sha: head9, requestedAt: NOW - MIN }] } } });
    await entry.runReap(made.ctx);
    assert.deepEqual(made.fake.rebuilds.map(({ slot, pr }) => [slot, pr]), [["pr_slot_01", 9]]);
  });
  for (const [label, env, code] of [
    ["开关没设", { PREVIEW_SCHEMA_MODE: undefined }, "switch-off"],
    ["不是 main", { GITHUB_REF: "refs/heads/x" }, "not-main"],
    ["事件是 push", { GITHUB_EVENT_NAME: "push" }, "wrong-event"],
    ["事件缺失", { GITHUB_EVENT_NAME: undefined }, "wrong-event"],
    ["缺运行号", { GITHUB_RUN_ID: "x" }, "no-run"],
  ]) {
    test("校验不过（" + label + "）→ " + code + "：假数据库零调用，不发状态", async () => {
      const w = world();
      const made = context(w, { env: { ...reapEnv("schedule"), ...env }, dbOptions: { state: { slots: slots(2), pending: [] } } });
      const result = await entry.runReap(made.ctx);
      assert.equal(result.outcome, "rejected");
      assert.equal(result.reason, code);
      assert.deepEqual(made.fake.calls, []);
      assert.deepEqual(made.io.statuses, []);
    });
  }
});

// ───────── 辅助函数 ─────────

describe("runStatus、safeReason、parseRequest、e2e 的 slot 信号", () => {
  const runsOf = (...statuses) => ({ api: () => ({ workflow_runs: statuses.map(([path, status]) => ({ path: path + "@refs/heads/main", status })) }) });
  const E2E = ".github/workflows/e2e.yml";
  test("runStatus：任一 e2e 运行在跑为 active；都结束或没有为 idle；别的工作流的运行不算；接口出错或形状不对为 unknown", () => {
    for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) assert.equal(entry.runStatus(runsOf([E2E, status]), "a"), "active", status);
    assert.equal(entry.runStatus(runsOf([E2E, "completed"], [E2E, "completed"]), "a"), "idle");
    assert.equal(entry.runStatus(runsOf(), "a"), "idle");
    assert.equal(entry.runStatus(runsOf([".github/workflows/ci.yml", "in_progress"]), "a"), "idle");
    assert.equal(entry.runStatus(runsOf([E2E, "completed"], [E2E, "in_progress"]), "a"), "active");
    assert.equal(entry.runStatus({ api: () => { throw new Error("boom"); } }, "a"), "unknown");
    assert.equal(entry.runStatus({ api: () => ({}) }, "a"), "unknown");
  });
  test("safeReason：并发冲突、SQLSTATE、固定句子原样，其余一律 unexpected error", () => {
    assert.equal(entry.safeReason({ name: "RegistryConflict" }), "registry busy, run again");
    assert.equal(entry.safeReason(Object.assign(new Error("x"), { code: "40P01" })), "SQLSTATE 40P01");
    assert.equal(entry.safeReason(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "unexpected error");
    assert.equal(entry.safeReason(new Error("Remove preview role memberships")), "Remove preview role memberships");
    assert.equal(entry.safeReason(new Error("connect to postgres://u:pw@h/db failed")), "unexpected error");
    assert.equal(entry.safeReason(undefined), "unexpected error");
  });
  test("parseRequest：只认 { pr, action, headSha, beforeSha }；beforeSha 空串或 null 都变成 null", () => {
    const sha = "a".repeat(40);
    assert.deepEqual(entry.parseRequest({ pr: 7, action: "opened", headSha: sha, beforeSha: "" }), { pr: 7, action: "opened", headSha: sha, beforeSha: null });
    assert.deepEqual(entry.parseRequest({ pr: 7, action: "closed", headSha: sha, beforeSha: sha }), { pr: 7, action: "closed", headSha: sha, beforeSha: sha });
    assert.throws(() => entry.parseRequest({ pr: 7, action: "opened", headSha: sha }), /expected shape/);
  });
  test("已回收但留有旧 success 的 SHA：e2e 的 slot 信号读到最新一条 error（released）后退出 2", () => {
    const run = { path: ".github/workflows/preview-slots-apply.yml@refs/heads/main", event: "workflow_run", repository: { full_name: REPO }, conclusion: "success" };
    const bot = { login: "github-actions[bot]" };
    const url = (id) => "https://github.com/" + REPO + "/actions/runs/" + id;
    const statuses = [
      { context: "preview-schema", state: "error", description: "released", creator: bot, target_url: url(101) },
      { context: "preview-schema", state: "success", description: "slot=01 gen=1 base=ccccccc", creator: bot, target_url: url(100) },
    ];
    assert.equal(slotExitCode({ statuses, repo: REPO, serverUrl: "https://github.com", getRun: () => run }), 2);
    assert.equal(slotExitCode({ statuses: statuses.slice(1), repo: REPO, serverUrl: "https://github.com", getRun: () => run }), 0, "旧的 success 单独看是通过的，所以必须取最新一条");
  });
});
