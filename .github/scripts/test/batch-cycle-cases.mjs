// 云端提交循环（2.5）：等待原因、不再按时跳过、集成红灯的基础设施分类、外部 PR 与合并凭据。C-1 到 C-9 及补充。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deliverModules, infraWindowMs, nudgeEveryMs, nudgeIntegration, prepareResume } from "../../../.ai/bin/batch-cycle.mjs";
import { classifyRunPr, dependencyGate, parseParkCause } from "../../../.ai/bin/batch-evidence.mjs";
import { quiescence } from "../../../.ai/bin/batch-finish.mjs";
import { infraSummary } from "../../../.ai/bin/batch-io.mjs";
import { carryOver, newLedger, resumeLimit, startAttempt } from "../../../.ai/bin/batch-state.mjs";
import { verifyResumable } from "../../../.ai/bin/batch-io.mjs";
import { emptyBoard, openBoardIo } from "../../../.ai/bin/claim.mjs";
import { makeFakeBoard, noSleep } from "./helpers/m6a-board.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { fakeCezar, fakeForge, services, T0, at, entryOf, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const runFor = (entry, status = "running", id = "r-" + entry.ref) => ({ id, workflow: "module-delivery", task: entry.key + "\nTask branch: " + entry.expectedBranch, status });
const proofOf = (tip, outcome, merged = [sha("c")]) => ({ tip, fullE2e: outcome ? { sha: tip, outcome, workflowRun: 99 } : null, contains: merged });

function mergedShop(ledger, deliveryBase = "integration") {
  const shop = entryOf(ledger, "shop");
  shop.status = "merged";
  shop.mergeSha = sha("c");
  shop.prNumber = 7;
  if (deliveryBase === "main") shop.mergeEvidence = { source: "merge", prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 };
  return shop;
}

async function cycle(ledger, minutes, extra = {}) {
  const svc = services({ now: at(minutes), ...extra });
  await deliverModules(ledger, svc);
  return svc;
}

describe("等待不再变成跳过", () => {
  test("C-1 上游 parked：下游仍 pending，waitReason 为 upstream:<上游>", async () => {
    const ledger = makeLedger();
    entryOf(ledger, "shop").status = "parked";
    await cycle(ledger, 1);
    assert.equal(entryOf(ledger, "cart").status, "pending");
    assert.equal(entryOf(ledger, "cart").waitReason, "upstream:shop");
  });

  test("C-1b 上游 blocked：下游 skipped，skipCause 是 upstream，原因文字不变", async () => {
    const ledger = makeLedger();
    entryOf(ledger, "shop").status = "blocked";
    await cycle(ledger, 1);
    const cart = entryOf(ledger, "cart");
    assert.equal(cart.status, "skipped");
    assert.deepEqual(cart.skipCause, { kind: "upstream", of: "shop" });
    assert.equal(cart.reason, "Upstream module did not complete: shop");
  });

  test("C-2 集成证据一直缺：2 小时里从不跳过，满 60 分钟记 integrationNotice", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const forge = fakeForge({ integrationProof: () => proofOf(sha("9"), null) });
    for (const minutes of [0, 30, 59]) {
      await cycle(ledger, minutes, { forge });
      assert.equal(entryOf(ledger, "cart").integrationNotice, undefined, "第 " + minutes + " 分钟");
      assert.equal(entryOf(ledger, "cart").waitReason, "integration-evidence");
    }
    for (const minutes of [61, 90, 120]) {
      await cycle(ledger, minutes, { forge });
      assert.equal(entryOf(ledger, "cart").status, "pending");
    }
    assert.equal(entryOf(ledger, "cart").integrationNotice, at(0));
  });

  test("C-3 基础设施红的时段不计：第 70 分钟还没有提醒，第 95 分钟才有", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const forge = fakeForge({ integrationProof: () => proofOf(sha("9"), null) });
    const events = [{ v: 1, event: "classified", at: at(20), pr: 5, sha: sha("5"), class: "infra-quota" }];
    const infra = (extra) => ({ infraSummary: (now) => infraSummary(events.filter((event) => Date.parse(event.at) <= Date.parse(now)), now, infraWindowMs), ...extra });
    for (let minutes = 0; minutes <= 70; minutes += 5) {
      await cycle(ledger, minutes, { forge, extra: infra() });
    }
    assert.equal(entryOf(ledger, "cart").integrationNotice, undefined);
    for (let minutes = 75; minutes <= 95; minutes += 5) {
      await cycle(ledger, minutes, { forge, extra: infra() });
    }
    assert.ok(entryOf(ledger, "cart").integrationNotice);
  });

  test("C-4 过了 dispatchUntil：不提交，running 照常对账，可派的条目 dispatch-stopped", async () => {
    const ledger = makeLedger({ deps: { shop: [], blog: [] } });
    const shop = entryOf(ledger, "shop");
    shop.status = "running";
    shop.runId = "r-shop";
    shop.submittedAt = T0;
    const cezar = fakeCezar({ runs: [runFor(shop, "running", "r-shop")] });
    const svc = await cycle(ledger, 721, { cezar });
    assert.equal(cezar.submitted.length, 0);
    assert.equal(shop.status, "running");
    assert.equal(entryOf(ledger, "blog").waitReason, "dispatch-stopped");
    assert.equal(svc.saves.length > 0, true);
  });

  test("C-5 第 2 次尝试：运行列表里有第 1 次尝试 key 的旧运行，正常提交，不转 reconcile", async () => {
    const ledger = makeLedger({ deps: { shop: [] } });
    const first = { ...entryOf(ledger, "shop") };
    ledger.modules[0] = startAttempt({ ...first, status: "parked", parkedAt: T0 }, { project: "p", batch: "b", now: T0 });
    const cezar = fakeCezar({ runs: [runFor(first, "failed", "old")] });
    await cycle(ledger, 5, { cezar });
    assert.equal(cezar.submitted.length, 1);
    assert.ok(cezar.submitted[0].task.split("\n", 1)[0].endsWith(" attempt 2"));
    assert.equal(entryOf(ledger, "shop").status, "running");
  });

  test("C-9 集成红、返修已 blocked，有效等待满 3 小时：integration-stuck", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const tip = sha("9");
    ledger.repairs.push({ kind: "repair", ref: "shop@" + tip.slice(0, 12), id: "shop", writablePaths: ["src/shop"], failedSha: tip, workflowRun: 99, key: "k", expectedBranch: "fix/shop-1", attempt: 1, history: [], status: "blocked" });
    ledger.integrationClasses = { [tip]: "content" };
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red") });
    await cycle(ledger, 0, { forge });
    assert.equal(entryOf(ledger, "cart").waitReason, "integration-red");
    await cycle(ledger, 179, { forge });
    assert.equal(entryOf(ledger, "cart").waitReason, "integration-red");
    await cycle(ledger, 181, { forge });
    assert.equal(entryOf(ledger, "cart").waitReason, "integration-stuck");
    assert.equal(entryOf(ledger, "cart").status, "pending");
  });

  test("C-9b 返修还在跑时不算卡住", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const tip = sha("9");
    ledger.repairs.push({ kind: "repair", ref: "shop@" + tip.slice(0, 12), id: "shop", writablePaths: ["src/shop"], failedSha: tip, workflowRun: 99, key: "k", expectedBranch: "fix/shop-1", attempt: 1, history: [], status: "running", runId: "r", prNumber: null, submittedAt: T0 });
    ledger.integrationClasses = { [tip]: "content" };
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red") });
    const cezar = fakeCezar({ runs: [{ id: "r", workflow: "module-delivery", task: "k\nTask branch: fix/shop-1", status: "running" }] });
    await cycle(ledger, 0, { forge, cezar });
    await cycle(ledger, 240, { forge, cezar });
    assert.equal(entryOf(ledger, "cart").waitReason, "integration-red");
  });
});

describe("集成红灯", () => {
  test("C-7 基础设施类：不建返修，写集成头事件，下游 integration-red", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const tip = sha("9");
    const events = [];
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red") });
    await cycle(ledger, 1, { forge, extra: {
      classifyIntegrationRed: async () => ({ class: "infra-net", reason: "net-runner" }),
      recordInfraEvent: (event) => events.push(event),
    } });
    assert.equal(ledger.repairs.length, 0);
    assert.equal(entryOf(ledger, "cart").waitReason, "integration-red");
    assert.equal(events.length, 1);
    assert.equal(events[0].scope, "integration");
    assert.equal(events[0].event, "classified");
    assert.equal(events[0].sha, tip);
    assert.equal(events[0].pr, null);
    assert.equal(ledger.integrationClasses[tip], "infra-net");
    // 同一个集成头不重复分类
    await cycle(ledger, 2, { forge, extra: { classifyIntegrationRed: async () => { throw new Error("不该再调用"); }, recordInfraEvent: (event) => events.push(event) } });
    assert.equal(events.length, 1);
  });

  test("C-7b 内容类：建返修（fix 分支、repair 条目），同一失败提交只建一次", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const tip = sha("c");
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red") });
    const cezar = fakeCezar();
    await cycle(ledger, 1, { forge, cezar });
    await cycle(ledger, 2, { forge, cezar });
    assert.equal(ledger.repairs.length, 1);
    const repair = ledger.repairs[0];
    assert.equal(repair.kind, "repair");
    assert.equal(repair.ref, "shop@" + tip.slice(0, 12));
    assert.equal(repair.expectedBranch, "fix/shop-1");
    assert.equal(repair.attempt, 1);
  });

  test("C-7c 失败提交不在批次内：建 event 条目（parked），不建可运行的返修", async () => {
    const ledger = makeLedger();
    mergedShop(ledger);
    const forge = fakeForge({ integrationProof: () => proofOf(sha("8"), "red") });
    await cycle(ledger, 1, { forge });
    assert.equal(ledger.repairs.length, 1);
    assert.equal(ledger.repairs[0].kind, "event");
    assert.equal(ledger.repairs[0].status, "parked");
    assert.equal(ledger.repairs[0].parkedAt, at(1));
  });

  test("C-8 同一个 PR 先 classified infra-quota、后 recovered：prs 为 0；仍红时计数", () => {
    const base = { v: 1, pr: 5, sha: sha("5") };
    const red = { ...base, event: "classified", at: at(1), class: "infra-quota" };
    assert.equal(infraSummary([red], at(5), infraWindowMs).prs, 1);
    assert.equal(infraSummary([red], at(5), infraWindowMs).latestAt, at(1));
    const summary = infraSummary([red, { ...base, event: "recovered", at: at(3) }], at(5), infraWindowMs);
    assert.deepEqual(summary, { latestAt: null, prs: 0 });
    const later = infraSummary([red, { ...base, event: "recovered", at: at(3) }, { ...base, event: "classified", at: at(4), class: "content" }], at(5), infraWindowMs);
    assert.equal(later.prs, 0);
    assert.equal(infraSummary([red], at(60), infraWindowMs).prs, 0);
    assert.equal(infraSummary([{ event: "hold", at: at(1), pr: 5, class: "infra-quota" }], at(2), infraWindowMs).latestAt, null);
  });
});

describe("外部 PR 与合并凭据", () => {
  const prOf = (state, overrides = {}) => ({
    number: 8, state, baseRefName: "integration", headRefName: "module/shop", isCrossRepository: false, isDraft: false,
    headRefOid: sha("e"), mergeCommit: state === "MERGED" ? { oid: sha("c") } : null, url: "https://github.com/o/r/pull/8", ...overrides,
  });
  const externalLedger = (deliveryBase = "integration") => {
    const ledger = makeLedger({ deliveryBase });
    Object.assign(entryOf(ledger, "shop"), { status: "external", prNumber: 8, externalSince: T0, adopted: true });
    return ledger;
  };

  test("C-6 external：已合并且在交付分支上 → merged；不在 → reconcile；isOnDelivery 收到交付分支名", async () => {
    for (const [onDelivery, status] of [[true, "merged"], [false, "reconcile"]]) {
      const ledger = externalLedger();
      const forge = fakeForge({ readPr: () => prOf("MERGED"), isOnDelivery: (commit, base) => { forge.calls.push(["isOnDelivery", commit, base]); return onDelivery; } });
      await cycle(ledger, 3, { forge });
      assert.equal(entryOf(ledger, "shop").status, status);
      assert.deepEqual(forge.calls.find((call) => call[0] === "isOnDelivery").slice(2), ["integration"]);
      if (status === "merged") assert.equal(entryOf(ledger, "shop").mergeSha, sha("c"));
    }
    const minimal = externalLedger("main");
    const forge = fakeForge({ readPr: () => prOf("MERGED", { baseRefName: "main" }) });
    await cycle(minimal, 3, { forge });
    assert.deepEqual(forge.calls.find((call) => call[0] === "isOnDelivery").slice(2), ["main"]);
    assert.equal(entryOf(minimal, "shop").status, "merged");
    assert.equal(entryOf(minimal, "shop").mergeEvidence.source, "merge");
  });

  test("C-6b external：PR 关闭 → parked；还开着 → 仍 external；读不到 → 仍 external", async () => {
    const closed = externalLedger();
    await cycle(closed, 3, { forge: fakeForge({ readPr: () => prOf("CLOSED") }) });
    assert.equal(entryOf(closed, "shop").status, "parked");
    assert.equal(entryOf(closed, "shop").parkedAt, at(3));
    const open = externalLedger();
    await cycle(open, 3, { forge: fakeForge({ readPr: () => prOf("OPEN") }) });
    assert.equal(entryOf(open, "shop").status, "external");
    const unreadable = externalLedger();
    await cycle(unreadable, 3, { forge: fakeForge({ readPr: () => { throw new Error("5xx"); } }) });
    assert.equal(entryOf(unreadable, "shop").status, "external");
  });

  test("C-6c external：PR 目标不是交付分支、头分支不属于本板块、来自别的仓库：都转 reconcile，不当作合并", async () => {
    for (const patch of [{ baseRefName: "main" }, { headRefName: "module/other" }, { isCrossRepository: true }]) {
      const ledger = externalLedger();
      await cycle(ledger, 3, { forge: fakeForge({ readPr: () => prOf("MERGED", patch) }) });
      assert.equal(entryOf(ledger, "shop").status, "reconcile", JSON.stringify(patch));
      assert.equal(entryOf(ledger, "shop").reconcileSince, at(3));
    }
    const fixBranch = externalLedger();
    await cycle(fixBranch, 3, { forge: fakeForge({ readPr: () => prOf("MERGED", { headRefName: "fix/shop-2" }) }) });
    assert.equal(entryOf(fixBranch, "shop").status, "merged", "fix/<板块>-<序号> 也认");
  });

  test("极简档：凭据缺 → 待核对（reconcile），下游不放行；检查晚到，下一轮重读后自动 merged，下游放行", async () => {
    const ledger = externalLedger("main");
    entryOf(ledger, "shop").reconcileSince = undefined;
    const missing = fakeForge({
      readPr: () => prOf("MERGED", { baseRefName: "main" }),
      mergeEvidence: async () => ({ ok: false, why: "checks-missing", missing: ["guard"] }),
    });
    const cezar = fakeCezar();
    await cycle(ledger, 3, { forge: missing, cezar });
    const shop = entryOf(ledger, "shop");
    assert.equal(shop.status, "reconcile");
    assert.ok(shop.reconcileReason.startsWith("merge-evidence: checks-missing"));
    assert.equal(entryOf(ledger, "cart").status, "pending");
    assert.equal(entryOf(ledger, "cart").waitReason, "serial:shop", "极简档：上游待核对（没有凭据）占着名额，和搁置同一种写法（2.6）");
    assert.equal(cezar.submitted.length, 1, "只有无依赖的 blog 被提交");
    const arrived = fakeForge({ mergeEvidence: async (number, merge) => ({ ok: true, evidence: { prNumber: number, headSha: sha("e"), targetSha: sha("d"), mergeSha: merge, checks: ["verify", "guard"], at: T0 } }) });
    await cycle(ledger, 9, { forge: arrived, cezar });
    assert.equal(entryOf(ledger, "shop").status, "merged");
    assert.equal(entryOf(ledger, "shop").mergeEvidence.source, "merge");
    assert.equal(entryOf(ledger, "shop").reconcileReason, undefined);
    await cycle(ledger, 10, { forge: arrived, cezar });
    assert.equal(entryOf(ledger, "cart").status, "running", "凭据齐了才放行，不等集成全量 e2e");
  });

  test("凭据读不了（unreadable）：条目不动，下一轮再读", async () => {
    const ledger = externalLedger("main");
    const forge = fakeForge({ readPr: () => prOf("MERGED", { baseRefName: "main" }), mergeEvidence: async () => ({ ok: false, why: "unreadable" }) });
    await cycle(ledger, 3, { forge });
    assert.equal(entryOf(ledger, "shop").status, "external");
  });

  test("运行结束后 PR 已合并：经 settleMerged 写 merged，合并提交不在交付分支则转 reconcile", async () => {
    for (const [onDelivery, status] of [[true, "merged"], [false, "reconcile"]]) {
      const ledger = makeLedger({ deps: { shop: [] } });
      const shop = entryOf(ledger, "shop");
      Object.assign(shop, { status: "running", runId: "r1", submittedAt: T0, prNumber: 8 });
      const run = { ...runFor(shop, "done", "r1"), prRef: { number: 8 } };
      const forge = fakeForge({ readPr: () => prOf("MERGED"), isOnDelivery: () => onDelivery });
      await cycle(ledger, 4, { forge, cezar: fakeCezar({ runs: [run] }) });
      assert.equal(entryOf(ledger, "shop").status, status);
    }
  });

  test("运行失败走人工分支：parked 并记 parkedAt；普通失败是 blocked", async () => {
    const ledger = makeLedger({ deps: { shop: [], blog: [] } });
    for (const id of ["shop", "blog"]) Object.assign(entryOf(ledger, id), { status: "running", runId: "r-" + id, submittedAt: T0 });
    const runs = [
      { ...runFor(entryOf(ledger, "shop"), "failed", "r-shop"), steps: [{ id: "prepare_human", status: "done" }] },
      runFor(entryOf(ledger, "blog"), "failed", "r-blog"),
    ];
    await cycle(ledger, 6, { cezar: fakeCezar({ runs }) });
    assert.equal(entryOf(ledger, "shop").status, "parked");
    assert.equal(entryOf(ledger, "shop").parkedAt, at(6));
    assert.equal(entryOf(ledger, "blog").status, "blocked");
  });
});

// ───────── 阶段 4（M6A 2.6）：认领、名额按所有写入者计、基础设施背压、极简档串行 ─────────

const boardRow = (module, holder = "session:a", extra = {}) => ({
  id: "c-" + module, ref: holder + ":" + module, kind: "module", module, branch: "module/" + module, holder, base: null, paths: [],
  startedAt: T0, heartbeatAt: T0, expiresAt: at(360), pr: null, ...extra,
});

// 内存里的认领看板：真的 openBoardIo 加假接口；claims 是预置的认领行。
function boardWith(claims = []) {
  const board = emptyBoard();
  board.claims = claims;
  const fake = makeFakeBoard({ board, remote: {} });
  const io = openBoardIo(fake.invoke, { sleep: noSleep, random: () => 0, newOpId: () => "op-" + Math.random().toString(16).slice(2) });
  return { fake, io };
}

const claimsOn = (fake) => fake.state.board.claims;
const withBoard = (io, extra = {}) => ({ board: io, claimCap: 3, ...extra });
// 一个运行（别的批次、驾驶舱手动返修）：key 不是本批任何条目的
const strangerRun = (n) => ({ id: "x-" + n, workflow: "module-delivery", task: "Cezar batch other/zz module m" + n + "\nTask branch: module/m" + n, status: "running" });

describe("认领与名额（阶段 4）", () => {
  const independent = () => makeLedger({ deps: { a: [], b: [], c: [], d: [] } });

  test("C-10 标准档：看板上 2 条 session: 认领，本批 1 个运行中，3 个条目可派：本轮不派（3 - 1 - 2 = 0），waitReason 为 capacity", async () => {
    const ledger = independent();
    Object.assign(entryOf(ledger, "d"), { status: "running", runId: "r-d", submittedAt: T0 });
    const { fake, io } = boardWith([boardRow("x"), boardRow("y")]);
    const cezar = fakeCezar({ runs: [runFor(entryOf(ledger, "d"), "running", "r-d")] });
    await cycle(ledger, 1, { cezar, extra: withBoard(io) });
    assert.equal(cezar.submitted.length, 0);
    for (const id of ["a", "b", "c"]) assert.equal(entryOf(ledger, id).waitReason, "capacity", id);
    assert.equal(claimsOn(fake).length, 2, "没有认领也没有多写看板");
  });

  test("C-11 看板上 shop 被 session:a 认领：shop 不派，waitReason 为 claim:session:a；cart 照派并认领", async () => {
    const ledger = makeLedger({ deps: { shop: [], cart: [] } });
    const { fake, io } = boardWith([boardRow("shop")]);
    const cezar = fakeCezar();
    await cycle(ledger, 1, { cezar, extra: withBoard(io) });
    assert.equal(entryOf(ledger, "shop").status, "pending");
    assert.equal(entryOf(ledger, "shop").waitReason, "claim:session:a");
    assert.equal(entryOf(ledger, "cart").status, "running");
    assert.equal(cezar.submitted.length, 1);
    const claim = claimsOn(fake).find((item) => item.module === "cart");
    assert.deepEqual([claim.holder, claim.kind, claim.branch, claim.ref], ["cezar:p/b", "module", "module/cart", "cezar:p/b:cart:attempt-1"]);
    assert.equal(entryOf(ledger, "cart").claimId, claim.id);
    assert.deepEqual(claim.paths, ["src/cart"]);
  });

  test("C-12 别的批次有 1 个活动运行、驾驶舱手动返修 1 个运行，本批没有认领：used 为 2，只派 1 个", async () => {
    const ledger = independent();
    const { io } = boardWith();
    const cezar = fakeCezar({ runs: [strangerRun(1), strangerRun(2)] });
    await cycle(ledger, 1, { cezar, extra: withBoard(io) });
    assert.equal(cezar.submitted.length, 1);
    assert.equal(ledger.modules.filter((entry) => entry.waitReason === "capacity").length, 3);
  });

  test("C-13 30 分钟内 PR 7、PR 8 两个 infra-quota：不派、infra-paused、半小时只通知一次；PR 8 之后有 recovered 只算 1 个，照常派", async () => {
    const events = [
      { v: 1, event: "classified", at: at(5), pr: 7, sha: sha("7"), class: "infra-quota" },
      { v: 1, event: "classified", at: at(6), pr: 8, sha: sha("8"), class: "infra-quota" },
    ];
    const infra = (list) => ({ infraSummary: (now) => infraSummary(list.filter((event) => Date.parse(event.at) <= Date.parse(now)), now, infraWindowMs) });
    const ledger = independent();
    const { io } = boardWith();
    const cezar = fakeCezar();
    const first = await cycle(ledger, 10, { cezar, extra: { ...withBoard(io), ...infra(events) } });
    await cycle(ledger, 12, { cezar, extra: { ...withBoard(io), ...infra(events) } });
    assert.equal(cezar.submitted.length, 0);
    assert.equal(entryOf(ledger, "a").waitReason, "infra-paused");
    assert.equal(first.notices.length, 1, "同一个半小时只通知一次");
    assert.equal(first.notices[0].event, "blocked");
    // PR 8 恢复了：只剩 PR 7 一个
    const recovered = [...events, { v: 1, event: "recovered", at: at(14), pr: 8, sha: sha("8") }];
    await cycle(ledger, 15, { cezar, extra: { ...withBoard(io), ...infra(recovered) } });
    assert.equal(cezar.submitted.length, 3, "本轮名额 3");
    assert.equal(ledger.modules.filter((entry) => entry.status === "running").length, 3);
  });

  test("C-14 看板读写都抛错：不派；waitReason 为 claim-error；通知一次（已在跑的照常对账）", async () => {
    const ledger = independent();
    Object.assign(entryOf(ledger, "d"), { status: "running", runId: "r-d", submittedAt: T0 });
    const broken = { read: async () => { throw Object.assign(new Error("down"), { kind: "unreachable" }); }, update: async () => { throw new Error("down"); } };
    const cezar = fakeCezar({ runs: [runFor(entryOf(ledger, "d"), "running", "r-d")] });
    const first = await cycle(ledger, 1, { cezar, extra: withBoard(broken) });
    await cycle(ledger, 2, { cezar, extra: withBoard(broken) });
    assert.equal(cezar.submitted.length, 0);
    for (const id of ["a", "b", "c"]) assert.equal(entryOf(ledger, id).waitReason, "claim-error", id);
    assert.equal(entryOf(ledger, "d").status, "running");
    assert.equal(first.notices.length, 1);
    assert.match(first.notices[0].text, /认领看板读不了（unreachable）/);
    // 读得了、写不了：认领这一步报错，同样不派、同一个小时不再通知
    const { io } = boardWith();
    const halfBroken = { read: io.read, update: async () => { throw new Error("write failed"); } };
    const second = independent();
    const another = fakeCezar();
    await cycle(second, 3, { cezar: another, extra: withBoard(halfBroken) });
    assert.equal(another.submitted.length, 0);
    assert.equal(entryOf(second, "a").waitReason, "claim-error");
  });

  test("C-15 运行合并后对账：本条目的认领被释放，条目里的 claimId 删掉", async () => {
    const ledger = makeLedger({ deps: { shop: [] } });
    const shop = entryOf(ledger, "shop");
    Object.assign(shop, { status: "external", prNumber: 8, externalSince: T0, adopted: true, claimId: "c-shop", claimIntent: { ref: "cezar:p/b:shop:attempt-1", at: T0 } });
    const { fake, io } = boardWith([boardRow("shop", "cezar:p/b", { ref: "cezar:p/b:shop:attempt-1" })]);
    const forge = fakeForge({ readPr: () => ({ number: 8, state: "MERGED", baseRefName: "integration", headRefName: "module/shop", isCrossRepository: false, isDraft: false, headRefOid: sha("e"), mergeCommit: { oid: sha("c") }, url: "u" }) });
    await cycle(ledger, 3, { forge, extra: withBoard(io) });
    assert.equal(shop.status, "merged");
    assert.equal(shop.claimId, undefined);
    assert.equal(shop.claimIntent, undefined);
    assert.equal(claimsOn(fake).length, 0);
    assert.equal(fake.state.board.released[0].reason, "merged");
  });

  test("C-16 集成红灯建返修，远端已有 fix/shop-1：派发时认领一次，返修分支 fix/shop-2；看板上只有这一条认领", async () => {
    const ledger = makeLedger({ deps: { shop: [], cart: ["shop"] } });
    mergedShop(ledger);
    const tip = sha("c");
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red"), remoteFixNumbers: () => [1] });
    const { fake, io } = boardWith();
    const cezar = fakeCezar();
    await cycle(ledger, 1, { forge, cezar, extra: withBoard(io) });
    await cycle(ledger, 2, { forge, cezar, extra: withBoard(io) });
    const repair = ledger.repairs[0];
    assert.equal(repair.expectedBranch, "fix/shop-2");
    assert.equal(repair.status, "running");
    assert.equal(cezar.submitted.length, 1);
    assert.match(cezar.submitted[0].task, /Task branch: fix\/shop-2/);
    assert.deepEqual(claimsOn(fake).map((item) => [item.kind, item.branch, item.holder, item.ref]), [["fix", "fix/shop-2", "cezar:p/b", "cezar:p/b:shop@" + tip.slice(0, 12) + ":attempt-1"]]);
    assert.equal(repair.claimId, claimsOn(fake)[0].id);
  });

  test("C-17 认领写成功后、claimId 存盘前抛错（模拟崩溃）：下一轮拿回同一条认领（reused），只提交一次", async () => {
    const ledger = makeLedger({ deps: { shop: [] } });
    const { fake, io } = boardWith();
    const cezar = fakeCezar();
    const crashing = services({ now: at(1), cezar, extra: withBoard(io) });
    let crashed = false;
    crashing.save = (current) => {
      if (!crashed && entryOf(current, "shop").claimId) {
        crashed = true;
        throw new Error("crash after the claim was written");
      }
    };
    await assert.rejects(() => deliverModules(ledger, crashing), /crash/);
    assert.equal(claimsOn(fake).length, 1);
    const written = claimsOn(fake)[0].id;
    // 重启后从盘上读：意图（claimIntent）已在盘上，claimId 没有
    delete entryOf(ledger, "shop").claimId;
    assert.ok(entryOf(ledger, "shop").claimIntent);
    await cycle(ledger, 2, { cezar, extra: withBoard(io) });
    assert.equal(claimsOn(fake).length, 1, "没有第二条认领");
    assert.equal(entryOf(ledger, "shop").claimId, written, "拿回同一条");
    assert.equal(cezar.submitted.length, 1);
    assert.equal(fake.state.board.seq["fix/shop"], undefined);
  });
});

describe("极简档串行（阶段 4）", () => {
  const minimalIndependent = () => makeLedger({ deps: { a: [], b: [] }, deliveryBase: "main" });
  const minimal = (io, extra = {}) => withBoard(io, { claimCap: 1, ...extra });
  const prOf = (state) => ({ number: 8, state, baseRefName: "main", headRefName: "module/a", isCrossRepository: false, isDraft: false, headRefOid: sha("e"), mergeCommit: state === "MERGED" ? { oid: sha("c") } : null, url: "u" });

  test("C-18 极简档：a、b 都可派：只派 a，b 的 waitReason 为 serial", async () => {
    const ledger = minimalIndependent();
    const { fake, io } = boardWith();
    const cezar = fakeCezar();
    await cycle(ledger, 1, { cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "running");
    assert.equal(entryOf(ledger, "b").status, "pending");
    assert.equal(entryOf(ledger, "b").waitReason, "serial");
    assert.equal(cezar.submitted.length, 1);
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["a"]);
  });

  test("C-19 极简档接 C-18，a 合并后：释放 a 的认领，派 b；b 依赖 a 时同样放行，不调用 integrationProof", async () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"] }, deliveryBase: "main" });
    const { fake, io } = boardWith();
    const cezar = fakeCezar();
    const forge = fakeForge({ readPr: () => prOf("MERGED") });
    await cycle(ledger, 1, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "running");
    assert.equal(entryOf(ledger, "b").waitReason, "upstream:a");
    // a 的运行结束、PR 已合并（经合并凭据）
    Object.assign(entryOf(ledger, "a"), { status: "external", prNumber: 8, externalSince: at(1), adopted: true });
    cezar.runs.forEach((run) => { run.status = "done"; });
    await cycle(ledger, 2, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "merged");
    assert.equal(entryOf(ledger, "a").claimId, undefined);
    assert.equal(entryOf(ledger, "b").status, "running");
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["b"]);
    assert.ok(!forge.calls.some((call) => call[0] === "integrationProof"));
  });

  test("C-20 极简档：看板上有一条 session:x 认领：本批不派，waitReason 为 serial，quiescence 为 active", async () => {
    const ledger = minimalIndependent();
    const { io } = boardWith([boardRow("x")]);
    const cezar = fakeCezar();
    await cycle(ledger, 1, { cezar, extra: minimal(io) });
    assert.equal(cezar.submitted.length, 0);
    for (const id of ["a", "b"]) assert.equal(entryOf(ledger, id).waitReason, "serial", id);
    assert.equal(quiescence(ledger, at(1)), "active");
  });

  test("C-21 极简档：a 变 parked：a 的认领保留；b 的 waitReason 为 serial:a；quiescence 为 quiet", async () => {
    const ledger = minimalIndependent();
    const { fake, io } = boardWith();
    const cezar = fakeCezar();
    await cycle(ledger, 1, { cezar, extra: minimal(io) });
    const run = { ...runFor(entryOf(ledger, "a"), "failed", "run-1"), steps: [{ id: "prepare_human", status: "done" }] };
    cezar.runs.splice(0, cezar.runs.length, run);
    await cycle(ledger, 2, { cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "parked");
    assert.ok(entryOf(ledger, "a").claimId, "认领保留");
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["a"]);
    assert.equal(entryOf(ledger, "b").waitReason, "serial:a");
    assert.equal(quiescence(ledger, at(2)), "quiet");
    // 别的档位：同样的 parked 释放认领
    const standard = makeLedger({ deps: { a: [], b: [] } });
    const other = boardWith();
    const cezarB = fakeCezar();
    await cycle(standard, 1, { cezar: cezarB, extra: withBoard(other.io) });
    const stopped = { ...runFor(entryOf(standard, "a"), "failed", "run-1"), steps: [{ id: "prepare_human", status: "done" }] };
    cezarB.runs.splice(0, cezarB.runs.length, stopped, runFor(entryOf(standard, "b"), "running", "run-2"));
    await cycle(standard, 2, { cezar: cezarB, extra: withBoard(other.io) });
    assert.equal(entryOf(standard, "a").status, "parked");
    assert.equal(entryOf(standard, "a").claimId, undefined);
    assert.deepEqual(claimsOn(other.fake).map((item) => item.module), ["b"]);
  });

  test("C-25 极简档：a 的 PR 已合并，合并凭据依次 ok、checks-missing（缺 guard）、unreadable；b 依赖 a", async () => {
    const results = {
      ok: async (number, merge) => ({ ok: true, evidence: { prNumber: number, headSha: sha("e"), targetSha: sha("d"), mergeSha: merge, checks: ["verify", "guard"], at: T0 } }),
      missing: async () => ({ ok: false, why: "checks-missing", missing: ["guard"] }),
      unreadable: async () => ({ ok: false, why: "unreadable" }),
    };
    const start = () => {
      const ledger = makeLedger({ deps: { a: [], b: ["a"] }, deliveryBase: "main" });
      Object.assign(entryOf(ledger, "a"), { status: "running", runId: "r-a", submittedAt: T0, prNumber: 8, claimId: "c-a", claimIntent: { ref: "cezar:p/b:a:attempt-1", at: T0 } });
      return ledger;
    };
    const run = (ledger) => ({ ...runFor(entryOf(ledger, "a"), "done", "r-a"), prRef: { number: 8 } });
    const board = () => boardWith([boardRow("a", "cezar:p/b", { ref: "cezar:p/b:a:attempt-1" })]);

    // ok：merged 且带凭据，释放认领，下一轮派 b，不调用 integrationProof
    let ledger = start();
    let { fake, io } = board();
    let forge = fakeForge({ readPr: () => prOf("MERGED"), mergeEvidence: results.ok });
    let cezar = fakeCezar({ runs: [run(ledger)] });
    await cycle(ledger, 3, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "merged");
    assert.equal(entryOf(ledger, "a").mergeEvidence.source, "merge");
    assert.equal(claimsOn(fake).length, 1, "a 释放之后同一轮 b 认领");
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["b"]);
    assert.ok(!forge.calls.some((call) => call[0] === "integrationProof"));

    // checks-missing：reconcile，认领保留，b 不派（serial:a），quiet；之后凭据补齐 → 自动 merged，b 放行
    ledger = start();
    ({ fake, io } = board());
    forge = fakeForge({ readPr: () => prOf("MERGED"), mergeEvidence: results.missing });
    cezar = fakeCezar({ runs: [run(ledger)] });
    await cycle(ledger, 3, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "reconcile");
    assert.ok(entryOf(ledger, "a").reconcileReason.startsWith("merge-evidence:"));
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["a"], "认领保留");
    assert.equal(entryOf(ledger, "b").waitReason, "serial:a");
    assert.equal(cezar.submitted.length, 0);
    assert.equal(quiescence(ledger, at(3)), "quiet");
    forge = fakeForge({ readPr: () => prOf("MERGED"), mergeEvidence: results.ok });
    await cycle(ledger, 4, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "merged");
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["b"]);

    // unreadable：a 还是 running，条目不动，认领不动
    ledger = start();
    ({ fake, io } = board());
    forge = fakeForge({ readPr: () => prOf("MERGED"), mergeEvidence: results.unreadable });
    cezar = fakeCezar({ runs: [run(ledger)] });
    await cycle(ledger, 3, { forge, cezar, extra: minimal(io) });
    assert.equal(entryOf(ledger, "a").status, "running");
    assert.equal(entryOf(ledger, "a").mergeSha, undefined);
    assert.equal(entryOf(ledger, "a").mergeEvidence, undefined);
    assert.equal(entryOf(ledger, "a").reconcileReason, undefined);
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["a"]);
  });

  test("C-26 dependencyGate(b, entries, null, { serial: true })：上游 a 已合并带凭据 → ready；merged 却没有 mergeEvidence → wait-upstream；maintainer 带 reason → ready；serial: false 时不看凭据", () => {
    const upstream = (patch) => new Map([["a", { id: "a", status: "merged", ...patch }]]);
    const b = { id: "b", dependsOn: ["foundation", "a"] };
    const evidence = { source: "merge", prNumber: 7, headSha: sha("e"), targetSha: sha("d"), mergeSha: sha("c"), checks: ["verify", "guard"], at: T0 };
    assert.equal(dependencyGate(b, upstream({ mergeEvidence: evidence }), null, { serial: true }).state, "ready");
    assert.equal(dependencyGate(b, upstream({}), null, { serial: true }).state, "wait-upstream");
    assert.equal(dependencyGate(b, upstream({ mergeEvidence: { source: "maintainer", reason: "你核对过", at: T0 } }), null, { serial: true }).state, "ready");
    assert.equal(dependencyGate(b, upstream({}), null, { serial: false }).state, "wait-integration", "不是串行：看集成证据，不看凭据");
  });
});

// ───────── M6A 2.33b：F1 开跑前的未关闭豁免停派 ─────────

describe("豁免停派（C-23、C-24）", () => {
  const independent = (batch = "f1-0001", only = null) => makeLedger({ deps: { a: [], b: [] }, batch, only });
  // E3 试点：计划有 a、b、c 三个板块，批次限定到 a、b（CEZAR_BATCH_ONLY=a,b），台账上记着 only 与 plannedCount
  const pilot = (batch = "e3pilot", only = ["a", "b"]) => makeLedger({ deps: { a: [], b: [], c: [] }, batch, only });
  const launched = (batch, only) => ({ launch: { batch, only } });
  // 假 assertNoOpenWaivers：记调用次数；answer 是返回值或抛错的函数
  const waiverStub = (answer) => {
    const stub = { calls: 0, assertNoOpenWaivers: async () => { stub.calls++; return answer(); } };
    return stub;
  };
  const open = () => ({ ok: false, ids: ["W-001"] });

  test("C-23a 正式批次：可派条目、有未关闭豁免 → 不提交，waitReason 为 waivers，通知一次；running 条目照常对账", async () => {
    const ledger = independent();
    const running = Object.assign(entryOf(ledger, "b"), { status: "running", runId: "r-b", submittedAt: T0 });
    const stub = waiverStub(open);
    const cezar = fakeCezar({ runs: [runFor(running, "running", "r-b")] });
    const first = await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    const second = await cycle(ledger, 2, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(cezar.submitted.length, 0);
    assert.equal(entryOf(ledger, "a").waitReason, "waivers");
    assert.equal(entryOf(ledger, "b").status, "running", "已在跑的照常对账");
    assert.equal(first.notices.length, 1);
    assert.equal(first.notices[0].event, "blocked");
    assert.match(first.notices[0].text, /W-001/);
    assert.equal(second.notices.length, 0, "同一组豁免不再通知");
    assert.equal(quiescence(ledger, at(2)), "active", "b 仍在跑，不算静止");
    // 关闭后自动继续
    const closed = waiverStub(() => ({ ok: true }));
    await cycle(ledger, 3, { cezar, extra: { assertNoOpenWaivers: closed.assertNoOpenWaivers } });
    assert.equal(cezar.submitted.length, 1);
    assert.equal(entryOf(ledger, "a").status, "running");
  });

  test("C-23a2 读不了：同样不派，waitReason 为 waivers-unreadable，通知；只剩它们时 quiescence 为 quiet", async () => {
    const ledger = independent();
    const stub = waiverStub(() => { throw new Error("no origin"); });
    const cezar = fakeCezar();
    const svc = await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(cezar.submitted.length, 0);
    for (const id of ["a", "b"]) assert.equal(entryOf(ledger, id).waitReason, "waivers-unreadable", id);
    assert.equal(svc.notices.length, 1);
    assert.match(svc.notices[0].text, /读不了/);
    assert.equal(quiescence(ledger, at(1)), "quiet");
  });

  test("C-23a3 返修也受停派：集成红灯建的返修在有豁免时不提交", async () => {
    const ledger = makeLedger({ batch: "f1-0001" });
    mergedShop(ledger);
    const tip = sha("c");
    const forge = fakeForge({ integrationProof: () => proofOf(tip, "red") });
    const stub = waiverStub(open);
    const cezar = fakeCezar();
    await cycle(ledger, 1, { forge, cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(cezar.submitted.length, 0);
    assert.equal(ledger.repairs.length, 1);
    assert.equal(ledger.repairs[0].kind, "repair");
    assert.equal(ledger.repairs[0].waitReason, "waivers");
  });

  test("C-23b E3 试点（批次名 e3pilot，限定到 a、b，新建与续做各一例）：照常提交，assertNoOpenWaivers 零调用，没有 waivers 的 waitReason、没有通知", async () => {
    for (const name of ["e3pilot", "e3drill"]) {
      const ledger = pilot(name);
      assert.deepEqual([ledger.only, ledger.plannedCount], [["a", "b"], 3]);
      const stub = waiverStub(open);
      const cezar = fakeCezar();
      const svc = await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers, ...launched(name, ["a", "b"]) } });
      assert.equal(cezar.submitted.length, 2, name + " 新建");
      assert.equal(stub.calls, 0, name);
      assert.equal(svc.notices.length, 0);
      // 续做：同一台账再来一轮（有新的可派条目）
      const again = pilot(name);
      Object.assign(entryOf(again, "a"), { status: "parked", parkedAt: T0 });
      const next = await cycle(again, 2, { cezar: fakeCezar(), extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers, ...launched(name, ["b", "a"]) } });
      assert.equal(stub.calls, 0, name + " 续做");
      assert.equal(entryOf(again, "b").status, "running");
      for (const entry of again.modules) assert.notEqual(entry.waitReason, "waivers");
      assert.equal(next.notices.length, 0);
    }
  });

  test("C-23c 批次名 xe3、f1-e3、e-3 都按正式批次拦下（只认以 e3 开头；大写的 E3pilot 不是合法批次名，在 WV-5 里单测）", async () => {
    for (const name of ["xe3", "f1-e3", "e-3"]) {
      const ledger = independent(name);
      const stub = waiverStub(open);
      const cezar = fakeCezar();
      await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
      assert.equal(cezar.submitted.length, 0, name);
      assert.equal(stub.calls, 1, name);
      assert.equal(entryOf(ledger, "a").waitReason, "waivers", name);
    }
  });

  test("C-23d 借用 e3 名字不行：完整计划、only 为空或等于完整计划、没有范围记录的旧台账、启动身份对不上，都按正式批次拦下", async () => {
    const full = makeLedger({ deps: { a: [], b: [] }, batch: "e3pilot", only: ["a", "b"] });
    const legacy = independent("e3pilot");
    delete legacy.only;
    delete legacy.plannedCount;
    const forged = pilot();
    forged.only = null;
    const cases = [
      ["完整计划（only 为 null）", independent("e3pilot"), launched("e3pilot", null)],
      ["only 列满了计划里的板块", full, launched("e3pilot", ["a", "b"])],
      ["旧台账没有 only/plannedCount", legacy, launched("e3pilot", ["a"])],
      ["台账改成 only:null", forged, launched("e3pilot", ["a", "b"])],
      ["台账 only 是 a、b，启动时设的是 a", pilot(), launched("e3pilot", ["a"])],
      ["台账 only 是 a、b，启动时没设", pilot(), launched("e3pilot", null)],
      ["启动批次名不同", pilot(), launched("e3other", ["a", "b"])],
      ["台账里的 e3drill 与启动的 e3pilot 对不上", pilot("e3drill"), launched("e3pilot", ["a", "b"])],
    ];
    for (const [name, ledger, launch] of cases) {
      const stub = waiverStub(open);
      const cezar = fakeCezar();
      await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers, ...launch } });
      assert.equal(cezar.submitted.length, 0, name);
      assert.equal(stub.calls, 1, name);
      assert.equal(entryOf(ledger, "a").waitReason, "waivers", name);
    }
  });

  test("C-23e 台账记着试点范围：newLedger 把 CEZAR_BATCH_ONLY 去重后记成 only，完整计划记 null；plannedCount 是计划里除 foundation 外的板块数", () => {
    const limited = makeLedger({ deps: { a: [], b: [], c: [] }, only: ["b", "a", "b"] });
    assert.deepEqual([limited.only, limited.plannedCount], [["b", "a"], 3]);
    const whole = makeLedger({ deps: { a: [], b: [] } });
    assert.deepEqual([whole.only, whole.plannedCount], [null, 2]);
  });

  test("C-24 没有可派条目（只对账）→ 不调用 assertNoOpenWaivers；过了停止派发时限也不读", async () => {
    const ledger = independent();
    for (const id of ["a", "b"]) Object.assign(entryOf(ledger, id), { status: "running", runId: "r-" + id, submittedAt: T0 });
    const stub = waiverStub(open);
    const cezar = fakeCezar({ runs: ["a", "b"].map((id) => runFor(entryOf(ledger, id), "running", "r-" + id)) });
    await cycle(ledger, 1, { cezar, extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(stub.calls, 0);
    const late = independent();
    await cycle(late, 721, { cezar: fakeCezar(), extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(stub.calls, 0);
    assert.equal(entryOf(late, "a").waitReason, "dispatch-stopped");
  });

  test("C-24b 同一轮里多个条目只读一次豁免", async () => {
    const ledger = independent();
    const stub = waiverStub(() => ({ ok: true }));
    await cycle(ledger, 1, { cezar: fakeCezar(), extra: { assertNoOpenWaivers: stub.assertNoOpenWaivers } });
    assert.equal(stub.calls, 1);
  });
});

describe("启动时的档位（C-22）", () => {
  const dirs = [];
  after(() => dirs.forEach(removeFixtureDir));
  const script = fileURLToPath(new URL("../../../.ai/bin/submit-modules.mjs", import.meta.url));

  function setup(name, ledger, tier) {
    const dir = makeFixtureDir("m6a-c22-" + name);
    dirs.push(dir);
    const home = join(dir, "home");
    const state = join(home, "cezar-state", "p");
    mkdirSync(state, { recursive: true });
    if (ledger) writeFileSync(join(state, "b.json"), JSON.stringify(ledger, null, 2) + "\n");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "docs"), { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "x\n");
    if (tier !== null) writeFileSync(join(repo, "docs", "tier.md"), "tier: " + tier + "\n");
    git("add", "-A");
    git("commit", "-q", "-m", "main");
    git("remote", "add", "origin", repo);
    return { home, repo, state };
  }
  const start = ({ home, repo }) => spawnSync(process.execPath, [script, "b"], {
    encoding: "utf8", timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CEZAR_PROJECT_NAME: "p", CEZAR_PROJECT_ROOT: repo, GIT_TERMINAL_PROMPT: "0" },
  });

  test("C-22a 启动时 origin/main 上读不出档位（没有 docs/tier.md）：抛 The development tier could not be read from main，退出码 78；没有建账本", () => {
    const world = setup("none", null, null);
    const result = start(world);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /The development tier could not be read from main/);
    assert.equal(existsSync(join(world.state, "b.json")), false);
  });

  test("C-22b 续做时档位变了（账本是 integration，main 上现在是 tier: minimal）：抛 The tier changed during this batch，退出码 78", () => {
    const world = setup("changed", makeLedger({ deliveryBase: "integration" }), "minimal");
    const result = start(world);
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /The tier changed during this batch/);
    // 反过来：账本是 main，档位是 standard
    const back = setup("changed2", makeLedger({ deliveryBase: "main" }), "standard");
    const again = start(back);
    assert.equal(again.status, 78, again.stderr);
    assert.match(again.stderr, /The tier changed during this batch/);
  });

  test("C-22c 档位读得到时往下走（这里在读 GitHub 规则集时停下，是普通错误退出码 1，不是 78）", () => {
    const world = setup("ok", makeLedger({ deliveryBase: "main" }), "minimal");
    const result = start(world);
    assert.equal(result.status, 1, result.stderr);
  });
});

// 驾驶舱因为认不到登录拒收（HTTP 409）：运行没被收下，条目回到待提交、认领留着，本轮不再提交别的，通知一次；登录好了下一轮自动继续。
// 别的说不清的错误照旧当作"可能已收下"，留在 submitting 等对账，只是把驾驶舱的原话记下来。
describe("驾驶舱拒收时不连锁提交", () => {
  const loginRefusal = () => Object.assign(new Error('Cezar returned HTTP 409 while submitting: {"error":"Claude Code credentials are unavailable"}'),
    { cezarStatus: 409, cezarDetail: '{"error":"Claude Code credentials are unavailable"}' });
  test("C-L1 409 登录不可用：shop 回到 pending（provider-login），blog 本轮不提交；通知一次、只点名命令行；暂停 10 分钟，之后两个都提交", async () => {
    const ledger = makeLedger();
    const refusing = fakeCezar({ submitError: loginRefusal() });
    const first = await cycle(ledger, 1, { cezar: refusing });
    const shop = entryOf(ledger, "shop");
    const blog = entryOf(ledger, "blog");
    assert.equal(shop.status, "pending");
    assert.equal(shop.waitReason, "provider-login");
    assert.equal(shop.submittedAt, undefined, "没被收下：不算提交过");
    assert.match(shop.submitError, /credentials are unavailable/);
    assert.equal(blog.status, "pending");
    assert.equal(blog.waitReason, "provider-login", "同一轮不再拿别的板块去碰");
    assert.equal(first.notices.length, 1);
    assert.match(first.notices[0].text, /驾驶舱认不到 Claude Code 的登录（HTTP 409）.*3\.5\.1/);
    assert.ok(!first.notices[0].text.includes("credentials"), "通知不带驾驶舱的原话");
    const working = fakeCezar();
    const again = await cycle(ledger, 5, { cezar: working });
    assert.equal(working.submitted.length, 0, "暂停的 10 分钟里不提交");
    assert.equal(again.notices.length, 0, "同一个小时只通知一次");
    assert.equal(shop.waitReason, "provider-login");
    await cycle(ledger, 12, { cezar: working });
    assert.equal(working.submitted.length, 2);
    assert.equal(ledger.loginPause, undefined);
    assert.equal(shop.status, "running");
    assert.equal(shop.submitError, undefined);
    assert.equal(blog.status, "running");
  });
  test("C-L2 别的错误（可能已收下）：留在 submitting 等对账，记下原话", async () => {
    const ledger = makeLedger();
    const flaky = fakeCezar({ submitError: Object.assign(new Error("Cezar returned HTTP 502 while submitting: upstream"), { cezarStatus: 502, cezarDetail: "upstream" }) });
    await cycle(ledger, 1, { cezar: flaky });
    const shop = entryOf(ledger, "shop");
    assert.equal(shop.status, "submitting");
    assert.match(shop.submitError, /HTTP 502/);
    assert.ok(!shop.waitReason);
  });
  test("C-L3 极简档（名额 1）：被拒的条目把认领交回去，不占着自己的名额；暂停过后重新认领、提交", async () => {
    const ledger = makeLedger({ deps: { a: [], b: [] }, deliveryBase: "main" });
    const { fake, io } = boardWith();
    const extra = withBoard(io, { claimCap: 1 });
    await cycle(ledger, 1, { cezar: fakeCezar({ submitError: loginRefusal() }), extra });
    assert.equal(entryOf(ledger, "a").waitReason, "provider-login");
    await cycle(ledger, 2, { cezar: fakeCezar(), extra });
    assert.deepEqual(claimsOn(fake), [], "下一轮交回认领");
    assert.equal(entryOf(ledger, "a").claimId, undefined);
    const working = fakeCezar();
    await cycle(ledger, 12, { cezar: working, extra });
    assert.equal(working.submitted.length, 1, "极简档一次一个");
    assert.equal(entryOf(ledger, "a").status, "running");
    assert.deepEqual(claimsOn(fake).map((item) => item.module), ["a"]);
  });
});

describe("C-R 集成头只差一次重跑的两种红：提交服务自己重跑，每次运行只一次", () => {
  const tip = sha("9");
  const schema = (extra = {}) => ({ branch: "integration", tip, state: "success", trusted: true, run: 5, reason: "", ...extra });
  function world({ schemaState = schema(), run = { state: "deploy-failed", id: 41 }, answer = true } = {}) {
    const reruns = [];
    const forge = fakeForge({
      integrationSchema: () => schemaState,
      e2eRun: () => run,
      rerunFailed: (id, path) => { reruns.push([id, path]); return answer; },
    });
    return { forge, reruns };
  }

  test("C-R1 schema 已可信、e2e 的 deploy 作业没等到它：重跑那次 e2e；再来一轮不重复", () => {
    const { forge, reruns } = world();
    const ledger = makeLedger();
    const svc = services({ forge });
    assert.equal(nudgeIntegration(ledger, svc).requested, true);
    assert.equal(nudgeIntegration(ledger, svc), null);
    assert.deepEqual(reruns, [[41, ".github/workflows/e2e.yml"]]);
    assert.deepEqual(ledger.reruns["e2e-41"], { at: T0, sha: tip, requested: true, tries: 1 });
  });

  test("C-R2 schema 红、描述写着 infrastructure：重跑那次 schema 运行；别的红不碰", () => {
    const infra = world({ schemaState: schema({ state: "failure", trusted: false, reason: "infrastructure: supabase image pull refused", failedRun: 7 }) });
    nudgeIntegration(makeLedger(), services({ forge: infra.forge }));
    assert.deepEqual(infra.reruns, [[7, ".github/workflows/migrate-integration.yml"]]);
    const content = world({ schemaState: schema({ state: "failure", trusted: false, reason: "Unrecognised integration merge", failedRun: 7 }) });
    assert.equal(nudgeIntegration(makeLedger(), services({ forge: content.forge })), null);
    assert.deepEqual(content.reruns, []);
  });

  test("C-R3 e2e 还在跑、已经跑完、没有运行：不请求；GitHub 拒绝（运行还没结束等）：下次再试，最多 3 次", () => {
    for (const state of ["running", "completed", "none"]) {
      const { forge, reruns } = world({ run: { state, id: 41 } });
      nudgeIntegration(makeLedger(), services({ forge }));
      assert.deepEqual(reruns, [], state);
    }
    const refused = world({ answer: false });
    const ledger = makeLedger();
    for (let i = 0; i < 5; i++) nudgeIntegration(ledger, services({ forge: refused.forge }));
    assert.equal(refused.reruns.length, 3);
    assert.deepEqual(ledger.reruns["e2e-41"], { at: T0, sha: tip, requested: false, tries: 3 });
  });

  test("C-R3b 令牌没有 Actions 写权限（HTTP 403）：记一次尝试，发一次\"要你处理\"通知", () => {
    const denied = fakeForge({
      integrationSchema: () => schema(), e2eRun: () => ({ state: "deploy-failed", id: 41 }),
      rerunFailed: () => { throw new Error("gh: Resource not accessible by personal access token (HTTP 403)"); },
    });
    const svc = services({ forge: denied });
    const ledger = makeLedger();
    nudgeIntegration(ledger, svc);
    nudgeIntegration(ledger, svc);
    assert.equal(svc.notices.filter((notice) => notice.event === "blocked" && /Actions 读写/.test(notice.text)).length, 1);
    assert.equal(ledger.reruns["e2e-41"].tries, 2);
  });

  test("C-R4 一轮派发里最多每 5 分钟看一次；批次最后一次合并之后（没有待提交的）也照看", async () => {
    const { forge, reruns } = world();
    const ledger = makeLedger();
    await deliverModules(ledger, services({ forge }));
    await deliverModules(ledger, services({ forge, now: at(1) }));
    assert.equal(reruns.length, 1);
    assert.equal(ledger.nudgedAt, T0);
    const last = world();
    const done = makeLedger();
    for (const entry of done.modules) entry.status = "skipped";
    const later = new Date(Date.parse(T0) + nudgeEveryMs).toISOString();
    await deliverModules(done, services({ forge: last.forge, now: later }));
    assert.equal(done.nudgedAt, later);
    assert.equal(last.reruns.length, 1);
  });

  test("C-R5 极简档（交付分支是 main）不看集成头", async () => {
    const { forge, reruns } = world();
    const ledger = makeLedger({ deliveryBase: "main" });
    await deliverModules(ledger, services({ forge }));
    assert.deepEqual(reruns, []);
    assert.equal(ledger.nudgedAt, undefined);
  });
});

describe("C-P 停因码：搁置时从草稿 PR 正文读出，写进台账 parkCause", () => {
  test("C-P1 正文最后一条标记为准；版本不认识、码不在枚举里、没有标记都当 other", () => {
    assert.equal(parseParkCause("x\n<!-- park-cause v1 code=infra -->\n<!-- park-cause v1 code=ai-deferred -->"), "ai-deferred");
    assert.equal(parseParkCause("<!-- park-cause v2 code=infra -->"), "other");
    assert.equal(parseParkCause("<!-- park-cause v1 code=bogus -->"), "other");
    assert.equal(parseParkCause("<!-- park-cause v1 code=must-human:4 -->"), "must-human:4");
    assert.equal(parseParkCause(undefined), "other");
  });
  test("C-P2 运行失败且 prepare_human 做完：parked 带 parkCause；PR 读不到正文也是 other", () => {
    const ledger = makeLedger();
    const entry = entryOf(ledger, "shop");
    const run = { status: "failed", prRef: { number: 7 }, steps: [{ id: "prepare_human", status: "done" }] };
    const pr = { number: 7, state: "OPEN", baseRefName: "integration", headRefName: entry.expectedBranch, isCrossRepository: false, body: "正文\n<!-- park-cause v1 code=contract-missing -->" };
    assert.deepEqual(classifyRunPr(entry, run, pr, T0), { status: "parked", prNumber: 7, parkedAt: T0, parkCause: "contract-missing" });
    assert.equal(classifyRunPr(entry, run, { ...pr, body: undefined }, T0).parkCause, "other");
  });
});

describe("C-RS 续做：上一批推迟过来的板块在原分支、原 PR 上接着做", () => {
  const head = sha("d");
  const openPr = (extra = {}) => ({ number: 7, state: "OPEN", headRefOid: head, headRefName: "module/shop", baseRefName: "integration", isCrossRepository: false, ...extra });
  function resumeForge({ prs = [openPr()], remote = head, local = null, holder = null, clean = true, ancestor = true } = {}) {
    const calls = [];
    const forge = fakeForge({
      listPrsForBranch: () => prs,
      fetchBranch: (branch) => { calls.push(["fetchBranch", branch]); },
      remoteBranchHead: () => remote,
      localBranchHead: () => local,
      isAncestorOf: () => ancestor,
      worktreeHolding: () => holder,
      removeCleanWorktree: (path) => { calls.push(["removeCleanWorktree", path]); if (clean) holder = null; return clean; },
      deleteLocalBranchAt: (branch, at) => { calls.push(["deleteLocalBranchAt", branch, at]); local = null; },
      dropTrackingRef: (branch) => { calls.push(["dropTrackingRef", branch]); },
    });
    return { forge, calls };
  }
  const resumed = () => {
    const ledger = makeLedger();
    Object.assign(entryOf(ledger, "shop"), { resumeOf: { pr: 7, head: sha("c"), branch: "module/shop" }, resumes: 1 });
    return ledger;
  };

  test("C-RS1 上一批 ai-deferred、PR 开着的进 resumable；新台账记 resumeOf 和续做次数；续做够上限的不再续做", async () => {
    const old = makeLedger({ batch: "b1" });
    Object.assign(entryOf(old, "shop"), { status: "parked", parkCause: "ai-deferred", prNumber: 7, parkedAt: T0 });
    Object.assign(entryOf(old, "blog"), { status: "parked", parkCause: "contract-missing", prNumber: 8, parkedAt: T0 });
    const plan = { sha: sha("a"), modules: old.modules.map(({ id, dependsOn, writablePaths }) => ({ id, dependsOn, writablePaths })).concat([{ id: "foundation", dependsOn: [], writablePaths: ["src/core"] }]) };
    const proposed = carryOver([old], plan);
    assert.deepEqual(proposed.resumable, [{ id: "shop", prNumber: 7, resumes: 0, fromBatch: "b1" }], "只有推迟到下一批的才续做");
    const { resumable } = await verifyResumable(proposed.resumable, fakeForge({ readPr: () => openPr() }), "integration");
    const ledger = newLedger({ project: "p", batch: "b2", plan, now: T0, resumable });
    assert.deepEqual(entryOf(ledger, "shop").resumeOf, { pr: 7, head, branch: "module/shop" });
    assert.equal(entryOf(ledger, "shop").resumes, 1);
    entryOf(old, "shop").resumes = resumeLimit;
    assert.deepEqual(carryOver([old], plan).resumable, []);
  });

  test("C-RS2b verifyResumable：读不到 PR 就抛错（服务重启后再试），不悄悄放弃续做", async () => {
    await assert.rejects(() => verifyResumable([{ id: "shop", prNumber: 7, resumes: 0 }], fakeForge({ readPr: () => { throw new Error("502"); } }), "integration"));
  });
  test("C-RS2 verifyResumable：PR 关了、来自别的仓库、目标或分支不对的不续做", async () => {
    for (const bad of [{ state: "CLOSED" }, { isCrossRepository: true }, { baseRefName: "main" }, { headRefName: "module/other" }]) {
      const got = await verifyResumable([{ id: "shop", prNumber: 7, resumes: 0 }], fakeForge({ readPr: () => openPr(bad) }), "integration");
      assert.deepEqual([got.resumable.length, got.rejected[0]?.why], [0, "pr-not-resumable"], JSON.stringify(bad));
    }
  });

  test("C-RS3 prepareResume：PR 还是唯一开着的那个、远端头就是 PR 头；旧的本地分支已推送的让出来（干净的旧工作树先移除）；头记成现在的", () => {
    const ledger = resumed();
    const { forge, calls } = resumeForge({ local: sha("c"), holder: "/wt/old" });
    assert.equal(prepareResume(entryOf(ledger, "shop"), forge), null);
    assert.deepEqual(calls.map((item) => item[0]), ["fetchBranch", "removeCleanWorktree", "deleteLocalBranchAt", "dropTrackingRef"]);
    assert.equal(entryOf(ledger, "shop").resumeOf.head, head);
  });

  test("C-RS3b prepareResume：本地没有分支也要删跟踪引用（不删 Cezar 会给新分支加后缀），且在拉取之后", () => {
    const { forge, calls } = resumeForge();
    assert.equal(prepareResume(entryOf(resumed(), "shop"), forge), null);
    assert.deepEqual(calls, [["fetchBranch", "module/shop"], ["dropTrackingRef", "module/shop"]]);
  });

  test("C-RS4 prepareResume 的拒绝：别的 PR 也开着、PR 关了、远端头和 PR 头不符、本地有没推送的提交、旧工作树有改动", () => {
    const cases = [
      [{ prs: [openPr(), openPr({ number: 9 })] }, /no longer the only open PR/],
      [{ prs: [] }, /no longer the only open PR/],
      [{ remote: sha("e") }, /differs from its PR/],
      [{ local: sha("e"), ancestor: false }, /never pushed/],
      [{ local: sha("c"), holder: "/wt/old", clean: false }, /old worktree with changes/],
    ];
    for (const [setup, why] of cases) {
      const { forge } = resumeForge(setup);
      assert.match(prepareResume(entryOf(resumed(), "shop"), forge), why);
    }
  });

  test("C-RS5 派发：续做的条目在分支已有开着的 PR 时照常提交（不转待对账），任务卡带续做说明；核对不过的转待对账", async () => {
    const ledger = resumed();
    const { forge } = resumeForge();
    const cezar = fakeCezar();
    await deliverModules(ledger, services({ forge, cezar }));
    const shop = entryOf(ledger, "shop");
    assert.equal(shop.status, "running", JSON.stringify(shop));
    const task = cezar.submitted.find((item) => item.task.includes("Module ID: shop")).task;
    assert.match(task, /Resume: module\/shop already carries an earlier attempt and its draft PR #7/);
    const bad = resumed();
    await deliverModules(bad, services({ forge: resumeForge({ remote: sha("e") }).forge, cezar: fakeCezar() }));
    assert.equal(entryOf(bad, "shop").status, "reconcile");
  });

  test("C-RS6 提交之后、Cezar 还没记下 PR 的这段时间：分支上唯一开着的就是续做的 PR，按它算，不转待对账；之后一直这样", async () => {
    const ledger = resumed();
    const { forge } = resumeForge();
    forge.listOpenPrs = () => [openPr()];
    forge.readPr = () => openPr();
    const cezar = fakeCezar();
    await deliverModules(ledger, services({ forge, cezar }));
    const shop = entryOf(ledger, "shop");
    assert.equal(shop.status, "running");
    for (const minutes of [1, 2]) {
      await deliverModules(ledger, services({ forge, cezar, now: at(minutes) }));
      assert.equal(entryOf(ledger, "shop").status, "running", JSON.stringify(entryOf(ledger, "shop")));
      assert.equal(entryOf(ledger, "shop").prNumber, 7);
    }
  });

  test("C-RS7 提交前核对一时出错（读 GitHub 失败）、别的运行还在这个分支上：留在待提交，下一轮再试，不转待对账", async () => {
    const flaky = resumed();
    const broken = resumeForge().forge;
    broken.listPrsForBranch = () => { throw new Error("gh: HTTP 502"); };
    await deliverModules(flaky, services({ forge: broken, cezar: fakeCezar() }));
    assert.deepEqual([entryOf(flaky, "shop").status, entryOf(flaky, "shop").waitReason], ["pending", "resume-retry"]);
    const busy = resumed();
    const cezar = fakeCezar();
    cezar.runs.push({ id: "old", workflow: "module-delivery", task: "p b1 shop\nTask branch: module/shop\n", status: "running" });
    await deliverModules(busy, services({ forge: resumeForge().forge, cezar }));
    assert.deepEqual([entryOf(busy, "shop").status, entryOf(busy, "shop").waitReason], ["pending", "resume-retry"]);
  });

});
