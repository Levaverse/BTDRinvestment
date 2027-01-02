// real-chain.mjs 的离线用例（M4A 2.1b）：模拟应用只监听 127.0.0.1；GitHub 与 git 都是假的；不碰网络。R-1 到 R-25，T-1 到 T-4（M4A 2.11 部署拓扑）；R-26 起：适配器子进程的权限模型、密钥允许列表（批 1 审查修复）。
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { ADAPTER_SECRETS, createHttp, makeCtxFactory, makeRedactor, parsePlanSection, precheck, prepareManualTest, runChain, runIsolated, synthPng, wrapsTested, writeEvidence } from "../../../.ai/bin/real-chain.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { makeAdapter } from "./helpers/m4a-fake-adapter.mjs";
import { MOCK_SIGNING_SECRET, MOCK_TOKEN, startMockApp, startRelay } from "./helpers/m4a-mock-app.mjs";

const SHA = "a".repeat(40);
const OTHER = "c".repeat(40);
const MERGE = "b".repeat(40);
// 联调分支上的包装提交（real-chain.mjs --prepare）：树与受测提交 SHA 一样，SHA 是它的父提交之一；部署与应用报的版本都是它。
const WRAP = "d".repeat(40);
const PREV = "e".repeat(40);
const FAST = { pollMs: 20, pollMaxMs: 500, settleMs: 50, callMs: 20000 };
const script = fileURLToPath(new URL("../../../.ai/bin/real-chain.mjs", import.meta.url));
const fakeAdapterPath = fileURLToPath(new URL("./helpers/m4a-fake-adapter.mjs", import.meta.url));
const ID = /^[A-Za-z0-9._:-]{1,80}$/;
const scheme = (host) => ["https", host].join("://");

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
let counter = 0;
const fixture = () => {
  const dir = makeFixtureDir("m4a-real-chain-" + process.pid + "-" + counter++);
  dirs.push(dir);
  return dir;
};

const need = { need: true, reason: "" };
const FULL_PLAN = {
  callback: need,
  upload: { need: true, minBytes: 1048576, mime: "image/png", method: "经应用", reason: "" },
  failure: need,
  external: { need: true, provider: "sandbox", reason: "" },
  topology: need,
};
const naPlan = (reason) => ({ need: false, reason });
const onlyCallback = () => ({ callback: need, upload: naPlan("没有上传功能的理由"), failure: naPlan("没有失败路径的理由"), external: naPlan("没有外部服务的理由"), topology: naPlan("没有中转和保护层") });
const TOPOLOGY = {
  version: 1,
  cases: [
    { name: "direct-own-host", entry: "direct", headers: {}, expect: { status: 200, echo: { trusted: true } } },
    { name: "direct-forged-host", entry: "direct", headers: { "x-forwarded-host": "evil.example.invalid" }, expect: { status: 200, echo: { trusted: false } } },
  ],
};
const SECRETS = { CALLBACK_SIGNING_SECRET: MOCK_SIGNING_SECRET };
const CHECKS = ["endpoint", "callback-signature", "callback-dedupe", "upload-real-size", "failure-lookup", "persistence", "external-roundtrip", "topology"];

// 起模拟应用，进程内跑一遍链路（http 直连模拟应用），返回 { result, app, logs }；overrides 可以是函数（拿到 app 以便把地址写进消息）。
async function chain({ flags = {}, plan = FULL_PLAN, overrides = {}, redactSecrets = [], topology = TOPOLOGY } = {}) {
  const app = await startMockApp({ revision: SHA, ...flags });
  const http = createHttp({ origin: app.url });
  const adapter = makeAdapter(typeof overrides === "function" ? overrides(app) : overrides);
  const logs = [];
  const result = await runChain({
    adapter, plan, http, token: MOCK_TOKEN, timing: FAST, runId: "rctest" + counter++, log: (line) => logs.push(line),
    redact: makeRedactor({ secrets: [MOCK_TOKEN, ...redactSecrets], previewHost: new URL(app.url).host }),
    ctxFactory: makeCtxFactory({ http, declared: adapter.secrets ?? [], readSecret: (name) => SECRETS[name] }),
    topology: { fixture: topology, productionOrigin: undefined, httpFor: () => http },
  });
  return { result, app, logs };
}
const find = (result, check) => result.results.find((item) => item.check === check);
const codes = (result, check) => [find(result, check).verdict, find(result, check).code];
async function closing(running, body) {
  const got = await running;
  try {
    await body(got);
  } finally {
    await got.app.close();
  }
}

describe("runChain：逐项判定", () => {
  test("R-1 好应用、计划五项全做：八项都 pass，ok", () => closing(chain(), ({ result }) => {
    assert.deepEqual(result.results.map((item) => item.check), CHECKS);
    assert.deepEqual(result.results.map((item) => item.verdict), CHECKS.map(() => "pass"), JSON.stringify(result.results));
    assert.equal(result.ok, true);
  }));
  test("R-2 坏签名也收下：callback-signature fail，invalid-accepted；dedupe 不再往下做", () => closing(chain({ flags: { acceptBadSignature: true } }), ({ result }) => {
    assert.equal(find(result, "callback-signature").verdict, "fail");
    assert.match(find(result, "callback-signature").code, /^invalid-accepted:/);
    assert.equal(result.ok, false);
    assert.equal(find(result, "callback-dedupe").code, "prerequisite-failed");
  }));
  test("R-3 不去重：callback-dedupe fail，count:2", () => closing(chain({ flags: { noDedupe: true } }), ({ result }) => {
    assert.deepEqual(codes(result, "callback-dedupe"), ["fail", "count:2"]);
    assert.equal(find(result, "callback-signature").verdict, "pass");
  }));
  test("R-4 新会话读不到（只在会话缓存里）：persistence fail，lost:callback", () => closing(chain({ flags: { forgetOnNewSession: true } }), ({ result }) => {
    assert.deepEqual(codes(result, "persistence"), ["fail", "lost:callback"]);
  }));
  test("R-5 失败没有简短原因：failure-lookup fail，failure-reason", () => closing(chain({ flags: { failureWithoutReason: true } }), ({ result }) => {
    assert.deepEqual(codes(result, "failure-lookup"), ["fail", "failure-reason"]);
  }));
  test("R-6 存储侧只记一半字节：upload-real-size fail，stored-too-small", () => closing(chain({ flags: { storeTruncated: true } }), ({ result }) => {
    assert.deepEqual(codes(result, "upload-real-size"), ["fail", "stored-too-small"]);
  }));
  test("R-7 lookup 永远说有：endpoint fail，lookup-always-true；需要的项不再往下做", () => closing(chain({ flags: { lookupAlwaysTrue: true } }), ({ result, app }) => {
    assert.deepEqual(codes(result, "endpoint"), ["fail", "lookup-always-true"]);
    assert.equal(find(result, "callback-signature").code, "prerequisite-failed");
    assert.equal(app.requests.filter((request) => request.path === "/cb").length, 0);
  }));
  test("R-8 端点不验令牌：endpoint fail，endpoint-unauthenticated:200", () => closing(chain({ flags: { openEndpoint: true } }), ({ result }) => {
    assert.equal(find(result, "endpoint").verdict, "fail");
    assert.match(find(result, "endpoint").code, /^endpoint-unauthenticated:/);
  }));
  test("R-9 外部往返没被应用记下：external-roundtrip fail，external-not-recorded", () => closing(chain({ flags: { noRecordExternal: true } }), ({ result }) => {
    assert.deepEqual(codes(result, "external-roundtrip"), ["fail", "external-not-recorded"]);
  }));
  test("R-10 记录延迟 200 毫秒才可见：轮询等到了，全部 pass", () => closing(chain({ flags: { lateMs: 200 } }), ({ result }) => {
    assert.deepEqual(result.results.map((item) => item.verdict), CHECKS.map(() => "pass"), JSON.stringify(result.results));
  }));
  test("R-11 计划只做回调：第 3、4、6、7 项 n/a（理由取计划原文），persistence 只查回调并 pass", () => closing(chain({ plan: onlyCallback() }), ({ result, app }) => {
    assert.equal(result.ok, true, JSON.stringify(result.results));
    for (const [check, reason] of [["upload-real-size", "没有上传功能的理由"], ["failure-lookup", "没有失败路径的理由"], ["external-roundtrip", "没有外部服务的理由"], ["topology", "没有中转和保护层"]]) {
      assert.deepEqual([find(result, check).verdict, find(result, check).naReason], ["n/a", reason], check);
    }
    assert.equal(find(result, "persistence").verdict, "pass");
    assert.equal(find(result, "persistence").ids.length, 1);
    const reads = app.requests.filter((request) => request.path.startsWith("/read"));
    assert.ok(reads.length >= 2 && reads.every((request) => request.path.includes("kind=callback")));
  }));
  test("R-12 计划只做上传：第 1、2 项 n/a，persistence 只查上传并 pass", () => {
    const plan = { ...onlyCallback(), callback: naPlan("没有回调的理由"), upload: FULL_PLAN.upload };
    return closing(chain({ plan }), ({ result, app }) => {
      assert.equal(result.ok, true, JSON.stringify(result.results));
      assert.deepEqual([find(result, "callback-signature").verdict, find(result, "callback-dedupe").verdict], ["n/a", "n/a"]);
      assert.equal(find(result, "persistence").verdict, "pass");
      const reads = app.requests.filter((request) => request.path.startsWith("/read"));
      assert.ok(reads.length >= 2 && reads.every((request) => request.path.includes("kind=upload")));
    });
  });
  test("R-13 计划两项都做、只丢上传：persistence fail，lost:upload", () => {
    const base = makeAdapter();
    const overrides = { readBack: (ctx, arg) => (arg.kind === "upload" ? { found: false } : base.readBack(ctx, arg)) };
    return closing(chain({ overrides }), ({ result }) => assert.deepEqual(codes(result, "persistence"), ["fail", "lost:upload"]));
  });
  test("R-14 计划要做、适配器缺函数：failure-lookup fail，adapter-missing:triggerFailure", () => closing(chain({ overrides: { triggerFailure: null } }), ({ result }) => {
    assert.deepEqual(codes(result, "failure-lookup"), ["fail", "adapter-missing:triggerFailure"]);
    assert.equal(find(result, "callback-signature").verdict, "pass");
  }));
  test("R-15 适配器抛错且消息带密钥与地址：fail adapter-error；终端输出已遮；证据文件里没有密钥与地址", () => {
    const overrides = (app) => ({ externalRoundtrip: () => { throw new Error("round trip failed for s3cr3t-val at " + app.url + "/ext"); } });
    return closing(chain({ overrides, redactSecrets: ["s3cr3t-val"] }), ({ result, logs, app }) => {
      assert.deepEqual(codes(result, "external-roundtrip"), ["fail", "adapter-error:externalRoundtrip"]);
      const printed = logs.join("\n");
      assert.match(printed, /\*\*\*/);
      assert.match(printed, /<preview>/);
      assert.doesNotMatch(printed, /s3cr3t-val|127\.0\.0\.1/);
      // 在结果上塞进未遮的原始消息，证明证据只取白名单字段。
      const record = { sha: SHA, pilot: { pr: 7, id: "shop", mergeSha: MERGE }, via: "manual-test", deploymentId: 100, runId: result.runId, startedAt: "2026-12-20T00:00:00.000Z", finishedAt: "2026-12-20T00:01:00.000Z",
        headMovedDuringRun: false, results: result.results.map((entry) => ({ ...entry, message: "raw s3cr3t-val " + app.url, detail: "token " + MOCK_TOKEN })) };
      const text = readFileSync(writeEvidence(fixture(), record).file, "utf8");
      assert.doesNotMatch(text, /s3cr3t-val|127\.0\.0\.1/);
      assert.equal(JSON.parse(text).results.find((entry) => entry.check === "external-roundtrip").code, "adapter-error:externalRoundtrip");
    });
  });
  test("R-16 证据：同一提交两次留两份；顶层键恰为白名单；ids 都合规；摘要行以 REAL-CHAIN sha= 开头", () => {
    const dir = fixture();
    const base = { sha: SHA, pilot: { pr: 7, id: "shop", mergeSha: MERGE }, via: "manual-test", deploymentId: 100, startedAt: "a", finishedAt: "b", headMovedDuringRun: true,
      results: [{ check: "endpoint", verdict: "pass", code: null, ids: ["ok-1", "bad id with spaces", "x".repeat(81)], naReason: null, extra: "127.0.0.1" }, { check: "topology", verdict: "n/a", code: null, ids: [], naReason: "没有中转和保护层" }] };
    const one = writeEvidence(dir, { ...base, runId: "rcrun1" });
    const two = writeEvidence(dir, { ...base, runId: "rcrun2" });
    assert.notEqual(one.file, two.file);
    assert.deepEqual(readdirSync(dir).sort(), ["real-chain-" + SHA + "-rcrun1.json", "real-chain-" + SHA + "-rcrun2.json"]);
    const json = JSON.parse(readFileSync(one.file, "utf8"));
    assert.deepEqual(Object.keys(json).sort(), ["deployedCommit", "deploymentId", "finishedAt", "headMovedDuringRun", "pilot", "results", "runId", "sha", "startedAt", "version", "via"]);
    assert.equal(json.version, 2);
    assert.equal(json.headMovedDuringRun, true);
    for (const item of json.results) {
      assert.deepEqual(Object.keys(item).sort(), ["check", "code", "ids", "naReason", "verdict"]);
      assert.ok(item.ids.every((id) => ID.test(id)));
    }
    assert.deepEqual(json.results[0].ids, ["ok-1"]);
    assert.match(one.summary, /^REAL-CHAIN sha=aaaaaaaaaaaa run=rcrun1 pass=1 fail=0 na=1\n/);
    assert.throws(() => writeEvidence(dir, { ...base, runId: "rcrun1" }), /EEXIST/);
  });
});

describe("synthPng、parsePlanSection", () => {
  function readPng(buffer) {
    assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let offset = 8;
    const chunks = [];
    while (offset < buffer.length) {
      const length = buffer.readUInt32BE(offset);
      const type = buffer.toString("ascii", offset + 4, offset + 8);
      assert.equal(buffer.readUInt32BE(offset + 8 + length), zlib.crc32(buffer.subarray(offset + 4, offset + 8 + length)), type + " 的 CRC");
      chunks.push({ type, data: buffer.subarray(offset + 8, offset + 8 + length) });
      offset += 12 + length;
    }
    return chunks;
  }
  test("R-17 synthPng：不小于下限、合法 PNG、像素数据长度对、CRC 对、同 seed 逐字节相同", () => {
    for (const minBytes of [1048576, 8388608]) {
      const png = synthPng(minBytes);
      assert.ok(png.length >= minBytes, "长度 " + png.length);
      const chunks = readPng(png);
      assert.deepEqual(chunks.map((chunk) => chunk.type), ["IHDR", "IDAT", "IEND"]);
      assert.equal(chunks[0].data.readUInt32BE(0), 1024);
      assert.equal(zlib.inflateSync(chunks[1].data).length, chunks[0].data.readUInt32BE(4) * (1 + 3 * 1024));
      assert.ok(synthPng(minBytes).equals(png));
    }
    assert.ok(!synthPng(1048576, 2).equals(synthPng(1048576, 1)));
    for (const bad of [0, 1.5, 104857601, "5", -1]) assert.throws(() => synthPng(bad), /synthPng/);
  });
  const section = (lines) => "# 计划\n\n## 最小真实链路\n\n" + lines.join("\n") + "\n\n## 别的\n- callback：做\n";
  const GOOD = ["- callback：做", "- upload：做；下限 8388608 字节；类型 image/jpeg；方式 经应用", "- failure：做", "- external：做；服务 Stripe沙箱", "- topology：不适用：没有中转和保护层"];
  const swap = (prefix, line) => GOOD.map((entry) => (entry.startsWith(prefix) ? line : entry));
  test("R-18 parsePlanSection：合规一节解析正确；缺行、缺下限、写法不对、四项都不适用各按计划处理", () => {
    const ok = parsePlanSection(section(GOOD));
    assert.equal(ok.error, undefined);
    assert.deepEqual(ok.callback, { need: true, reason: "" });
    assert.deepEqual(ok.upload, { need: true, reason: "", minBytes: 8388608, mime: "image/jpeg", method: "经应用" });
    assert.equal(ok.external.provider, "Stripe沙箱");
    assert.deepEqual(ok.topology, { need: false, reason: "没有中转和保护层" });
    assert.deepEqual(parsePlanSection(section(GOOD.slice(0, 4))), { error: "invalid:topology" });
    assert.deepEqual(parsePlanSection(section(swap("- upload", "- upload：做"))), { error: "invalid:upload" });
    const none = parsePlanSection(section(["- callback：不适用：没有回调功能", "- upload：不适用：没有上传功能", "- failure：不适用：没有失败路径", "- external：不适用：没有外部服务", "- topology：做"]));
    assert.equal(none.error, undefined);
    assert.equal([none.callback, none.upload, none.failure, none.external].some((item) => item.need), false);
    assert.deepEqual(parsePlanSection(section(swap("- callback", "- callback：做吧"))), { error: "invalid:callback" });
  });
  test("R-18b parsePlanSection：没有这一节、理由太短、键重复、下限越界、缺服务名、CRLF、只读到下一个 ## 为止", () => {
    assert.deepEqual(parsePlanSection("# 计划\n## 别的\n- callback：做\n"), { error: "missing" });
    assert.deepEqual(parsePlanSection(section(swap("- failure", "- failure：不适用：无"))), { error: "invalid:failure" });
    assert.deepEqual(parsePlanSection(section([...GOOD, "- failure：做"])), { error: "invalid:failure" });
    assert.deepEqual(parsePlanSection(section(swap("- upload", "- upload：做；下限 104857601 字节"))), { error: "invalid:upload" });
    assert.deepEqual(parsePlanSection(section(swap("- external", "- external：做"))), { error: "invalid:external" });
    assert.equal(parsePlanSection(section(GOOD).replaceAll("\n", "\r\n")).error, undefined);
    assert.deepEqual(parsePlanSection("## 最小真实链路\n" + GOOD.slice(0, 4).join("\n") + "\n## 部署拓扑\n- topology：做\n"), { error: "invalid:topology" });
  });
});

// ───────────────────────── precheck ─────────────────────────

const VARIABLES = { TEST_VERCEL_PROJECT_ID: "prj_abc123", TEST_VERCEL_DEPLOYMENT_ENV: "Preview", TEST_VERCEL_ACTOR_ID: "4242", TEST_VERCEL_PROJECT_SLUG: "shop", TEST_VERCEL_PREVIEW_SUFFIX: "acme.vercel.app" };
const PLAN_TEXT = "## 最小真实链路\n\n- callback：做\n- upload：做；下限 1048576 字节；类型 image/png；方式 经应用\n- failure：做\n- external：做；服务 sandbox\n- topology：不适用：没有中转和保护层\n\n## 别的\n";
const deploymentRecord = (extra = {}) => ({ id: 100, sha: WRAP, ref: "manual-test", environment: "Preview", production_environment: false, creator: { id: 4242 }, payload: { projectId: "prj_abc123" }, ...extra });
const statusRecord = (extra = {}) => ({ id: 900, state: "success", creator: { id: 4242 }, environment_url: scheme("shop-abcdefghi-acme.vercel.app"), ...extra });
const pilotPr = (extra = {}) => ({ number: 7, state: "MERGED", isCrossRepository: false, baseRefName: "integration", headRefName: "module/shop", mergeCommit: { oid: MERGE }, ...extra });

function world(change = {}) {
  const w = {
    ihCode: 0, ihReason: "ok", ihTip: SHA, pr: pilotPr(), modules: ["shop", "cart"], ancestor: true, added: ["db/migrations/20261201000000_shop_create.sql"], plan: PLAN_TEXT,
    wrapper: WRAP, wrapperParents: [PREV, SHA], trees: { [WRAP]: "t1", [SHA]: "t1" },
    variables: { ...VARIABLES }, deployments: [deploymentRecord()], statuses: [statusRecord()], env: "REAL_CHAIN_TOKEN=" + MOCK_TOKEN + "\n", adapterFiles: ["scripts/real-chain-adapter.mjs"], topologyFiles: ["e2e/support/topology.json"],
    ...change,
  };
  const calls = { git: [], gh: [] };
  const git = (...args) => {
    const key = args.join(" ");
    calls.git.push(key);
    if (key === "show origin/main:docs/modules.json") return JSON.stringify({ modules: w.modules.map((id) => ({ id })) });
    if (key === "show origin/main:docs/plan.md") {
      if (w.plan === null) throw new Error("no plan");
      return w.plan;
    }
    if (args[0] === "merge-base") {
      if (w.ancestor) return "";
      throw Object.assign(new Error("not ancestor"), { status: 1 });
    }
    if (args[0] === "diff") return w.added.join("\n");
    if (args[0] === "fetch") return "";
    if (key === "rev-parse --verify refs/remotes/origin/manual-test^{commit}") {
      if (w.wrapper === null) throw new Error("no such branch");
      return w.wrapper;
    }
    if (args[0] === "rev-list" && args[1] === "--parents") return [args[4], ...(args[4] === w.wrapper ? w.wrapperParents : [])].join(" ");
    const tree = /^rev-parse ([0-9a-f]{40})\^\{tree\}$/.exec(key);
    if (tree) return w.trees[tree[1]] ?? "tree-" + tree[1];
    if (args[0] === "ls-tree" && key.includes("scripts/real-chain-adapter.mjs")) return w.adapterFiles.join("\n");
    if (args[0] === "ls-tree" && key.includes("e2e/support/topology.json")) return w.topologyFiles.join("\n");
    throw new Error("unexpected git " + key);
  };
  const gh = (args) => {
    const path = args[1];
    calls.gh.push(path);
    const variable = /\/actions\/variables\/(\w+)$/.exec(path)?.[1];
    if (variable) {
      if (w.variables[variable] === undefined) throw new Error("404");
      return JSON.stringify({ name: variable, value: w.variables[variable] });
    }
    if (path.includes("/deployments?")) return JSON.stringify(w.deployments);
    const statusesOf = /\/deployments\/(\d+)\/statuses/.exec(path);
    if (statusesOf) return JSON.stringify(typeof w.statuses === "function" ? w.statuses(Number(statusesOf[1])) : w.statuses);
    throw new Error("unexpected gh " + path);
  };
  const ihMain = (argv, { out }) => {
    out(JSON.stringify({ tip: w.ihTip, reason: w.ihReason, code: w.ihCode }));
    return w.ihCode;
  };
  return { w, git, gh, ihMain, calls, forge: { readPr: () => w.pr } };
}

describe("precheck：机械前提，第一条不成立即返回", () => {
  async function run(change, { flags = {}, env = {} } = {}) {
    const app = await startMockApp({ revision: WRAP, ...flags });
    const root = fixture();
    try {
      const made = world(change);
      if (made.w.env !== null) writeFileSync(join(root, ".env.local"), made.w.env);
      const result = await precheck({ sha: SHA, pilotPr: 7, via: "manual-test", root, git: made.git, forge: made.forge, gh: made.gh, ihMain: made.ihMain, now: 0, env, httpFor: () => createHttp({ origin: app.url }) });
      return { result, requests: app.requests.length, made };
    } finally {
      await app.close();
    }
  }
  const NOTHING = "## 最小真实链路\n- callback：不适用：没有回调功能\n- upload：不适用：没有上传功能\n- failure：不适用：没有失败路径\n- external：不适用：没有外部服务\n- topology：做\n";
  const cases = [
    ["集成头没过", { ihCode: 3, ihReason: "e2e-pending" }, "integration-head:3:e2e-pending"],
    ["集成头通过但不是受测提交", { ihTip: OTHER }, "head-moved"],
    ["试点没合并", { pr: pilotPr({ state: "OPEN", mergeCommit: null }) }, "pilot-not-merged"],
    ["试点的目标不是 integration", { pr: pilotPr({ baseRefName: "main" }) }, "pilot-not-merged"],
    ["试点来自别的仓库", { pr: pilotPr({ isCrossRepository: true }) }, "pilot-not-merged"],
    ["试点分支不是计划里的板块", { pr: pilotPr({ headRefName: "module/ghost" }) }, "pilot-not-module"],
    ["试点是地基", { pr: pilotPr({ headRefName: "module/foundation" }), modules: ["foundation", "shop"] }, "pilot-not-module"],
    ["合并提交不在受测提交里", { ancestor: false }, "pilot-not-in-head"],
    ["试点只有别的板块的迁移", { added: ["db/migrations/20261201000000_cart_create.sql"] }, "pilot-has-no-own-migration"],
    ["试点没有迁移", { added: [] }, "pilot-has-no-own-migration"],
    ["计划没有这一节", { plan: "# 计划\n" }, "plan-section-missing"],
    ["计划读不到", { plan: null }, "plan-section-missing"],
    ["计划这一节写得不对", { plan: PLAN_TEXT.replace("- failure：做\n", "") }, "plan-section-invalid:failure"],
    ["计划四项都不适用", { plan: NOTHING }, "plan-nothing-to-verify"],
    ["缺仓库变量", { variables: { ...VARIABLES, TEST_VERCEL_PROJECT_ID: undefined } }, "preview-config-missing:TEST_VERCEL_PROJECT_ID"],
    ["没有部署记录", { deployments: [] }, "deployment-not-found:manual-test"],
    ["没有联调分支", { wrapper: null }, "via-missing:manual-test"],
    ["联调分支停在受测提交本身（旧做法）", { wrapper: SHA }, "via-is-tested-commit"],
    ["联调分支的头不是它的包装：受测提交不是父提交", { wrapperParents: [PREV] }, "via-not-prepared"],
    ["联调分支的头不是它的包装：内容不一样", { trees: { [WRAP]: "t2", [SHA]: "t1" } }, "via-not-prepared"],
    ["缺测试令牌", { env: "# nothing\n" }, "secret-missing:REAL_CHAIN_TOKEN"],
    ["没有 .env.local", { env: null }, "secret-missing:REAL_CHAIN_TOKEN"],
    ["没有适配器", { adapterFiles: [] }, "adapter-missing"],
    ["计划 topology 做、夹具不在受测提交里", { plan: PLAN_TEXT.replace("- topology：不适用：没有中转和保护层", "- topology：做"), topologyFiles: [] }, "topology-fixture-missing"],
  ];
  for (const [name, change, reason] of cases) {
    test("R-19 " + name + " → " + reason, async () => {
      const { result, requests } = await run(change);
      assert.deepEqual([result.ok, result.reason], [false, reason]);
      assert.equal(requests, 0, "第 7 步之前不发请求");
    });
  }
  test("R-19 全部成立：ok，带试点、计划、部署；只发了一个请求（版本）", async () => {
    const { result, requests } = await run({}, { env: { VERCEL_AUTOMATION_BYPASS_SECRET: "byp" } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.pilot, { pr: 7, id: "shop", mergeSha: MERGE });
    assert.equal(result.deployment.ref, "manual-test");
    assert.equal(result.plan.upload.minBytes, 1048576);
    assert.equal(requests, 1);
  });
  test("R-19 第 4 步：按提交号查部署、从新到旧；旧的 ref 不对、新的对也选得中；最新的一条状态是 success 才算（更早是 failure 不碍事）", async () => {
    const { result, made } = await run({ deployments: [deploymentRecord({ id: 50, ref: "integration" }), deploymentRecord({ id: 100 })], statuses: [statusRecord({ id: 5, state: "failure" }), statusRecord({ id: 6 })] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(made.calls.gh.some((path) => path.includes("deployments?sha=" + WRAP)), "按包装提交的提交号查部署");
  });
  test("R-19 第 4 步：旧的 success、最新的是 failure（不管返回顺序）→ deployment-not-found，没有请求；最新 error、inactive、pending 同样", async () => {
    for (const latest of ["failure", "error", "inactive", "pending", "in_progress", "queued"]) {
      for (const statuses of [
        [statusRecord({ id: 5 }), statusRecord({ id: 6, state: latest })],
        [statusRecord({ id: 6, state: latest }), statusRecord({ id: 5 })],
        [statusRecord({ id: 4 }), statusRecord({ id: 5, state: latest }), statusRecord({ id: 3 })],
      ]) {
        const { result, requests } = await run({ statuses });
        assert.deepEqual([result.ok, result.reason], [false, "deployment-not-found:manual-test"], latest + " " + JSON.stringify(statuses.map((item) => [item.id, item.state])));
        assert.equal(requests, 0);
      }
    }
  });
  test("R-19 第 4 步：新部署最新状态失败、更旧的部署最新状态成功 → 选更旧那个；两个都失败 → 找不到", async () => {
    const deployments = [deploymentRecord({ id: 90 }), deploymentRecord({ id: 100 })];
    const newestFailed = (id) => (id === 100 ? [statusRecord({ id: 5 }), statusRecord({ id: 6, state: "failure" })] : [statusRecord({ id: 2 })]);
    const picked = await run({ deployments, statuses: newestFailed });
    assert.equal(picked.result.ok, true, JSON.stringify(picked.result));
    assert.equal(picked.result.deployment.id, 90);
    const bad = await run({ deployments, statuses: [statusRecord({ id: 5 }), statusRecord({ id: 6, state: "failure" })] });
    assert.equal(bad.result.reason, "deployment-not-found:manual-test");
  });
  const variants = [
    ["别的项目", { payload: { projectId: "prj_other" } }],
    ["生产环境", { production_environment: true }],
    ["提交号不等", { sha: OTHER }],
    ["分支是 integration", { ref: "integration" }],
  ];
  for (const [name, change] of variants) {
    test("R-20 部署记录是" + name + " → deployment-not-found:manual-test，没有请求", async () => {
      const { result, requests } = await run({ deployments: [deploymentRecord(change)] });
      assert.deepEqual([result.ok, result.reason], [false, "deployment-not-found:manual-test"]);
      assert.equal(requests, 0);
    });
  }
  test("R-20 状态不是 success、地址是分支别名、地址不在测试域 → 也找不到部署，没有请求", async () => {
    for (const statuses of [[statusRecord({ state: "pending" })], [statusRecord({ environment_url: scheme("shop-git-main-acme.vercel.app") })], [statusRecord({ environment_url: scheme("evil.example.invalid") })]]) {
      const { result, requests } = await run({ statuses });
      assert.equal(result.reason, "deployment-not-found:manual-test");
      assert.equal(requests, 0);
    }
  });
  test("R-20b Vercel 原生记录（没有项目号、ref 就是提交号）：按包装提交的提交号认得出", async () => {
    const native = deploymentRecord({ ref: WRAP, payload: {} });
    const url = scheme("shop-abcdefghi-acme.vercel.app");
    const { result } = await run({ deployments: [native], statuses: [statusRecord({ target_url: url, log_url: url })] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([result.deployment.ref, result.deployment.commit], [WRAP, WRAP]);
  });
  test("R-20c 原生记录追加了多条状态：success 状态作候选，令牌确认后选中，只发一次请求；状态都不是 success → 找不到，没有请求", async () => {
    const nativeRecord = deploymentRecord({ ref: WRAP, payload: {} });
    const url = scheme("shop-abcdefghi-acme.vercel.app");
    const nativeStatus = (extra) => statusRecord({ target_url: url, log_url: url, ...extra });
    const picked = await run({ deployments: [nativeRecord], statuses: [nativeStatus({ id: 5 }), nativeStatus({ id: 6 })] });
    assert.equal(picked.result.ok, true, JSON.stringify(picked.result));
    assert.deepEqual([picked.result.deployment.ref, picked.result.deployment.commit], [WRAP, WRAP]);
    assert.equal(picked.requests, 1);
    const none = await run({ deployments: [nativeRecord], statuses: [nativeStatus({ id: 6, state: "failure" })] });
    assert.deepEqual([none.result.ok, none.result.reason, none.requests], [false, "deployment-not-found:manual-test", 0]);
  });
  test("R-20c 原生记录的候选版本不对 → preview-revision-mismatch", async () => {
    const url = scheme("shop-abcdefghi-acme.vercel.app");
    const { result } = await run({ deployments: [deploymentRecord({ ref: WRAP, payload: {} })], statuses: [statusRecord({ target_url: url, log_url: url })] }, { flags: { revision: OTHER } });
    assert.equal(result.reason, "preview-revision-mismatch");
  });
  test("R-21 版本：模拟应用的版本是别的提交（包括受测提交本身）→ preview-revision-mismatch；端点返回 HTML 401 → preview-protected", async () => {
    assert.equal((await run({}, { flags: { revision: OTHER } })).result.reason, "preview-revision-mismatch");
    assert.equal((await run({}, { flags: { revision: SHA } })).result.reason, "preview-revision-mismatch");
    assert.equal((await run({}, { flags: { protectedHtml: true } })).result.reason, "preview-protected");
  });
});

// ───────────────────────── 子进程、重定向、主程序 ─────────────────────────

describe("--prepare：联调分支推包装提交（树与受测提交一样，不强推）", () => {
  const dirs = [];
  after(() => dirs.forEach(removeFixtureDir));
  function repoFor(name) {
    const repo = createRepo(name);
    dirs.push(repo.dir);
    const tested = repo.commit({ "src/app.ts": "v1\n" }, "tested", "main");
    repo.git("remote", "add", "origin", repo.dir);
    const git = (...args) => repo.git("-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args).trim();
    return { repo, tested, git };
  }
  test("P-1 联调分支还没有：包装提交只以受测提交为父；推上去以后 wrapsTested 成立", () => {
    const { tested, git } = repoFor("rc-prepare-new");
    const { wrapper, previous } = prepareManualTest({ sha: tested, via: "manual-test", git });
    assert.equal(previous, null);
    assert.equal(git("rev-parse", "refs/heads/manual-test"), wrapper);
    assert.equal(git("rev-parse", wrapper + "^{tree}"), git("rev-parse", tested + "^{tree}"));
    assert.ok(wrapsTested(git, wrapper, tested));
    assert.notEqual(wrapper, tested, "提交号和受测提交（也就是 integration 的头）不同");
  });
  test("P-2 联调分支已有更早的头：新包装提交以它为第一父，按快进推上去；再 --prepare 一次得到新的提交（再部署一次）", () => {
    const { repo, tested, git } = repoFor("rc-prepare-ff");
    const first = prepareManualTest({ sha: tested, via: "manual-test", git }).wrapper;
    const next = repo.commit({ "src/app.ts": "v2\n" }, "newer integration head", "main");
    const second = prepareManualTest({ sha: next, via: "manual-test", git });
    assert.equal(second.previous, first);
    assert.equal(git("rev-list", "--parents", "-n", "1", second.wrapper).split(" ").slice(1).join(" "), first + " " + next);
    const again = prepareManualTest({ sha: next, via: "manual-test", git });
    assert.notEqual(again.wrapper, second.wrapper);
    assert.ok(wrapsTested(git, again.wrapper, next));
    assert.ok(!wrapsTested(git, again.wrapper, tested), "内容不同的旧受测提交不算");
  });
  test("P-3 参数不对、受测提交不在本地：抛错，什么都不推", () => {
    const { git } = repoFor("rc-prepare-bad");
    assert.throws(() => prepareManualTest({ sha: "a".repeat(40), via: "manual-test", git }));
    assert.throws(() => prepareManualTest({ sha: "abc", via: "manual-test", git }), /Invalid --prepare/);
    for (const via of ["main", "integration", "production", "stage-0", "stage-0-fix1"]) {
      assert.throws(() => prepareManualTest({ sha: "a".repeat(40), via, git }), /not a manual testing branch/, via);
    }
    assert.throws(() => git("rev-parse", "--verify", "refs/heads/manual-test"));
  });
});

describe("适配器子进程与主程序", () => {
  test("R-22 子进程隔离：看不到令牌与放行密钥；放行头由父进程加；ctx.secret 只给点名的", async () => {
    const dir = fixture();
    const adapterPath = join(dir, "adapter.mjs");
    writeFileSync(adapterPath, [
      "import * as base from " + JSON.stringify(pathToFileURL(fakeAdapterPath).href) + ";",
      "export const secrets = base.secrets;",
      "export const upload = base.upload, triggerFailure = base.triggerFailure, externalRoundtrip = base.externalRoundtrip, readBack = base.readBack;",
      "export async function sendCallback(ctx, arg) {",
      '  let notListed = "no error";',
      '  try { await ctx.secret("NOT_LISTED"); } catch (error) { notListed = error.message; }',
      '  const probe = { token: process.env.REAL_CHAIN_TOKEN ?? "undefined", bypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET ?? "undefined", names: Object.keys(process.env), notListed };',
      '  await ctx.request("/env-probe", { method: "POST", body: JSON.stringify(probe) });',
      "  return base.sendCallback(ctx, arg);",
      "}",
      "",
    ].join("\n"));
    const app = await startMockApp({ revision: SHA });
    const saved = { token: process.env.REAL_CHAIN_TOKEN, bypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET };
    process.env.REAL_CHAIN_TOKEN = "tok";
    process.env.VERCEL_AUTOMATION_BYPASS_SECRET = "byp";
    try {
      const http = createHttp({ origin: app.url, bypass: "byp" });
      const result = await runIsolated({ adapterPath, cwd: dir, tmp: join(dir, "tmp"), plan: onlyCallback(), http, token: MOCK_TOKEN, timing: FAST, runId: "rciso1", readSecret: (name) => SECRETS[name] });
      assert.equal(result.ok, true, JSON.stringify(result.results));
      const probe = app.requests.find((request) => request.path === "/env-probe");
      assert.ok(probe, "适配器发了探针请求");
      const seen = JSON.parse(probe.body);
      assert.equal(seen.token, "undefined");
      assert.equal(seen.bypass, "undefined");
      assert.ok(!seen.names.includes("REAL_CHAIN_TOKEN") && !seen.names.includes("VERCEL_AUTOMATION_BYPASS_SECRET"), seen.names.join(","));
      assert.match(seen.notListed, /secret not declared/);
      assert.equal(probe.headers["x-vercel-protection-bypass"], "byp");
      assert.ok(app.requests.length > 3 && app.requests.every((request) => request.headers["x-vercel-protection-bypass"] === "byp"));
    } finally {
      for (const [name, value] of [["REAL_CHAIN_TOKEN", saved.token], ["VERCEL_AUTOMATION_BYPASS_SECRET", saved.bypass]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await app.close();
    }
  });
  test("R-22b 子进程里适配器自己带的令牌头、放行头、Cookie 头被丢掉，别的头照发", async () => {
    const dir = fixture();
    const adapterPath = join(dir, "adapter.mjs");
    writeFileSync(adapterPath, [
      "export const secrets = [];",
      "export async function sendCallback(ctx) {",
      '  const response = await ctx.request("/whoami", { headers: { "x-real-chain-token": "forged", "x-vercel-protection-bypass": "forged", cookie: "sid=forged", "x-keep": "yes" } });',
      "  return { status: response.status };",
      "}",
      "",
    ].join("\n"));
    const app = await startMockApp({ revision: SHA });
    try {
      const http = createHttp({ origin: app.url, bypass: "byp" });
      await runIsolated({ adapterPath, cwd: dir, tmp: join(dir, "tmp"), plan: onlyCallback(), http, token: MOCK_TOKEN, timing: FAST, runId: "rciso2", readSecret: () => undefined });
      const seen = app.requests.find((request) => request.path === "/whoami");
      assert.equal(seen.headers["x-vercel-protection-bypass"], "byp");
      assert.equal(seen.headers["x-real-chain-token"], undefined);
      assert.equal(seen.headers.cookie, undefined);
      assert.equal(seen.headers["x-keep"], "yes");
    } finally {
      await app.close();
    }
  });
  // ───── 批 1 审查修复：适配器子进程的权限模型与密钥允许列表 ─────
  // 目录布局同真实运行：root 里有 .env.local；tree 是适配器所在目录（也是子进程的 cwd）；run/tmp 是临时目录。
  function sandboxWorld() {
    const root = fixture();
    const tree = join(root, "tree");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(root, ".env.local"), "REAL_CHAIN_TOKEN=tok-should-stay-private\nCALLBACK_SIGNING_SECRET=" + MOCK_SIGNING_SECRET + "\nOTHER_SANDBOX_KEY=other-value\n");
    return { root, tree, tmp: join(root, "run", "tmp"), adapterPath: join(tree, "adapter.mjs") };
  }
  const readEnv = (world) => new Map(readFileSync(join(world.root, ".env.local"), "utf8").trim().split("\n").map((line) => line.split("=")));
  const baseImport = "import * as base from " + JSON.stringify(pathToFileURL(fakeAdapterPath).href) + ";\n";
  const passThrough = "export const upload = base.upload, triggerFailure = base.triggerFailure, externalRoundtrip = base.externalRoundtrip, readBack = base.readBack;\n";

  test("R-26 适配器子进程读不到 .env.local 与工作区其余部分、写不了临时目录之外、起不了子进程；联网被封（没有 fetch，网络类内置模块拒绝导入）", async () => {
    const world = sandboxWorld();
    const app = await startMockApp({ revision: SHA });
    writeFileSync(world.adapterPath, baseImport + passThrough + [
      "export const secrets = base.secrets;",
      "export async function sendCallback(ctx, arg) {",
      "  const fs = await import('node:fs');",
      "  const probe = {};",
      "  const code = (fn) => { try { fn(); return 'DONE'; } catch (error) { return error.code ?? error.name; } };",
      "  probe.envAbsolute = code(() => fs.readFileSync(" + JSON.stringify(join(world.root, ".env.local")) + "));",
      "  probe.envRelative = code(() => fs.readFileSync(new URL('../.env.local', import.meta.url)));",
      "  probe.envListing = code(() => fs.readdirSync(new URL('../', import.meta.url)));",
      "  probe.repoRead = code(() => fs.readFileSync(" + JSON.stringify(join(world.root, "..", "..", "..", "package.json")) + "));",
      "  probe.writeOutside = code(() => fs.writeFileSync(" + JSON.stringify(join(world.root, "planted.txt")) + ", 'x'));",
      "  probe.writeTmp = code(() => fs.writeFileSync(process.env.TMP + '/ok.txt', 'x'));",
      "  probe.readOwn = code(() => fs.readFileSync(new URL(import.meta.url)));",
      "  probe.fetchType = typeof fetch;",
      "  probe.webSocketType = typeof WebSocket;",
      "  probe.getBuiltinModule = typeof process.getBuiltinModule;",
      "  probe.fetchCall = await Promise.resolve().then(() => fetch(" + JSON.stringify(app.url + "/direct") + ")).then(() => 'SENT', (error) => error.name);",
      "  probe.imports = {};",
      "  for (const name of ['node:net', 'node:http', 'node:https', 'node:http2', 'node:tls', 'node:dns', 'node:dns/promises', 'node:dgram', 'node:child_process', 'node:worker_threads', 'node:module', 'node:vm', 'http', 'net']) {",
      "    probe.imports[name] = await import(name).then(() => 'IMPORTED', (error) => error.code ?? error.name);",
      "  }",
      "  probe.importData = await import('data:text/javascript,import \"node:net\"; export default 1').then(() => 'IMPORTED', (error) => error.code ?? error.name);",
      "  probe.importOk = await import('node:crypto').then(() => 'ok', (error) => error.code);",
      "  await ctx.request('/env-probe', { method: 'POST', body: JSON.stringify(probe) });",
      "  return base.sendCallback(ctx, arg);",
      "}",
      "",
    ].join("\n"));
    try {
      const http = createHttp({ origin: app.url });
      const result = await runIsolated({ adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http, token: MOCK_TOKEN, timing: FAST, runId: "rcsand1", readSecret: (name) => readEnv(world).get(name) });
      assert.equal(result.ok, true, JSON.stringify(result.results));
      const seen = JSON.parse(app.requests.find((request) => request.path === "/env-probe").body);
      assert.equal(seen.envAbsolute, "ERR_ACCESS_DENIED", "直接读 .env.local");
      assert.equal(seen.envRelative, "ERR_ACCESS_DENIED");
      assert.equal(seen.envListing, "ERR_ACCESS_DENIED", "列出 .env.local 所在目录");
      assert.equal(seen.repoRead, "ERR_ACCESS_DENIED", "工作区其余部分");
      assert.equal(seen.writeOutside, "ERR_ACCESS_DENIED");
      assert.equal(seen.writeTmp, "DONE", "临时目录可写");
      assert.equal(seen.readOwn, "DONE", "自己的目录可读");
      assert.deepEqual([seen.fetchType, seen.webSocketType, seen.getBuiltinModule], ["undefined", "undefined", "undefined"]);
      assert.equal(seen.fetchCall, "ReferenceError");
      for (const [name, outcome] of Object.entries(seen.imports)) assert.equal(outcome, "REAL_CHAIN_BLOCKED", name);
      assert.equal(seen.importData, "REAL_CHAIN_BLOCKED");
      assert.equal(seen.importOk, "ok");
      assert.equal(app.requests.filter((request) => request.path === "/direct").length, 0, "没有绕过 ctx 的直接请求");
      assert.equal(existsSync(join(world.root, "planted.txt")), false);
      assert.equal(readFileSync(join(world.tmp, "ok.txt"), "utf8"), "x");
    } finally {
      await app.close();
    }
  });

  test("R-26b 起子进程被拒绝（权限模型不给 child）", async () => {
    const world = sandboxWorld();
    const app = await startMockApp({ revision: SHA });
    writeFileSync(world.adapterPath, baseImport + passThrough + [
      "export const secrets = base.secrets;",
      "export async function sendCallback(ctx, arg) {",
      "  const probe = {};",
      "  probe.spawn = await import('node:child_process').then(() => 'IMPORTED', (error) => error.code);",
      "  probe.exec = (() => { try { process.binding('spawn_sync'); return 'GOT'; } catch (error) { return error.code ?? error.name; } })();",
      "  probe.dlopen = typeof process.dlopen;",
      "  await ctx.request('/env-probe', { method: 'POST', body: JSON.stringify(probe) });",
      "  return base.sendCallback(ctx, arg);",
      "}",
      "",
    ].join("\n"));
    try {
      await runIsolated({ adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http: createHttp({ origin: app.url }), token: MOCK_TOKEN, timing: FAST, runId: "rcsand2", readSecret: (name) => SECRETS[name] });
      const seen = JSON.parse(app.requests.find((request) => request.path === "/env-probe").body);
      assert.equal(seen.spawn, "REAL_CHAIN_BLOCKED");
      assert.ok(["ERR_ACCESS_DENIED", "TypeError"].includes(seen.exec), seen.exec);
      assert.equal(seen.dlopen, "undefined");
    } finally {
      await app.close();
    }
  });

  test("R-26c 单独运行 --child（没有权限模型）：报 fatal，适配器没被加载", async () => {
    const world = sandboxWorld();
    const marker = join(world.root, "loaded.txt");
    writeFileSync(world.adapterPath, "import { writeFileSync } from 'node:fs';\nwriteFileSync(" + JSON.stringify(marker) + ", 'loaded');\nexport const secrets = [];\n");
    const child = fork(script, ["--child", world.adapterPath], { cwd: world.tree, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const message = await new Promise((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => rejectMessage(new Error("no message")), 20000);
      child.once("message", (value) => { clearTimeout(timer); resolveMessage(value); });
    });
    await new Promise((resolveExit) => (child.exitCode !== null ? resolveExit() : child.once("exit", resolveExit)));
    assert.deepEqual(message, { op: "fatal", message: "sandbox-unavailable:permission" });
    assert.equal(existsSync(marker), false);
  });

  test("R-27 密钥只认固定允许列表：适配器声明令牌、.env.local 里别的名字、或一长串名字 → 整个适配器拒绝（adapter-secret-not-allowed），没有业务请求", async () => {
    assert.deepEqual([...ADAPTER_SECRETS], ["CALLBACK_SIGNING_SECRET"]);
    for (const [label, declared, expected] of [
      ["令牌", ["CALLBACK_SIGNING_SECRET", "REAL_CHAIN_TOKEN"], /adapter-secret-not-allowed:REAL_CHAIN_TOKEN/],
      [".env.local 里别的名字", ["OTHER_SANDBOX_KEY"], /adapter-secret-not-allowed:OTHER_SANDBOX_KEY/],
      ["放行密钥", ["VERCEL_AUTOMATION_BYPASS_SECRET"], /adapter-secret-not-allowed:VERCEL_AUTOMATION_BYPASS_SECRET/],
      ["不是字符串", [42], /adapter-secret-not-allowed/],
      ["小写名字", ["callback_signing_secret"], /adapter-secret-not-allowed/],
      ["太多", Array.from({ length: 21 }, () => "CALLBACK_SIGNING_SECRET"), /adapter-secret-not-allowed:too-many/],
    ]) {
      const world = sandboxWorld();
      const app = await startMockApp({ revision: SHA });
      writeFileSync(world.adapterPath, baseImport + passThrough + "export const secrets = " + JSON.stringify(declared) + ";\nexport const sendCallback = base.sendCallback;\n");
      const secretReads = [];
      try {
        await assert.rejects(
          () => runIsolated({ adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http: createHttp({ origin: app.url }), token: MOCK_TOKEN, timing: FAST, runId: "rcsec1", readSecret: (name) => { secretReads.push(name); return readEnv(world).get(name); } }),
          (error) => expected.test(error.message) && error.precheck === true,
          label,
        );
        assert.equal(app.requests.length, 0, label + "：没有请求");
        assert.deepEqual(secretReads, [], label + "：没有读过密钥");
      } finally {
        await app.close();
      }
    }
  });

  // 适配器在加载阶段（ready 之前）就直接往 IPC 通道发业务请求与取密钥消息（不经 ctx）；父进程在密钥声明校验通过前一律不处理。
  const earlyProbe = [
    "process.send({ op: 'request', id: 9001, session: 'main', path: '/early-write', init: { method: 'POST', body: 'early' } });",
    "process.send({ op: 'secret', id: 9002, name: 'CALLBACK_SIGNING_SECRET' });",
    "",
  ].join("\n");

  test("R-27d 启动阶段（ready 之前）适配器先发业务请求和取密钥消息、再声明不允许的密钥 → 拒绝（precheck、退出 2 的那条路径），模拟服务收到的业务请求数为零、没读过密钥", async () => {
    const world = sandboxWorld();
    const app = await startMockApp({ revision: SHA });
    writeFileSync(world.adapterPath, baseImport + passThrough + earlyProbe + "export const secrets = ['CALLBACK_SIGNING_SECRET', 'REAL_CHAIN_TOKEN'];\nexport const sendCallback = base.sendCallback;\n");
    const secretReads = [];
    try {
      await assert.rejects(
        () => runIsolated({ adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http: createHttp({ origin: app.url }), token: MOCK_TOKEN, timing: FAST, runId: "rcsec5", readSecret: (name) => { secretReads.push(name); return readEnv(world).get(name); } }),
        (error) => /adapter-secret-not-allowed:REAL_CHAIN_TOKEN/.test(error.message) && error.precheck === true,
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000)); // 给"已发出但还在路上"的请求留出到达时间，再数请求
      assert.equal(app.requests.length, 0, "ready 之前发的业务请求没有到达模拟服务");
      assert.deepEqual(secretReads, [], "ready 之前的取密钥消息没有读过密钥");
    } finally {
      await app.close();
    }
  });

  test("R-27e 防修过头：合法适配器加载阶段发的请求同样被丢弃，校验通过之后的正常请求与取密钥照常处理，整条链路通过", async () => {
    const world = sandboxWorld();
    const app = await startMockApp({ revision: SHA });
    writeFileSync(world.adapterPath, baseImport + passThrough + earlyProbe + "export const secrets = base.secrets;\nexport const sendCallback = base.sendCallback;\n");
    const secretReads = [];
    try {
      const result = await runIsolated({ adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http: createHttp({ origin: app.url }), token: MOCK_TOKEN, timing: FAST, runId: "rcsec6", readSecret: (name) => { secretReads.push(name); return readEnv(world).get(name); } });
      assert.equal(result.ok, true, JSON.stringify(result.results));
      assert.equal(app.requests.filter((request) => request.path === "/early-write").length, 0, "加载阶段的请求被丢弃");
      assert.ok(app.requests.length > 0, "校验通过后的正常请求照常到达");
      assert.ok(secretReads.length > 0 && secretReads.every((name) => name === "CALLBACK_SIGNING_SECRET"), "校验通过后的取密钥照常处理：" + secretReads.join(","));
    } finally {
      await app.close();
    }
  });

  test("R-27b 点名放行：allowSecrets 里的名字可以声明并读到；令牌、VERCEL_ 开头、小写等名字点了名也不行；没点名的仍拒绝", async () => {
    const world = sandboxWorld();
    const app = await startMockApp({ revision: SHA });
    writeFileSync(world.adapterPath, baseImport + passThrough + [
      "export const secrets = ['CALLBACK_SIGNING_SECRET', 'OTHER_SANDBOX_KEY'];",
      "export async function sendCallback(ctx, arg) {",
      "  const other = await ctx.secret('OTHER_SANDBOX_KEY');",
      "  let token = 'no error';",
      "  try { await ctx.secret('REAL_CHAIN_TOKEN'); } catch (error) { token = error.message; }",
      "  await ctx.request('/env-probe', { method: 'POST', body: JSON.stringify({ other, token }) });",
      "  return base.sendCallback(ctx, arg);",
      "}",
      "",
    ].join("\n"));
    const common = { adapterPath: world.adapterPath, cwd: world.tree, tmp: world.tmp, plan: onlyCallback(), http: createHttp({ origin: app.url }), token: MOCK_TOKEN, timing: FAST, readSecret: (name) => readEnv(world).get(name) };
    try {
      await assert.rejects(() => runIsolated({ ...common, runId: "rcsec2" }), /adapter-secret-not-allowed:OTHER_SANDBOX_KEY/);
      const result = await runIsolated({ ...common, runId: "rcsec3", allowSecrets: ["OTHER_SANDBOX_KEY"] });
      assert.equal(result.ok, true, JSON.stringify(result.results));
      const seen = JSON.parse(app.requests.find((request) => request.path === "/env-probe").body);
      assert.equal(seen.other, "other-value");
      assert.match(seen.token, /secret not declared/);
      for (const bad of ["REAL_CHAIN_TOKEN", "VERCEL_AUTOMATION_BYPASS_SECRET", "GITHUB_TOKEN", "lower_case", "PATH"]) {
        await assert.rejects(() => runIsolated({ ...common, runId: "rcsec4", allowSecrets: [bad] }), /allow-secret-invalid/, bad);
      }
    } finally {
      await app.close();
    }
  });

  test("R-27c 命令行：--allow-secret 可重复；令牌、放行密钥、小写、重复的名字都是用法错误（退出 2，没有请求）", () => {
    const dir = fixture();
    const good = ["--sha", SHA, "--pilot-pr", "7"];
    for (const extra of [["--allow-secret", "REAL_CHAIN_TOKEN"], ["--allow-secret", "VERCEL_AUTOMATION_BYPASS_SECRET"], ["--allow-secret", "lower"], ["--allow-secret", "A_KEY", "--allow-secret", "A_KEY"], ["--allow-secret"]]) {
      const got = spawnSync(process.execPath, [script, ...good, ...extra], { cwd: dir, encoding: "utf8", timeout: 30000 });
      assert.equal(got.status, 2, extra.join(" ") + "\n" + got.stderr);
      assert.match(got.stderr, /Usage: real-chain\.mjs/);
    }
    // 合法写法过了参数检查，在后面的核对（不是仓库根）才停下
    const ok = spawnSync(process.execPath, [script, ...good, "--allow-secret", "A_KEY", "--allow-secret", "B_KEY"], { cwd: dir, encoding: "utf8", timeout: 30000 });
    assert.equal(ok.status, 2);
    assert.match(ok.stderr, /PRECHECK not-repo-root/);
  });

  test("R-23 不跟随重定向：适配器请求 /redirect 拿到 302；路径必须以单个 / 开头", async () => {
    const app = await startMockApp({ revision: SHA });
    try {
      const ctx = makeCtxFactory({ http: createHttp({ origin: app.url }), declared: [], readSecret: () => undefined })("rcredirect");
      assert.equal((await ctx.request("/redirect")).status, 302);
      assert.equal(app.requests.filter((request) => request.path.startsWith("/read")).length, 0);
      await assert.rejects(() => ctx.request("//host.example.invalid/x"), /single \//);
      await assert.rejects(() => ctx.request("relative"), /single \//);
      await assert.rejects(() => ctx.secret("ANY"), /secret not declared/);
    } finally {
      await app.close();
    }
  });
  test("R-24 主程序参数不对：退出码 2，没有请求", async () => {
    const app = await startMockApp({ revision: SHA });
    try {
      const dir = fixture();
      const good = ["--sha", SHA, "--pilot-pr", "7"];
      const argSets = [["--sha", "abc", "--pilot-pr", "7"], ["--sha", SHA, "--pilot-pr", "0"], [...good, "--via", "../x"], [...good, "--base", app.url], good.slice(0, 2), [...good, "--via"], [...good, "--sha", SHA], []];
      for (const args of argSets) {
        const got = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: "utf8", timeout: 30000 });
        assert.equal(got.status, 2, args.join(" ") + "\n" + got.stderr);
      }
      assert.equal(app.requests.length, 0);
    } finally {
      await app.close();
    }
  });
  test("R-25 输出目录：local 是指向外部目录的符号链接 → 退出 2，PRECHECK out-dir，外部目录没有新文件", (t) => {
    const dir = fixture();
    const repo = join(dir, "repo");
    const outside = join(dir, "outside");
    mkdirSync(join(repo, ".ai", "bin"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(repo, ".ai", "bin", "real-chain.mjs"), "");
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
    try {
      symlinkSync(outside, join(repo, "local"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip("建不了符号链接：" + error.code);
      return;
    }
    const got = spawnSync(process.execPath, [script, "--sha", SHA, "--pilot-pr", "7"], { cwd: repo, encoding: "utf8", timeout: 30000 });
    assert.equal(got.status, 2, got.stderr);
    assert.match(got.stderr, /PRECHECK out-dir/);
    assert.deepEqual(readdirSync(outside), []);
  });
  test("R-25b 不在仓库根（在子目录）运行 → PRECHECK not-repo-root", () => {
    const dir = fixture();
    const sub = join(dir, "repo", "sub");
    mkdirSync(sub, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: join(dir, "repo") }).status, 0);
    const got = spawnSync(process.execPath, [script, "--sha", SHA, "--pilot-pr", "7"], { cwd: sub, encoding: "utf8", timeout: 30000 });
    assert.equal(got.status, 2, got.stderr);
    assert.match(got.stderr, /PRECHECK not-repo-root/);
  });
});

// 部署拓扑（M4A 2.11）：模拟应用与模拟中转各占一个端口；direct 例发往应用（带放行头），relay 例发往中转（不带放行头，不加 relayAdds）。
const RELAY_ORIGIN = scheme("relay.example.invalid");
const PRODUCTION = scheme("prod.example.invalid");
const BYPASS = "bypass-test-value";
const relayFixture = (overrides = {}) => ({
  version: 1,
  relayOrigin: RELAY_ORIGIN,
  cases: [
    { name: "relay-branch-host", entry: "relay", relayAdds: { "x-forwarded-host": "branch-abc.vercel.app" }, headers: {}, expect: { status: 200, echo: { trusted: true, host: "branch-abc.vercel.app" } } },
    { name: "direct-forged-host", entry: "direct", headers: { "x-forwarded-host": "evil.example.invalid" }, expect: { status: 200, echo: { trusted: false } } },
  ],
  ...overrides,
});
async function topologyRun({ fixture, flags = {}, relayAdds = { "x-forwarded-host": "branch-abc.vercel.app" }, productionOrigin, bypassOnRelay = false } = {}) {
  const app = await startMockApp({ revision: SHA, ...flags });
  const relay = await startRelay({ target: app.url, add: relayAdds });
  const http = createHttp({ origin: app.url, bypass: BYPASS });
  const adapter = makeAdapter({});
  const result = await runChain({
    adapter, plan: FULL_PLAN, http, token: MOCK_TOKEN, timing: FAST, runId: "rctopo" + counter++, log: () => {},
    redact: makeRedactor({ secrets: [MOCK_TOKEN], previewHost: new URL(app.url).host }),
    ctxFactory: makeCtxFactory({ http, declared: adapter.secrets ?? [], readSecret: (name) => SECRETS[name] }),
    // 与 main 里的 httpFor 同一写法：{ bypass: false } 时不带放行头；这里不管 origin，一律指向模拟中转
    topology: { fixture, productionOrigin, httpFor: (_origin, { bypass: use = true } = {}) => createHttp({ origin: relay.url, bypass: use || bypassOnRelay ? BYPASS : undefined }) },
  });
  return { result, app, relay };
}
async function topologyClosing(running, body) {
  const got = await running;
  try {
    await body(got);
  } finally {
    await got.relay.close();
    await got.app.close();
  }
}

describe("部署拓扑：topology 一项（T-1 到 T-4）", () => {
  test("T-1 中转加了放行形态的 Host、伪造例被拒：pass，ids 是各例名；中转收到的请求没有放行头，直连例带了放行头", () => topologyClosing(topologyRun({ fixture: relayFixture() }), ({ result, app, relay }) => {
    assert.deepEqual(codes(result, "topology"), ["pass", null]);
    assert.deepEqual(find(result, "topology").ids, ["relay-branch-host", "direct-forged-host"]);
    const relayEcho = relay.requests.filter((request) => request.path.includes("op=echo"));
    assert.equal(relayEcho.length, 1);
    assert.equal(relayEcho[0].headers["x-vercel-protection-bypass"], undefined);
    assert.equal(relayEcho[0].headers["x-real-chain-token"], MOCK_TOKEN);
    const direct = app.requests.filter((request) => request.path.includes("op=echo") && request.headers["x-forwarded-host"] === "evil.example.invalid");
    assert.equal(direct.length, 1);
    assert.equal(direct[0].headers["x-vercel-protection-bypass"], BYPASS);
  }));
  test("T-2 中转不加那个头：fail，case:relay-branch-host:host", () => topologyClosing(topologyRun({ fixture: relayFixture(), relayAdds: {} }), ({ result }) => {
    assert.deepEqual(codes(result, "topology"), ["fail", "case:relay-branch-host:host"]);
  }));
  test("T-3 应用把伪造的 x-forwarded-host 当可信（echo 的 trusted 为 true）：fail，case:direct-forged-host:trusted", () => topologyClosing(
    topologyRun({ fixture: relayFixture(), flags: { echo: { trusted: true, host: "branch-abc.vercel.app" } } }), ({ result }) => {
      assert.deepEqual(codes(result, "topology"), ["fail", "case:direct-forged-host:trusted"]);
    }));
  test("T-4 夹具只有合法例；relayOrigin 是 http://；relayOrigin 等于 PRODUCTION_ORIGIN：三例都 fail，fixture-invalid，一个请求也不发", async () => {
    const onlyLegal = relayFixture({ cases: [relayFixture().cases[0]] });
    const plainHttp = relayFixture({ relayOrigin: "http://relay.example.invalid" });
    const production = relayFixture({ relayOrigin: PRODUCTION });
    for (const [fixture, productionOrigin] of [[onlyLegal, undefined], [plainHttp, undefined], [production, PRODUCTION]]) {
      await topologyClosing(topologyRun({ fixture, productionOrigin }), ({ result, app, relay }) => {
        assert.deepEqual(codes(result, "topology"), ["fail", "fixture-invalid"]);
        assert.equal(app.requests.filter((request) => request.path.includes("op=echo")).length, 0);
        assert.equal(relay.requests.length, 0);
      });
    }
  });
  test("T-5 状态码不符：case:<name>:status:<s>；格式不对（缺 version、cases 为空、entry 取值不对、没有夹具）都是 fixture-invalid", async () => {
    const wrongStatus = relayFixture({ cases: [relayFixture().cases[0], { name: "direct-refused", entry: "direct", headers: {}, expect: { status: 403 } }] });
    await topologyClosing(topologyRun({ fixture: wrongStatus }), ({ result }) => {
      assert.deepEqual(codes(result, "topology"), ["fail", "case:direct-refused:status:200"]);
    });
    const { version, ...noVersion } = relayFixture();
    const badEntry = relayFixture({ cases: relayFixture().cases.map((item) => ({ ...item, entry: "sideways" })) });
    for (const fixture of [noVersion, relayFixture({ cases: [] }), badEntry, null]) {
      await topologyClosing(topologyRun({ fixture }), ({ result }) => {
        assert.deepEqual(codes(result, "topology"), ["fail", "fixture-invalid"]);
      });
    }
  });
});
