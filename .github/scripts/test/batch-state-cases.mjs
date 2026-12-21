// 账本 v2 的纯函数与读写（2.5）：只导入 batch-state.mjs。S-1 到 S-7。
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  FINAL, STATUSES, WAITING_HUMAN, appendEvent, attemptKey, hasMergeEvidence, loadLedgerForWrite, newLedger, readLedger, repairRef,
  saveLedger, settleMerged, startAttempt, upgradeLedger, validateLedger,
} from "../../../.ai/bin/batch-state.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { T0, at, entryOf, makeLedger, mergeEvidence, sha } from "./helpers/m6a-ledger.mjs";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const fixture = (name) => { const dir = makeFixtureDir("m6a-state-" + name); dirs.push(dir); return dir; };

function v1Ledger() {
  return {
    version: 1, project: "p", batch: "b", planSha: sha("a"), startedAt: T0, deadlineAt: at(720),
    modules: [
      { id: "admin", dependsOn: ["foundation"], writablePaths: ["src/admin"], key: "Cezar batch p/b module admin", expectedBranch: "module/admin", status: "needs-human", runId: "r1", prNumber: 5 },
      { id: "cart", dependsOn: ["foundation", "admin"], writablePaths: ["src/cart"], key: "Cezar batch p/b module cart", expectedBranch: "module/cart", status: "skipped", reason: "Upstream module did not complete: admin", runId: null, prNumber: null },
      { id: "blog", dependsOn: ["foundation"], writablePaths: ["src/blog"], key: "Cezar batch p/b module blog", expectedBranch: "module/blog", status: "pending", runId: null, prNumber: null },
    ],
    repairs: [
      { id: "shop", writablePaths: ["src/shop"], failedSha: sha("1"), workflowRun: 11, key: "Cezar batch p/b repair " + sha("1"), expectedBranch: "fix/shop-1", status: "running", runId: "r9", prNumber: null },
      { id: "integration", failedSha: sha("2"), workflowRun: 12, status: "needs-human", reason: "outside the batch" },
    ],
  };
}

describe("账本 v2：新建、升级、校验", () => {
  test("S-1 newLedger 是 v2：key 与 v1 相同，有 dispatchUntil 没有 deadlineAt", () => {
    const ledger = makeLedger();
    assert.equal(ledger.version, 2);
    assert.equal(entryOf(ledger, "shop").key, "Cezar batch p/b module shop");
    assert.equal(ledger.dispatchUntil, at(720));
    assert.equal("deadlineAt" in ledger, false);
    assert.equal(ledger.deliveryBase, "integration");
    assert.deepEqual(ledger.events, []);
    assert.equal(entryOf(ledger, "shop").kind, "module");
    assert.equal(entryOf(ledger, "shop").attempt, 1);
    validateLedger(ledger);
  });

  test("S-2 v1 升级：needs-human 变 parked，连带跳过记 skipCause，返修变 repair，integration 变 event", () => {
    const upgraded = upgradeLedger(v1Ledger(), at(5));
    validateLedger(upgraded);
    assert.equal(entryOf(upgraded, "admin").status, "parked");
    assert.equal(entryOf(upgraded, "admin").parkedAt, at(5));
    assert.deepEqual(entryOf(upgraded, "cart").skipCause, { kind: "upstream", of: "admin" });
    assert.equal(upgraded.dispatchUntil, at(720));
    assert.equal("deadlineAt" in upgraded, false);
    const repair = entryOf(upgraded, "shop@" + sha("1").slice(0, 12));
    assert.equal(repair.kind, "repair");
    assert.equal(repair.attempt, 1);
    const event = entryOf(upgraded, "integration@" + sha("2").slice(0, 12));
    assert.equal(event.kind, "event");
    assert.equal(event.status, "parked");
    assert.deepEqual(upgraded.events.map((item) => item.command), ["upgrade"]);
  });

  test("S-2b v1 里原因认不出的 skipped 记 v1，其余字段原样保留", () => {
    const v1 = v1Ledger();
    v1.modules[1].reason = "Integration e2e was unavailable or unsuccessful for one hour";
    const upgraded = upgradeLedger(v1, at(5));
    assert.deepEqual(entryOf(upgraded, "cart").skipCause, { kind: "v1" });
    assert.equal(entryOf(upgraded, "admin").runId, "r1");
    assert.equal(entryOf(upgraded, "admin").prNumber, 5);
  });

  test("S-3 loadLedgerForWrite：v1 文件先留原件（逐字节相同），主文件变 v2，再读不再生成原件", () => {
    const dir = fixture("write");
    const file = join(dir, "b.json");
    fs.writeFileSync(file, JSON.stringify(v1Ledger(), null, 2) + "\n");
    const original = fs.readFileSync(file);
    const ledger = loadLedgerForWrite(file, at(1));
    assert.equal(ledger.version, 2);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).version, 2);
    const copies = fs.readdirSync(dir).filter((name) => name.includes(".v1-"));
    assert.equal(copies.length, 1);
    assert.deepEqual(fs.readFileSync(join(dir, copies[0])), original);
    loadLedgerForWrite(file, at(2));
    assert.equal(fs.readdirSync(dir).filter((name) => name.includes(".v1-")).length, 1);
  });

  test("S-3b 升级后校验不过：抛错，原文件不动，也不留原件", () => {
    const dir = fixture("write-bad");
    const file = join(dir, "b.json");
    const bad = v1Ledger();
    bad.modules[0].id = "Bad_ID";
    fs.writeFileSync(file, JSON.stringify(bad));
    const before = fs.readFileSync(file);
    assert.throws(() => loadLedgerForWrite(file, at(1)), /Invalid batch ledger/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.readdirSync(dir).length, 1);
  });

  test("S-4 v2 里 repair 缺 attempt、carried 的 attempt 为 1 都抛 Invalid batch ledger", () => {
    const noAttempt = makeLedger();
    noAttempt.repairs.push({ kind: "repair", ref: "shop@" + sha("1").slice(0, 12), id: "shop", failedSha: sha("1"), workflowRun: 1, key: "k", expectedBranch: null, history: [], status: "pending" });
    assert.throws(() => validateLedger(noAttempt), /Invalid batch ledger/);
    const carried = makeLedger();
    carried.modules.push({ kind: "carried", ref: "old", id: "old", attempt: 1, key: null, mergeSha: sha("c"), prNumber: 3, carriedFrom: { batch: "x", planSha: sha("a") }, status: "merged" });
    assert.throws(() => validateLedger(carried), /Invalid batch ledger/);
    const duplicate = makeLedger();
    duplicate.modules.push({ ...duplicate.modules[0] });
    assert.throws(() => validateLedger(duplicate), /Invalid batch ledger/);
  });

  test("S-5 startAttempt：running 抛错；parked 后第 2 次尝试、key 带后缀、history 一条", () => {
    const ledger = makeLedger();
    const running = { ...entryOf(ledger, "shop"), status: "running" };
    assert.throws(() => startAttempt(running, { project: "p", batch: "b", now: T0 }));
    const parked = { ...entryOf(ledger, "shop"), status: "parked", runId: "r1", prNumber: 5, parkedAt: at(1), reason: "x", decisionNote: "old" };
    const next = startAttempt(parked, { project: "p", batch: "b", now: at(9) });
    assert.equal(next.attempt, 2);
    assert.ok(next.key.endsWith(" attempt 2"));
    assert.equal(next.status, "pending");
    assert.equal(next.history.length, 1);
    assert.equal(next.history[0].prNumber, 5);
    assert.equal(next.history[0].status, "parked");
    for (const field of ["runId", "prNumber", "parkedAt", "reason", "decisionNote"]) assert.ok(next[field] == null, field);
    assert.equal(attemptKey("p", "b", "shop", 1), "Cezar batch p/b module shop");
    assert.equal(parked.attempt, 1, "不改入参");
  });

  test("S-6 settleMerged 与极简档凭据", () => {
    const entry = { ...entryOf(makeLedger(), "shop"), status: "running" };
    const ctx = { prNumber: 7, mergeSha: sha("c"), source: "merge", now: at(3) };
    const plain = settleMerged(entry, { ...ctx, deliveryBase: "integration", result: { ok: false, why: "unreadable" } });
    assert.equal(plain.status, "merged");
    assert.equal("mergeEvidence" in plain, false);
    const ok = settleMerged(entry, { ...ctx, deliveryBase: "main", result: { ok: true, evidence: mergeEvidence("e", undefined) } });
    assert.equal(ok.status, "merged");
    assert.equal(ok.mergeEvidence.source, "merge");
    assert.equal(hasMergeEvidence(ok), true);
    const missing = settleMerged(entry, { ...ctx, deliveryBase: "main", result: { ok: false, why: "checks-missing", missing: ["guard"] } });
    assert.equal(missing.status, "reconcile");
    assert.ok(missing.reconcileReason.startsWith("merge-evidence: checks-missing"));
    assert.ok(missing.reconcileReason.includes("guard"));
    assert.equal(missing.reconcileSince, at(3));
    assert.equal(settleMerged(entry, { ...ctx, deliveryBase: "main", result: { ok: false, why: "unreadable" } }), null);

    const minimal = makeLedger({ deliveryBase: "main" });
    entryOf(minimal, "shop").status = "merged";
    entryOf(minimal, "shop").mergeSha = sha("c");
    assert.throws(() => validateLedger(minimal), /Invalid batch ledger/);
    const normal = makeLedger();
    entryOf(normal, "shop").status = "merged";
    validateLedger(normal);
    entryOf(minimal, "shop").mergeEvidence = mergeEvidence();
    validateLedger(minimal);
  });

  test("S-6b hasMergeEvidence：来源、40 位提交与必过检查缺一不可；maintainer 要有原因", () => {
    assert.equal(hasMergeEvidence({ mergeEvidence: mergeEvidence("e", "adopt") }), true);
    assert.equal(hasMergeEvidence({ mergeEvidence: { ...mergeEvidence(), source: "guess" } }), false);
    assert.equal(hasMergeEvidence({ mergeEvidence: { ...mergeEvidence(), checks: ["verify"] } }), false);
    assert.equal(hasMergeEvidence({ mergeEvidence: { ...mergeEvidence(), headSha: "abc" } }), false);
    assert.equal(hasMergeEvidence({ mergeEvidence: { source: "maintainer", reason: "ok", at: T0 } }), true);
    assert.equal(hasMergeEvidence({ mergeEvidence: { source: "maintainer", reason: " ", at: T0 } }), false);
    assert.equal(hasMergeEvidence({}), false);
  });

  test("S-7 账本读取接口契约：kind、ref、attempt、expectedBranch、external 与 reconcile 带 PR", () => {
    const ledger = makeLedger({ deliveryBase: "main" });
    const shop = entryOf(ledger, "shop");
    assert.deepEqual([shop.kind, shop.ref, shop.attempt, shop.expectedBranch], ["module", "shop", 1, "module/shop"]);
    ledger.modules.push({ kind: "carried", ref: "old", id: "old", attempt: 0, key: null, mergeSha: sha("c"), prNumber: 3, carriedFrom: { batch: "x", planSha: sha("a") }, status: "reconcile", reconcileReason: "merge-evidence: checks-missing: guard", reconcileSince: T0 });
    ledger.repairs.push({ kind: "repair", ref: "shop@" + sha("1").slice(0, 12), id: "shop", failedSha: sha("1"), workflowRun: 4, key: "k", expectedBranch: null, attempt: 1, history: [], status: "pending" });
    ledger.repairs.push({ kind: "event", ref: "integration@" + sha("2").slice(0, 12), id: "integration", failedSha: sha("2"), workflowRun: 5, status: "parked", reason: "x" });
    entryOf(ledger, "cart").status = "external";
    entryOf(ledger, "cart").prNumber = 8;
    validateLedger(ledger);
    const refs = [...ledger.modules, ...ledger.repairs].map((entry) => entry.ref);
    assert.equal(new Set(refs).size, refs.length);
    for (const ref of refs) assert.match(ref, /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,100}$/);
    assert.equal(entryOf(ledger, "shop@" + sha("1").slice(0, 12)).expectedBranch, null);
    assert.equal("expectedBranch" in entryOf(ledger, "integration@" + sha("2").slice(0, 12)), false);
    assert.equal("attempt" in entryOf(ledger, "integration@" + sha("2").slice(0, 12)), false);
    assert.equal(entryOf(ledger, "old").attempt, 0);
    assert.ok(Number.isSafeInteger(entryOf(ledger, "cart").prNumber));
    assert.equal(repairRef("shop", sha("1")), "shop@" + sha("1").slice(0, 12));
  });

  test("状态表与常量", () => {
    assert.equal(STATUSES.length, 9);
    assert.deepEqual([...FINAL].sort(), ["blocked", "merged", "skipped"]);
    assert.deepEqual([...WAITING_HUMAN].sort(), ["parked", "reconcile"]);
  });

  test("readLedger：v1 在内存里升级（不写文件），其他版本抛错；appendEvent 去控制字符并截 200 字", () => {
    const dir = fixture("read");
    const file = join(dir, "b.json");
    fs.writeFileSync(file, JSON.stringify(v1Ledger()));
    const before = fs.readFileSync(file);
    assert.equal(readLedger(file).version, 2);
    assert.deepEqual(fs.readFileSync(file), before);
    fs.writeFileSync(file, JSON.stringify({ ...v1Ledger(), version: 3 }));
    assert.throws(() => readLedger(file), /Invalid batch ledger/);
    const ledger = makeLedger();
    appendEvent(ledger, { at: T0, command: "x", ref: "shop", reason: "a\nb" + "z".repeat(300) });
    assert.equal(ledger.events[0].reason.includes("\n"), false);
    assert.equal(ledger.events[0].reason.length, 200);
    saveLedger(file, ledger);
    assert.equal(readLedger(file).version, 2);
  });
});
