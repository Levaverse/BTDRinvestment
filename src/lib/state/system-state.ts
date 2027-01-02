import type { Queryable } from "@/lib/db/types";
import { toSystemState, type SystemState } from "@/lib/contracts/system-state";
import { pauseSeenAtOf } from "@/lib/contracts/command";
import { pauseSnapshot, pauseSnapshotOf } from "@/lib/contracts/pause-snapshot";
import { lockFollowGate } from "@/lib/contracts/follow-gate";

// 改暂停和模式的唯一入口（plan 1.5、W-03）。
//   暂停只能自动升级（none → buy → all），不能自动降级；恢复必须带一条已核验、还没执行的"恢复"指令，
//   指令里的暂停快照（src/lib/contracts/pause-snapshot.ts）必须和当前状态一致；恢复时记下已知晓的红线。
//   模式与跟投开关只由发起人在服务器上运行脚本切换（actor 为 operator，scripts/runner/set-mode.sh、set-follow.sh）。
export type Actor = "auto" | "owner" | "operator";
export type TransitionRequest =
  | { kind: "pause"; scope: string; level: "buy" | "all"; reason: string; actor: Actor; flag?: string; basis?: string; commandId?: string; producedBy: string; now: Date }
  | { kind: "resume"; scope: string; commandId: string; actor: Actor; producedBy: string; now: Date }
  | { kind: "mode"; scope: string; to: SystemState["mode"]; actor: Actor; reason: string; producedBy: string; now: Date }
  | { kind: "follow-switch"; scope: string; to: SystemState["followSwitch"]; actor: Actor; reason: string; producedBy: string; now: Date };

export type TransitionResult = { ok: true; changed: boolean; state: SystemState } | { ok: false; reason: string; state: SystemState };

const RANK = { none: 0, buy: 1, all: 2 } as const;

/** 读状态；这个范围还没有状态行时按默认（watch、不暂停、开关关闭）建一行。 */
export async function loadState(db: Queryable, scope: string, producedBy: string, lock = false): Promise<SystemState> {
  await db.query("insert into system_state (scope, produced_by, updated_by) values ($1, $2, $2) on conflict (scope) do nothing", [scope, producedBy]);
  const row = (await db.query<Record<string, unknown>>(`select * from system_state where scope = $1${lock ? " for update" : ""}`, [scope])).rows[0];
  if (!row) throw new Error("读不到系统状态");
  return toSystemState(scope, row);
}

async function record(db: Queryable, scope: string, producedBy: string, kind: string, from: string, to: string, reason: string, actor: Actor, commandId: string | null) {
  await db.query(
    "insert into state_events (scope, produced_by, kind, from_value, to_value, reason, actor, command_id) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [scope, producedBy, kind, from, to, reason, actor, commandId],
  );
}

export async function transition(db: Queryable, req: TransitionRequest): Promise<TransitionResult> {
  // 地基修订 8（F12）：改跟投开关之前先取跟投门禁的排他锁（src/lib/contracts/follow-gate.ts），和正在写的跟投登记串行；在锁状态行之前取，和登记一侧同一个加锁顺序。
  if (req.kind === "follow-switch" && req.actor === "operator") await lockFollowGate(db, req.scope);
  const state = await loadState(db, req.scope, req.producedBy, true);
  const at = req.now.toISOString();
  if (req.kind === "pause") {
    const to = RANK[req.level] > RANK[state.pauseLevel] ? req.level : state.pauseLevel;
    const reasons = [...state.pauseReasons, { level: req.level, reason: req.reason, at, flag: req.flag ?? null, basis: req.basis ?? null }];
    await db.query("update system_state set pause_level = $2, pause_reasons = $3::jsonb, updated_at = $4, updated_by = $5 where scope = $1", [req.scope, to, JSON.stringify(reasons), at, req.producedBy]);
    await record(db, req.scope, req.producedBy, "pause", state.pauseLevel, to, req.reason, req.actor, req.commandId ?? null);
    return { ok: true, changed: to !== state.pauseLevel, state: await loadState(db, req.scope, req.producedBy) };
  }
  if (req.kind === "resume") {
    if (req.actor === "auto") return { ok: false, reason: "auto-cannot-resume", state };
    const cmd = (await db.query<{ id: string; submitted_at: Date | string; payload: unknown }>(
      "select id, submitted_at, payload from commands where scope = $1 and id = $2 and kind = 'resume' and verify_status = 'verified' and exec_status = 'pending' for update",
      [req.scope, req.commandId],
    )).rows[0];
    if (!cmd) return { ok: false, reason: "resume-needs-verified-command", state };
    // 发起人要看过当前的暂停原因才能恢复（plan 1.5、4.6，第四次审查 F20）：这条恢复指令必须晚于最新的一条暂停原因。
    // 依据是指令的提交时间（数据库写的），或者网页提交时记下的、页面上列出的最新暂停原因时间 payload.pauseSeenAt，取较晚的一个。
    // 早于最新暂停的确认（例如新的全停发生之前就核验好、还没执行的恢复）一律拒绝，状态不变，也不把新红线记成已知晓。
    if (!seenLatestPause(state, cmd)) return { ok: false, reason: "resume-older-than-pause", state };
    // 只比时刻拦不住"核验之后才写进来、记录时刻却早于指令"的原因或红线（地基修订 5，console 审查 r1 F1）。
    // 所以在锁住状态行之后，把指令里发起人确认时看到的暂停快照（payload.pauseSnapshot）和当前状态重算的比：
    // 没写快照（包括旧指令）一律拒绝；不一致也拒绝。两种都维持暂停，原因、已知晓记录、指令状态都不动，由调用方记失败或等发起人重新确认。
    const seen = pauseSnapshotOf(cmd.payload);
    if (seen === null) return { ok: false, reason: "resume-needs-pause-snapshot", state };
    if (seen !== pauseSnapshot(state)) return { ok: false, reason: "pause-changed", state };
    const acknowledged = [...state.acknowledgedFlags];
    for (const r of state.pauseReasons) if (r.flag && r.basis && !acknowledged.some((a) => a.flag === r.flag && a.basis === r.basis)) acknowledged.push({ flag: r.flag, basis: r.basis, at });
    await db.query(
      "update system_state set pause_level = 'none', pause_reasons = '[]'::jsonb, acknowledged_flags = $2::jsonb, updated_at = $3, updated_by = $4 where scope = $1",
      [req.scope, JSON.stringify(acknowledged), at, req.producedBy],
    );
    await db.query("update commands set exec_status = 'done', executed_at = $3 where scope = $1 and id = $2", [req.scope, req.commandId, at]);
    await record(db, req.scope, req.producedBy, "resume", state.pauseLevel, "none", "verified resume command", req.actor, req.commandId);
    return { ok: true, changed: state.pauseLevel !== "none", state: await loadState(db, req.scope, req.producedBy) };
  }
  if (req.actor !== "operator") return { ok: false, reason: `${req.kind}-only-by-operator`, state };
  if (req.kind === "mode") {
    await db.query("update system_state set mode = $2, updated_at = $3, updated_by = $4 where scope = $1", [req.scope, req.to, at, req.producedBy]);
    await record(db, req.scope, req.producedBy, "mode", state.mode, req.to, req.reason, req.actor, null);
    return { ok: true, changed: state.mode !== req.to, state: await loadState(db, req.scope, req.producedBy) };
  }
  await db.query("update system_state set follow_switch = $2, follow_ever_on = follow_ever_on or $2 <> 'off', updated_at = $3, updated_by = $4 where scope = $1", [req.scope, req.to, at, req.producedBy]);
  await record(db, req.scope, req.producedBy, "follow-switch", state.followSwitch, req.to, req.reason, req.actor, null);
  return { ok: true, changed: state.followSwitch !== req.to, state: await loadState(db, req.scope, req.producedBy) };
}

const timeOf = (v: unknown): number => (typeof v === "string" || v instanceof Date ? new Date(v).getTime() : NaN);

function seenLatestPause(state: SystemState, cmd: { submitted_at: Date | string; payload: unknown }): boolean {
  const latest = Math.max(...state.pauseReasons.map((r) => timeOf(r.at)).filter(Number.isFinite));
  if (!Number.isFinite(latest)) return true;
  // pauseSeenAt 的写法和"必须是页面列过的那条暂停原因的时刻"见 src/lib/contracts/command.ts#pauseSeenAtOf。
  const seenOnPage = pauseSeenAtOf(cmd.payload, state.pauseReasons.map((r) => r.at));
  const seen = Math.max(...[timeOf(cmd.submitted_at), seenOnPage ?? NaN].filter(Number.isFinite));
  return Number.isFinite(seen) && seen >= latest;
}

// ── E1b 第二轮返修（l1）：G2-g3-02、G2-g2-04 ──
// W-03 补充：网页只读系统状态。loadState 先 insert 一行再读，在只读事务里会报错；生产网页角色 prod_web 也没有 live 行的插入权限。
// 网页（状态页、恢复页、跟投页、跟投登记接口）一律用下面两个，只 select，不建行、不加锁；缺状态行时给明确结果，由调用方决定怎么显示：
//   - readSystemState：模式、暂停级别、暂停原因（每条带 flag、basis，即红线依据）、已知晓的红线、跟投开关；缺行为 { found: false, reason: "no-state-row" }。
//     状态页缺行显示"无法判断"，不要按默认值显示成"观察、正常"；判断能不能下单仍按 W-22 effectivePause（缺行按全停）。
//   - readFollowSwitch：跟投开关，缺行按关闭（off，plan 1.3"默认关闭"）。followOpenTo 按 plan 1.3 判断这位跟投人能不能登记：
//     off 谁都不能；test 只有批准名单里标了测试账号（followers.test_account）的那一位；on 都能。
// 后台任务照旧用 loadState / transition（要建行、要加锁）。
export type StateReading = { found: true; state: SystemState } | { found: false; reason: "no-state-row" };

export async function readSystemState(db: Queryable, scope: string): Promise<StateReading> {
  const row = (await db.query<Record<string, unknown>>("select * from system_state where scope = $1", [scope])).rows[0];
  if (!row) return { found: false, reason: "no-state-row" };
  return { found: true, state: toSystemState(scope, row) };
}

export type FollowSwitchReading = { followSwitch: SystemState["followSwitch"]; followEverOn: boolean; found: boolean };

export async function readFollowSwitch(db: Queryable, scope: string): Promise<FollowSwitchReading> {
  const row = (await db.query<{ follow_switch: string; follow_ever_on: boolean }>("select follow_switch, follow_ever_on from system_state where scope = $1", [scope])).rows[0];
  if (!row) return { followSwitch: "off", followEverOn: false, found: false };
  const sw = row.follow_switch === "on" || row.follow_switch === "test" ? row.follow_switch : "off";
  return { followSwitch: sw, followEverOn: row.follow_ever_on === true, found: true };
}

export function followOpenTo(followSwitch: SystemState["followSwitch"], follower: { testAccount: boolean } | null): boolean {
  if (!follower) return false;
  if (followSwitch === "on") return true;
  if (followSwitch === "test") return follower.testAccount === true;
  return false;
}

/** 某条红线的某个依据是否已被发起人知晓（恢复时记下的）：同一依据不再触发暂停，有新依据才重新触发。 */
export function acknowledged(state: SystemState, flag: string, basis: string): boolean {
  return state.acknowledgedFlags.some((a) => a.flag === flag && a.basis === basis);
}
