// progress.mjs：开发进度快照。云端版 E1（Cezar 运行 + stage-0 的分段提交）、本地版 E1（只有 git）、F（批次台账），
// 一句话状况、阶段路线、预计完成时间和估算记录。全部用注入的假 io（假 Cezar、假 git、假文件），不连网、不起子进程。数据虚构。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countStatus, health, parseArgs, pickRuns, planSegments, snapshot, stepOf, taskWorktrees, textLine } from "../../../.ai/bin/progress.mjs";

const NOW = "2026-12-28T10:52:00.000Z";
const WT = (branch) => ["worktree /srv/projects/demo", "HEAD 1111111111111111111111111111111111111111", "branch refs/heads/main", "",
  "worktree /srv/wt/run-1", "HEAD 2222222222222222222222222222222222222222", "branch refs/heads/" + branch, "",
  "worktree /srv/wt/other", "HEAD 3333333333333333333333333333333333333333", "branch refs/heads/scratch", ""].join("\n");
const PLAN = "# 计划\n\n## 板块 0\n\n### 地基分段\n\n1. 骨架、检查命令与依赖\n2. 数据库、权限与契约\n3. 适配器与 Mock\n4. 锁定用例\n5. runner 脚本\n\n## 板块 1\n\n1. 不算\n";
const RUN = {
  id: "8ff07e1c", workflow: "foundation-delivery", task: "地基任务\n后面不要", status: "running", startedAt: "2026-12-28T09:18:00Z", tokensUsed: 0,
  steps: [{ id: "scope", status: "success" }, { id: "implement", status: "running" }, { id: "prepare_blocked", status: "pending" }],
};
const STAGE0_LOG = "bbb2222\x1f2026-12-28T10:03:00+00:00\x1f地基 2/5：数据库、权限与契约\naaa1111\x1f2026-12-28T09:48:00+00:00\x1f地基 1/5：骨架、检查命令与依赖\n";

const norm = (p) => p.replace(/\\/g, "/");
function fakeIo(o = {}) {
  const files = new Map(Object.entries(o.files ?? { "/srv/projects/demo/docs/plan.md": PLAN }));
  const appended = [];
  const refs = new Set(o.refs ?? ["refs/heads/stage-0", "refs/remotes/origin/main"]);
  return {
    appended,
    now: () => o.now ?? NOW,
    home: "/home/agent",
    async cezarRuns() {
      if (o.cezarFail || !o.runs) throw new Error("connect ECONNREFUSED");
      return o.runs;
    },
    git(args, cwd) {
      const key = args.join(" ");
      if (key === "worktree list --porcelain") {
        if (o.noWorktrees) throw new Error("git failed");
        return WT(o.branch ?? "stage-0");
      }
      if (key.startsWith("rev-parse -q --verify ")) {
        const ref = key.slice("rev-parse -q --verify ".length).replace("^{commit}", "");
        if (refs.has(ref)) return "x";
        throw new Error("no ref");
      }
      if (key === "rev-parse refs/heads/stage-0") return "head\n";
      if (key === "rev-parse refs/remotes/origin/stage-0") {
        if (!refs.has("refs/remotes/origin/stage-0")) throw new Error("no ref");
        return (o.pushedSame ? "head" : "older") + "\n";
      }
      if (key.startsWith("log ") && key.includes("..refs/heads/stage-0")) return o.stage0Log ?? STAGE0_LOG;
      if (key.startsWith("log ")) return "ccc3333\x1f2026-12-28T10:40:00+00:00\x1fsearch：按关键字筛选\n";
      if (key === "status --porcelain" && cwd === "/srv/wt/run-1") return o.dirty ?? " M package.json\n?? db/seed.sql\n";
      throw new Error("unexpected git " + key);
    },
    exists: (p) => (p.endsWith("status.mjs") ? Boolean(o.status) : files.has(norm(p))),
    status: () => o.status,
    read(p) {
      if (!files.has(norm(p))) throw new Error("ENOENT " + p);
      return files.get(norm(p));
    },
    mtime: () => Date.parse(o.mtime ?? "2026-12-28T10:50:00Z"),
    list: () => ["demo", "submit-modules.env"],
    append(p, text) {
      appended.push({ p: norm(p), text });
      files.set(norm(p), (files.get(norm(p)) ?? "") + text);
    },
  };
}
const cloud = (io, extra = {}) => snapshot({ root: "/srv/projects/demo", repo: "/srv/projects/demo", executor: "cloud", project: "demo", io, env: {}, ...extra });

describe("小函数", () => {
  test("PG-01 当前步骤；运行列表进行中在前，任务只取第一行，用量报 0 当作没报", () => {
    assert.equal(stepOf(RUN), "implement");
    assert.equal(stepOf({ currentStep: "verify" }), "verify");
    const rows = pickRuns([{ id: "old", workflow: "smoke", status: "success", startedAt: "2026-12-27T10:00:00Z" }, RUN], Date.parse(NOW));
    assert.equal(rows[0].id, "8ff07e1c");
    assert.equal(rows[0].task, "地基任务");
    assert.equal(rows[0].minutes, 94);
    assert.equal(rows[0].tokens, null);
  });

  test("PG-02 只认任务分支的工作树；git status 数改动和新建、给出路径；计划里的\"地基分段\"一节", () => {
    assert.deepEqual(taskWorktrees(WT("stage-0")), [{ path: "/srv/wt/run-1", branch: "stage-0" }]);
    assert.deepEqual(countStatus(" M a\nM  b\n?? c\n\n"), { changed: 2, untracked: 1, paths: ["a", "b", "c"] });
    assert.deepEqual(planSegments(PLAN), ["骨架、检查命令与依赖", "数据库、权限与契约", "适配器与 Mock", "锁定用例", "runner 脚本"]);
    assert.deepEqual(planSegments("# 没有分段\n1. x\n"), []);
    // 没有"地基分段"一节的旧计划：认一句话里按圈号写的分段
    assert.deepEqual(planSegments("## 3. 板块 0\n\n分段交付：① 骨架 ② 数据库 ③ 适配器 ④ 调试与用例 ⑤ runner 与手册。之后进 E1b。\n"),
      ["骨架", "数据库", "适配器", "调试与用例", "runner 与手册"]);
    assert.deepEqual(planSegments("第 ① 步先做完再说\n地基 ② 写完\n"), [], "只有一个圈号的句子不算");
    assert.deepEqual(planSegments("### 地基分段\n\n① 骨架\n② 数据库\n- 3. 适配器\n"), ["骨架", "数据库", "适配器"]);
  });
});

describe("云端版 E1", () => {
  test("PG-03 地基在写第 3 段：分段来自提交说明，阶段路线在 E1，状况正常，接下来只列正常顺序，写下估算记录的开跑那条", async () => {
    const io = fakeIo({ runs: [RUN] });
    const snap = await cloud(io);
    assert.equal(snap.executor, "cloud");
    assert.equal(snap.stage, "E");
    assert.equal(snap.roadmap.current, 0);
    assert.deepEqual(snap.roadmap.steps.map((s) => s.key), ["E1", "E", "F1", "F2"]);
    assert.equal(snap.foundation.segments.total, 5);
    assert.equal(snap.foundation.segments.totalSource, "commits");
    assert.deepEqual(snap.foundation.segments.done.map((d) => d.n), [1, 2]);
    assert.equal(snap.foundation.segments.names[2], "适配器与 Mock");
    assert.deepEqual(snap.foundation.next, ["implement", "verify", "review", "pr", "handoff"]);
    assert.deepEqual(snap.health, { level: "ok", text: "正常推进 · 2 分钟前有改动" });
    assert.equal(snap.estimate.kind, "E1");
    assert.equal(snap.estimate.id, "E1:8ff07e1c");
    assert.equal(snap.estimate.history.n, 0);
    assert.ok(snap.estimate.live.fraction > 0.25 && snap.estimate.live.fraction < 0.55, String(snap.estimate.live.fraction));
    assert.equal(io.appended.length, 1);
    assert.equal(io.appended[0].p, "/home/agent/cezar-state/demo/estimates.jsonl");
    assert.match(io.appended[0].text, /^\{"v":1,"type":"start","id":"E1:8ff07e1c"/);
    assert.ok(!JSON.stringify(snap).includes("/srv/wt"), "不输出工作树路径");
    assert.match(snap.line, /^E1 地基 · 正常推进 · 2 分钟前有改动 · 完成约 \d+% · 预计 \d\d:\d\dZ，最晚 \d\d:\d\dZ$/);
    // 再看一次：最初估计不变、没有新的开跑行
    const again = await cloud(io);
    assert.deepEqual(again.estimate.initial, snap.estimate.initial);
    assert.equal(io.appended.length, 1);
  });

  test("PG-04 地基跑完：状况\"等你按 E2 验收\"，阶段路线到 E1b～E3，估算记录写结束那条；运行失败：状况是出错，阶段路线停在 E1", async () => {
    const io = fakeIo({ runs: [RUN] });
    await cloud(io);
    const done = { ...RUN, status: "success", finishedAt: "2026-12-28T10:51:00Z" };
    const io2 = { ...io, cezarRuns: async () => [done], now: () => "2026-12-28T11:30:00.000Z" };
    let snap = await cloud(io2);
    assert.equal(snap.roadmap.current, 1);
    assert.equal(snap.health.level, "done");
    const end = JSON.parse(io.appended.at(-1).text);
    assert.deepEqual([end.type, end.outcome, end.at, end.endKnown], ["end", "success", "2026-12-28T10:51:00.000Z", true]);
    assert.equal(end.elapsedMin, 93);
    assert.equal(snap.runs[0].endedAt, "2026-12-28T10:51:00.000Z");
    snap = await cloud(fakeIo({ runs: [{ ...RUN, status: "failed" }] }));
    assert.deepEqual(snap.health, { level: "error", text: "地基这次运行停下了（失败）" });
    assert.equal(snap.roadmap.current, 0, "地基失败停下，还没过 E1");
    snap = await cloud(fakeIo({ runs: [{ ...RUN, status: "failed" }], refs: ["refs/heads/stage-0", "refs/remotes/origin/main", "refs/remotes/origin/integration"] }));
    assert.equal(snap.roadmap.current, 1, "已经有 integration 的，地基早就过了");
  });

  test("PG-10 第一次看到时地基运行已经失败停下：不给将来的预计时间，完成占比按停在哪一步算；没进估算记录，写明原因", async () => {
    const io = fakeIo({ dirty: "", runs: [{ ...RUN, status: "failed", finishedAt: "2026-12-28T10:40:00Z", steps: [{ id: "implement", status: "success" }, { id: "review", status: "running" }] }] });
    const snap = await cloud(io);
    const live = snap.estimate.live;
    assert.equal(live.outcome, "failed");
    assert.equal(live.finishedAt, "2026-12-28T10:40:00.000Z");
    assert.deepEqual([live.p50At, live.p80At], [null, null]);
    assert.ok(live.fraction > 0.5 && live.fraction < 1, "停在审查：做完了写代码，没做完收尾，" + live.fraction);
    assert.equal(live.elapsedMin, 82, "开始到停下");
    assert.deepEqual([snap.estimate.logged, snap.estimate.logNote], [false, "seen-finished"]);
    assert.equal(io.appended.length, 0);
    assert.match(snap.line, /^E1 地基 · 地基这次运行停下了（失败） · 停下时做到约 \d+%$/);
    // 正常跑完、第一次看到时已结束：完成时间是实际结束时间，不是现在
    const done = await cloud(fakeIo({ dirty: "", runs: [{ ...RUN, status: "success", finishedAt: "2026-12-28T10:40:00Z" }] }));
    assert.deepEqual([done.estimate.live.fraction, done.estimate.live.p50At, done.estimate.live.finishedAt], [1, "2026-12-28T10:40:00.000Z", "2026-12-28T10:40:00.000Z"]);
    assert.match(done.line, / · 10:40Z 完成$/);
    // 开跑时就在看的：记录里有它，logged 为真，logNote 为空
    const watched = fakeIo({ runs: [RUN] });
    const first = await cloud(watched);
    assert.deepEqual([first.estimate.logged, first.estimate.logNote], [true, null]);
    const off = await cloud(fakeIo({ runs: [RUN] }), { log: false });
    assert.deepEqual([off.estimate.logged, off.estimate.logNote], [false, "off"]);
  });

  test("PG-05 运行在等（额度）：状况是在等；很久没有改动：疑似卡住", async () => {
    let snap = await cloud(fakeIo({ runs: [{ ...RUN, status: "paused" }] }));
    assert.equal(snap.health.level, "waiting");
    snap = await cloud(fakeIo({ runs: [RUN], mtime: "2026-12-28T09:50:00Z", stage0Log: "aaa1111\x1f2026-12-28T09:48:00+00:00\x1f地基 1/5：骨架\n" }));
    assert.deepEqual(snap.health, { level: "stuck", text: "疑似卡住：62 分钟没有新改动" });
  });
});

describe("驾驶舱外的地基返修（云端）", () => {
  const FAILED_RUN = { ...RUN, status: "failed", finishedAt: "2026-12-28T10:10:00Z", steps: [{ id: "review", status: "running" }] };
  const FIX_LOG = "ddd4444\x1f2026-12-28T10:45:00+00:00\x1f地基返修：补服务端契约\nccc3333\x1f2026-12-28T10:20:00+00:00\x1f地基返修：补接线行\n" + STAGE0_LOG;
  test("PG-11 最近一次运行失败、之后 stage-0 又有提交：算返修中，阶段停在 E1，不写停下了，不估完成时间、不进估算记录，照实写跑了多久和返修提交数", async () => {
    const io = fakeIo({ runs: [FAILED_RUN], stage0Log: FIX_LOG, dirty: "" });
    const snap = await cloud(io);
    assert.deepEqual(snap.health, { level: "ok", text: "地基返修中（驾驶舱外） · 7 分钟前有改动" });
    assert.equal(snap.roadmap.current, 0);
    const fix = snap.foundation.fix;
    assert.deepEqual([fix.count, fix.tool, fix.finished, fix.since, fix.commits.map((c) => c.subject)], [2, "manual", null, "2026-12-28T10:10:00.000Z", ["地基返修：补服务端契约", "地基返修：补接线行"]]);
    assert.equal(snap.foundation.active, true);
    const est = snap.estimate;
    assert.deepEqual([est.kind, est.initial, est.live.fraction, est.live.p50At, est.live.p80At, est.logged, est.logNote, est.fixCommits], ["E1fix", null, null, null, null, false, "fix-not-estimated", 2]);
    assert.equal(est.live.elapsedMin, 42, "从上一次运行结束算起");
    assert.equal(io.appended.length, 0, "不写估算记录");
    assert.ok(!/停下/.test(snap.line), snap.line);
    assert.match(snap.line, /^E1 地基 · 地基返修中（驾驶舱外） · 7 分钟前有改动 · 已经跑了 42 分钟 · 返修提交 2 次$/);
    // 只有工作树改动（文件比运行结束晚）、还没有新提交，也算
    const dirtyOnly = await cloud(fakeIo({ runs: [FAILED_RUN], mtime: "2026-12-28T10:50:00Z" }));
    assert.deepEqual([dirtyOnly.foundation.fix.count, dirtyOnly.health.text], [0, "地基返修中（驾驶舱外） · 2 分钟前有改动"]);
  });
  test("PG-12 运行失败之后没有新提交、工作树干净（或改动都比运行结束早）：确实停下了，照旧写停下了", async () => {
    for (const o of [{ dirty: "" }, { mtime: "2026-12-28T09:59:00Z" }]) {
      const snap = await cloud(fakeIo({ runs: [FAILED_RUN], ...o }));
      assert.equal(snap.foundation.fix, null, JSON.stringify(o));
      assert.deepEqual(snap.health, { level: "error", text: "地基这次运行停下了（失败）" });
      assert.equal(snap.estimate.kind, "E1");
    }
  });
  test("PG-13 返修中很久没有改动：按疑似卡住判；foundation-fix.mjs 跑的读出走到哪一步，走到终点就是交接完成或停下了", async () => {
    const quiet = await cloud(fakeIo({ runs: [FAILED_RUN], stage0Log: FIX_LOG, dirty: "", now: "2026-12-28T12:00:00.000Z" }));
    assert.deepEqual(quiet.health, { level: "stuck", text: "疑似卡住（地基返修，驾驶舱外）：75 分钟没有新改动" });
    assert.equal(quiet.roadmap.current, 0);
    const state = (node) => ({ "/srv/projects/demo/docs/plan.md": PLAN, "/srv/wt/run-1/local/foundation-fix/state.json": JSON.stringify({ trail: [{ node: "implement", outcome: "done" }, { node }] }) });
    const running = await cloud(fakeIo({ runs: [FAILED_RUN], stage0Log: FIX_LOG, dirty: "", files: state("review") }));
    assert.deepEqual([running.foundation.fix.tool, running.foundation.fix.step, running.foundation.phase], ["foundation-fix", "review", "tail"]);
    const done = await cloud(fakeIo({ runs: [FAILED_RUN], stage0Log: FIX_LOG, dirty: "", files: state("ok") }));
    assert.deepEqual([done.health.level, done.health.text, done.roadmap.current], ["done", "地基返修交接完成（驾驶舱外）：草稿 PR 等你按 E2 验收", 1]);
    const stopped = await cloud(fakeIo({ runs: [FAILED_RUN], stage0Log: FIX_LOG, dirty: "", files: state("blocked") }));
    assert.deepEqual([stopped.health.level, stopped.roadmap.current], ["error", 0]);
    assert.match(stopped.health.text, /^地基返修停下了（驾驶舱外）/);
  });
});

describe("本地版与 F", () => {
  test("PG-06 本地版 E1：不连 Cezar；stage-0 已推送且干净 = 地基跑完；记录写在主副本 local/estimates/", async () => {
    const io = fakeIo({});
    const running = await snapshot({ root: "/home/me/proj", repo: "/srv/projects/demo", executor: "local", io, env: {} });
    assert.equal(running.executor, "local");
    assert.deepEqual(running.runs, []);
    assert.deepEqual(running.errors, []);
    assert.equal(running.health.level, "ok");
    assert.equal(running.roadmap.current, 0);
    assert.equal(running.estimate.kind, "E1");
    assert.equal(running.estimate.id, "E1:aaa1111");
    assert.equal(io.appended[0].p, "/home/me/proj/local/estimates/estimates.jsonl");
    // 推送了、工作树干净：地基跑完，结束时间取最后一次提交
    const io2 = { ...fakeIo({ refs: ["refs/heads/stage-0", "refs/remotes/origin/main", "refs/remotes/origin/stage-0"], pushedSame: true, dirty: "" }),
      read: io.read, exists: io.exists, append: io.append };
    const done = await snapshot({ root: "/home/me/proj", repo: "/srv/projects/demo", executor: "local", io: io2, env: {} });
    assert.equal(done.health.level, "done");
    const end = JSON.parse(io.appended.at(-1).text);
    assert.deepEqual([end.type, end.at], ["end", "2026-12-28T10:03:00.000Z"]);
  });

  test("PG-07 F：批次台账原样放进 batch，阶段路线到 F1；有搁置时状况是等你；按 modules.json 的规模估", async () => {
    const status = JSON.stringify({
      batch: "20261228-1", startedAt: "2026-12-28T08:00:00Z", line: "批次 20261228-1", counts: {},
      rows: [{ ref: "ledger", kind: "module", cls: "merged" }, { ref: "search", kind: "module", cls: "running" }, { ref: "share", kind: "module", cls: "parked" }],
    });
    const io = fakeIo({
      runs: [{ id: "m1", workflow: "module-delivery", task: "search 板块", status: "running", startedAt: "2026-12-28T10:10:00Z", steps: [{ id: "ci", status: "running" }] }],
      status, branch: "module/search",
      files: { "/srv/projects/demo/docs/modules.json": JSON.stringify({ modules: [{ id: "search", estimate: { files: 40, lockedTests: 10 } }] }) },
    });
    const snap = await cloud(io);
    assert.equal(snap.stage, "F");
    assert.equal(snap.roadmap.current, 2);
    assert.deepEqual(snap.health, { level: "you", text: "有 1 个板块搁置，等你决定" });
    assert.equal(snap.estimate.kind, "F");
    assert.equal(snap.estimate.id, "F:20261228-1");
    assert.equal(snap.estimate.startedAt, "2026-12-28T08:00:00Z");
    assert.ok(snap.estimate.live.fraction > 0.3 && snap.estimate.live.fraction < 0.7, String(snap.estimate.live.fraction));
    assert.equal(snap.estimate.humanWait, 1, "有 1 个搁置：预计时间不含等你的时间");
    assert.match(textLine(snap), /（不含等你的时间）$/);
  });

  test("PG-08 读不到的记进 errors 照样输出；没有工作时状况是空闲、没有估算；--no-log 不写记录", async () => {
    const io = fakeIo({ cezarFail: true, noWorktrees: true, refs: ["refs/remotes/origin/main"] });
    const snap = await cloud(io, { log: false });
    assert.equal(snap.errors.length, 2);
    assert.match(snap.errors[0], /^Cezar：connect ECONNREFUSED/);
    assert.equal(snap.estimate, null);
    assert.deepEqual(snap.health, { level: "idle", text: "现在没有在跑的任务" });
    assert.equal(snap.roadmap.current, -1);
    assert.equal(io.appended.length, 0);
  });

  test("PG-09 参数", () => {
    assert.deepEqual(parseArgs(["--repo", "/x", "--project", "demo", "--text", "--json", "--no-log", "--executor", "local"]),
      { repo: "/x", project: "demo", api: null, executor: "local", text: true, log: false });
    assert.match(parseArgs(["--project", "Bad Name"]).error, /小写/);
    assert.match(parseArgs(["--executor", "x"]).error, /cloud 或 local/);
    assert.match(parseArgs(["--nope"]).error, /不认识/);
  });
});

test("PG-14 AI 已决定推迟到下一批（停因码 ai-deferred）的搁置不算等你：只剩它时是\"这一批能做的做完了\"，不是卡住；和真等你的一起时附一句", () => {
  const rows = (causes, extra = []) => ({ rows: [...causes.map((cause, i) => ({ ref: "m" + i, kind: "module", cls: "parked", cause })), ...extra] });
  const h = (batch) => health({ work: { kind: "F", finished: null, modules: [] }, batch, run: null, lastActivityAt: null, nowMs: Date.parse("2026-12-28T12:00:00Z"), segmentMin: 25 });
  assert.deepEqual(h(rows(["ai-deferred"], [{ ref: "tail", kind: "module", cls: "pending" }])), { level: "done", text: "这一批能做的做完了：1 个板块 AI 已决定推迟到下一批（不用你回）" });
  assert.deepEqual(h(rows(["other", "ai-deferred"])), { level: "you", text: "有 1 个板块搁置，等你决定（另有 1 个 AI 已决定推迟到下一批）" });
  assert.notEqual(h(rows(["ai-deferred"], [{ ref: "busy", kind: "module", cls: "running" }])).level, "done", "还有在跑的，不算做完");
});
