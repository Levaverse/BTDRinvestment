// 完成时间估算（E1 地基、F 批次）：最初估计（开跑时算一次，之后不改）、完成占比、实时估计（一个大概时间加一个最晚时间），
// 并生成估算记录（JSONL）里要追加的行：开跑一条 start，里程碑或每 30 分钟一条 tick，结束一条 end（实际用时，干活和等待分开）。
// 方法（ALGO 版本写进每条记录，改了算法就升版本，新旧可比）：
//   1. 基础估计：按工作量自下而上算。E1 = 段数 × 每段分钟 + 收尾（本地检查、审查、交 PR）；
//      F = 各板块（基础分钟 + 预计文件数 × 每文件分钟 + 锁定用例数 × 每用例分钟）之和 ÷ 并行数 + 收尾（总报告）。
//   2. 历史修正：从估算记录里已完成的同类任务算两个比值——干活用时 ÷ 基础估计（速度比，取中位数和第 80 百分位），
//      等待用时 ÷ 总用时（等待比，取中位数）。记录少时和默认值按 n/(n+2) 加权混合。
//      大概时间 = 基础估计 × 速度比中位数 ÷ (1 − 等待比)；最晚时间用第 80 百分位的速度比。
//   3. 跑起来以后：按完成占比把这次实测的速度逐步换进来（做到一半就完全按实测），最晚时间的余量随完成占比收窄。
//   参考：Evidence-Based Scheduling——记下每次估计与实际的比值，用比值分布给出完成时间的把握，而不是一个死数。
// 只有纯函数，不读写文件、不联网；读写记录由 progress.mjs 做。导入本文件没有副作用。

export const ALGO = "est/1";
export const DEFAULTS = Object.freeze({
  E1: { segmentMin: 25, tailMin: 45, defaultSegments: 5 },
  F: { moduleBaseMin: 30, perFileMin: 1, perTestMin: 1.5, defaultFiles: 20, defaultTests: 8, tailMin: 20 },
  prior: { rateMedian: 1, rateP80: 1.5, waitMedian: 0.1 },
  tickEveryMin: 30,
});

const minutes = (fromMs, toMs) => Math.max(0, (toMs - fromMs) / 60000);
const isTime = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));
const iso = (ms) => new Date(ms).toISOString();
const round1 = (n) => Math.round(n * 10) / 10;

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// ---------------------------------------------------------------- 工作量与进度

// E1 收尾各步骤做到时，收尾部分算完成了多少
const TAIL_STEPS = {
  verify: 0.15, reverify: 0.2, review: 0.4, review_changes: 0.5, judge_round: 0.5, round_move_on: 0.5, repro_check: 0.5, arbitrate: 0.5,
  fix: 0.55, retry: 0.55, review_round: 0.55, judge_next: 0.55, next_wait: 0.55, next_move_on: 0.55, judge_pause: 0.55, judge_retry: 0.55, judge_wait: 0.55,
  commit: 0.7, move_on_note: 0.7, validate: 0.75, disarm: 0.78, push: 0.82, land: 0.85, pr: 0.88, handoff: 0.93, reviewed: 0.94, submit_review: 0.96, notify: 0.99,
};
// F 里在跑的板块走到哪一步，算这个板块完成了多少
const MODULE_STEPS = {
  scope: 0.05, setup: 0.1, implement: 0.4, verify: 0.55, commit: 0.6, sync: 0.6, reverify: 0.62, disarm: 0.63, push: 0.65, pr: 0.67,
  ci: 0.72, ci_red: 0.6, ci_quota: 0.7, ci_infra: 0.7, infra_wait: 0.7, review: 0.82, review_changes: 0.75, fix: 0.65, retry: 0.65,
  repro_check: 0.82, arbitrate: 0.82, judge_round: 0.75, round_move_on: 0.75, judge_next: 0.65, next_wait: 0.65, judge_pause: 0.65, judge_retry: 0.65, judge_wait: 0.65,
  next_defer: 0.65, next_ask: 0.65, park_infra: 0.65, park_deferred: 0.65, park_ask: 0.65, park_error: 0.65, park_other: 0.65,
  decisions: 0.8, decide: 0.8, merge: 0.95, needs_sync: 0.9, merge_wait: 0.95, wait_merged: 0.97,
};
// 搁置的板块多半要重做（或先等一个前置修订再续做）：按还没做算剩余量，不按做了一半（实战里它让批次的完成度虚高）。
export const STATE_DONE = Object.freeze({ merged: 1, skipped: 1, blocked: 1, reconcile: 0.9, parked: 0, pending: 0 });

// E1 的地基段：从提交说明里认"地基 3/5：…"（也认"地基 ③：…"），取最大的段号和总段数。
export function parseSegments(commits) {
  const done = [];
  let total = null;
  const circled = "①②③④⑤⑥⑦⑧⑨⑩";
  for (const c of commits ?? []) {
    const m = /^\s*地基\s*(?:(\d{1,2})\s*\/\s*(\d{1,2})|([①-⑩]))\s*[：:]\s*(.*)$/.exec(c?.subject ?? "");
    if (!m) continue;
    const n = m[1] ? Number(m[1]) : circled.indexOf(m[3]) + 1;
    if (m[2]) total = Math.max(total ?? 0, Number(m[2]));
    if (!done.some((d) => d.n === n)) done.push({ n, at: isTime(c.at) ? c.at : null, subject: m[4].trim() });
  }
  done.sort((a, b) => a.n - b.n);
  return { done, total };
}

export function bottomUpMinutes(work, params = DEFAULTS) {
  if (work.kind === "E1") return work.segments.total * params.E1.segmentMin + params.E1.tailMin;
  const p = params.F;
  const sum = work.modules.reduce((n, m) => n + moduleMinutes(m, p), 0);
  return sum / Math.max(1, work.parallel || 1) + p.tailMin;
}

export function moduleMinutes(m, p = DEFAULTS.F) {
  const files = Number.isFinite(m?.size?.files) ? m.size.files : p.defaultFiles;
  const tests = Number.isFinite(m?.size?.lockedTests) ? m.size.lockedTests : p.defaultTests;
  return p.moduleBaseMin + files * p.perFileMin + tests * p.perTestMin;
}

// 完成占比（0～1）。nowMs 用来折算正在写的那一段。
export function fractionDone(work, nowMs, params = DEFAULTS, rate = 1) {
  if (work.finished === "success") return 1;
  if (work.kind === "E1") {
    const { total } = work.segments;
    const doneN = Math.min(total, work.segments.done.length ? Math.max(...work.segments.done.map((d) => d.n)) : 0);
    const impl = total * params.E1.segmentMin;
    const tail = params.E1.tailMin;
    let implProgress;
    let tailProgress = 0;
    if (work.phase === "tail") {
      implProgress = 1;
      tailProgress = TAIL_STEPS[work.step] ?? 0.5;
    } else {
      // 正在写的那一段：按这次实测的每段用时折算，最多算到九成
      const last = work.segments.done.filter((d) => d.at).map((d) => Date.parse(d.at)).sort((a, b) => b - a)[0];
      const since = minutes(last ?? Date.parse(work.startedAt), nowMs);
      const observed = doneN > 0 && last ? minutes(Date.parse(work.startedAt), last) / doneN : null;
      const per = observed ?? params.E1.segmentMin * rate;
      const partial = doneN >= total ? 0 : Math.min(0.9, since / Math.max(1, per));
      implProgress = Math.min(1, (doneN + partial) / total);
    }
    return Math.min(0.99, (impl * implProgress + tail * tailProgress) / (impl + tail));
  }
  const p = params.F;
  let all = 0;
  let got = 0;
  for (const m of work.modules) {
    const w = moduleMinutes(m, p);
    all += w;
    const share = m.state === "running" ? MODULE_STEPS[m.step] ?? 0.4 : STATE_DONE[m.state] ?? 0;
    got += w * share;
  }
  if (all === 0) return 0;
  const tailShare = p.tailMin / (all / Math.max(1, work.parallel || 1) + p.tailMin);
  return Math.min(0.99, (got / all) * (1 - tailShare));
}

// ---------------------------------------------------------------- 历史修正

// records：估算记录里所有的行（可以混着多个项目）。只用同类、已成功结束的 end 行。
export function calibration(records, kind, params = DEFAULTS) {
  const ends = (records ?? []).filter((r) => r?.type === "end" && r.kind === kind && r.outcome === "success" && r.endKnown !== false &&
    Number.isFinite(r.activeMin) && Number.isFinite(r.finalBottomUp) && r.finalBottomUp > 0 && Number.isFinite(r.elapsedMin) && r.elapsedMin > 0);
  const n = ends.length;
  const prior = params.prior;
  if (n === 0) return { ...prior, n: 0 };
  const rates = ends.map((r) => r.activeMin / r.finalBottomUp).sort((a, b) => a - b);
  const waits = ends.map((r) => Math.min(0.9, Math.max(0, (r.waitingMin ?? 0) / r.elapsedMin))).sort((a, b) => a - b);
  const w = n / (n + 2);
  const mix = (a, b) => (1 - w) * a + w * b;
  const rateMedian = mix(prior.rateMedian, quantile(rates, 0.5));
  return {
    rateMedian: round1000(rateMedian),
    rateP80: round1000(Math.max(rateMedian, mix(prior.rateP80, quantile(rates, 0.8)))),
    waitMedian: round1000(mix(prior.waitMedian, quantile(waits, 0.5))),
    n,
  };
}
const round1000 = (v) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------- 估计

export function initialEstimate(work, cal, params = DEFAULTS) {
  const bottomUp = bottomUpMinutes(work, params);
  const wall = 1 / (1 - Math.min(0.9, cal.waitMedian));
  const start = Date.parse(work.startedAt);
  const p50Min = bottomUp * cal.rateMedian * wall;
  const p80Min = bottomUp * cal.rateP80 * wall;
  return { bottomUp: round1(bottomUp), p50Min: round1(p50Min), p80Min: round1(p80Min), p50At: iso(start + p50Min * 60000), p80At: iso(start + p80Min * 60000) };
}

// 已经结束的（endMs 是结束时间）：不再往后推算。跑完的（批次里有熔断也算跑完）完成占比是 1，预计时间就是结束时间；
// 地基运行失败停下的，完成占比按停下时做到哪一步算，不给预计时间（p50At、p80At 为 null），outcome 写 failed。
export function finishedLive(work, cal, endMs, waitingMin = 0, params = DEFAULTS) {
  const elapsedMin = minutes(Date.parse(work.startedAt), endMs);
  const ok = work.finished !== "failed";
  const fraction = ok ? 1 : round1000(fractionDone({ ...work, finished: null }, endMs, params, cal.rateMedian));
  const at = iso(endMs);
  return {
    elapsedMin: round1(elapsedMin), activeMin: round1(Math.max(0, elapsedMin - waitingMin)), waitingMin: round1(waitingMin), fraction,
    bottomUp: round1(bottomUpMinutes(work, params)), rate: null, p50At: ok ? at : null, p80At: ok ? at : null, finishedAt: at, outcome: work.finished,
  };
}

// waitingMin：到现在为止的等待分钟（由记录算出）。已经结束的按现在结束算（见 finishedLive）。
export function liveEstimate(work, cal, nowMs, waitingMin = 0, params = DEFAULTS) {
  if (work.finished) return finishedLive(work, cal, nowMs, waitingMin, params);
  const start = Date.parse(work.startedAt);
  const elapsedMin = minutes(start, nowMs);
  const activeMin = Math.max(0, elapsedMin - waitingMin);
  const bottomUp = bottomUpMinutes(work, params);
  const fraction = fractionDone(work, nowMs, params, cal.rateMedian);
  let rate = cal.rateMedian;
  if (fraction >= 0.03) {
    // 实测速度限制在默认的 0.3～5 倍之间：刚开跑、时间很短时算出来的速度不可信
    const observed = Math.min(5, Math.max(0.3, activeMin / (bottomUp * fraction)));
    const k = Math.min(1, fraction / 0.5);
    rate = (1 - k) * cal.rateMedian + k * observed;
  }
  const wall = 1 / (1 - Math.min(0.9, cal.waitMedian));
  const remP50 = bottomUp * (1 - fraction) * rate * wall;
  const spread = 1 + (cal.rateP80 / cal.rateMedian - 1) * (1 - fraction);
  const remP80 = remP50 * spread;
  return {
    elapsedMin: round1(elapsedMin), activeMin: round1(activeMin), waitingMin: round1(waitingMin), fraction: round1000(fraction),
    bottomUp: round1(bottomUp), rate: round1000(rate), p50At: iso(nowMs + remP50 * 60000), p80At: iso(nowMs + remP80 * 60000),
  };
}

// ---------------------------------------------------------------- 估算记录

// 这件事在记录里的情况：开跑那条、最后一条 tick、有没有 end，以及到现在为止的等待分钟。
export function recordState(records, id, nowMs, waitingNow = false) {
  const mine = (records ?? []).filter((r) => r?.id === id).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const start = mine.find((r) => r.type === "start") ?? null;
  const end = mine.find((r) => r.type === "end") ?? null;
  const ticks = mine.filter((r) => r.type === "tick");
  let waitingMin = 0;
  const marks = [start, ...ticks].filter(Boolean);
  for (let k = 0; k < marks.length; k++) {
    const next = k + 1 < marks.length ? Date.parse(marks[k + 1].at) : (end ? Date.parse(end.at) : nowMs);
    if (marks[k].waiting) waitingMin += minutes(Date.parse(marks[k].at), next);
  }
  return { start, end, lastTick: ticks[ticks.length - 1] ?? start, waitingMin, waitingNow };
}

const unitsOf = (work) => (work.kind === "E1"
  ? { segments: work.segments.total, segmentsSource: work.segments.totalSource, segmentsDone: work.segments.done.length }
  : { modules: work.modules.length, merged: work.modules.filter((m) => m.state === "merged").length, parallel: work.parallel });

// 结束时间：知道就用（Cezar 的结束时间、本地版最后一次提交），不能晚于现在；不知道就用现在。
function endOf(work, nowMs) {
  const known = isTime(work.endedAt) && Date.parse(work.endedAt) >= Date.parse(work.startedAt);
  return { known, endMs: known ? Math.min(nowMs, Date.parse(work.endedAt)) : nowMs };
}

// 这一次该往记录里追加哪些行（纯函数）。返回 { lines, initial, live, cal, state, skipped }；
// skipped 是 "seen-finished" 时表示第一次看到就已经结束、这件事不进记录。
export function step(records, work0, nowMs, { waiting = false, params = DEFAULTS } = {}) {
  const cal = calibration(records, work0.kind, params);
  const state = recordState(records, work0.id, nowMs, waiting);
  // 记录里已经有开跑那条：开始时间以它为准（本地版第一次提交之前看不到开始时间，按第一次看到算）
  const work = state.start && isTime(state.start.startedAt) ? { ...work0, startedAt: state.start.startedAt } : work0;
  const lines = [];
  const at = iso(nowMs);
  // 第一次看到时就已经结束了：不知道它实际跑了多久，不记
  if (!state.start && work.finished) {
    const initial = initialEstimate(work, cal, params);
    return { lines: [], initial, live: finishedLive(work, cal, endOf(work, nowMs).endMs, 0, params), cal, state, skipped: "seen-finished" };
  }
  let initial;
  if (state.start) {
    initial = { bottomUp: state.start.bottomUp, p50Min: state.start.p50Min, p80Min: state.start.p80Min, p50At: state.start.p50At, p80At: state.start.p80At };
  } else {
    initial = initialEstimate(work, cal, params);
    lines.push({ v: 1, type: "start", id: work.id, kind: work.kind, at, startedAt: work.startedAt, algo: ALGO, units: unitsOf(work), cal, waiting, ...initial });
  }
  // 记录里已经结束：按结束那条的时间和结果显示（之后又有改动也不再推算这一次）
  if (state.end) {
    const ended = { ...work, finished: state.end.outcome ?? work.finished ?? "success" };
    return { lines, initial, live: finishedLive(ended, cal, Date.parse(state.end.at), state.waitingMin, params), cal, state };
  }
  if (work.finished) {
    // 离上一次看到超过 40 分钟又不知道确切结束时间的，记下来但不拿去修正（endKnown: false）
    const { known, endMs } = endOf(work, nowMs);
    const lastSeen = Date.parse((state.lastTick ?? state.start).at);
    const endKnown = known || nowMs - lastSeen <= 40 * 60000;
    const waitingMin = recordState(records, work.id, endMs, waiting).waitingMin;
    const fin = finishedLive(work, cal, endMs, waitingMin, params);
    lines.push({
      v: 1, type: "end", id: work.id, kind: work.kind, at: iso(endMs), seenAt: at, endKnown, algo: ALGO, outcome: work.finished, units: unitsOf(work),
      elapsedMin: fin.elapsedMin, waitingMin: fin.waitingMin, activeMin: fin.activeMin, finalBottomUp: fin.bottomUp, initialP50Min: initial.p50Min,
      ...(work.finished === "failed" ? { fractionAtStop: fin.fraction } : {}),
    });
    return { lines, initial, live: fin, cal, state };
  }
  const live = liveEstimate(work, cal, nowMs, state.waitingMin, params);
  const last = state.lastTick;
  const unitsNow = JSON.stringify(unitsOf(work));
  const due = !last || JSON.stringify(last.units) !== unitsNow || Boolean(last.waiting) !== waiting ||
    minutes(Date.parse(last.at), nowMs) >= params.tickEveryMin;
  if (state.start && due) {
    lines.push({ v: 1, type: "tick", id: work.id, kind: work.kind, at, algo: ALGO, units: unitsOf(work), waiting, fraction: live.fraction, p50At: live.p50At, p80At: live.p80At });
  }
  return { lines, initial, live, cal, state };
}

export function parseLog(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object" && typeof r.id === "string" && typeof r.type === "string" && isTime(r.at)) out.push(r);
    } catch {
      // 坏行跳过
    }
  }
  return out;
}
