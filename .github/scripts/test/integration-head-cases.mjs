// integration-head.mjs 与 batch-io.mjs 的三个读方法（M4A 2.30）：integrationSchema / branchTip / e2eRunState、decide 判定表、startGate、main。
// 数据层用 openForge(repo, invoke) 的第二个参数注入假 invoke（git、gh 都不碰网络）；命令层用假 forge。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { openForge } from "../../../.ai/bin/batch-io.mjs";
import { STALE_MINUTES, decide, main, startGate } from "../../../.ai/bin/integration-head.mjs";

const T = "a".repeat(40);
const OTHER = "b".repeat(40);
const TIP_TIME = 1700000000;
const RUN_URL = "https://github.com/o/r/actions/runs/7";
const GOOD_RUN = { repository: { full_name: "o/r" }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", status: "completed", conclusion: "success" };
const status = (state, extra = {}) => ({ context: "integration-schema", state, creator: { login: "github-actions[bot]" }, target_url: RUN_URL, description: "", ...extra });

// world: { statuses, run, runs, jobs }；gh 按路径应答 JSON 文本（列表外再包一层数组，模拟 --slurp）。
function forgeFor(world) {
  const calls = [];
  const invoke = (file, args) => {
    calls.push([file, ...args].join(" "));
    if (file === "git") {
      if (args[0] === "fetch") return "";
      if (args[0] === "rev-parse") return world.tip ?? T;
      if (args[0] === "show") return String(TIP_TIME);
      throw new Error("unexpected git " + args.join(" "));
    }
    const path = args.find((arg) => arg.startsWith("repos/"));
    const body = (() => {
      if (path === "repos/{owner}/{repo}") return { full_name: "o/r" };
      if (path === "repos/{owner}/{repo}/commits/" + (world.tip ?? T) + "/statuses?per_page=100") return [world.statuses ?? []];
      if (path === "repos/{owner}/{repo}/actions/runs/7") return world.run ?? GOOD_RUN;
      if (path === "repos/{owner}/{repo}/actions/workflows/e2e.yml/runs") return [{ workflow_runs: world.runs ?? [] }];
      if (/^repos\/\{owner\}\/\{repo\}\/actions\/runs\/\d+\/jobs\?filter=latest$/.test(path)) return [{ jobs: world.jobs ?? [] }];
      throw new Error("unexpected gh " + args.join(" "));
    })();
    return JSON.stringify(body);
  };
  return { forge: openForge("unused", invoke), calls };
}
const schemaOf = (world, branch) => forgeFor(world).forge.integrationSchema(branch);

describe("integrationSchema：只看最新一条 integration-schema，判法与 M5 findTrustedBase 第 1、2 步一致", () => {
  test("H-1 可信的成功：state success、trusted、run、tip、tipTime", () => {
    const got = schemaOf({ statuses: [status("success")] });
    assert.deepEqual(got, { branch: "integration", tip: T, tipTime: TIP_TIME, state: "success", trusted: true, run: 7, reason: "" });
  });
  test("H-2 没有状态：missing", () => {
    const got = schemaOf({ statuses: [] });
    assert.equal(got.state, "missing");
    assert.equal(got.trusted, false);
  });
  test("H-3 最新是 pending：pending", () => {
    const got = schemaOf({ statuses: [status("pending")] });
    assert.equal(got.state, "pending");
    assert.equal(got.trusted, false);
  });
  test("H-4 最新是 failure，更旧一条 success：failure，reason 带描述，较旧的成功不救较新的失败", () => {
    const got = schemaOf({ statuses: [status("failure", { description: "Unrecognised integration merge abc (PR #9)" }), status("success")] });
    assert.equal(got.state, "failure");
    assert.equal(got.trusted, false);
    assert.match(got.reason, /PR #9/);
  });
  test("H-4b 最新是 error：state error；描述里的控制字符与引号被清掉、最多 140 字", () => {
    const got = schemaOf({ statuses: [status("error", { description: 'bad\n"quote" `tick` ' + "x".repeat(300) })] });
    assert.equal(got.state, "error");
    assert.ok(got.reason.length <= 140);
    assert.doesNotMatch(got.reason, /[\n"`]/);
  });
  test("H-5 最新是 success 但创建者不是 github-actions[bot]：untrusted、creator", () => {
    const got = schemaOf({ statuses: [status("success", { creator: { login: "someone" } })] });
    assert.deepEqual([got.state, got.reason, got.trusted], ["untrusted", "creator", false]);
  });
  test("H-5b 创建者不对时即使是 pending 或 failure 也先报 untrusted（先认发布者）", () => {
    for (const state of ["pending", "failure"]) {
      const got = schemaOf({ statuses: [status(state, { creator: { login: "someone" } })] });
      assert.deepEqual([got.state, got.reason], ["untrusted", "creator"], state);
    }
  });
  test("H-5c 链接不是运行地址：untrusted、target", () => {
    const got = schemaOf({ statuses: [status("success", { target_url: "https://example.invalid/x" })] });
    assert.deepEqual([got.state, got.reason], ["untrusted", "target"]);
  });
  test("H-6 链接指向别的仓库：untrusted、run", () => {
    const got = schemaOf({ statuses: [status("success", { target_url: "https://github.com/x/y/actions/runs/7" })] });
    assert.deepEqual([got.state, got.reason], ["untrusted", "run"]);
  });
  test("H-7 运行对不上（别的工作流、不是 main 上触发、结论不是成功）：三例都是 untrusted", () => {
    for (const run of [{ ...GOOD_RUN, path: ".github/workflows/guard.yml@refs/heads/main" }, { ...GOOD_RUN, head_branch: "integration" }, { ...GOOD_RUN, conclusion: "failure" }]) {
      const got = schemaOf({ statuses: [status("success")], run });
      assert.equal(got.state, "untrusted", JSON.stringify(run));
      assert.equal(got.trusted, false);
    }
  });
  test("H-7b 运行事件不是 workflow_run、运行属于别的仓库：untrusted", () => {
    for (const run of [{ ...GOOD_RUN, event: "push" }, { ...GOOD_RUN, repository: { full_name: "x/y" } }]) {
      assert.equal(schemaOf({ statuses: [status("success")], run }).state, "untrusted", JSON.stringify(run));
    }
  });
  test("H-8 运行还没结束：pending、run-in-progress", () => {
    const got = schemaOf({ statuses: [status("success")], run: { ...GOOD_RUN, status: "in_progress", conclusion: null } });
    assert.deepEqual([got.state, got.reason, got.trusted], ["pending", "run-in-progress", false]);
  });
  test("H-9 分支不是 integration 或 main：integrationSchema、branchTip 都抛 Invalid schema branch，且不访问 git", () => {
    const { forge, calls } = forgeFor({});
    assert.throws(() => forge.integrationSchema("feature"), /Invalid schema branch/);
    assert.throws(() => forge.branchTip("feature"), /Invalid schema branch/);
    assert.deepEqual(calls, []);
  });
  test("H-10 main：branch 是 main，fetch 的是 refs/heads/main:refs/remotes/origin/main", () => {
    const { forge, calls } = forgeFor({ statuses: [status("success")] });
    const got = forge.integrationSchema("main");
    assert.equal(got.branch, "main");
    assert.ok(calls.some((line) => line.includes("refs/heads/main:refs/remotes/origin/main")), calls.join("\n"));
  });
  test("H-10b 只发读请求：gh 调用里没有写方法", () => {
    const { forge, calls } = forgeFor({ statuses: [status("success")] });
    forge.integrationSchema("integration");
    forge.branchTip("integration");
    assert.ok(calls.filter((line) => line.startsWith("gh")).every((line) => !/--method (POST|PATCH|PUT|DELETE)|-X /.test(line)), calls.join("\n"));
  });
  test("H-10c 状态接口只读最新 100 条的第一页：最新一条决定结果（列表首条）", () => {
    const got = schemaOf({ statuses: [status("pending"), status("success"), status("failure")] });
    assert.equal(got.state, "pending");
  });
});

describe("integrationSchema：按状态编号（再按创建时间）选最新的同名状态，不看接口返回的顺序（批 1 审查修复）", () => {
  test("H-12 success 之后又来 failure：不管列表顺序，结果都是 failure（旧的成功不掩盖新的失败）", () => {
    for (const statuses of [
      [status("success", { id: 5 }), status("failure", { id: 6, description: "later red" })],
      [status("failure", { id: 6, description: "later red" }), status("success", { id: 5 })],
      [status("success", { id: 5 }), status("failure", { id: 6 }), status("success", { id: 99, context: "verify" })],
    ]) {
      const got = schemaOf({ statuses });
      assert.equal(got.state, "failure", JSON.stringify(statuses.map((item) => [item.id, item.state])));
      assert.equal(got.trusted, false);
    }
  });
  test("H-12b failure 之后 success（重跑变绿）：最新是 success，不管列表顺序；别的 context 的更大编号不干扰", () => {
    for (const statuses of [
      [status("failure", { id: 5 }), status("success", { id: 6 })],
      [status("success", { id: 6 }), status("failure", { id: 5 })],
      [status("failure", { id: 5 }), status("success", { id: 6 }), status("failure", { id: 99, context: "verify" })],
    ]) {
      const got = schemaOf({ statuses });
      assert.equal(got.state, "success", JSON.stringify(statuses.map((item) => [item.id, item.state])));
      assert.equal(got.trusted, true);
    }
  });
  test("H-12c 编号数字比较（9 比 10 小）；没有编号时按创建时间；都没有时保持接口顺序", () => {
    assert.equal(schemaOf({ statuses: [status("success", { id: 9 }), status("failure", { id: 10 })] }).state, "failure");
    assert.equal(schemaOf({ statuses: [status("success", { created_at: "2026-12-01T10:00:00Z" }), status("failure", { created_at: "2026-12-01T11:00:00Z" })] }).state, "failure");
    assert.equal(schemaOf({ statuses: [status("failure", { created_at: "2026-12-01T11:00:00Z" }), status("success", { created_at: "2026-12-01T10:00:00Z" })] }).state, "failure");
  });
});

describe("重跑：e2eRun 带运行编号、红的 schema 带它指向的运行、rerunFailed 只重跑本仓库这个工作流失败的运行", () => {
  test("H-12 e2eRun 给出状态和编号；failure 状态带 failedRun", () => {
    const got = forgeFor({ runs: [{ id: 11, head_branch: "integration", head_sha: T, event: "deployment_status", status: "completed" }], jobs: [{ name: "deploy", head_sha: T, conclusion: "failure" }] }).forge.e2eRun(T);
    assert.deepEqual(got, { state: "deploy-failed", id: 11 });
    assert.equal(schemaOf({ statuses: [status("failure", { description: "infrastructure: x" })] }).failedRun, 7);
  });
  function rerunWorld(run) {
    const posts = [];
    const invoke = (file, args) => {
      const path = args.find((arg) => arg.startsWith("repos/"));
      if (args.includes("POST")) { posts.push(path); return ""; }
      if (path === "repos/{owner}/{repo}") return JSON.stringify({ full_name: "o/r" });
      if (path === "repos/{owner}/{repo}/actions/runs/7") return JSON.stringify(run);
      throw new Error("unexpected " + file + " " + args.join(" "));
    };
    return { forge: openForge("unused", invoke), posts };
  }
  const failedE2e = { repository: { full_name: "o/r" }, path: ".github/workflows/e2e.yml@refs/heads/main", event: "deployment_status", head_branch: "integration", status: "completed", conclusion: "failure" };
  test("H-13 失败的 e2e 运行：发一次 rerun-failed-jobs，返回 true", () => {
    const world = rerunWorld(failedE2e);
    assert.equal(world.forge.rerunFailed(7, ".github/workflows/e2e.yml"), true);
    assert.deepEqual(world.posts, ["repos/{owner}/{repo}/actions/runs/7/rerun-failed-jobs"]);
  });
  test("H-13b 成功的、还在跑的、别的工作流的、别的仓库的运行：不发请求，返回 false；别的工作流名、坏编号直接抛错", () => {
    for (const run of [{ ...failedE2e, conclusion: "success" }, { ...failedE2e, status: "in_progress" },
      { ...failedE2e, path: ".github/workflows/ci.yml@refs/heads/main" }, { ...failedE2e, repository: { full_name: "x/y" } },
      { ...failedE2e, event: "push" }, { ...failedE2e, head_branch: "manual-test" }]) {
      const world = rerunWorld(run);
      assert.equal(world.forge.rerunFailed(7, ".github/workflows/e2e.yml"), false);
      assert.deepEqual(world.posts, []);
    }
    assert.throws(() => rerunWorld(failedE2e).forge.rerunFailed(7, ".github/workflows/ci.yml"), /Invalid workflow/);
    assert.throws(() => rerunWorld(failedE2e).forge.rerunFailed(0, ".github/workflows/e2e.yml"), /Invalid run id/);
  });
});

describe("e2eRunState：部署触发的集成 e2e 运行", () => {
  const e2eRun = (extra) => ({ id: 11, head_branch: "integration", head_sha: T, event: "deployment_status", status: "completed", ...extra });
  const job = (conclusion, name = "deploy") => ({ name, head_sha: T, conclusion });
  test("H-11 空、运行中、部署作业失败、部署成功：none、running、deploy-failed、completed", () => {
    const state = (world) => forgeFor(world).forge.e2eRunState(T);
    assert.equal(state({ runs: [] }), "none");
    assert.equal(state({ runs: [e2eRun({ status: "in_progress" })] }), "running");
    assert.equal(state({ runs: [e2eRun()], jobs: [job("failure")] }), "deploy-failed");
    assert.equal(state({ runs: [e2eRun()], jobs: [job("success"), job("success", "browser")] }), "completed");
  });
  test("H-11b 取最新一次运行（编号最大的）；别的提交、别的事件的运行不算", () => {
    const state = (world) => forgeFor(world).forge.e2eRunState(T);
    assert.equal(state({ runs: [e2eRun({ id: 5, status: "in_progress" }), e2eRun({ id: 9 })], jobs: [job("success")] }), "completed");
    assert.equal(state({ runs: [e2eRun({ head_sha: OTHER }), e2eRun({ event: "push", id: 20 })] }), "none");
  });
  test("H-11c 不是 40 位提交号：抛 Invalid integration SHA", () => {
    assert.throws(() => forgeFor({}).forge.e2eRunState("abc"), /Invalid integration SHA/);
  });
});

describe("decide：十条判定，取第一条成立的", () => {
  const trusted = { tip: T, state: "success", trusted: true, run: 7, reason: "" };
  const base = { schema: trusted, fullE2e: null, e2eRun: undefined, schemaOnly: false, ageMinutes: 10, tipAfter: T };
  const cases = [
    ["D-1", { tipAfter: OTHER }, 3, "head-moved"],
    ["D-2", { schema: { ...trusted, state: "missing", trusted: false }, ageMinutes: 60 }, 1, "schema-stale"],
    ["D-3", { schema: { ...trusted, state: "pending", trusted: false }, ageMinutes: 59 }, 3, "schema-pending"],
    ["D-4", { schema: { ...trusted, state: "untrusted", trusted: false, reason: "creator" } }, 1, "schema-untrusted:creator"],
    ["D-5", { schemaOnly: true }, 0, "ok"],
    ["D-6", { fullE2e: { sha: T, outcome: "green" } }, 0, "ok"],
    ["D-7", { fullE2e: { sha: T, outcome: "red" } }, 1, "e2e-red"],
    ["D-8", { e2eRun: "deploy-failed" }, 1, "e2e-deploy-failed"],
    ["D-9", { ageMinutes: 60 }, 1, "e2e-stale"],
    ["D-10", {}, 3, "e2e-pending"],
  ];
  for (const [id, change, code, reason] of cases) {
    test(`${id} → ${code} ${reason}`, () => assert.deepEqual(decide({ ...base, ...change }), { code, reason }));
  }
  test("D-1b 头变了排在所有结论之前：schema 失败、e2e 绿都一样先报 head-moved", () => {
    assert.equal(decide({ ...base, tipAfter: OTHER, schema: { ...trusted, state: "failure", trusted: false } }).reason, "head-moved");
    assert.equal(decide({ ...base, tipAfter: OTHER, fullE2e: { sha: T, outcome: "green" } }).reason, "head-moved");
  });
  test("D-4b 没有 reason 时只写 schema-<state>；failure 带描述时接在后面", () => {
    assert.equal(decide({ ...base, schema: { ...trusted, state: "failure", trusted: false } }).reason, "schema-failure");
    assert.equal(decide({ ...base, schema: { ...trusted, state: "failure", trusted: false, reason: "PR #9" } }).reason, "schema-failure:PR #9");
  });
  test("D-6b 全量 e2e 的提交不是当前头（哪怕是绿）不算通过", () => {
    assert.equal(decide({ ...base, fullE2e: { sha: OTHER, outcome: "green" } }).code, 3);
    assert.equal(decide({ ...base, fullE2e: { sha: OTHER, outcome: "red" } }).code, 3);
  });
  test("D-6c schema 不可信时，e2e 绿也不能通过", () => {
    assert.equal(decide({ ...base, schema: { ...trusted, state: "failure", trusted: false }, fullE2e: { sha: T, outcome: "green" } }).code, 1);
  });
  test("D-2b 阈值：STALE_MINUTES 是 60；schema 可信时头再老也不报 schema-stale", () => {
    assert.equal(STALE_MINUTES, 60);
    assert.equal(decide({ ...base, schemaOnly: true, ageMinutes: 5000 }).code, 0);
  });
});

describe("startGate：新建台账前的开跑闸门", () => {
  const boom = () => { throw new Error("readSchema must not be called"); };
  test("G-1 批次名以 e3 开头：放行，不读 schema", () => {
    assert.deepEqual(startGate({ batch: "e3pilot", readSchema: boom }), { ok: true, skipped: "e3" });
    assert.deepEqual(startGate({ batch: "e3drill", base: "integration", readSchema: boom }), { ok: true, skipped: "e3" });
  });
  test("G-2 极简档（base 是 main）：放行，不读 schema；极简档排在 e3 判断之前", () => {
    assert.deepEqual(startGate({ batch: "20261201-1", base: "main", readSchema: boom }), { ok: true, skipped: "minimal" });
    assert.deepEqual(startGate({ batch: "e3pilot", base: "main", readSchema: boom }), { ok: true, skipped: "minimal" });
  });
  test("G-3 普通批次：schema 可信放行；pending 拒绝；missing、failure 也拒绝", () => {
    assert.deepEqual(startGate({ batch: "20261201-1", readSchema: () => ({ trusted: true, state: "success" }) }), { ok: true });
    assert.deepEqual(startGate({ batch: "20261201-1", readSchema: () => ({ trusted: false, state: "pending" }) }), { ok: false, reason: "schema-pending" });
    assert.deepEqual(startGate({ batch: "20261201-1", readSchema: () => ({ trusted: false, state: "missing" }) }), { ok: false, reason: "schema-missing" });
    assert.deepEqual(startGate({ batch: "20261201-1", readSchema: () => ({ trusted: false, state: "failure" }) }), { ok: false, reason: "schema-failure" });
  });
  test("G-4 名字只是含 e3 不算：只认开头（xe3、20261201-e3 照常核对）", () => {
    for (const batch of ["xe3pilot", "20261201-e3"]) {
      assert.deepEqual(startGate({ batch, readSchema: () => ({ trusted: false, state: "pending" }) }), { ok: false, reason: "schema-pending" }, batch);
    }
  });
});

describe("main：命令行层", () => {
  const schemaOk = { branch: "integration", tip: T, tipTime: TIP_TIME, state: "success", trusted: true, run: 7, reason: "" };
  function fakeForge(overrides = {}) {
    const calls = [];
    const forge = {
      integrationSchema: (branch) => { calls.push("integrationSchema:" + branch); return { ...schemaOk, branch }; },
      integrationProof: (shas) => { calls.push("integrationProof"); assert.deepEqual(shas, []); return { tip: T, fullE2e: { sha: T, outcome: "green", workflowRun: 1 }, contains: [] }; },
      branchTip: () => { calls.push("branchTip"); return T; },
      e2eRunState: () => { calls.push("e2eRunState"); return "none"; },
      ...overrides,
    };
    return { forge, calls };
  }
  const run = (argv, forge, now = (TIP_TIME + 600) * 1000) => {
    const lines = [];
    const errors = [];
    const code = main(argv, { forge, now, out: (line) => lines.push(line), err: (line) => errors.push(line) });
    return { code, lines, errors };
  };
  test("M-1 好路径：退出 0，一行 JSON（code 0），调用顺序 schema、proof、branchTip，没有 e2eRunState", () => {
    const { forge, calls } = fakeForge();
    const got = run([], forge);
    assert.equal(got.code, 0);
    assert.equal(got.lines.length, 1);
    const json = JSON.parse(got.lines[0]);
    assert.equal(json.code, 0);
    assert.equal(json.reason, "ok");
    assert.equal(json.tip, T);
    assert.equal(json.schema.run, 7);
    assert.deepEqual(json.fullE2e, { sha: T, outcome: "green", workflowRun: 1 });
    assert.deepEqual(calls, ["integrationSchema:integration", "integrationProof", "branchTip"]);
  });
  test("M-2 读完证据头变了：退出 3，head-moved", () => {
    const { forge } = fakeForge({ branchTip: () => OTHER });
    const got = run([], forge);
    assert.equal(got.code, 3);
    assert.equal(JSON.parse(got.lines[0]).reason, "head-moved");
  });
  test("M-3 参数错误：退出 2，打印用法，假 forge 没被调用（多余参数、重复参数、缺值都一样）", () => {
    for (const argv of [["--branch", "feature"], ["--branch"], ["--schema-only", "--schema-only"], ["--bogus"], ["integration"], ["--branch", "main", "--branch", "main"]]) {
      const { forge, calls } = fakeForge();
      const got = run(argv, forge);
      assert.equal(got.code, 2, argv.join(" "));
      assert.match(got.errors[0], /Usage/);
      assert.deepEqual(calls, [], argv.join(" "));
      assert.deepEqual(got.lines, []);
    }
  });
  test("M-4 --schema-only：退出 0，不调 integrationProof，JSON 里 fullE2e 是 skipped", () => {
    const { forge, calls } = fakeForge();
    const got = run(["--schema-only"], forge);
    assert.equal(got.code, 0);
    assert.equal(JSON.parse(got.lines[0]).fullE2e, "skipped");
    assert.ok(!calls.includes("integrationProof") && !calls.includes("e2eRunState"), calls.join(","));
  });
  test("M-4b --branch main 视同 schema-only，并按 main 读 schema", () => {
    const { forge, calls } = fakeForge();
    const got = run(["--branch", "main"], forge);
    assert.equal(got.code, 0);
    assert.equal(JSON.parse(got.lines[0]).branch, "main");
    assert.deepEqual(calls, ["integrationSchema:main", "branchTip"]);
  });
  test("M-5 全量 e2e 读不到、部署作业失败：退出 1，e2e-deploy-failed", () => {
    const { forge } = fakeForge({ integrationProof: () => ({ tip: T, fullE2e: null, contains: [] }), e2eRunState: () => "deploy-failed" });
    const got = run([], forge);
    assert.equal(got.code, 1);
    const json = JSON.parse(got.lines[0]);
    assert.equal(json.reason, "e2e-deploy-failed");
    assert.equal(json.e2eRun, "deploy-failed");
    assert.equal(json.fullE2e, null);
  });
  test("M-5c 部署作业没等到 schema：输出里给出重跑那次 e2e 的命令；schema 拉不到镜像时给出重跑 schema 的命令；其余红不给", () => {
    const deploy = fakeForge({ integrationProof: () => ({ tip: T, fullE2e: null, contains: [] }), e2eRun: () => ({ state: "deploy-failed", id: 41 }) });
    assert.equal(JSON.parse(run([], deploy.forge).lines[0]).rerun, "gh run rerun 41 --failed");
    const infra = { ...schemaOk, state: "failure", trusted: false, reason: "infrastructure: supabase image pull refused; rerun this workflow", failedRun: 7 };
    const image = fakeForge({ integrationSchema: () => infra });
    const json = JSON.parse(run([], image.forge).lines[0]);
    assert.equal(json.code, 1);
    assert.equal(json.rerun, "gh run rerun 7 --failed");
    const other = fakeForge({ integrationSchema: () => ({ ...infra, reason: "Unrecognised integration merge" }) });
    assert.equal(JSON.parse(run([], other.forge).lines[0]).rerun, null);
  });
  test("M-5b 全量 e2e 属于别的头（proof.tip 不是 schema 的头）：当作没有，查 e2eRunState，退出 3", () => {
    const { forge, calls } = fakeForge({ integrationProof: () => ({ tip: OTHER, fullE2e: { sha: OTHER, outcome: "green", workflowRun: 1 }, contains: [] }) });
    const got = run([], forge);
    assert.equal(got.code, 3);
    assert.equal(JSON.parse(got.lines[0]).reason, "e2e-pending");
    assert.ok(calls.includes("e2eRunState"));
  });
  test("M-5c 全量 e2e 红：退出 1，e2e-red，不再查 e2eRunState", () => {
    const { forge, calls } = fakeForge({ integrationProof: () => ({ tip: T, fullE2e: { sha: T, outcome: "red", workflowRun: 1 }, contains: [] }) });
    const got = run([], forge);
    assert.equal(got.code, 1);
    assert.equal(JSON.parse(got.lines[0]).reason, "e2e-red");
    assert.ok(!calls.includes("e2eRunState"));
  });
  test("M-6 schema 没有、头已超过一小时：退出 1，schema-stale", () => {
    const { forge } = fakeForge({ integrationSchema: (branch) => ({ ...schemaOk, branch, state: "missing", trusted: false, run: null }) });
    const got = run([], forge, (TIP_TIME + 61 * 60) * 1000);
    assert.equal(got.code, 1);
    assert.equal(JSON.parse(got.lines[0]).reason, "schema-stale");
    const young = run([], forge, (TIP_TIME + 5 * 60) * 1000);
    assert.equal(young.code, 3);
  });
  test("M-7 读取出错：退出 2，错误消息写到 err，不当作通过", () => {
    const { forge } = fakeForge({ integrationSchema: () => { throw new Error("gh: not logged in"); } });
    const got = run([], forge);
    assert.equal(got.code, 2);
    assert.match(got.errors[0], /not logged in/);
    assert.deepEqual(got.lines, []);
  });
});

describe("提交服务接线", { skip: !existsSync(new URL("../../../.ai/bin/submit-modules.mjs", import.meta.url)) }, () => {
  test("S-1 startGate 在 main 同步核对之后、newLedger 之前；安全报错清单含新报错原文；只在新建台账分支里", () => {
    const text = readFileSync(new URL("../../../.ai/bin/submit-modules.mjs", import.meta.url), "utf8");
    const message = "The integration head has no trusted integration-schema success";
    const gate = text.indexOf("startGate(");
    const synced = text.indexOf("forge.mainSync(plan.sha)");
    assert.ok(synced > 0 && gate > synced, "startGate 要在 main 同步核对（forge.mainSync）之后");
    assert.ok(text.slice(text.indexOf("const configurationErrors = new Set(["), text.indexOf("]);", text.indexOf("const configurationErrors")))
      .includes("'Integration does not contain the main baseline for this batch'"), "没同步要按设置问题退出 78，不重启");
    assert.match(text, /'Integration does not contain the main baseline for this batch: ' \+/, "报错带上两边不同的文件");
    assert.ok(gate < text.indexOf("newLedger("), "startGate 要在 newLedger( 之前");
    const configuration = text.slice(text.indexOf("const configurationErrors = new Set(["));
    assert.ok(configuration.slice(0, configuration.indexOf("]);")).includes("'" + message + "'"), "安全报错清单要含新报错");
    assert.equal(text.split(message).length - 1, 2);
    assert.match(text, /startGate\(\{ batch, base, readSchema: \(\) => forge\.integrationSchema\('integration'\) \}\)/);
    const block = text.slice(text.indexOf("if (!ledger) {"), gate);
    assert.ok(block.length > 0 && !/ledger = newLedger\(/.test(block), "闸门要在新建台账那个分支内");
  });
});
