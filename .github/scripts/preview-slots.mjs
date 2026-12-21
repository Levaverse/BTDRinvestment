// 预览 schema 槽位的生命周期（M5 3.2 第 1 步）：只导出纯函数，不连库、不读环境变量、不起子进程、不读写文件、不发网络请求。
// 数据库层（preview-slots-db.mjs）与三个工作流（preview-slots-*.yml）在第 2、3 步另写，它们读状态、调用 plan、按返回值落地。
// 隔离介质（固定 schema 槽位还是别的）与这里无关：plan 只决定"哪个槽位该是什么状态"。
//
// 时间一律用毫秒数（Date.now() 同款）；租约、宽限、兜底的时长用分钟写在 config 里。
// 状态：
//   slots   [{ slot: "pr_slot_01", state: "free"|"building"|"ready"|"releasing", pr, sha, generation, baseSha, leaseUntil, releasingSince }]
//   pending [{ pr, sha, requestedAt }]            每个 PR 至多一条，只保留最新待建头
// 外部事实（由调用方查，plan 不查）：
//   runs    Map<sha, "active"|"idle"|"unknown">   缺项按 unknown；unknown 一律保留槽位（宁可占着也不误清）
//   prs     Map<pr, { open, headSha }>            缺项表示没有核实过：build 不分配、release 照事件执行
//
// 一个槽位在同一次 plan 里可能被改多次（例如先释放、再被分配给新头），updates 里每个槽位只留一条，
// expect 是传入状态里的 state 与 generation，set 是最终与传入状态不同的字段。数据库层按 expect 做条件更新。
// set.state 为 "free" 的槽位在提交后由数据库层清空（wipeSlot）；同一次 plan 里又被分配给新头的槽位最终状态是 building，不会清空，
// 由 rebuildSlot 在槽位锁内删表重建。

const MINUTE = 60 * 1000;

// buildMinutes：building 的期限。入口先提交 building 再发状态并重建，状态接口失败、作业被取消或超时都会留下已提交的 building；
// 超过期限还是 building 就当作中断，下一次 plan（任何事件）在登记表锁内给它换新一代重试重建，或（PR 已换头）释放。重建本身在槽位锁内核对代际，所以重试与迟到的旧重建不会同时生效。
export const DEFAULT_CONFIG = Object.freeze({ leaseMinutes: 60, graceMinutes: 15, fallbackMinutes: 60, buildMinutes: 20 });

const FIELDS = ["state", "pr", "sha", "generation", "baseSha", "leaseUntil", "releasingSince"];
const FREED = { state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null };

function slotNumber(slot) {
  const match = /(\d+)$/.exec(slot);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

const label = (slot) => slot.replace(/^pr_slot_/, "");

export const EXHAUSTED_MESSAGE = "No free preview schema slot";

export function plan(state, input) {
  const { now, event } = input;
  if (!Number.isFinite(now)) throw new Error("plan needs a numeric now (milliseconds)");
  if (!event || !["build", "release", "drain"].includes(event.kind)) throw new Error("Unknown event kind: " + event?.kind);
  const config = { ...DEFAULT_CONFIG, ...input.config };
  const lease = config.leaseMinutes * MINUTE;
  const grace = config.graceMinutes * MINUTE;
  const fallback = config.fallbackMinutes * MINUTE;
  const buildLimit = config.buildMinutes * MINUTE;
  const runs = input.runs ?? new Map();
  const prs = input.prs ?? new Map();
  const runOf = (sha) => runs.get(sha) ?? "unknown";

  const original = new Map(state.slots.map((s) => [s.slot, { ...s }]));
  const work = state.slots.map((s) => ({ ...s }));
  const pending = (state.pending ?? []).map((p) => ({ ...p }));
  const originalPending = new Map(pending.map((p) => [p.pr, { ...p }]));
  const statuses = [];
  const rebuilds = [];
  let exhausted = false;

  const status = (sha, stateName, description) => statuses.push({ sha, state: stateName, description });

  // 每次被改为 releasing 或 free 的旧 SHA 都发一条 error（规则 8），让 e2e 等待时读到的最新状态不再是旧的 success。
  function toReleasing(s) {
    status(s.sha, "error", "released");
    s.state = "releasing";
    s.releasingSince = now;
  }
  function toFree(s) {
    status(s.sha, "error", "released");
    Object.assign(s, FREED);
  }

  // 同一 PR 的待建头至多一条。keepSha 是正要被分配或已经在排队的那个头，不算被取代。
  function dropPending(pr, keepSha) {
    const at = pending.findIndex((p) => p.pr === pr);
    if (at < 0) return;
    const [gone] = pending.splice(at, 1);
    if (gone.sha !== keepSha) status(gone.sha, "error", "released: superseded by a newer head");
  }

  // 旧的当前槽位让位给新头：运行已结束且静默满宽限期的直接释放，否则进入 releasing 等宽限期与运行结束。
  // 静默起点是最近一次续租（leaseUntil 减去租期）；没有租约信息按"刚活动过"处理。
  function isQuiet(s) {
    const quietSince = s.leaseUntil == null ? now : s.leaseUntil - lease;
    return runOf(s.sha) === "idle" && now - quietSince >= grace;
  }
  function retire(s) {
    if (isQuiet(s)) toFree(s);
    else toReleasing(s);
  }
  function retireIfQuiet(s) {
    if (isQuiet(s)) toFree(s);
  }

  function sweep() {
    for (const s of work) {
      const run = runOf(s.sha);
      // 规则 1：releasing、运行已结束、过了宽限期 → free；运行状态 unknown 时保留。
      if (s.state === "releasing" && run === "idle" && now - (s.releasingSince ?? now) >= grace) toFree(s);
      // 规则 4（兜底）：ready 且租约到期满兜底时长、运行已结束 → free；releasing 的兜底与规则 1 同条件（宽限期照样要过），不另开口子。
      else if (s.state === "ready" && run === "idle" && s.leaseUntil != null && s.leaseUntil + fallback < now) toFree(s);
    }
  }

  // 规则 2 与 6：PR 已关闭 → building/ready 的槽位进入 releasing（不直接清空，等宽限期，接住稍后才入队的部署），并删掉它的待建头。
  // 该 PR 已有一个 releasing 的旧头时（登记表的唯一索引每个 PR 只许一个 releasing），当前头不能再进 releasing：
  // 运行已结束且静默满宽限期的直接释放，否则保持原状，等旧头释放后的下一次 plan（规则 2 每次都会重判）再进 releasing。
  function closePr(pr) {
    for (const s of work) {
      if (s.pr !== pr || (s.state !== "building" && s.state !== "ready")) continue;
      if (!work.some((o) => o.pr === pr && o.state === "releasing")) toReleasing(s);
      else retireIfQuiet(s);
    }
    dropPending(pr, null);
  }

  function renew() {
    // 规则 3：ready 且运行 active → 续租。
    for (const s of work) {
      if (s.state === "ready" && runOf(s.sha) === "active") s.leaseUntil = now + lease;
    }
  }

  function queue(pr, sha, text, fromPending, capacity) {
    if (capacity) exhausted = true;
    if (fromPending) return; // 排队中的头再次排队：保持原样，不重复发状态
    const existing = pending.find((p) => p.pr === pr);
    if (existing && existing.sha === sha) {
      status(sha, "pending", text);
      return;
    }
    dropPending(pr, sha);
    pending.push({ pr, sha, requestedAt: now });
    status(sha, "pending", text);
  }

  // 中断的 building：分配时 leaseUntil = 分配时刻 + 租期，所以建槽开始于 leaseUntil - lease；没有租约信息的 building 没法算期限，按已超期处理。
  function isStaleBuilding(s) {
    return s.state === "building" && (s.leaseUntil == null || now - (s.leaseUntil - lease) >= buildLimit);
  }
  // 同一个头重试重建：换新一代（旧的迟到重建在槽位锁内核对代际时被挡住，条件更新也只会有一个赢家），租约从现在起算。
  function restart(s) {
    s.generation += 1;
    s.leaseUntil = now + lease;
    rebuilds.push({ slot: s.slot, generation: s.generation, pr: s.pr, sha: s.sha });
    status(s.sha, "pending", "building slot=" + label(s.slot) + " retry");
  }
  // 每次 plan 都做：中断的 building 若 PR 仍是打开的且头没变就重试，头已变就让位（与 build 事件里取代当前槽位同一口径）；
  // PR 状态没核实过（没有 prs 项）就保留，已关闭的由规则 2 处理。
  function reviveStale() {
    for (const s of work) {
      if (!isStaleBuilding(s) || rebuilds.some((r) => r.slot === s.slot)) continue;
      const info = prs.get(s.pr);
      if (!info || info.open === false) continue;
      if (info.headSha === s.sha) restart(s);
      else if (work.some((o) => o.pr === s.pr && o.state === "releasing")) retireIfQuiet(s); // 每个 PR 至多一个 releasing（唯一索引）：等旧头释放后的下一次 plan
      else retire(s);
    }
  }

  // 规则 5：build。fromPending 为真表示这条来自排队的待建头（drain）。
  function build(pr, sha, fromPending) {
    const info = prs.get(pr);
    if (!info) return; // 没有核实过这个 PR：不分配
    if (info.open === false) return; // 已关闭：规则 2 已处理，晚到的 build 不分配
    if (info.headSha !== sha) {
      // 乱序或过期：build 只接受 PR 当前头。排队中的过期头顺手清掉。
      if (fromPending) dropPending(pr, null);
      return;
    }
    const current = work.find((s) => s.pr === pr && (s.state === "building" || s.state === "ready"));
    if (current && current.sha === sha) {
      // 重复事件幂等：已 building 不重复建（中断超期的由 reviveStale 在本次 plan 开头换代重试）；已 ready 续租并发 success。
      if (current.state === "ready") {
        current.leaseUntil = now + lease;
        status(sha, "success", "slot=" + label(current.slot) + " gen=" + current.generation + " base=" + (current.baseSha ?? "").slice(0, 7));
      }
      dropPending(pr, sha);
      return;
    }
    // 同一个头已经占着别的槽位（例如强推回旧头，旧头所在槽位还在 releasing）：唯一索引不允许占两个，排队等它释放。
    if (work.some((s) => s.sha === sha)) {
      queue(pr, sha, "queued: previous heads still running", fromPending, false);
      return;
    }
    const releasing = work.find((s) => s.pr === pr && s.state === "releasing");
    // 两代都占着（当前头加一个 releasing 的旧头）：不动，进 pending。这样每个 PR 至多 2 个槽位。
    if (current && releasing) {
      queue(pr, sha, "queued: previous heads still running", fromPending, false);
      return;
    }
    if (current) retire(current);
    const free = work.filter((s) => s.state === "free").sort((a, b) => slotNumber(a.slot) - slotNumber(b.slot))[0];
    if (!free) {
      queue(pr, sha, EXHAUSTED_MESSAGE, fromPending, true);
      return;
    }
    free.state = "building";
    free.pr = pr;
    free.sha = sha;
    free.generation += 1;
    free.baseSha = null;
    free.leaseUntil = now + lease;
    free.releasingSince = null;
    rebuilds.push({ slot: free.slot, generation: free.generation, pr, sha });
    dropPending(pr, sha);
    status(sha, "pending", "building slot=" + label(free.slot));
  }

  // 规则 1 到 4 每次都先做；之后按事件类型处理。
  sweep();
  const heldPrs = new Set([...work.filter((s) => s.state === "building" || s.state === "ready").map((s) => s.pr), ...pending.map((p) => p.pr)]);
  for (const pr of heldPrs) {
    if (prs.get(pr)?.open === false) closePr(pr);
  }
  renew();
  reviveStale();

  if (event.kind === "build") {
    build(event.pr, event.sha, false);
  } else if (event.kind === "release") {
    // 规则 6：释放事件按"PR 已关闭"处理；PR 实际是打开的（关闭后又重开，事件迟到）则忽略。
    if (prs.get(event.pr)?.open !== true) closePr(event.pr);
  } else {
    // 规则 7：drain 先做完上面的规则 1 到 4，再按 requestedAt 先后把待建头逐条当作 build，直到没有空槽。
    const queued = [...pending].sort((a, b) => a.requestedAt - b.requestedAt);
    for (const p of queued) {
      if (!work.some((s) => s.state === "free")) {
        exhausted = true;
        break;
      }
      build(p.pr, p.sha, true);
    }
  }

  const updates = [];
  for (const s of work) {
    const before = original.get(s.slot);
    const set = {};
    for (const field of FIELDS) {
      if (s[field] !== before[field]) set[field] = s[field];
    }
    if (Object.keys(set).length) updates.push({ slot: s.slot, expect: { state: before.state, generation: before.generation }, set });
  }

  const pendingOps = [];
  for (const p of pending) {
    const before = originalPending.get(p.pr);
    if (!before || before.sha !== p.sha) pendingOps.push({ op: "upsert", pr: p.pr, sha: p.sha });
  }
  for (const [pr] of originalPending) {
    if (!pending.some((p) => p.pr === pr)) pendingOps.push({ op: "delete", pr, sha: originalPending.get(pr).sha });
  }

  let capacityEvent = null;
  if (exhausted) {
    const inUse = work.filter((s) => s.state !== "free").length;
    capacityEvent = {
      key: "exhausted:" + new Date(now).toISOString().slice(0, 13),
      summary: EXHAUSTED_MESSAGE + ": " + inUse + "/" + work.length + " slots in use, " + pending.length + " head(s) queued",
    };
  }

  // rebuild 是第一条；drain 一次可能分配多个空槽，完整列表在 rebuilds，数据库层逐个在槽位锁内重建。
  return { updates, rebuild: rebuilds[0] ?? null, rebuilds, statuses, pending: pendingOps, capacityEvent };
}

// 不变式（测试断言，也可供数据库层在落地后自检）：返回违反项的描述，空数组表示全部满足。
// 每个 PR 的 building+ready 至多 1 个、releasing 至多 1 个，合计至多 2 个；同一 sha 至多占 1 个槽位；每个 PR 的待建头至多 1 条。
export function checkInvariants(state) {
  const problems = [];
  const current = new Map();
  const releasing = new Map();
  const shas = new Map();
  for (const s of state.slots) {
    if ((s.state === "free") !== (s.pr == null && s.sha == null)) problems.push(s.slot + ": free iff pr and sha are empty");
    if (s.state === "free") continue;
    const bucket = s.state === "releasing" ? releasing : current;
    bucket.set(s.pr, (bucket.get(s.pr) ?? 0) + 1);
    shas.set(s.sha, (shas.get(s.sha) ?? 0) + 1);
  }
  for (const [pr, n] of current) if (n > 1) problems.push("PR " + pr + " has " + n + " building/ready slots");
  for (const [pr, n] of releasing) if (n > 1) problems.push("PR " + pr + " has " + n + " releasing slots");
  for (const [pr, n] of current) if (n + (releasing.get(pr) ?? 0) > 2) problems.push("PR " + pr + " holds more than 2 slots");
  for (const [sha, n] of shas) if (n > 1) problems.push("sha " + sha + " holds " + n + " slots");
  const queued = new Map();
  for (const p of state.pending ?? []) queued.set(p.pr, (queued.get(p.pr) ?? 0) + 1);
  for (const [pr, n] of queued) if (n > 1) problems.push("PR " + pr + " has " + n + " pending heads");
  return problems;
}

// 回收回执用的汇总（纯函数）：空闲、占用（building、ready、releasing）、各状态个数、等待建的头数，以及最老租约的年龄（分钟）。
// 租约年龄 = 现在减去最近一次续租的时刻（leaseUntil 减去租期）；releasing 的槽位没有租约信息时按进入 releasing 的时刻算。没有占用的槽位时为 null。
export function summarize(state, now, config = {}) {
  const lease = { ...DEFAULT_CONFIG, ...config }.leaseMinutes * MINUTE;
  const count = { free: 0, building: 0, ready: 0, releasing: 0 };
  let oldest = null;
  for (const s of state.slots) {
    count[s.state] += 1;
    if (s.state === "free") continue;
    const since = s.leaseUntil != null ? s.leaseUntil - lease : s.releasingSince;
    if (since != null) oldest = oldest === null ? since : Math.min(oldest, since);
  }
  return {
    total: state.slots.length, free: count.free, busy: state.slots.length - count.free, ...count,
    pending: (state.pending ?? []).length,
    oldestLeaseMinutes: oldest === null ? null : Math.max(0, Math.floor((now - oldest) / MINUTE)),
  };
}
