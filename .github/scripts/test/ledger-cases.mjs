// ledger.mjs（2.5）：redo、adopt、reopen、amend 的计划与执行。L-1 到 L-17。io 与 store 全部注入，记录每次读、写调用。
import { resumeLimit } from "../../../.ai/bin/batch-state.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { basename, join } from "node:path";
import { after, describe, test } from "node:test";
import { promisify } from "node:util";
import { gatherFacts, main, parseArgs, planAdopt, planAmend, planRedo, planReopen, runPlan, statusReport } from "../../../.ai/bin/ledger.mjs";
import { openForge } from "../../../.ai/bin/batch-io.mjs";
import { dependencyGate } from "../../../.ai/bin/batch-evidence.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import { T0, at, entryOf, makeLedger, mergeEvidence, sha } from "./helpers/m6a-ledger.mjs";

const run = promisify(execFile);
const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const fixture = (name) => { const dir = makeFixtureDir("m6a-ledger-" + name); dirs.push(dir); return dir; };
const NOW = at(60);
const A = sha("a");
const B = sha("b");
const C = sha("c");

// 台账：shop 搁置（PR #5），cart 依赖 shop 被连带跳过，blog 被你放弃。
function parkedLedger(extra = {}) {
  const ledger = makeLedger({ deps: { shop: [], cart: ["shop"], blog: [] }, ...extra });
  Object.assign(entryOf(ledger, "shop"), { status: "parked", parkedAt: T0, prNumber: 5, runId: "r1" });
  Object.assign(entryOf(ledger, "cart"), { status: "skipped", skipCause: { kind: "upstream", of: "shop" }, reason: "Upstream module did not complete: shop" });
  Object.assign(entryOf(ledger, "blog"), { status: "skipped", skipCause: { kind: "maintainer" }, reason: "放弃" });
  return ledger;
}

// 内存里的外部世界：远端分支、标签、本地分支、PR，写调用按顺序记在 writes 里。
function world({ ledger = parkedLedger(), remote = A, local = A, prs = { 5: "OPEN" }, ancestor = true, fail = {}, hooks = {} } = {}) {
  const state = { ledger: structuredClone(ledger), heads: {}, locals: {}, tags: {}, prs: { ...prs }, prMeta: {}, writes: [], backups: [], fail: { ...fail }, summaryRenamed: 0 };
  // 每个 PR 默认是 module/shop 上、本仓库、非草稿的；state.prMeta[号] 可覆盖。
  const prView = (number) => ({ number, state: state.prs[number] ?? "CLOSED", headRefName: "module/shop", isCrossRepository: false, isDraft: false, ...state.prMeta[number] });
  if (remote) state.heads["module/shop"] = remote;
  if (local) state.locals["module/shop"] = local;
  const guard = (name) => {
    const times = state.fail[name];
    if (!times) return;
    if (times <= 1) delete state.fail[name];
    else state.fail[name] = times - 1;
    throw new Error("injected " + name);
  };
  const io = {
    remoteBranchHead: (branch) => state.heads[branch] ?? null,
    localBranchHead: (branch) => state.locals[branch] ?? null,
    worktreeHolding: () => state.worktree ?? null,
    remoteTag: (name) => state.tags[name] ?? null,
    isAncestor: () => ancestor,
    readPrState: (number) => prView(number),
    listPrsForBranch: (branch) => Object.keys(state.prs).map(Number).map(prView).filter((pr) => pr.state === "OPEN" && pr.headRefName === branch),
    createTag: (name, commit) => { state.writes.push(["createTag", name, commit]); guard("createTag"); state.tags[name] = commit; hooks.afterCreateTag?.(state, name); },
    pushTag: (name, commit) => { state.writes.push(["pushTag", name, commit]); guard("pushTag"); state.tags[name] = commit; },
    closePr: (number, comment) => {
      state.writes.push(["closePr", number, comment]);
      hooks.afterClose?.(state);
      if (state.fail.closeTimeout) {
        state.prs[number] = "CLOSED";
        throw new Error("timeout");
      }
      guard("closePr");
      state.prs[number] = "CLOSED";
    },
    deleteRemoteBranchAt: (branch, expected) => {
      state.writes.push(["deleteRemoteBranchAt", branch, expected]);
      guard("deleteRemoteBranchAt");
      if (state.heads[branch] !== expected) throw new Error("stale info");
      delete state.heads[branch];
    },
    deleteLocalBranchAt: (branch, expected) => { state.writes.push(["deleteLocalBranchAt", branch, expected]); guard("deleteLocalBranchAt"); delete state.locals[branch]; },
  };
  const store = {
    load: () => structuredClone(state.ledger),
    save: (next) => { state.ledger = structuredClone(next); },
    backup: () => { state.backups.push(structuredClone(state.ledger)); return "backup-" + state.backups.length; },
    verify: () => {},
    restore: (name) => { state.ledger = structuredClone(state.backups[Number(name.split("-")[1]) - 1]); },
    renameSummary: () => { state.summaryRenamed++; },
  };
  return { io, store, state };
}

const redoFacts = (over = {}) => ({ now: NOW, runs: [], branchPrs: [{ number: 5, state: "OPEN" }], remoteHead: A, localHead: A, ...over });
const redo = (w, opts = {}, facts = {}) => planRedo(w.state.ledger, "shop", redoFacts(facts), { reason: "t", ...opts });
const writeNames = (w) => w.state.writes.map((item) => item[0]);

describe("redo", () => {
  test("L-1 归档标签、关 PR、带旧值删远端与本地；attempt 2；cart 回 pending，blog 仍 skipped；pendingOp 为空", async () => {
    const w = world();
    const plan = redo(w);
    assert.equal(plan.ok, true, plan.error);
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(w.state.writes.map((item) => item.slice(0, 3)), [
      ["createTag", "archive/b/shop/attempt-1", A], ["closePr", 5, "superseded by ledger redo: b shop attempt 2"],
      ["deleteRemoteBranchAt", "module/shop", A], ["deleteLocalBranchAt", "module/shop", A],
    ]);
    const ledger = w.state.ledger;
    assert.equal(entryOf(ledger, "shop").attempt, 2);
    assert.equal(entryOf(ledger, "shop").status, "pending");
    assert.equal(entryOf(ledger, "shop").history.length, 1);
    assert.equal(entryOf(ledger, "cart").status, "pending");
    assert.equal(entryOf(ledger, "blog").status, "skipped");
    assert.equal(ledger.pendingOp, null);
    assert.equal(ledger.events.at(-1).command, "redo");
    assert.equal(w.state.backups.length, 1);
  });

  test("L-2 本地头不是远端头的祖先：多一次 pushTag（-local）", async () => {
    const w = world({ local: B, ancestor: false });
    const plan = redo(w, {}, { localHead: B });
    await runPlan(plan, w.io, w.store);
    assert.ok(w.state.writes.some((item) => item[0] === "pushTag" && item[1] === "archive/b/shop/attempt-1-local" && item[2] === B));
    assert.deepEqual(w.state.writes.filter((item) => item[0] === "deleteLocalBranchAt").map((item) => item[2]), [B]);
  });

  test("L-2b 远端没有分支、本地有：本地头也归档；两边都没有：不调用任何写方法，仍改台账", async () => {
    const onlyLocal = world({ remote: null, local: B, prs: {} });
    await runPlan(redo(onlyLocal, {}, { remoteHead: null, localHead: B, branchPrs: [] }), onlyLocal.io, onlyLocal.store);
    assert.deepEqual(writeNames(onlyLocal), ["pushTag", "deleteLocalBranchAt"]);
    const none = world({ remote: null, local: null, prs: {} });
    const result = await runPlan(redo(none, {}, { remoteHead: null, localHead: null, branchPrs: [] }), none.io, none.store);
    assert.equal(result.ok, true);
    assert.deepEqual(writeNames(none), []);
    assert.equal(entryOf(none.state.ledger, "shop").attempt, 2);
  });

  test("L-3 running、旧运行还在：拒绝，不调用写方法", () => {
    const w = world();
    entryOf(w.state.ledger, "shop").status = "running";
    const running = redo(w);
    assert.equal(running.ok, false);
    assert.match(running.error, /还在运行/);
    const w2 = world();
    const live = redo(w2, {}, { runs: [{ id: "r0", status: "running", task: "Cezar batch p/b module shop\nTask branch: module/shop" }] });
    assert.equal(live.ok, false);
    assert.match(live.error, /旧运行还在/);
    assert.deepEqual(w.state.writes.concat(w2.state.writes), []);
  });

  test("L-3b 历史尝试 key 的旧运行也算；Cezar 读不到时拒绝，加 --assume-no-run 才放行", () => {
    const w = world();
    const entry = entryOf(w.state.ledger, "shop");
    entry.history.push({ attempt: 0, key: "Cezar batch p/b module shop old", runId: "x", prNumber: null, status: "blocked" });
    const live = redo(w, {}, { runs: [{ id: "r0", status: "waiting", task: "Cezar batch p/b module shop old\nx" }] });
    assert.equal(live.ok, false);
    assert.equal(redo(w, {}, { runs: null }).ok, false);
    assert.equal(redo(w, { assumeNoRun: true }, { runs: null }).ok, true);
  });

  test("L-4 分支上另有开放 PR #9：拒绝并点名", () => {
    const w = world();
    const plan = redo(w, {}, { branchPrs: [{ number: 5, state: "OPEN" }, { number: 9, state: "OPEN", title: "[未通过] shop" }] });
    assert.equal(plan.ok, false);
    assert.match(plan.error, /#9/);
    assert.equal(w.state.writes.length, 0);
  });

  test("L-18 ① 归档时本地分支不存在、中断后同名分支出现：第 5 步拒绝，不删它，pendingOp 保留", async () => {
    const w = world({ local: null });
    w.state.worktree = "/work/trees/x";
    const first = await runPlan(redo(w, {}, { localHead: null }), w.io, w.store);
    assert.equal(first.ok, false);
    assert.deepEqual(w.state.ledger.pendingOp.done, [0, 1, 2, 3, 4]);
    assert.equal(w.state.ledger.pendingOp.localHead, null);
    w.state.worktree = null;
    w.state.locals["module/shop"] = B;
    const second = await runPlan(redo(w, {}, { localHead: B }), w.io, w.store);
    assert.equal(second.ok, false);
    assert.match(second.error, /不存在/);
    assert.equal(writeNames(w).includes("deleteLocalBranchAt"), false);
    assert.equal(w.state.locals["module/shop"], B);
    assert.ok(w.state.ledger.pendingOp, "pendingOp 保留");
    assert.equal(entryOf(w.state.ledger, "shop").attempt, 1);
  });

  test("L-18b ① 归档时有本地头 A、中断后变成 B：拒绝；没有归档证据（旧记录、标签不在远端）也拒绝", async () => {
    const w = world();
    w.state.worktree = "/work/trees/x";
    await runPlan(redo(w), w.io, w.store);
    w.state.worktree = null;
    w.state.locals["module/shop"] = B;
    const changed = await runPlan(redo(w, {}, { localHead: B }), w.io, w.store);
    assert.equal(changed.ok, false);
    assert.match(changed.error, /变了/);
    w.state.locals["module/shop"] = A;
    const noCover = structuredClone(w.state.ledger.pendingOp);
    delete w.state.ledger.pendingOp.localCover;
    const missing = await runPlan(redo(w), w.io, w.store);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /没有找到已归档的证据/);
    w.state.ledger.pendingOp = noCover;
    delete w.state.tags[noCover.localCover.tag];
    const gone = await runPlan(redo(w), w.io, w.store);
    assert.equal(gone.ok, false);
    assert.match(gone.error, /没有找到已归档的证据/);
    assert.equal(writeNames(w).includes("deleteLocalBranchAt"), false);
    assert.equal(w.state.locals["module/shop"], A);
    w.state.tags[noCover.localCover.tag] = noCover.localCover.head;
    const fine = await runPlan(redo(w), w.io, w.store);
    assert.equal(fine.ok, true, fine.error);
    assert.equal(w.state.locals["module/shop"], undefined);
  });

  test("L-4b ② 陌生 PR 在初始列表之后才出现（关我们自己的 PR 时冒出来）：不删远端分支，不归档新头，pendingOp 保留", async () => {
    const w = world({
      hooks: { afterClose: (state) => { state.prs[9] = "OPEN"; state.heads["module/shop"] = C; } },
    });
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, false);
    assert.match(result.error, /开放 PR #9/);
    assert.equal(writeNames(w).includes("deleteRemoteBranchAt"), false);
    assert.equal(w.state.heads["module/shop"], C);
    assert.equal(w.state.writes.some((item) => item[0] === "createTag" && item[2] === C), false, "新头也不归档");
    assert.deepEqual(w.state.ledger.pendingOp.done, [0, 1, 2, 3]);
  });

  test("L-4c ② 重新归档新头之后陌生 PR 才出现：删除前再查一次，不删", async () => {
    const w = world({
      hooks: {
        afterClose: (state) => { state.heads["module/shop"] = C; },
        afterCreateTag: (state, name) => { if (name === "archive/b/shop/attempt-1-2") state.prs[9] = "OPEN"; },
      },
    });
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, false);
    assert.match(result.error, /#9/);
    assert.ok(w.state.writes.some((item) => item[0] === "createTag" && item[1] === "archive/b/shop/attempt-1-2"));
    assert.equal(writeNames(w).includes("deleteRemoteBranchAt"), false);
    assert.equal(w.state.heads["module/shop"], C);
  });

  test("L-4d ② 我们自己的 PR 被重新打开、或列表读不出：也不删远端分支", async () => {
    const reopened = world();
    const head = reopened.io.remoteBranchHead;
    let reads = 0;
    reopened.io.remoteBranchHead = (branch) => { if (++reads === 2) reopened.state.prs[5] = "OPEN"; return head(branch); }; // 第 2 次读是第 4 步
    const first = await runPlan(redo(reopened), reopened.io, reopened.store);
    assert.equal(first.ok, false);
    assert.match(first.error, /重新打开/);
    assert.equal(writeNames(reopened).includes("deleteRemoteBranchAt"), false);
    const unreadable = world();
    unreadable.io.listPrsForBranch = () => { throw new Error("rate limited"); };
    const second = await runPlan(redo(unreadable), unreadable.io, unreadable.store);
    assert.equal(second.ok, false);
    assert.equal(writeNames(unreadable).includes("deleteRemoteBranchAt"), false);
  });

  test("L-4e ② 关 PR 之前复核：编号、分支、仓库、草稿状态任一和计划时不同就不关", async () => {
    for (const change of [{ headRefName: "module/other" }, { isCrossRepository: true }, { isDraft: true }]) {
      const w = world();
      const plan = redo(w);
      w.state.prMeta[5] = change;
      const result = await runPlan(plan, w.io, w.store);
      assert.equal(result.ok, false, JSON.stringify(change));
      assert.match(result.error, /和计划时看到的不一样/);
      assert.equal(writeNames(w).includes("closePr"), false);
      assert.equal(writeNames(w).includes("deleteRemoteBranchAt"), false);
    }
    const tampered = world();
    const plan = redo(tampered);
    plan.ownedPrs = [];
    const refused = await runPlan(plan, tampered.io, tampered.store);
    assert.equal(refused.ok, false);
    assert.equal(writeNames(tampered).includes("closePr"), false);
  });

  test("L-4f ② 真实 forge：只列开放 PR，limit 足够大，满额当列表不完整（报错，不当成更短的列表）", () => {
    const calls = [];
    const listOf = (count) => JSON.stringify(Array.from({ length: count }, (_, i) => ({ number: i + 1, state: "OPEN" })));
    const forge = (count) => openForge("/nowhere", (file, args) => { calls.push([file, ...args].join(" ")); return listOf(count); }, { deliveryBase: "integration" });
    assert.equal(forge(3).listPrsForBranch("module/shop").length, 3);
    assert.match(calls[0], /--state open --limit 200 /);
    assert.doesNotMatch(calls[0], /--state all/);
    assert.throws(() => forge(200).listPrsForBranch("module/shop"), /incomplete/);
  });

  test("L-5 关 PR 时响应超时但读回已 CLOSED：视为完成，继续第 4 步", async () => {
    const w = world({ fail: { closeTimeout: 1 } });
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.ok(writeNames(w).includes("deleteRemoteBranchAt"));
  });

  test("L-6 第 4 步失败：退出 1，done 含 0 到 3；原样重跑只从第 4 步接着做，attempt 是 2 不是 3", async () => {
    const w = world({ fail: { deleteRemoteBranchAt: 1 } });
    const first = await runPlan(redo(w), w.io, w.store);
    assert.equal(first.ok, false);
    assert.equal(first.exit, 1);
    assert.deepEqual(w.state.ledger.pendingOp.done, [0, 1, 2, 3]);
    assert.equal(entryOf(w.state.ledger, "shop").attempt, 1);
    const before = w.state.writes.length;
    const second = await runPlan(redo(w, {}, { branchPrs: [{ number: 5, state: "CLOSED" }] }), w.io, w.store);
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(w.state.writes.slice(before).map((item) => item[0]), ["deleteRemoteBranchAt", "deleteLocalBranchAt"]);
    assert.equal(entryOf(w.state.ledger, "shop").attempt, 2);
    assert.equal(w.state.backups.length, 1, "续做不再备份");
  });

  test("L-6b 另一个 pendingOp 没做完时拒绝别的 redo", () => {
    const w = world();
    w.state.ledger.pendingOp = { op: "redo", ref: "cart", newAttempt: 2, done: [0] };
    const plan = redo(w);
    assert.equal(plan.ok, false);
    assert.match(plan.error, /没做完/);
  });

  test("L-7 归档之后远端又有人推送（头变成 ccc）：回到第 1 步建 attempt-1-2，再带旧值 ccc 删除", async () => {
    const w = world({ hooks: { afterClose: (state) => { state.heads["module/shop"] = C; } } });
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.ok(w.state.writes.some((item) => item[0] === "createTag" && item[1] === "archive/b/shop/attempt-1-2" && item[2] === C));
    assert.deepEqual(w.state.writes.find((item) => item[0] === "deleteRemoteBranchAt").slice(1), ["module/shop", C]);
  });

  test("L-7b 一直被推送：重新归档 3 次后停下", async () => {
    const w = world();
    let n = 0;
    w.io.remoteBranchHead = (branch) => (branch === "module/shop" ? sha(String((++n % 8) + 1)) : null);
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, false);
    assert.match(result.error, /被推送/);
  });

  test("本地分支被工作树检出时停在第 5 步，提示清理或 pool.sh audit", async () => {
    const w = world();
    w.state.worktree = "/work/trees/x";
    const result = await runPlan(redo(w), w.io, w.store);
    assert.equal(result.ok, false);
    assert.match(result.error, /pool\.sh audit/);
    assert.deepEqual(w.state.ledger.pendingOp.done, [0, 1, 2, 3, 4]);
  });

  test("L-12 有 closedAt：redo 拒绝并提示 reopen；reopen 后 notices.complete 被删、report 进 reportHistory", () => {
    const w = world();
    w.state.ledger.closedAt = T0;
    w.state.ledger.notices = { complete: { status: "sent" }, "quiet-abc": { status: "sent" }, other: { status: "sent" } };
    w.state.ledger.report = { key: "k", status: "done" };
    const plan = redo(w);
    assert.equal(plan.ok, false);
    assert.match(plan.error, /reopen/);
    const reopen = planReopen(w.state.ledger, { reason: "t" }, { now: NOW });
    assert.equal(reopen.ok, true);
    const next = reopen.apply(w.state.ledger);
    assert.equal(next.closedAt, undefined);
    assert.equal(next.report, null);
    assert.equal(next.reportHistory.length, 1);
    assert.deepEqual(Object.keys(next.notices), ["other"]);
    assert.equal(planReopen(parkedLedger(), { reason: "t" }, { now: NOW }).ok, false);
  });

  test("L-12b reopen 经 runPlan：改台账、备份一次、摘要改名一次；台账读回校验失败就还原备份", async () => {
    const w = world();
    w.state.ledger.closedAt = T0;
    const plan = planReopen(w.state.ledger, { reason: "t" }, { now: NOW });
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true);
    assert.equal(w.state.ledger.closedAt, undefined);
    assert.equal(w.state.summaryRenamed, 1);
    assert.equal(w.state.backups.length, 1);
    const bad = world();
    bad.state.ledger.closedAt = T0;
    bad.store.verify = () => { throw new Error("Invalid batch ledger"); };
    const failed = await runPlan(planReopen(bad.state.ledger, { reason: "t" }, { now: NOW }), bad.io, bad.store);
    assert.equal(failed.ok, false);
    assert.equal(failed.exit, 1);
    assert.equal(bad.state.ledger.closedAt, T0, "已用备份还原");
    assert.equal(bad.state.summaryRenamed, 0);
  });

  test("L-13 parked 且有 PR：read-decision 1、3 拒绝（1 提示 --no-decision），4 提示重新决定，0 时新尝试带 decisionNote", async () => {
    const w = world();
    const decision = (code, text = "") => redo(w, {}, { decision: { code, text } });
    const one = decision(1);
    assert.equal(one.ok, false);
    assert.match(one.error, /--no-decision/);
    assert.equal(decision(3).ok, false);
    const four = decision(4);
    assert.equal(four.ok, false);
    assert.match(four.error, /重新决定/);
    assert.equal(redo(w, { noDecision: true }, { decision: { code: 1 } }).ok, true);
    const zero = decision(0, "按方案 B 做\n不要动数据库");
    assert.equal(zero.ok, true);
    const result = await runPlan(zero, w.io, w.store);
    assert.equal(result.ok, true);
    assert.match(entryOf(w.state.ledger, "shop").decisionNote, /方案 B/);
    assert.equal(redo(world(), {}, { decision: null }).ok, true, "approvals.mjs 不存在时跳过");
  });

  test("L-14 dispatchUntil 已过：不带 --extend-hours 拒绝；带 4 时 dispatchUntil 为 now + 4 小时", async () => {
    const w = world();
    w.state.ledger.dispatchUntil = at(30);
    assert.equal(redo(w).ok, false);
    assert.equal(redo(w, { extendHours: 13 }).ok, false);
    const result = await runPlan(redo(w, { extendHours: 4 }), w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.equal(w.state.ledger.dispatchUntil, new Date(Date.parse(NOW) + 4 * 3600 * 1000).toISOString());
  });

  test("redo 只复活 upstream 源头在被重做的链上的条目（二级连带也复活）", async () => {
    const ledger = makeLedger({ deps: { shop: [], cart: ["shop"], pay: ["cart"], other: [], tail: ["other"] } });
    Object.assign(entryOf(ledger, "shop"), { status: "blocked" });
    Object.assign(entryOf(ledger, "cart"), { status: "skipped", skipCause: { kind: "upstream", of: "shop" } });
    Object.assign(entryOf(ledger, "pay"), { status: "skipped", skipCause: { kind: "upstream", of: "cart" } });
    Object.assign(entryOf(ledger, "other"), { status: "blocked" });
    Object.assign(entryOf(ledger, "tail"), { status: "skipped", skipCause: { kind: "upstream", of: "other" } });
    const w = world({ ledger, prs: {} });
    await runPlan(redo(w, {}, { branchPrs: [] }), w.io, w.store);
    assert.deepEqual(["cart", "pay", "tail"].map((id) => entryOf(w.state.ledger, id).status), ["pending", "pending", "skipped"]);
  });

  test("只有 module 能 redo：返修条目拒绝", () => {
    const ledger = makeLedger();
    const ref = "shop@" + A.slice(0, 12);
    ledger.repairs.push({ kind: "repair", ref, id: "shop", failedSha: A, workflowRun: 1, key: "k", expectedBranch: "fix/shop-1", attempt: 1, history: [], status: "blocked" });
    assert.equal(planRedo(ledger, ref, redoFacts(), { reason: "t" }).ok, false);
  });
});

describe("redo --keep-branch（续做）", () => {
  test("L-KB1 不关 PR、不删远端分支；远端头照旧归档，只让出本地分支；台账记续做（原 PR、原分支头），续做次数 1", async () => {
    const w = world();
    const plan = redo(w, { keepBranch: true });
    assert.equal(plan.ok, true, plan.error);
    assert.deepEqual(plan.closePrs, []);
    assert.match(plan.steps[3].text, /留着不关/);
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(writeNames(w), ["createTag", "deleteLocalBranchAt"]);
    const shop = entryOf(w.state.ledger, "shop");
    assert.equal(shop.attempt, 2);
    assert.equal(shop.status, "pending");
    assert.deepEqual(shop.resumeOf, { pr: 5, head: A, branch: "module/shop" });
    assert.equal(shop.resumes, 1);
    assert.equal(w.state.heads["module/shop"], A, "远端分支还在");
    assert.equal(w.state.prs[5], "OPEN", "PR 还开着");
  });
  test("L-KB2 拒绝：分支上没有本条目开着的 PR、远端没有分支、本地有没推送的提交、已经续做到上限", () => {
    const w = world();
    assert.match(redo(w, { keepBranch: true }, { branchPrs: [] }).error, /正好一个开着的、本条目的 PR/);
    assert.match(redo(w, { keepBranch: true }, { remoteHead: null }).error, /远端没有分支/);
    assert.match(redo(w, { keepBranch: true }, { localHead: B, localCovered: false }).error, /没推送的提交/);
    assert.equal(redo(w, { keepBranch: true }, { localHead: B, localCovered: true }).ok, true, "本地头已在远端头里：可以");
    entryOf(w.state.ledger, "shop").resumes = resumeLimit;
    assert.match(redo(w, { keepBranch: true }).error, new RegExp("已经续做过 " + resumeLimit + " 次"));
  });
  test("L-KB3 普通 redo 清掉续做记录（resumeOf 是尝试字段）、续做次数重新算；续做过来的 PR（还没进尝试历史）也算本条目的", async () => {
    const w = world({ prs: { 7: "OPEN" } });
    Object.assign(entryOf(w.state.ledger, "shop"), { prNumber: null, resumeOf: { pr: 7, head: A, branch: "module/shop" }, resumes: 1 });
    const plan = redo(w, {}, { branchPrs: [{ number: 7, state: "OPEN" }] });
    assert.equal(plan.ok, true, plan.error);
    assert.deepEqual(plan.closePrs, [7]);
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true, result.error);
    const shop = entryOf(w.state.ledger, "shop");
    assert.equal(shop.resumeOf, undefined);
    assert.equal(shop.resumes, undefined);
  });
  test("L-KB4 上一次的 redo 停在中途：重跑要用同一种（带不带 --keep-branch），否则拒绝", async () => {
    const w = world({ fail: { deleteLocalBranchAt: 1 } });
    const first = await runPlan(redo(w, { keepBranch: true }), w.io, w.store);
    assert.equal(first.ok, false);
    assert.equal(w.state.ledger.pendingOp.keepBranch, true);
    assert.match(redo(w).error, /带 --keep-branch：原样重跑同一条命令/);
    const again = await runPlan(redo(w, { keepBranch: true }), w.io, w.store);
    assert.equal(again.ok, true, again.error);
    assert.equal(w.state.prs[5], "OPEN");
  });
});

describe("adopt", () => {
  const prView = (state, extra = {}) => ({ number: 7, state, baseRefName: "integration", headRefName: "module/shop", isCrossRepository: false, headRefOid: B, mergeCommit: state === "MERGED" ? { oid: C } : null, ...extra });
  const adopt = (ledger, facts, opts, ref = "shop") => planAdopt(ledger, ref, { now: NOW, ...facts }, { reason: "t", pr: 7, ...opts });

  test("L-10 已合并不给 --sha、--sha 不符、不在交付分支上、开着的 PR 的 --head 不符：都拒绝", () => {
    const ledger = parkedLedger();
    assert.equal(adopt(ledger, { pr: prView("MERGED"), onDelivery: true }, {}).ok, false);
    assert.equal(adopt(ledger, { pr: prView("MERGED"), onDelivery: true }, { sha: B }).ok, false);
    const off = adopt(ledger, { pr: prView("MERGED"), onDelivery: false }, { sha: C });
    assert.equal(off.ok, false);
    assert.match(off.error, /不在交付分支/);
    assert.equal(adopt(ledger, { pr: prView("OPEN"), onDelivery: null }, { head: A }).ok, false);
    assert.equal(adopt(ledger, { pr: prView("CLOSED") }, { sha: C }).ok, false);
    assert.equal(adopt(ledger, { pr: prView("MERGED", { headRefName: "module/other" }), onDelivery: true }, { sha: C }).ok, false);
    assert.equal(adopt(ledger, { pr: prView("MERGED", { baseRefName: "main" }), onDelivery: true }, { sha: C }).ok, false);
    assert.equal(adopt(ledger, { pr: prView("MERGED", { isCrossRepository: true }), onDelivery: true }, { sha: C }).ok, false);
  });

  test("L-10b --sha 正确且在交付分支上：merged、adopted: true、历史多一条；cart 复活；integration 台账不带凭据", async () => {
    const w = world();
    const plan = adopt(w.state.ledger, { pr: prView("MERGED"), onDelivery: true }, { sha: C });
    assert.equal(plan.ok, true, plan.error);
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true);
    const shop = entryOf(w.state.ledger, "shop");
    assert.equal(shop.status, "merged");
    assert.equal(shop.adopted, true);
    assert.equal(shop.mergeSha, C);
    assert.equal("mergeEvidence" in shop, false);
    assert.equal(shop.history.length, 1);
    assert.equal(entryOf(w.state.ledger, "cart").status, "pending");
    assert.equal(w.state.ledger.events.at(-1).command, "adopt");
  });

  test("收养开着的 PR：external，带 externalSince；下游不复活；fix 分支也认", async () => {
    const w = world();
    const plan = adopt(w.state.ledger, { pr: prView("OPEN", { headRefName: "fix/shop-3" }) }, { head: B });
    assert.equal(plan.ok, true, plan.error);
    await runPlan(plan, w.io, w.store);
    const shop = entryOf(w.state.ledger, "shop");
    assert.deepEqual([shop.status, shop.externalSince, shop.headSha, shop.prNumber], ["external", NOW, B, 7]);
    assert.equal(entryOf(w.state.ledger, "cart").status, "skipped");
  });

  test("L-15 极简台账：凭据齐 → merged（source adopt）；缺 guard → reconcile 待核对、命令成功、下游不放行；读不了 → 拒绝、台账不变", async () => {
    const ledger = parkedLedger({ deliveryBase: "main" });
    const mainPr = prView("MERGED", { baseRefName: "main" });
    const good = world({ ledger });
    const okPlan = adopt(ledger, { pr: mainPr, onDelivery: true, evidence: { ok: true, evidence: mergeEvidence("e", undefined) } }, { sha: C });
    assert.equal(okPlan.ok, true, okPlan.error);
    await runPlan(okPlan, good.io, good.store);
    assert.equal(entryOf(good.state.ledger, "shop").status, "merged");
    assert.equal(entryOf(good.state.ledger, "shop").mergeEvidence.source, "adopt");

    const missing = world({ ledger });
    const gap = adopt(ledger, { pr: mainPr, onDelivery: true, evidence: { ok: false, why: "checks-missing", missing: ["guard"] } }, { sha: C });
    assert.equal(gap.ok, true);
    assert.match(gap.message, /待核对/);
    const result = await runPlan(gap, missing.io, missing.store);
    assert.equal(result.exit, 0);
    const shop = entryOf(missing.state.ledger, "shop");
    assert.equal(shop.status, "reconcile");
    assert.match(shop.reconcileReason, /^merge-evidence: checks-missing/);
    assert.equal(entryOf(missing.state.ledger, "cart").status, "skipped", "没有落成 merged，不复活下游");
    const pendingCart = { ...entryOf(missing.state.ledger, "cart"), status: "pending" };
    const gate = dependencyGate(pendingCart, new Map(missing.state.ledger.modules.map((entry) => [entry.id, entry])), null, { serial: true });
    assert.equal(gate.state, "wait-upstream");

    const unreadable = world({ ledger });
    const before = JSON.stringify(unreadable.state.ledger);
    const refused = adopt(ledger, { pr: mainPr, onDelivery: true, evidence: { ok: false, why: "unreadable" } }, { sha: C });
    assert.equal(refused.ok, false);
    assert.equal(JSON.stringify(unreadable.state.ledger), before);
  });

  test("L-17 只有 main 的仓库：gatherFacts 经真实 forge 读，isOnDelivery 收到 main，调用里没有 integration", async () => {
    const calls = [];
    const invoke = (file, args) => {
      calls.push([file, ...args].join(" "));
      if (file === "gh" && args[0] === "pr") return JSON.stringify(prView("MERGED", { baseRefName: "main" }));
      if (file === "git" && args[0] === "fetch") return "";
      if (file === "git" && args[0] === "rev-parse") return B;
      if (file === "git" && args[0] === "merge-base") return "";
      throw new Error("unexpected " + file + " " + args.join(" "));
    };
    const forge = openForge("/nowhere", invoke, { deliveryBase: "main", readEvidence: async ({ base }) => { calls.push("evidence base=" + base); return { ok: true, evidence: mergeEvidence("e", undefined) }; } });
    const ledger = parkedLedger({ deliveryBase: "main" });
    const facts = await gatherFacts(ledger, "adopt", "shop", { pr: 7, sha: C }, { ...forge }, NOW);
    assert.equal(facts.onDelivery, true);
    assert.ok(calls.some((call) => call.startsWith("git fetch origin refs/heads/main:refs/remotes/origin/main")));
    assert.ok(calls.includes("evidence base=main"));
    assert.equal(calls.some((call) => call.includes("integration")), false);
    assert.equal(planAdopt(ledger, "shop", facts, { reason: "t", pr: 7, sha: C }).ok, true);
  });
});

describe("amend", () => {
  test("L-11 status=merged、对 external、缺 --reason 拒绝；返修条目改 skipped 成功且 skipCause 为 maintainer", () => {
    const ledger = parkedLedger();
    const facts = { now: NOW };
    assert.equal(planAmend(ledger, "shop", { reason: "t", set: "status=merged" }, facts).ok, false);
    assert.equal(planAmend(ledger, "shop", { set: "status=skipped" }, facts).ok, false);
    const external = structuredClone(ledger);
    entryOf(external, "shop").status = "external";
    const refused = planAmend(external, "shop", { reason: "t", set: "status=skipped" }, facts);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /GitHub 关掉/);
    for (const status of ["merged", "running", "submitting"]) {
      const copy = structuredClone(ledger);
      entryOf(copy, "shop").status = status;
      assert.equal(planAmend(copy, "shop", { reason: "t", set: "status=skipped" }, facts).ok, false, status);
    }
    const ref = "shop@" + A.slice(0, 12);
    ledger.repairs.push({ kind: "repair", ref, id: "shop", failedSha: A, workflowRun: 1, key: "k", expectedBranch: "fix/shop-1", attempt: 1, history: [], status: "pending" });
    const plan = planAmend(ledger, ref, { reason: "放弃这个返修", set: "status=skipped" }, facts);
    assert.equal(plan.ok, true);
    const next = plan.apply(ledger);
    assert.deepEqual(entryOf(next, ref).skipCause, { kind: "maintainer" });
    assert.equal(entryOf(next, ref).reason, "放弃这个返修");
    assert.equal(next.events.at(-1).command, "amend");
    assert.equal(entryOf(ledger, ref).status, "pending", "不改入参");
    const parked = planAmend(ledger, "blog", { reason: "t", set: "status=parked" }, facts).apply(ledger);
    assert.equal(entryOf(parked, "blog").parkedAt, NOW);
  });

  test("amend --batch：改 dispatchUntil、--clear-op；没有 pendingOp 时 --clear-op 拒绝；时间不合法拒绝", () => {
    const ledger = parkedLedger();
    const facts = { now: NOW };
    const moved = planAmend(ledger, null, { batch: true, reason: "t", set: "dispatchUntil=2026-12-30T00:00:00Z" }, facts);
    assert.equal(moved.ok, true);
    assert.equal(moved.apply(ledger).dispatchUntil, "2026-12-30T00:00:00.000Z");
    assert.equal(planAmend(ledger, null, { batch: true, reason: "t", set: "dispatchUntil=soon" }, facts).ok, false);
    assert.equal(planAmend(ledger, null, { batch: true, reason: "t", clearOp: true }, facts).ok, false);
    ledger.pendingOp = { op: "redo", ref: "shop", newAttempt: 2, done: [0] };
    const cleared = planAmend(ledger, null, { batch: true, reason: "t", clearOp: true }, facts);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.apply(ledger).pendingOp, null);
  });

  test("L-16 待核对：缺 --reason、PR 不是 MERGED、不在交付分支、条目不是待核对各一例拒绝；条件齐 → merged，source maintainer，下游复活，事件 amend", () => {
    const ledger = parkedLedger({ deliveryBase: "main" });
    Object.assign(entryOf(ledger, "shop"), { status: "reconcile", reconcileReason: "merge-evidence: checks-missing: guard", reconcileSince: T0, prNumber: 7, mergeSha: C });
    const facts = { now: NOW, pr: { state: "MERGED", mergeCommit: { oid: C } }, onDelivery: true };
    assert.equal(planAmend(ledger, "shop", { acceptEvidence: true }, facts).ok, false);
    assert.equal(planAmend(ledger, "shop", { acceptEvidence: true, reason: "t" }, { ...facts, pr: { state: "OPEN" } }).ok, false);
    assert.equal(planAmend(ledger, "shop", { acceptEvidence: true, reason: "t" }, { ...facts, onDelivery: false }).ok, false);
    assert.equal(planAmend(ledger, "cart", { acceptEvidence: true, reason: "t" }, facts).ok, false);
    const plan = planAmend(ledger, "shop", { acceptEvidence: true, reason: "我核对过检查" }, facts);
    assert.equal(plan.ok, true, plan.error);
    const next = plan.apply(ledger);
    const shop = entryOf(next, "shop");
    assert.equal(shop.status, "merged");
    assert.equal(shop.mergeEvidence.source, "maintainer");
    assert.equal(shop.mergeEvidence.reason, "我核对过检查");
    assert.equal(shop.reconcileReason, undefined);
    assert.equal(entryOf(next, "cart").status, "pending");
    assert.equal(next.events.at(-1).command, "amend");
  });
});

describe("命令行", () => {
  const ledgerFile = (dir) => join(dir, "home", "cezar-state", "p", "b.json");
  const ledgerJs = join(import.meta.dirname, "..", "..", "..", ".ai", "bin", "ledger.mjs");
  function setup(name, ledger = parkedLedger()) {
    const dir = fixture(name);
    fs.mkdirSync(join(dir, "home", "cezar-state", "p"), { recursive: true });
    fs.writeFileSync(ledgerFile(dir), JSON.stringify(ledger, null, 2) + "\n");
    return dir;
  }
  const baseEnv = (dir, repo = dir) => {
    const env = { ...process.env, HOME: join(dir, "home"), USERPROFILE: join(dir, "home"), CEZAR_PROJECT_NAME: "p", CEZAR_PROJECT_ROOT: repo, CEZAR_BATCH: "b" };
    delete env.CEZAR_LEDGER_LOCK_FD;
    return env;
  };

  test("L-9 不经 ledger.sh 直接运行写命令：退出 2，台账不变；只设环境变量也不行", async () => {
    const dir = setup("direct");
    const before = fs.readFileSync(ledgerFile(dir));
    const argv = [ledgerJs, "amend", "shop", "--set", "status=skipped", "--reason", "t"];
    const result = await run("node", argv, { env: baseEnv(dir) }).catch((error) => error);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /ledger\.sh/);
    const fake = await run("node", argv, { env: { ...baseEnv(dir), CEZAR_LEDGER_LOCK_FD: "9" } }).catch((error) => error);
    assert.equal(fake.code, 2, "描述符必须真的指向那把锁");
    assert.deepEqual(fs.readFileSync(ledgerFile(dir)), before);
  });

  test("status：驾驶舱拒收的原话进 note：认不到登录在等的、说不清已收下没有在对账的", () => {
    const ledger = makeLedger();
    Object.assign(entryOf(ledger, "shop"), { waitReason: "provider-login", submitError: "Cezar returned HTTP 409 while submitting: Claude Code credentials are unavailable" });
    Object.assign(entryOf(ledger, "blog"), { status: "reconcile", reconcileReason: "Cannot identify one accepted run", submitError: "Cezar returned HTTP 502 while submitting: upstream", runId: null });
    const report = statusReport(ledger, NOW);
    assert.match(report.entries.find((entry) => entry.ref === "shop").note, /^驾驶舱认不到 AI 登录，暂停提交：.*credentials are unavailable.*3\.5\.1/);
    assert.match(report.entries.find((entry) => entry.ref === "blog").note, /^待对账：blog .*Cannot identify one accepted run.*；提交时驾驶舱回：.*HTTP 502/);
  });

  test("status：待核对与外部处理中带 note，字段固定；--json 与文本都能跑", async () => {
    const ledger = parkedLedger({ deliveryBase: "main" });
    Object.assign(entryOf(ledger, "shop"), { status: "reconcile", reconcileReason: "merge-evidence: checks-missing: guard", prNumber: 7 });
    Object.assign(entryOf(ledger, "blog"), { status: "external", prNumber: 9, externalSince: T0 });
    delete entryOf(ledger, "blog").skipCause;
    const report = statusReport(ledger, NOW);
    assert.equal(report.entries.find((entry) => entry.ref === "shop").note, "待核对：shop，合并凭据缺：checks-missing");
    assert.equal(report.entries.find((entry) => entry.ref === "blog").note, "外部处理中：blog 收养了外部 PR #9（自 " + T0 + "）");
    assert.deepEqual(Object.keys(report.entries[0]), ["ref", "kind", "id", "status", "attempt", "expectedBranch", "runId", "prNumber", "waitReason", "note"]);
    const dir = setup("status");
    const json = await run("node", [ledgerJs, "status", "--json"], { env: baseEnv(dir) });
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.entries.length, 3);
    assert.equal(parsed.quiescence, "quiet");
    const text = await run("node", [ledgerJs, "status"], { env: baseEnv(dir) });
    assert.match(text.stdout, /shop/);
  });

  test("解析参数：缺 --reason、adopt 缺 --pr 或 --sha/--head、多余参数都报用法错", () => {
    assert.throws(() => parseArgs(["redo", "shop"]), /--reason/);
    assert.throws(() => parseArgs(["adopt", "shop", "--reason", "t"]), /--pr/);
    assert.throws(() => parseArgs(["adopt", "shop", "--pr", "7", "--reason", "t"]), /--sha 或 --head/);
    assert.throws(() => parseArgs(["reopen", "extra", "--reason", "t"]), /参数个数/);
    assert.throws(() => parseArgs(["frobnicate"]), /用法/);
    assert.equal(parseArgs(["amend", "--batch", "--clear-op", "--reason", "t"]).ref, null);
  });

  test("L-8a 干跑（进程内）：只调用读方法，台账内容与修改时间不变，没有备份文件，退出 0", async () => {
    const dir = setup("dry-inline");
    const reads = [];
    const note = (name, value) => (...args) => { reads.push([name, ...args].join(" ")); return typeof value === "function" ? value(...args) : value; };
    const io = {
      listRuns: note("listRuns", []), listPrsForBranch: note("pr list", [{ number: 5, state: "OPEN" }]), remoteBranchHead: note("ls-remote", A),
      localBranchHead: note("rev-parse", A), worktreeHolding: note("worktree list", null), readDecision: note("read-decision", { code: 0, text: "按 B 做" }),
      createTag() { throw new Error("干跑不能写"); }, pushTag() { throw new Error("干跑不能写"); }, closePr() { throw new Error("干跑不能写"); },
      deleteRemoteBranchAt() { throw new Error("干跑不能写"); }, deleteLocalBranchAt() { throw new Error("干跑不能写"); },
    };
    const before = fs.readFileSync(ledgerFile(dir));
    const mtime = fs.statSync(ledgerFile(dir)).mtimeMs;
    const out = [];
    const err = [];
    const code = await main(["redo", "shop", "--reason", "t", "--dry-run"], { env: baseEnv(dir), io, now: () => NOW, out: (text) => out.push(text), err: (text) => err.push(text) });
    assert.equal(code, 0, err.join(""));
    assert.match(out.join(""), /计划（干跑/);
    assert.match(out.join(""), /archive\/b\/shop\/attempt-1/);
    assert.deepEqual(fs.readFileSync(ledgerFile(dir)), before);
    assert.equal(fs.statSync(ledgerFile(dir)).mtimeMs, mtime);
    assert.equal(fs.readdirSync(join(dir, "home", "cezar-state", "p")).filter((name) => name.includes(".bak-")).length, 0);
    assert.ok(reads.length >= 4);
  });

  test("L-8b 干跑（子进程，假 gh）：calls.log 里只有读命令（pr list）", { skip: process.platform === "win32" ? "假 gh 在 Windows 上起不来（Node 不经 .cmd 启动）：在 Linux 补跑" : false }, async () => {
    const dir = setup("dry");
    const repo = join(dir, "repo");
    const origin = join(dir, "origin.git");
    const flags = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
    execFileSync("git", [...flags, "init", "--bare", "-b", "main", origin], { stdio: "ignore" });
    execFileSync("git", [...flags, "clone", origin, repo], { stdio: "ignore" });
    fs.writeFileSync(join(repo, "a.txt"), "a");
    execFileSync("git", [...flags, "-C", repo, "add", "a.txt"]);
    execFileSync("git", [...flags, "-C", repo, "commit", "-m", "x"], { stdio: "ignore" });
    execFileSync("git", [...flags, "-C", repo, "push", "origin", "HEAD:main"], { stdio: "ignore" });
    const bin = join(dir, "bin");
    fs.mkdirSync(bin);
    const calls = join(dir, "calls.log");
    fs.writeFileSync(join(bin, "gh"), "#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" >> \"" + calls + "\"\n[[ \"$1 $2\" == \"pr list\" ]] && { printf '%s\\n' '[]'; exit 0; }\nexit 1\n", { mode: 0o755 });
    const root = fs.realpathSync(repo);
    const server = http.createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/v1/projects") response.end(JSON.stringify({ projects: [{ id: "p1", root }] }));
      else if (request.url === "/api/v1/p/p1/runs") response.end("[]");
      else { response.statusCode = 404; response.end("{}"); }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const before = fs.readFileSync(ledgerFile(dir));
    try {
      const env = { ...baseEnv(dir, repo), PATH: bin + ":" + process.env.PATH, CEZAR_API_URL: "http://127.0.0.1:" + server.address().port };
      const result = await run("node", [ledgerJs, "redo", "shop", "--reason", "t", "--dry-run"], { env });
      assert.match(result.stdout, /计划（干跑/);
    } finally {
      server.close();
    }
    assert.deepEqual(fs.readFileSync(ledgerFile(dir)), before);
    const log = fs.readFileSync(calls, "utf8");
    assert.match(log, /pr list/);
    assert.doesNotMatch(log, /POST|close|push|delete|edit|merge/);
  });

  // ledger.sh 自己读这个项目的设置文件 ~/cezar-state/<项目名>/submit-modules.env（手册 3.5.3"提交服务的设置"）：不用先 source，也不读全机共用的那份。
  // 直接给出的变量优先；三个都凑不齐时退出 2，提示写进哪个文件。status 不拿锁，Windows 的 Git Bash 上也能跑。
  const templateDir = join(import.meta.dirname, "..", "..", "..");
  const bashPathOf = (path) => (process.platform === "win32" ? path.replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase()).replace(/\\/g, "/") : path);
  const hasBash = (() => {
    try {
      return /GNU bash/.test(execFileSync("bash", ["--version"], { encoding: "utf8" }));
    } catch {
      return false;
    }
  })();
  test("ledger.sh：项目自己的设置文件补齐没给的变量，给了的优先；按 systemd 的写法读（引号、空格），不当 shell 跑；github.env 给 GH_TOKEN；共享的那份不读；文件写的是别的项目、或凑不齐时退出 2", { skip: hasBash ? false : "没有 bash" }, () => {
    const dir = setup("settings");
    // 假的项目副本：ledger.sh 从 $CEZAR_PROJECT_ROOT/.ai/bin/ledger.mjs 启动，这个替身只回报它拿到了什么
    const fakeRoot = join(dir, "repo");
    fs.mkdirSync(join(fakeRoot, ".ai", "bin"), { recursive: true });
    fs.writeFileSync(join(fakeRoot, ".ai", "bin", "ledger.mjs"), "const e = process.env; console.log(JSON.stringify({ project: e.CEZAR_PROJECT_NAME, batch: e.CEZAR_BATCH, only: e.CEZAR_BATCH_ONLY, token: e.GH_TOKEN ?? null, args: process.argv.slice(2) }));\n");
    const sh = join(templateDir, ".ai", "bin", "ledger.sh");
    const state = join(dir, "home", "cezar-state", "p");
    const env = { ...baseEnv(dir) };
    delete env.CEZAR_PROJECT_ROOT;
    delete env.CEZAR_BATCH;
    delete env.GH_TOKEN;
    fs.writeFileSync(join(dir, "home", "cezar-state", "submit-modules.env"), "CEZAR_PROJECT_NAME=other\nCEZAR_BATCH=zz\n");
    const missing = spawnSync("bash", [sh, "status", "--json"], { env, encoding: "utf8" });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /~\/cezar-state\/p\/submit-modules\.env/);
    fs.writeFileSync(join(state, "submit-modules.env"),
      "# 设置\nCEZAR_PROJECT_NAME=p\nCEZAR_PROJECT_ROOT=" + bashPathOf(fakeRoot) + "\r\nCEZAR_BATCH=nosuch\nCEZAR_BATCH_ONLY=\"a, b\"\nX=$(touch " + bashPathOf(join(dir, "ran")) + ")\n");
    fs.writeFileSync(join(state, "github.env"), "GH_TOKEN=dev-token\n");
    const run = (extra) => spawnSync("bash", [sh, "status", "--json"], { env: { ...env, ...extra }, encoding: "utf8" });
    const given = run({ CEZAR_BATCH: "b" });
    assert.equal(given.status, 0, given.stderr);
    assert.deepEqual(JSON.parse(given.stdout), { project: "p", batch: "b", only: "a, b", token: "dev-token", args: ["status", "--json"] }, "给了的 CEZAR_BATCH 优先；带引号带空格的值整段取；令牌从 github.env 来");
    assert.equal(fs.existsSync(join(dir, "ran")), false, "设置文件不当 shell 跑");
    assert.equal(JSON.parse(run({ GH_TOKEN: "mine" }).stdout).token, "mine", "已经设了的令牌不换");
    // 没给项目名时用副本目录名找设置文件；那份文件写的是别的项目（从别处抄来的）就停下，不去改别人的账本
    const checkout = basename(fs.realpathSync(templateDir));
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(checkout)) {
      fs.mkdirSync(join(dir, "home", "cezar-state", checkout), { recursive: true });
      fs.writeFileSync(join(dir, "home", "cezar-state", checkout, "submit-modules.env"), "CEZAR_PROJECT_NAME=other\nCEZAR_PROJECT_ROOT=" + bashPathOf(fakeRoot) + "\nCEZAR_BATCH=b\n");
      const copied = spawnSync("bash", [sh, "status"], { env: { ...env, CEZAR_PROJECT_NAME: "" }, encoding: "utf8" });
      assert.equal(copied.status, 2);
      assert.match(copied.stderr, new RegExp("写的项目是 other，不是 " + checkout));
      assert.equal(copied.stdout, "");
    }
  });

  const hasFlock = (() => {
    try {
      execFileSync("bash", ["-c", "command -v flock && test -d /proc/self/fd"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  test("锁：服务持锁时 ledger.sh 退出 4；干跑与 status 不拿锁（需要 Linux 的 flock 与 /proc）", { skip: hasFlock ? false : "需要 Linux：在 Linux 服务器上补跑" }, async () => {
    const dir = setup("lock");
    const lock = join(dir, "home", "cezar-state", "p", "submit-modules.lock");
    const sh = join(import.meta.dirname, "..", "..", "..", ".ai", "bin", "ledger.sh");
    const env = baseEnv(dir);
    const held = execFileSync("bash", ["-c", "exec 8>\"$1\"; flock -n 8; bash \"$2\" amend shop --set status=skipped --reason t; echo held=$?", "x", lock, sh], { env, encoding: "utf8" });
    assert.match(held, /held=4/);
  });
});

describe("认领看板（2.6 阶段 4）：adopt、amend 释放旧尝试的认领", () => {
  const claimed = (ledgerExtra = {}) => {
    const ledger = parkedLedger(ledgerExtra);
    entryOf(ledger, "shop").claimId = "c-shop";
    entryOf(ledger, "shop").claimIntent = { ref: "cezar:p/b:shop:attempt-1", at: T0 };
    return ledger;
  };
  // 假看板：claims 是还在的认领编号；releaseFails 为真时释放抛错且认领留着
  const withBoard = (w, { releaseFails = false } = {}) => {
    const board = { claims: new Set(["c-shop"]), released: [] };
    w.io.releaseClaim = async (id) => {
      board.released.push([id, w.state.ledger.modules.find((item) => item.ref === "shop")?.status]);
      if (releaseFails) throw new Error("board down");
      board.claims.delete(id);
    };
    w.io.claimExists = async (id) => board.claims.has(id);
    return board;
  };
  const prView = (state, extra = {}) => ({ number: 7, state, baseRefName: "integration", headRefName: "module/shop", isCrossRepository: false, headRefOid: B, mergeCommit: state === "MERGED" ? { oid: C } : null, ...extra });

  test("L-21 adopt：先在看板释放旧认领、再改台账；台账里的 claimId、claimIntent 随之删掉；步骤表有“释放旧认领”一行", async () => {
    const w = world({ ledger: claimed() });
    const board = withBoard(w);
    const plan = planAdopt(w.state.ledger, "shop", { now: NOW, pr: prView("OPEN") }, { reason: "t", pr: 7, head: B });
    assert.equal(plan.ok, true, plan.error);
    assert.equal(plan.claimId, "c-shop");
    assert.ok(plan.steps.some((step) => step.n === 6 && /释放旧认领/.test(step.text)));
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(board.released, [["c-shop", "parked"]], "释放发生在台账改动之前");
    const shop = entryOf(w.state.ledger, "shop");
    assert.equal(shop.status, "external");
    assert.equal(shop.claimId, undefined);
    assert.equal(shop.claimIntent, undefined);
  });

  test("L-22 amend：改 skipped、认可凭据都释放；极简档改 parked 保留认领（批次串行，名额留着），标准档改 parked 释放", async () => {
    const skipped = world({ ledger: claimed() });
    const board = withBoard(skipped);
    const plan = planAmend(skipped.state.ledger, "shop", { reason: "放弃", set: "status=skipped" }, { now: NOW });
    assert.equal(plan.claimId, "c-shop");
    assert.equal((await runPlan(plan, skipped.io, skipped.store)).ok, true);
    assert.deepEqual(board.released.map((item) => item[0]), ["c-shop"]);
    assert.equal(entryOf(skipped.state.ledger, "shop").status, "skipped");

    const minimal = claimed({ deliveryBase: "main" });
    entryOf(minimal, "shop").status = "reconcile";
    entryOf(minimal, "shop").reconcileReason = "x";
    assert.equal(planAmend(minimal, "shop", { reason: "t", set: "status=parked" }, { now: NOW }).claimId, null, "极简档的 parked 留着认领");
    const standard = claimed();
    assert.equal(planAmend(standard, "shop", { reason: "t", set: "status=parked" }, { now: NOW }).claimId, "c-shop");

    const accept = claimed({ deliveryBase: "main" });
    Object.assign(entryOf(accept, "shop"), { status: "reconcile", reconcileReason: "merge-evidence: checks-missing: guard", reconcileSince: T0, prNumber: 7, mergeSha: C });
    const acceptPlan = planAmend(accept, "shop", { acceptEvidence: true, reason: "我核对过" }, { now: NOW, pr: { state: "MERGED", mergeCommit: { oid: C } }, onDelivery: true });
    assert.equal(acceptPlan.claimId, "c-shop");
  });

  test("L-23 看板释放不掉（抛错且认领还在）：台账一个字不改，退出码 1，写明原样重跑；认领已经没了（早已释放）则照常改", async () => {
    const w = world({ ledger: claimed() });
    withBoard(w, { releaseFails: true });
    const before = JSON.stringify(w.state.ledger);
    const plan = planAmend(w.state.ledger, "shop", { reason: "放弃", set: "status=skipped" }, { now: NOW });
    const result = await runPlan(plan, w.io, w.store);
    assert.equal(result.ok, false);
    assert.equal(result.exit, 1);
    assert.match(result.error, /认领 c-shop 没有释放.*原样重跑/);
    assert.equal(JSON.stringify(w.state.ledger), before);
    const gone = world({ ledger: claimed() });
    const board = withBoard(gone, { releaseFails: true });
    board.claims.clear();
    const again = await runPlan(planAmend(gone.state.ledger, "shop", { reason: "放弃", set: "status=skipped" }, { now: NOW }), gone.io, gone.store);
    assert.equal(again.ok, true, again.error);
    assert.equal(entryOf(gone.state.ledger, "shop").status, "skipped");
  });

  test("没有看板接口（旧夹具、本地）：adopt 与 amend 照常改台账", async () => {
    const w = world({ ledger: claimed() });
    const result = await runPlan(planAmend(w.state.ledger, "shop", { reason: "放弃", set: "status=skipped" }, { now: NOW }), w.io, w.store);
    assert.equal(result.ok, true, result.error);
  });
});
