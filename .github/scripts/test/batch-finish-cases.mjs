// 云端收尾（2.5）：静止、收尾、24 小时老化提醒。F-1 到 F-8 及补充。
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { finishBatch, quiescence } from "../../../.ai/bin/batch-finish.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { fakeCezar, fakeForge, services, T0, at, entryOf, makeLedger, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
function summaryFile(name) {
  const dir = makeFixtureDir("m6a-finish-" + name);
  dirs.push(dir);
  return join(dir, "b-summary.md");
}

const settle = (ledger, ...ids) => ids.forEach((id) => Object.assign(entryOf(ledger, id), { status: "merged", mergeSha: sha("c"), prNumber: 7 }));
function finishServices(name, minutes, extra = {}) {
  return services({ now: at(minutes), extra: { summaryPath: summaryFile(name), ...extra } });
}
const reportPr = { number: 30, state: "OPEN", isDraft: true, isCrossRepository: false, baseRefName: "integration", headRefName: "report/2026-12-01" };

describe("收尾与静止", () => {
  test("F-1 全部终态：写摘要、closedAt、通知 complete；没有 quiescentAt", async () => {
    const ledger = makeLedger({ deps: { shop: [], cart: ["shop"] } });
    settle(ledger, "shop", "cart");
    const svc = finishServices("f1", 10, { });
    svc.cezar = fakeCezar();
    await finishBatch(ledger, svc);
    assert.ok(ledger.closedAt);
    assert.equal(ledger.quiescentAt, undefined);
    assert.ok(fs.readFileSync(svc.summaryPath, "utf8").startsWith("# 批次摘要 b"));
    assert.ok(fs.readFileSync(svc.summaryPath, "utf8").includes("本批板块和返修均已到终态。"));
    assert.deepEqual(svc.notices.filter((item) => item.event === "complete").length, 1);
  });

  test("F-2 admin parked，cart 依赖它：quiet；不写 closedAt；摘要第一句停在等你；通知一次，再跑不重复", async () => {
    const ledger = makeLedger({ deps: { admin: [], cart: ["admin"], shop: [] } });
    settle(ledger, "shop");
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0, reason: "需要决定" });
    entryOf(ledger, "cart").waitReason = "upstream:admin";
    assert.equal(quiescence(ledger, at(10)), "quiet");
    const svc = finishServices("f2", 10);
    assert.equal(await finishBatch(ledger, svc), false);
    assert.equal(ledger.closedAt, undefined);
    assert.ok(ledger.quiescentAt);
    assert.match(fs.readFileSync(svc.summaryPath, "utf8"), /批次停在等你/);
    const quiet = () => svc.notices.filter((item) => item.event === "needs-human");
    assert.equal(quiet().length, 1);
    assert.match(quiet()[0].text, /admin/);
    await finishBatch(ledger, svc);
    assert.equal(quiet().length, 1);
  });

  test("F-2c 停着的只有 AI 已决定推迟到下一批的（和等它的）：摘要、通知照实写不用你回，通知只是提醒（aging），不是 needs-human；也不每 24 小时提醒；别的原因停着的照旧算等你", async () => {
    const ledger = makeLedger({ deps: { admin: [], cart: ["admin"], shop: [] } });
    settle(ledger, "shop");
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0, parkCause: "ai-deferred" });
    entryOf(ledger, "cart").waitReason = "upstream:admin";
    const svc = finishServices("f2c", 10);
    assert.equal(await finishBatch(ledger, svc), false);
    assert.match(fs.readFileSync(svc.summaryPath, "utf8"), /admin · AI 已决定推迟到下一批（不用你回）/);
    assert.match(fs.readFileSync(svc.summaryPath, "utf8"), /本批能做的都做完了/);
    assert.equal(svc.notices.filter((item) => item.event === "needs-human").length, 0);
    const reminder = svc.notices.filter((item) => item.event === "aging");
    assert.equal(reminder.length, 1);
    assert.match(reminder[0].text, /AI 已决定推迟到下一批，不用你回/);
    const later = finishServices("f2c-later", 60 * 50);
    await finishBatch(ledger, { ...later, summaryPath: svc.summaryPath });
    assert.equal(later.notices.filter((item) => /已超过/.test(item.text)).length, 0, "不做 24 小时老化提醒");
    const stalled = makeLedger({ deps: { admin: [], shop: [] } });
    Object.assign(entryOf(stalled, "admin"), { status: "parked", parkedAt: T0, parkCause: "ai-deferred" });
    entryOf(stalled, "shop").waitReason = "provider-login";
    const other = finishServices("f2c-login", 10);
    await finishBatch(stalled, other);
    assert.equal(other.notices.filter((item) => item.event === "needs-human").length, 1, "另有板块因为登录停着：照旧要你处理");
  });

  test("F-2b 只剩一个 parked，其余全部已合并：quiet，不是 final，不写 closedAt", async () => {
    const ledger = makeLedger({ deps: { admin: [], shop: [] } });
    settle(ledger, "shop");
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0 });
    assert.equal(quiescence(ledger, at(10)), "quiet");
    const svc = finishServices("f2b", 10);
    assert.equal(await finishBatch(ledger, svc), false);
    assert.equal(ledger.closedAt, undefined);
    assert.equal(svc.notices.filter((item) => item.event === "complete").length, 0);
  });

  test("F-L1 静止时交报告被拒（409 认不到登录）：报告回到 pending，不卡在提交中；暂停 10 分钟后同一版再交", async () => {
    const ledger = makeLedger({ deps: { admin: [], cart: ["admin"] } });
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0 });
    entryOf(ledger, "cart").waitReason = "upstream:admin";
    const svc = finishServices("fl1", 10);
    svc.cezar = fakeCezar({ submitError: Object.assign(new Error('Cezar returned HTTP 409 while submitting: {"error":"Codex credentials are unavailable"}'),
      { cezarStatus: 409, cezarDetail: '{"error":"Codex credentials are unavailable"}' }) });
    await finishBatch(ledger, svc);
    assert.equal(ledger.report.status, "pending");
    assert.equal(ledger.report.submittedAt, undefined);
    assert.match(ledger.report.submitError, /Codex credentials are unavailable/);
    assert.ok(svc.notices.some((item) => /驾驶舱认不到 Codex 的登录/.test(item.text)));
    const version = ledger.report.version;
    svc.cezar = fakeCezar();
    svc.now = at(15);
    await finishBatch(ledger, svc);
    assert.equal(svc.cezar.submitted.length, 0, "暂停中不交");
    svc.now = at(21);
    await finishBatch(ledger, svc);
    assert.equal(svc.cezar.submitted.length, 1);
    assert.equal(ledger.report.status, "running");
    assert.equal(ledger.report.version, version, "还是同一版");
    assert.equal(ledger.report.submitError, undefined);
  });

  test("F-3 接 F-2：redo 之后全部合并 → final；quiescentAt 被删；报告到 done 后有 completedAt，事件文件被归档", async () => {
    const ledger = makeLedger({ deps: { admin: [], cart: ["admin"] } });
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: T0 });
    entryOf(ledger, "cart").waitReason = "upstream:admin";
    const archived = [];
    const svc = finishServices("f3", 10, { archiveInfraEvents: () => archived.push(1) });
    svc.cezar = fakeCezar();
    await finishBatch(ledger, svc);
    assert.ok(ledger.quiescentAt);
    settle(ledger, "admin", "cart");
    svc.now = at(20);
    await finishBatch(ledger, svc);
    assert.equal(ledger.quiescentAt, undefined);
    assert.ok(ledger.closedAt);
    assert.equal(ledger.completedAt, undefined, "静止那一版报告还在运行，收尾版要等它结束");
    assert.equal(ledger.report.trigger, "quiet");
    const finishRun = () => Object.assign(svc.cezar.runs.at(-1), { status: "done", prRef: { number: 30 } });
    const draft = () => fakeForge({ readPr: () => ({ ...reportPr, headRefName: ledger.report.expectedBranch }) });
    finishRun();
    svc.forge = draft();
    svc.now = at(25);
    await finishBatch(ledger, svc);
    assert.equal(ledger.report.trigger, "final", "静止版结束后，收尾版另开一份");
    assert.equal(ledger.reportHistory.length, 1);
    assert.equal(ledger.completedAt, undefined);
    finishRun();
    svc.now = at(30);
    assert.equal(await finishBatch(ledger, svc), true);
    assert.equal(ledger.completedAt, at(30));
    assert.equal(archived.length, 1);
  });

  test("F-4 老化提醒：parked 25 小时一次，external 49 小时两次；再跑不重复", async () => {
    const ledger = makeLedger({ deps: { admin: [], shop: [] } });
    Object.assign(entryOf(ledger, "admin"), { status: "parked", parkedAt: at(-25 * 60 + 600) });
    Object.assign(entryOf(ledger, "shop"), { status: "external", externalSince: at(-49 * 60 + 600), prNumber: 3 });
    const svc = finishServices("f4", 600);
    await finishBatch(ledger, svc);
    await finishBatch(ledger, svc);
    const aging = svc.notices.filter((item) => item.event === "aging").map((item) => item.text.split(" ")[0]);
    assert.deepEqual(aging.sort(), ["admin", "shop", "shop"]);
    assert.deepEqual(Object.keys(ledger.notices).filter((key) => key.startsWith("aging-")).sort(), ["aging-admin-1", "aging-shop-1", "aging-shop-2"]);
  });

  test("F-5 过了停止派发时限：a pending（dispatch-stopped），b 依赖 a → quiet", () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"] } });
    entryOf(ledger, "a").waitReason = "dispatch-stopped";
    entryOf(ledger, "b").waitReason = "upstream:a";
    assert.equal(quiescence(ledger, at(721)), "quiet");
    entryOf(ledger, "a").waitReason = null;
    entryOf(ledger, "b").waitReason = null;
    assert.equal(quiescence(ledger, at(10)), "active");
    assert.equal(quiescence(ledger, at(721)), "quiet", "窗口一过，没来得及更新 waitReason 的 pending 也算静止");
  });

  test("F-6 过了停止派发时限，只剩一条 pending 返修 → quiet", () => {
    const ledger = makeLedger({ deps: { a: [] } });
    settle(ledger, "a");
    ledger.repairs.push({ kind: "repair", ref: "a@" + sha("1").slice(0, 12), id: "a", failedSha: sha("1"), workflowRun: 1, key: "k", expectedBranch: "fix/a-1", attempt: 1, history: [], status: "pending" });
    assert.equal(quiescence(ledger, at(721)), "quiet");
    assert.equal(quiescence(ledger, at(10)), "active");
  });

  test("F-7 b 依赖 a，a pending 而 waitReason 为 capacity → active", () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"] } });
    entryOf(ledger, "a").waitReason = "capacity";
    entryOf(ledger, "b").waitReason = "upstream:a";
    assert.equal(quiescence(ledger, at(10)), "active");
  });

  test("F-8 a 为 integration-stuck，b 依赖 a → quiet", () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"] } });
    entryOf(ledger, "a").waitReason = "integration-stuck";
    entryOf(ledger, "b").waitReason = "upstream:a";
    assert.equal(quiescence(ledger, at(10)), "quiet");
  });

  test("链尽头是 running / submitting / external 时 active；upstream 链成环按能推进处理", () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"], c: ["b"] } });
    entryOf(ledger, "a").status = "external";
    entryOf(ledger, "b").waitReason = "upstream:a";
    entryOf(ledger, "c").waitReason = "upstream:b";
    assert.equal(quiescence(ledger, at(10)), "active");
    entryOf(ledger, "a").status = "pending";
    entryOf(ledger, "a").waitReason = "upstream:c";
    assert.equal(quiescence(ledger, at(10)), "active");
  });

  test("待核对（reconcile）计入静止；熔断、跳过、已合并不挡 final", () => {
    const ledger = makeLedger({ deps: { a: [], b: ["a"], c: [] } });
    Object.assign(entryOf(ledger, "a"), { status: "reconcile", reconcileReason: "merge-evidence: checks-missing", reconcileSince: T0 });
    entryOf(ledger, "b").waitReason = "upstream:a";
    entryOf(ledger, "c").status = "blocked";
    assert.equal(quiescence(ledger, at(10)), "quiet");
    entryOf(ledger, "a").status = "skipped";
    entryOf(ledger, "b").status = "skipped";
    assert.equal(quiescence(ledger, at(10)), "final");
  });

  test("摘要：条目按 ref 排序，第 2 次尝试写出尝试号，pending 写等待原因", async () => {
    const ledger = makeLedger({ deps: { zed: [], alpha: ["zed"] } });
    Object.assign(entryOf(ledger, "zed"), { status: "parked", parkedAt: T0, attempt: 2 });
    entryOf(ledger, "alpha").waitReason = "upstream:zed";
    const svc = finishServices("summary", 10);
    await finishBatch(ledger, svc);
    const text = fs.readFileSync(svc.summaryPath, "utf8");
    assert.ok(text.indexOf("- alpha") < text.indexOf("- zed"));
    assert.match(text, /zed · 搁置，等你决定（第 2 次尝试）/);
    assert.match(text, /等上游 zed/);
  });
});
