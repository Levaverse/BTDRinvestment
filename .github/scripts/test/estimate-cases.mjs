// estimate.mjs：E1 地基、F 批次的完成时间估算和估算记录。全是纯函数，数据虚构。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALGO, DEFAULTS, bottomUpMinutes, calibration, finishedLive, fractionDone, initialEstimate, liveEstimate, parseLog, parseSegments, recordState, step,
} from "../../../.ai/bin/estimate.mjs";

const T0 = Date.parse("2026-12-28T09:00:00.000Z");
const at = (min) => new Date(T0 + min * 60000).toISOString();
const e1 = (doneMins, extra = {}) => ({
  kind: "E1", id: "E1:r1", startedAt: at(0), phase: "implement", step: "implement", finished: null,
  segments: { total: 5, totalSource: "commits", names: [], done: doneMins.map((m, k) => ({ n: k + 1, at: at(m), subject: "段 " + (k + 1) })) },
  ...extra,
});
const PRIOR = { ...DEFAULTS.prior, n: 0 };

describe("工作量和完成占比", () => {
  test("ES-01 认提交说明里的段号：\"地基 3/5：\" 和 \"地基 ③：\" 都认，取总段数，重复的只算一次", () => {
    const p = parseSegments([
      { subject: "地基 1/5：骨架", at: at(30) }, { subject: "地基 ②：数据库", at: at(45) }, { subject: "修一个小问题", at: at(50) },
      { subject: "地基 3/5：适配器与 Mock", at: at(65) }, { subject: "地基 3/5：适配器补测试", at: at(70) },
    ]);
    assert.deepEqual(p.done.map((d) => d.n), [1, 2, 3]);
    assert.equal(p.total, 5);
    assert.equal(p.done[2].subject, "适配器与 Mock");
  });

  test("ES-02 基础估计：E1 = 段数 × 每段 + 收尾；F = 各板块按规模折算 ÷ 并行 + 收尾", () => {
    assert.equal(bottomUpMinutes(e1([])), 5 * 25 + 45);
    const f = { kind: "F", parallel: 2, modules: [{ size: { files: 10, lockedTests: 4 } }, { size: null }] };
    assert.equal(bottomUpMinutes(f), ((30 + 10 + 6) + (30 + 20 + 12)) / 2 + 20);
  });

  test("ES-03 完成占比：随写完的段增加；正在写的那段最多算九成；进入收尾后按步骤；跑完是 1", () => {
    const a = fractionDone(e1([]), T0);
    const b = fractionDone(e1([30, 45, 65]), Date.parse(at(70)));
    const c = fractionDone(e1([30, 45, 65, 90, 110], { phase: "tail", step: "review" }), Date.parse(at(120)));
    assert.equal(a, 0);
    assert.ok(b > 0.4 && b < 0.6, String(b));
    assert.ok(c > 0.8 && c < 0.95, String(c));
    assert.ok(fractionDone(e1([30], {}), Date.parse(at(500))) < 0.4, "等太久也不会把正在写的那段算满");
    assert.equal(fractionDone(e1([], { finished: "success" }), T0), 1);
    const f = { kind: "F", parallel: 1, modules: [{ state: "merged" }, { state: "running", step: "review" }, { state: "pending" }] };
    const ff = fractionDone(f, T0);
    assert.ok(ff > 0.5 && ff < 0.65, String(ff));
  });

  test("ES-11 搁置的板块按要重做算：和还没开工的一样不算完成，不按做了一半", () => {
    const parked = fractionDone({ kind: "F", parallel: 1, modules: [{ state: "merged" }, { state: "parked" }] }, T0);
    const pending = fractionDone({ kind: "F", parallel: 1, modules: [{ state: "merged" }, { state: "pending" }] }, T0);
    assert.equal(parked, pending);
    assert.ok(parked < 0.5, String(parked));
  });
});

describe("估计与修正", () => {
  test("ES-04 没有历史：大概时间 = 基础估计 ÷ (1 − 默认等待比)，最晚按 1.5 倍速度比", () => {
    const init = initialEstimate(e1([]), PRIOR);
    assert.equal(init.bottomUp, 170);
    assert.equal(init.p50Min, Math.round(170 / 0.9 * 10) / 10);
    assert.equal(init.p80Min, Math.round(170 * 1.5 / 0.9 * 10) / 10);
    assert.ok(Math.abs(Date.parse(init.p50At) - (T0 + init.p50Min * 60000)) < 6000, "大概时间 = 开始 + 大概分钟");
  });

  test("ES-05 历史修正：用已成功结束的同类记录，记录少时和默认值混合；失败的、别的种类不算", () => {
    const end = (activeMin, finalBottomUp, waitingMin, extra = {}) => ({ type: "end", kind: "E1", outcome: "success", activeMin, finalBottomUp, waitingMin, elapsedMin: activeMin + waitingMin, ...extra });
    const recs = [end(340, 170, 0), end(340, 170, 85), end(170, 170, 0), end(100, 170, 0, { outcome: "failed" }), end(10, 170, 0, { kind: "F" })];
    const cal = calibration(recs, "E1");
    assert.equal(cal.n, 3);
    const w = 3 / 5;
    assert.equal(cal.rateMedian, Math.round(((1 - w) * 1 + w * 2) * 1000) / 1000);
    assert.ok(cal.rateP80 >= cal.rateMedian);
    assert.deepEqual(calibration([], "E1"), { ...DEFAULTS.prior, n: 0 });
  });

  test("ES-06 实时估计：做得越多越信这次实测；这次比默认慢，预计时间往后推；最晚时间的余量随完成占比收窄", () => {
    const now = Date.parse(at(150));
    const slow = liveEstimate(e1([50, 100, 150]), PRIOR, now);
    const init = initialEstimate(e1([]), PRIOR);
    assert.ok(Date.parse(slow.p50At) > Date.parse(init.p50At), "这次每段 50 分钟，比默认的 25 分钟慢一倍");
    assert.ok(slow.rate > 1.5, String(slow.rate));
    assert.ok(Date.parse(slow.p80At) > Date.parse(slow.p50At));
    const early = liveEstimate(e1([50]), PRIOR, Date.parse(at(50)));
    const spreadEarly = (Date.parse(early.p80At) - Date.parse(early.p50At)) / (Date.parse(early.p50At) - Date.parse(at(50)));
    const spreadLate = (Date.parse(slow.p80At) - Date.parse(slow.p50At)) / (Date.parse(slow.p50At) - now);
    assert.ok(spreadLate < spreadEarly);
    assert.equal(liveEstimate(e1([], { finished: "success" }), PRIOR, now).fraction, 1);
  });
});

describe("估算记录", () => {
  test("ES-07 第一次写 start（之后不再改最初估计）；里程碑变了或过了 30 分钟写 tick；结束写一次 end，带实际用时和最初估计", () => {
    let log = [];
    const run = (work, min, opts) => {
      const out = step(log, work, Date.parse(at(min)), opts);
      log = log.concat(out.lines);
      return out;
    };
    let out = run(e1([]), 5);
    assert.deepEqual(out.lines.map((l) => l.type), ["start"]);
    assert.equal(out.lines[0].algo, ALGO);
    const initial = out.initial;
    out = run(e1([]), 10);
    assert.deepEqual(out.lines, [], "没变化、不到 30 分钟：不写");
    out = run(e1([30]), 31);
    assert.deepEqual(out.lines.map((l) => l.type), ["tick"]);
    assert.deepEqual(out.initial, initial, "最初估计不变");
    out = run(e1([30]), 62);
    assert.deepEqual(out.lines.map((l) => l.type), ["tick"], "过了 30 分钟");
    out = run(e1([30], { phase: "tail", step: "verify" }), 70, { waiting: true });
    assert.deepEqual(out.lines.map((l) => l.type), ["tick"], "开始等待也记一条");
    out = run(e1([30, 45, 60, 75, 90], { finished: "success" }), 100);
    assert.deepEqual(out.lines.map((l) => l.type), ["end"]);
    const end = out.lines[0];
    assert.equal(end.outcome, "success");
    assert.equal(end.elapsedMin, 100);
    assert.equal(end.waitingMin, 30, "70 分钟开始等，到 100 分钟结束");
    assert.equal(end.activeMin, 70);
    assert.equal(end.initialP50Min, initial.p50Min);
    assert.deepEqual(run(e1([30, 45, 60, 75, 90], { finished: "success" }), 110).lines, [], "结束只写一次");
  });

  test("ES-08 开跑那条的开始时间为准；读记录跳过坏行", () => {
    const log = parseLog('{"v":1,"type":"start","id":"E1:x","kind":"E1","at":"' + at(0) + '","startedAt":"' + at(0) + '","bottomUp":170,"p50Min":189,"p80Min":283,"p50At":"' + at(189) + '","p80At":"' + at(283) + '"}\n{坏行\n\n');
    assert.equal(log.length, 1);
    const out = step(log, { ...e1([]), id: "E1:x", startedAt: at(60) }, Date.parse(at(90)));
    assert.equal(out.live.elapsedMin, 90);
    assert.equal(recordState(log, "E1:x", Date.parse(at(90))).waitingMin, 0);
  });
});

describe("结束时间不确定时", () => {
  test("ES-09 第一次看到就已经结束：不记；知道结束时间就按它算实际用时；很久没看、又不知道结束时间：记下但不拿去修正", () => {
    assert.deepEqual(step([], e1([30], { finished: "success" }), Date.parse(at(300))).lines, []);
    let log = step([], e1([]), Date.parse(at(5))).lines;
    const known = step(log, e1([30, 45, 60, 75, 90], { finished: "success", endedAt: at(100) }), Date.parse(at(400))).lines[0];
    assert.equal(known.type, "end");
    assert.equal(known.at, at(100));
    assert.equal(known.elapsedMin, 100);
    assert.equal(known.endKnown, true);
    const unknown = step(log, e1([30, 45, 60, 75, 90], { finished: "success" }), Date.parse(at(400))).lines[0];
    assert.equal(unknown.endKnown, false);
    const cal = calibration([...log, unknown], "E1");
    assert.equal(cal.n, 0, "结束时间不确定的不拿去修正");
    assert.equal(calibration([...log, known], "E1").n, 1);
  });

  test("ES-10 已经结束的不往后推算：跑完的完成占比 1、预计时间是结束时间；失败停下的按停在哪一步算占比、不给预计时间，记录里写停下时的占比", () => {
    const tail = { phase: "tail", step: "review" };
    const seenFailed = step([], e1([30, 45, 60, 75, 90], { ...tail, finished: "failed", endedAt: at(150) }), Date.parse(at(400)));
    assert.equal(seenFailed.skipped, "seen-finished");
    assert.deepEqual(seenFailed.lines, []);
    assert.deepEqual([seenFailed.live.p50At, seenFailed.live.p80At, seenFailed.live.finishedAt, seenFailed.live.outcome], [null, null, at(150), "failed"]);
    assert.ok(seenFailed.live.fraction > 0.7 && seenFailed.live.fraction < 1, String(seenFailed.live.fraction));
    assert.equal(seenFailed.live.elapsedMin, 150);
    const seenDone = step([], e1([30], { finished: "success", endedAt: at(120) }), Date.parse(at(400)));
    assert.deepEqual([seenDone.live.fraction, seenDone.live.p50At, seenDone.live.p80At], [1, at(120), at(120)]);
    // 开跑时就在看、后来失败：end 记 outcome failed 和停下时的占比；之后再看，按结束那条显示
    const log = step([], e1([]), Date.parse(at(5))).lines;
    const end = step(log, e1([30, 45, 60, 75, 90], { ...tail, finished: "failed", endedAt: at(150) }), Date.parse(at(160)));
    assert.deepEqual([end.lines[0].type, end.lines[0].outcome, end.lines[0].fractionAtStop], ["end", "failed", end.live.fraction]);
    assert.equal(end.live.p50At, null);
    const later = step([...log, ...end.lines], e1([30, 45, 60, 75, 90], { ...tail, finished: "failed", endedAt: at(150) }), Date.parse(at(500)));
    assert.deepEqual([later.lines, later.live.finishedAt, later.live.p50At], [[], at(150), null]);
    // liveEstimate 碰到已经结束的，同样不推算
    assert.equal(liveEstimate(e1([30], { finished: "failed" }), PRIOR, Date.parse(at(60))).p50At, null);
    assert.equal(finishedLive(e1([30], { finished: "partial" }), PRIOR, Date.parse(at(60))).fraction, 1);
  });
});
