// 预览 schema 槽位生命周期的纯函数用例（M5 3.2 第 1 步，P-1 到 P-10）。
// 不连库、不读夹具目录：状态、外部事实、时间全由用例给；"数据库层"用 applyResult 在内存里按 expect 做条件更新来模拟。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkInvariants, DEFAULT_CONFIG, plan } from "../preview-slots.mjs";

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 20, 8, 0, 0);
const sha = (n) => String(n).padStart(40, "0");

function emptyState(size) {
  return {
    slots: Array.from({ length: size }, (_, i) => ({
      slot: "pr_slot_" + String(i + 1).padStart(2, "0"), state: "free", pr: null, sha: null, generation: 0,
      baseSha: null, leaseUntil: null, releasingSince: null,
    })),
    pending: [],
  };
}

function slotOf(state, name) {
  return state.slots.find((s) => s.slot === name);
}

// 模拟数据库层：按 expect 条件更新，登记表的待建头增删。rebuild 不在这里做，由用例决定什么时候完成。
function applyResult(state, result, now) {
  for (const u of result.updates) {
    const row = slotOf(state, u.slot);
    assert.equal(row.state, u.expect.state, u.slot + " 的 expect.state 与现状不符");
    assert.equal(row.generation, u.expect.generation, u.slot + " 的 expect.generation 与现状不符");
    Object.assign(row, u.set);
  }
  for (const op of result.pending) {
    state.pending = state.pending.filter((p) => p.pr !== op.pr);
    if (op.op === "upsert") state.pending.push({ pr: op.pr, sha: op.sha, requestedAt: now });
  }
  return state;
}

// 模拟 rebuildSlot 成功：代际还对得上才置 ready。
function finishRebuild(state, rebuild) {
  const row = slotOf(state, rebuild.slot);
  if (row.state === "building" && row.generation === rebuild.generation && row.sha === rebuild.sha) {
    row.state = "ready";
    row.baseSha = "b".repeat(40);
  }
}

function step(state, input) {
  const result = plan(state, input);
  const again = plan(state, input);
  assert.deepEqual(again, result, "plan 必须是纯函数：相同输入相同输出");
  applyResult(state, result, input.now);
  assert.deepEqual(checkInvariants(state), [], "不变式");
  return result;
}

const prsOf = (entries) => new Map(Object.entries(entries).map(([pr, v]) => [Number(pr), v]));
const runsOf = (entries) => new Map(Object.entries(entries));
const withSlot = (state, name, fields) => Object.assign(slotOf(state, name), fields);
const lastStatus = (result, s) => result.statuses.filter((x) => x.sha === s).at(-1);

const lease = DEFAULT_CONFIG.leaseMinutes * MIN;
const grace = DEFAULT_CONFIG.graceMinutes * MIN;

describe("槽位生命周期（纯函数）", () => {
  test("P-1 同一 PR 连续 21 次 build（旧头运行在下一次请求前已结束）：任一时刻占用不超过 2，最后只剩最新头 ready", () => {
    // 间隔 1 分钟（比宽限期短）：旧头进 releasing，下一次 build 遇到"两代都占着"进 pending；最后过了宽限期由 drain 收尾。
    const state = emptyState(10);
    const runs = new Map();
    let now = T0;
    let peak = 0;
    for (let n = 1; n <= 21; n++) {
      now = T0 + n * MIN;
      for (const s of state.slots) if (s.sha) runs.set(s.sha, "idle");
      const result = step(state, { now, event: { kind: "build", pr: 7, sha: sha(n) }, runs, prs: prsOf({ 7: { open: true, headSha: sha(n) } }) });
      if (result.rebuild) finishRebuild(state, result.rebuild);
      peak = Math.max(peak, state.slots.filter((s) => s.pr === 7).length);
      assert.ok(state.slots.filter((s) => s.pr === 7).length <= 2, "第 " + n + " 次后占用超过 2");
    }
    assert.ok(peak <= 2);
    now += 2 * grace;
    for (const s of state.slots) if (s.sha) runs.set(s.sha, "idle");
    const drained = step(state, { now, event: { kind: "drain" }, runs, prs: prsOf({ 7: { open: true, headSha: sha(21) } }) });
    for (const r of drained.rebuilds) finishRebuild(state, r);
    const held = state.slots.filter((s) => s.pr === 7);
    assert.equal(held.length, 1, JSON.stringify(held));
    assert.equal(held[0].sha, sha(21));
    assert.equal(held[0].state, "ready");
    assert.deepEqual(state.pending, []);
  });

  test("P-1 间隔超过宽限期：旧头直接释放，始终只占 1 个槽位", () => {
    const state = emptyState(10);
    const runs = new Map();
    for (let n = 1; n <= 21; n++) {
      const now = T0 + n * 20 * MIN;
      for (const s of state.slots) if (s.sha) runs.set(s.sha, "idle");
      const result = step(state, { now, event: { kind: "build", pr: 7, sha: sha(n) }, runs, prs: prsOf({ 7: { open: true, headSha: sha(n) } }) });
      if (n > 1) assert.equal(lastStatus(result, sha(n - 1)).description, "released");
      if (result.rebuild) finishRebuild(state, result.rebuild);
      assert.equal(state.slots.filter((s) => s.pr === 7).length, 1);
    }
    assert.equal(state.slots.filter((s) => s.pr === 7)[0].sha, sha(21));
  });

  test("P-2 当前槽位 A（运行 active）遇到新头 B 的 build：A → releasing，B → building", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 3, sha: sha(1), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const result = step(state, {
      now: T0 + 5 * MIN, event: { kind: "build", pr: 3, sha: sha(2), before: sha(1) },
      runs: runsOf({ [sha(1)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(2) } }),
    });
    const a = slotOf(state, "pr_slot_01");
    const b = slotOf(state, "pr_slot_02");
    assert.equal(a.state, "releasing");
    assert.equal(a.releasingSince, T0 + 5 * MIN);
    assert.equal(b.state, "building");
    assert.equal(b.sha, sha(2));
    assert.equal(b.generation, 1);
    assert.deepEqual(result.rebuild, { slot: "pr_slot_02", generation: 1, pr: 3, sha: sha(2) });
    assert.deepEqual(lastStatus(result, sha(1)), { sha: sha(1), state: "error", description: "released" });
    assert.deepEqual(lastStatus(result, sha(2)), { sha: sha(2), state: "pending", description: "building slot=02" });
  });

  test("P-3 A releasing（active）、B ready（active）时新头 C 的 build：不动，C 进 pending，状态 pending", () => {
    const now = T0 + 30 * MIN;
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: now - 20 * MIN, leaseUntil: now });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 3, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: now + lease });
    const before = structuredClone(state);
    const result = step(state, {
      now, event: { kind: "build", pr: 3, sha: sha(3), before: sha(2) },
      runs: runsOf({ [sha(1)]: "active", [sha(2)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(3) } }),
    });
    assert.deepEqual(result.updates, []);
    assert.equal(result.rebuild, null);
    assert.deepEqual(result.pending, [{ op: "upsert", pr: 3, sha: sha(3) }]);
    assert.deepEqual(result.statuses, [{ sha: sha(3), state: "pending", description: "queued: previous heads still running" }]);
    assert.deepEqual(state.slots, before.slots);
    assert.equal(result.capacityEvent, null);
  });

  test("P-4 P-3 之后 A 的运行变 idle 且过了宽限期，drain：A → free；B → releasing；C 分配到槽位", () => {
    const now0 = T0 + 30 * MIN;
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: now0 - 20 * MIN, leaseUntil: now0 });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 3, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: now0 + lease });
    state.pending.push({ pr: 3, sha: sha(3), requestedAt: now0 });
    const now = now0 + 10 * MIN;
    const result = step(state, {
      now, event: { kind: "drain" },
      runs: runsOf({ [sha(1)]: "idle", [sha(2)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(3) } }),
    });
    assert.equal(slotOf(state, "pr_slot_01").state === "free" || slotOf(state, "pr_slot_01").sha === sha(3), true, "A 先被释放，之后可能被 C 重用");
    assert.equal(slotOf(state, "pr_slot_02").state, "releasing");
    const c = state.slots.find((s) => s.sha === sha(3));
    assert.equal(c.state, "building");
    assert.equal(c.pr, 3);
    assert.deepEqual(result.rebuild, { slot: c.slot, generation: c.generation, pr: 3, sha: sha(3) });
    assert.deepEqual(result.pending, [{ op: "delete", pr: 3, sha: sha(3) }]);
    assert.equal(lastStatus(result, sha(1)).description, "released");
    assert.equal(lastStatus(result, sha(2)).description, "released");
    // 释放过的槽位被重新分配时代际加一
    assert.equal(c.generation, 2);
    assert.deepEqual(result.updates.find((u) => u.slot === c.slot).expect, { state: "releasing", generation: 1 });
  });

  test("P-5 同一个 SHA 已 building，重复 build：无 rebuild、无更新", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "building", pr: 3, sha: sha(1), generation: 1, leaseUntil: T0 + lease });
    const result = step(state, {
      now: T0 + MIN, event: { kind: "build", pr: 3, sha: sha(1) },
      runs: runsOf({}), prs: prsOf({ 3: { open: true, headSha: sha(1) } }),
    });
    assert.deepEqual(result.updates, []);
    assert.equal(result.rebuild, null);
    assert.deepEqual(result.rebuilds, []);
    assert.deepEqual(result.pending, []);
  });

  test("P-5b 同一个 SHA 已 ready，重复 build：只续租并发 success（slot、gen、base 前 7 位）", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_03", { state: "ready", pr: 3, sha: sha(1), generation: 4, baseSha: "abcdef0123456789".padEnd(40, "0"), leaseUntil: T0 + 10 * MIN });
    const result = step(state, {
      now: T0 + 5 * MIN, event: { kind: "build", pr: 3, sha: sha(1) },
      runs: runsOf({ [sha(1)]: "idle" }), prs: prsOf({ 3: { open: true, headSha: sha(1) } }),
    });
    assert.equal(result.rebuild, null);
    assert.deepEqual(result.statuses, [{ sha: sha(1), state: "success", description: "slot=03 gen=4 base=abcdef0" }]);
    assert.deepEqual(result.updates, [{ slot: "pr_slot_03", expect: { state: "ready", generation: 4 }, set: { leaseUntil: T0 + 5 * MIN + lease } }]);
  });

  // ── 中断的 building（审查高②）：入口先提交 building 再发状态并重建，提交之后、重建之前中断（状态接口失败、作业取消或超时）会留下已提交的 building。
  const build = DEFAULT_CONFIG.buildMinutes * MIN;
  const stuck = (extra = {}) => {
    const state = emptyState(4);
    // 分配时刻 T0：leaseUntil = T0 + lease。
    withSlot(state, "pr_slot_01", { state: "building", pr: 3, sha: sha(1), generation: 2, leaseUntil: T0 + lease, ...extra });
    return state;
  };
  const open3 = prsOf({ 3: { open: true, headSha: sha(1) } });

  test("B-1 提交后、重建前中断：building 超过期限（PR 打开、e2e 已空闲、租约已过期）时 drain 不再零更新，换新一代重试重建", () => {
    const state = stuck();
    const now = T0 + lease + 5 * MIN; // 租约早已到期，建槽开始于 T0
    const result = step(state, { now, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: open3 });
    assert.deepEqual(result.rebuilds, [{ slot: "pr_slot_01", generation: 3, pr: 3, sha: sha(1) }]);
    assert.deepEqual(result.updates, [{ slot: "pr_slot_01", expect: { state: "building", generation: 2 }, set: { generation: 3, leaseUntil: now + lease } }]);
    assert.deepEqual(result.statuses, [{ sha: sha(1), state: "pending", description: "building slot=01 retry" }]);
    assert.equal(slotOf(state, "pr_slot_01").state, "building", "重试期间仍是 building（唯一索引与不变式不变）");
  });
  test("B-2 期限的边界：差一分钟不重试，正好到期重试；运行状态 unknown 或 active 不影响（重建与运行无关）", () => {
    for (const [run, minutes, expected] of [["idle", DEFAULT_CONFIG.buildMinutes - 1, 0], ["idle", DEFAULT_CONFIG.buildMinutes, 1], ["unknown", DEFAULT_CONFIG.buildMinutes, 1], ["active", DEFAULT_CONFIG.buildMinutes, 1]]) {
      const result = step(stuck(), { now: T0 + minutes * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: run }), prs: open3 });
      assert.equal(result.rebuilds.length, expected, run + " " + minutes);
      if (!expected) assert.deepEqual(result.updates, [], "没到期限：不动");
    }
    assert.equal(build, 20 * MIN);
  });
  test("B-3 同 SHA 重试（build 事件）遇到已超期的 building：接着重建，不是'已在建、不重复'；没超期仍是幂等", () => {
    const fresh = step(stuck(), { now: T0 + 5 * MIN, event: { kind: "build", pr: 3, sha: sha(1) }, runs: runsOf({}), prs: open3 });
    assert.deepEqual([fresh.updates, fresh.rebuilds], [[], []]);
    const state = stuck();
    const result = step(state, { now: T0 + 25 * MIN, event: { kind: "build", pr: 3, sha: sha(1) }, runs: runsOf({}), prs: open3 });
    assert.deepEqual(result.rebuilds.map(({ slot, generation, sha: head }) => [slot, generation, head]), [["pr_slot_01", 3, sha(1)]]);
    assert.equal(result.statuses.filter((x) => x.sha === sha(1)).length, 1, "同一 SHA 只发一条状态");
  });
  test("B-4 重试换了代际：迟到的旧重建（旧代际）核对不过；新一代重建完成后才 ready；重建完成后不再被当作超期", () => {
    const state = stuck();
    const first = step(state, { now: T0 + 30 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: open3 });
    finishRebuild(state, { slot: "pr_slot_01", generation: 2, sha: sha(1) }); // 旧代迟到的完成：被代际挡住
    assert.equal(slotOf(state, "pr_slot_01").state, "building");
    finishRebuild(state, first.rebuilds[0]);
    assert.equal(slotOf(state, "pr_slot_01").state, "ready");
    const after = step(state, { now: T0 + 90 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "active" }), prs: open3 });
    assert.deepEqual(after.rebuilds, []);
  });
  test("B-5 重试又中断：每次超期都换新一代，期限从上一次重试起算（不是反复立即重试）", () => {
    const state = stuck();
    const a = step(state, { now: T0 + 30 * MIN, event: { kind: "drain" }, runs: runsOf({}), prs: open3 });
    assert.equal(a.rebuilds[0].generation, 3);
    const early = step(state, { now: T0 + 40 * MIN, event: { kind: "drain" }, runs: runsOf({}), prs: open3 });
    assert.deepEqual(early.rebuilds, [], "距上一次重试只过 10 分钟");
    const b = step(state, { now: T0 + 51 * MIN, event: { kind: "drain" }, runs: runsOf({}), prs: open3 });
    assert.equal(b.rebuilds[0].generation, 4);
  });
  test("B-6 超期的 building 但 PR 已换头：不重试旧头，让位（e2e 已空闲且静默满宽限期的直接释放，否则 releasing），发 released", () => {
    const quiet = stuck();
    const gone = step(quiet, { now: T0 + lease, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: prsOf({ 3: { open: true, headSha: sha(9) } }) });
    assert.deepEqual(gone.rebuilds, []);
    assert.equal(slotOf(quiet, "pr_slot_01").state, "free");
    assert.deepEqual(lastStatus(gone, sha(1)), { sha: sha(1), state: "error", description: "released" });
    const busy = stuck();
    step(busy, { now: T0 + 25 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(9) } }) });
    assert.equal(slotOf(busy, "pr_slot_01").state, "releasing");
  });
  test("B-7 超期的 building 但 PR 已关闭：走规则 2（releasing，宽限期后释放），不重试；PR 没核实过（没有 prs 项）：保留，不重试", () => {
    const closed = stuck();
    const result = step(closed, { now: T0 + 30 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: prsOf({ 3: { open: false, headSha: sha(1) } }) });
    assert.deepEqual(result.rebuilds, []);
    assert.equal(slotOf(closed, "pr_slot_01").state, "releasing");
    const unverified = stuck();
    const kept = step(unverified, { now: T0 + 30 * MIN, event: { kind: "drain" }, runs: runsOf({}), prs: new Map() });
    assert.deepEqual([kept.updates, kept.rebuilds], [[], []]);
  });
  test("B-8 超期的 building、PR 已换头，而该 PR 已有一个 releasing 的旧头：不能再进 releasing（唯一索引），保持原状等旧头释放", () => {
    const state = stuck();
    withSlot(state, "pr_slot_02", { state: "releasing", pr: 3, sha: sha(0), generation: 1, releasingSince: T0, leaseUntil: T0 + lease });
    const result = step(state, { now: T0 + 25 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "active", [sha(0)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(9) } }) });
    assert.deepEqual([result.updates, result.rebuilds], [[], []]);
  });
  test("B-9 没有租约信息的 building（没法算期限）按已超期处理，不会永久占着；ready 与 releasing 不受 building 期限影响", () => {
    const result = step(stuck({ leaseUntil: null }), { now: T0, event: { kind: "drain" }, runs: runsOf({}), prs: open3 });
    assert.equal(result.rebuilds.length, 1);
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 3, sha: sha(1), generation: 2, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const ready = step(state, { now: T0 + 40 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "active" }), prs: open3 });
    assert.deepEqual(ready.rebuilds, []);
  });
  test("B-10 其他事件也会重试别人超期的 building（任何 plan 都做）；buildMinutes 可配置", () => {
    const state = stuck();
    const other = step(state, { now: T0 + 30 * MIN, event: { kind: "build", pr: 4, sha: sha(4) }, runs: runsOf({}), prs: prsOf({ 3: { open: true, headSha: sha(1) }, 4: { open: true, headSha: sha(4) } }) });
    assert.deepEqual(other.rebuilds.map((r) => [r.pr, r.generation]).sort(), [[3, 3], [4, 1]]);
    const loose = step(stuck(), { now: T0 + 30 * MIN, event: { kind: "drain" }, runs: runsOf({}), prs: open3, config: { buildMinutes: 45 } });
    assert.deepEqual(loose.rebuilds, []);
  });

  test("P-6 PR 关闭，release：当前槽位 → releasing，宽限期内不清空；宽限期过后 drain 才释放", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 3, sha: sha(1), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    state.pending.push({ pr: 3, sha: sha(2), requestedAt: T0 });
    const closed = prsOf({ 3: { open: false, headSha: sha(2) } });
    const result = step(state, { now: T0 + 5 * MIN, event: { kind: "release", pr: 3 }, runs: runsOf({ [sha(1)]: "idle" }), prs: closed });
    assert.equal(slotOf(state, "pr_slot_01").state, "releasing");
    assert.equal(slotOf(state, "pr_slot_01").releasingSince, T0 + 5 * MIN);
    assert.deepEqual(state.pending, [], "该 PR 的待建头一并删掉");
    assert.deepEqual(result.pending, [{ op: "delete", pr: 3, sha: sha(2) }]);
    assert.ok(result.statuses.some((s) => s.sha === sha(1) && s.state === "error"));
    // 宽限期内即使 drain 且运行 idle 也不释放
    const early = step(state, { now: T0 + 10 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: closed });
    assert.deepEqual(early.updates, []);
    // 过了宽限期才释放
    const late = step(state, { now: T0 + 5 * MIN + grace, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs: closed });
    assert.equal(slotOf(state, "pr_slot_01").state, "free");
    assert.equal(slotOf(state, "pr_slot_01").pr, null);
    assert.equal(late.updates[0].set.state, "free");
  });

  test("P-6c PR 关闭时已有一个 releasing 的旧头仍在跑：当前头保持原状（每个 PR 至多 1 个 releasing），旧头释放后的 drain 才把它改为 releasing", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: T0, leaseUntil: T0 + lease });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 3, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const closed = prsOf({ 3: { open: false, headSha: sha(2) } });
    const busy = step(state, { now: T0 + 5 * MIN, event: { kind: "release", pr: 3 }, runs: runsOf({ [sha(1)]: "active", [sha(2)]: "active" }), prs: closed });
    assert.equal(slotOf(state, "pr_slot_02").state, "ready");
    assert.deepEqual(busy.updates.filter((u) => u.set.state), []);
    const next = step(state, { now: T0 + grace + 5 * MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle", [sha(2)]: "idle" }), prs: closed });
    assert.equal(slotOf(state, "pr_slot_01").state, "free");
    assert.ok(["releasing", "free"].includes(slotOf(state, "pr_slot_02").state));
    assert.ok(next.updates.length > 0);
  });

  test("P-6b release 事件迟到而 PR 已重新打开：忽略", () => {
    const state = emptyState(2);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 3, sha: sha(1), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const result = step(state, { now: T0 + MIN, event: { kind: "release", pr: 3 }, runs: runsOf({ [sha(1)]: "idle" }), prs: prsOf({ 3: { open: true, headSha: sha(1) } }) });
    assert.deepEqual(result.updates, []);
  });

  test("P-7 runs 查询失败（unknown）：drain 且兜底时间已过，也不释放", () => {
    const now = T0 + 24 * 60 * MIN;
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: T0, leaseUntil: T0 + lease });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 4, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    withSlot(state, "pr_slot_03", { state: "ready", pr: 5, sha: sha(3), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const prs = prsOf({ 3: { open: true, headSha: sha(9) }, 4: { open: true, headSha: sha(2) }, 5: { open: true, headSha: sha(3) } });
    // 三种"不知道"：查询失败的显式 unknown、整张表没给、该 SHA 缺项
    for (const runs of [runsOf({ [sha(1)]: "unknown", [sha(2)]: "unknown", [sha(3)]: "unknown" }), undefined, runsOf({})]) {
      const result = plan(state, { now, event: { kind: "drain" }, runs, prs });
      assert.deepEqual(result.updates, [], "unknown 不得释放");
      assert.deepEqual(result.statuses, []);
    }
    // 对照：同样的状态，运行确认 idle 就释放（证明上面的"不释放"来自 unknown）
    const idle = plan(state, { now, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle", [sha(2)]: "idle", [sha(3)]: "idle" }), prs });
    assert.deepEqual(idle.updates.map((u) => [u.slot, u.set.state]), [["pr_slot_01", "free"], ["pr_slot_02", "free"], ["pr_slot_03", "free"]]);
  });

  test("P-7b 兜底只对 idle 且租约到期满兜底时长的 ready 槽位生效：差一分钟不释放，active 则续租", () => {
    const state = emptyState(2);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 3, sha: sha(1), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 });
    const fallback = DEFAULT_CONFIG.fallbackMinutes * MIN;
    const prs = prsOf({ 3: { open: true, headSha: sha(1) } });
    assert.deepEqual(plan(state, { now: T0 + fallback, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs }).updates, []);
    assert.equal(plan(state, { now: T0 + fallback + MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle" }), prs }).updates[0].set.state, "free");
    const active = plan(state, { now: T0 + fallback + MIN, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "active" }), prs });
    assert.deepEqual(active.updates[0].set, { leaseUntil: T0 + fallback + MIN + lease });
  });

  test("P-8 全部槽位被 active 运行占用，连续 3 次不同 PR 的 build：3 条进 pending，容量事件 key 相同（同一小时只算一次）", () => {
    const state = emptyState(3);
    const runs = new Map();
    const prs = new Map();
    for (let i = 1; i <= 3; i++) {
      withSlot(state, "pr_slot_0" + i, { state: "ready", pr: i, sha: sha(i), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + 5 * lease });
      runs.set(sha(i), "active");
      prs.set(i, { open: true, headSha: sha(i) });
    }
    const keys = [];
    for (let i = 11; i <= 13; i++) {
      prs.set(i, { open: true, headSha: sha(i) });
      const result = step(state, { now: T0 + (i - 10) * MIN, event: { kind: "build", pr: i, sha: sha(i) }, runs, prs });
      assert.equal(result.rebuild, null);
      assert.deepEqual(result.pending, [{ op: "upsert", pr: i, sha: sha(i) }]);
      assert.deepEqual(result.statuses, [{ sha: sha(i), state: "pending", description: "No free preview schema slot" }]);
      assert.ok(result.capacityEvent, "每次排队都带容量事件，由数据库层按 key 去重");
      assert.match(result.capacityEvent.summary, /No free preview schema slot/);
      keys.push(result.capacityEvent.key);
    }
    assert.deepEqual(state.pending.map((p) => p.pr), [11, 12, 13]);
    assert.equal(new Set(keys).size, 1);
    assert.equal(keys[0], "exhausted:2026-12-20T08");
    // 跨过整点后 key 换新
    const later = plan(state, { now: T0 + 61 * MIN, event: { kind: "build", pr: 14, sha: sha(14) }, runs, prs: prsOf({ 14: { open: true, headSha: sha(14) } }) });
    assert.equal(later.capacityEvent.key, "exhausted:2026-12-20T09");
    // 已活跃的三个 PR 仍保有各自的槽位
    assert.deepEqual(state.slots.map((s) => [s.pr, s.state]), [[1, "ready"], [2, "ready"], [3, "ready"]]);
  });

  test("P-8b 排队中的头在 drain 里按 requestedAt 先后拿到空出来的槽位，拿不到的保持排队、不重复发状态", () => {
    const state = emptyState(2);
    withSlot(state, "pr_slot_01", { state: "ready", pr: 1, sha: sha(1), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + 5 * lease });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 2, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + 5 * lease });
    state.pending.push({ pr: 12, sha: sha(12), requestedAt: T0 + 2 * MIN }, { pr: 11, sha: sha(11), requestedAt: T0 + MIN });
    const prs = prsOf({ 1: { open: false, headSha: sha(1) }, 2: { open: true, headSha: sha(2) }, 11: { open: true, headSha: sha(11) }, 12: { open: true, headSha: sha(12) } });
    // PR 1 关闭后过了宽限期且运行结束：释放出一个槽位，先排队的 11 拿到，12 继续排
    state.slots[0].state = "releasing";
    state.slots[0].releasingSince = T0;
    const result = step(state, { now: T0 + 3 * MIN + grace, event: { kind: "drain" }, runs: runsOf({ [sha(1)]: "idle", [sha(2)]: "active" }), prs });
    assert.equal(state.slots.find((s) => s.sha === sha(11)).state, "building");
    assert.deepEqual(state.pending.map((p) => p.pr), [12]);
    assert.equal(result.rebuilds.length, 1);
    assert.ok(!result.statuses.some((s) => s.sha === sha(12)), "12 一直在排队，不重复发状态");
    assert.ok(result.capacityEvent);
  });

  test("P-9 乱序：B 的 build 先到，before = A 的旧事件后到：旧事件被'PR 当前头不是它'挡住", () => {
    const state = emptyState(4);
    const prs = prsOf({ 3: { open: true, headSha: sha(2) } });
    const first = step(state, { now: T0, event: { kind: "build", pr: 3, sha: sha(2), before: sha(1) }, runs: runsOf({}), prs });
    finishRebuild(state, first.rebuild);
    const snapshot = structuredClone(state);
    const late = step(state, { now: T0 + MIN, event: { kind: "build", pr: 3, sha: sha(1) }, runs: runsOf({ [sha(2)]: "active" }), prs });
    assert.equal(late.rebuild, null);
    assert.deepEqual(late.statuses, []);
    assert.deepEqual(late.pending, []);
    assert.deepEqual(late.updates.filter((u) => Object.keys(u.set).some((k) => k !== "leaseUntil")), []);
    assert.deepEqual(state.slots.map(({ leaseUntil, ...rest }) => rest), snapshot.slots.map(({ leaseUntil, ...rest }) => rest));
  });

  test("没核实过的 PR 不分配槽位；已关闭的 PR 收到晚到的 build 也不分配", () => {
    const state = emptyState(2);
    assert.deepEqual(plan(state, { now: T0, event: { kind: "build", pr: 3, sha: sha(1) }, runs: new Map(), prs: new Map() }).rebuilds, []);
    const closed = plan(state, { now: T0, event: { kind: "build", pr: 3, sha: sha(1) }, runs: new Map(), prs: prsOf({ 3: { open: false, headSha: sha(1) } }) });
    assert.deepEqual([closed.updates, closed.rebuilds, closed.statuses, closed.pending], [[], [], [], []]);
  });

  test("同一个 SHA 已占着别的槽位（强推回旧头）：不占第二个，排队等它释放", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: T0, leaseUntil: T0 + lease });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 3, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    const result = step(state, { now: T0 + MIN, event: { kind: "build", pr: 3, sha: sha(1) }, runs: runsOf({ [sha(1)]: "active", [sha(2)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(1) } }) });
    assert.equal(result.rebuild, null);
    assert.deepEqual(state.pending.map((p) => p.sha), [sha(1)]);
  });

  test("新头取代排队中的旧头：旧头发 error，PR 仍只留一条待建头", () => {
    const state = emptyState(4);
    withSlot(state, "pr_slot_01", { state: "releasing", pr: 3, sha: sha(1), generation: 1, releasingSince: T0, leaseUntil: T0 + lease });
    withSlot(state, "pr_slot_02", { state: "ready", pr: 3, sha: sha(2), generation: 1, baseSha: "b".repeat(40), leaseUntil: T0 + lease });
    state.pending.push({ pr: 3, sha: sha(3), requestedAt: T0 });
    const result = step(state, { now: T0 + MIN, event: { kind: "build", pr: 3, sha: sha(4) }, runs: runsOf({ [sha(1)]: "active", [sha(2)]: "active" }), prs: prsOf({ 3: { open: true, headSha: sha(4) } }) });
    assert.deepEqual(state.pending.map((p) => p.sha), [sha(4)]);
    assert.equal(lastStatus(result, sha(3)).state, "error");
    assert.equal(lastStatus(result, sha(4)).state, "pending");
  });

  test("非法输入：未知事件类型、now 不是数字都抛错", () => {
    assert.throws(() => plan(emptyState(1), { now: T0, event: { kind: "bogus" } }), /Unknown event kind/);
    assert.throws(() => plan(emptyState(1), { now: "x", event: { kind: "drain" } }), /numeric now/);
  });

  test("P-10 任意随机事件序列（固定种子，200 步）：每步都满足不变式，更新的 expect 都对得上，plan 是纯函数", () => {
    let seed = 20261220;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (list) => list[Math.floor(random() * list.length)];
    const state = emptyState(6);
    const prState = new Map();
    for (let pr = 1; pr <= 5; pr++) prState.set(pr, { open: true, headSha: sha(pr * 1000), n: 0 });
    const sawKinds = new Set();
    let now = T0;
    let counter = 1;
    let twoGenerations = 0;
    let retries = 0;
    for (let i = 0; i < 200; i++) {
      now += Math.floor(random() * 12) * MIN;
      // 外部事实：每个出现过的 SHA 随机 active / idle / unknown（active 偏多，逼出"两代都忙"）
      const runs = new Map();
      for (const s of state.slots) if (s.sha) runs.set(s.sha, random() < 0.5 ? "active" : random() < 0.6 ? "idle" : "unknown");
      for (const p of state.pending) runs.set(p.sha, "idle");
      const prs = new Map([...prState].map(([pr, v]) => [pr, { open: v.open, headSha: v.headSha }]));
      const pr = pick([...prState.keys()]);
      const roll = random();
      let event;
      if (roll < 0.55) {
        const info = prState.get(pr);
        if (!info.open) { info.open = true; }
        info.n += 1;
        info.headSha = sha(pr * 1000 + info.n + counter++ * 100000);
        event = { kind: "build", pr, sha: info.headSha, before: null };
      } else if (roll < 0.65) {
        prState.get(pr).open = false;
        event = { kind: "release", pr };
        prs.set(pr, { open: false, headSha: prState.get(pr).headSha });
      } else if (roll < 0.75) {
        // 迟到的旧事件：用一个不是当前头的 SHA
        event = { kind: "build", pr, sha: sha(pr * 1000 + 999999), before: null };
      } else {
        event = { kind: "drain" };
      }
      prs.clear();
      for (const [p, v] of prState) prs.set(p, { open: v.open, headSha: v.headSha });
      sawKinds.add(event.kind);
      const result = step(state, { now, event, runs, prs });
      retries += result.statuses.filter((x) => / retry$/.test(x.description)).length;
      for (const r of result.rebuilds) if (random() < 0.8) finishRebuild(state, r);
      // 重建失败的槽位按 plan 之外的路径回到 free（数据库层 applyPlan 的失败路径）
      for (const s of state.slots) {
        if (s.state === "building" && random() < 0.05) Object.assign(s, { state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null });
      }
      for (const [prNo] of prState) {
        const held = state.slots.filter((s) => s.pr === prNo).map((s) => s.state);
        if (held.includes("releasing") && (held.includes("ready") || held.includes("building"))) twoGenerations++;
      }
      assert.ok(state.slots.every((s) => s.generation >= 0));
    }
    assert.deepEqual([...sawKinds].sort(), ["build", "drain", "release"]);
    assert.ok(twoGenerations > 0, "随机序列里要真的出现过'当前头加一个 releasing 旧头'，否则这条用例没有覆盖两代并存");
    assert.ok(retries > 0, "随机序列里要真的出现过超期 building 的重试（重建没完成的占 20%），否则这条用例没有覆盖中断的 building");
  });
});
