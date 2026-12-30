import { skipUnlessDelivered } from "../support/delivered";
import { expect, test } from "../support/fixtures";
import type { Run } from "../support/run";

skipUnlessDelivered("notify");

// notify 的锁定验收（docs/plan.md 4.7）。任务：notify.deliver、notify.digest、notify.monthly、notify.reminders、notify.heartbeat。
// 发出的邮件读 Mock 发信的记录（mockLog.mail），心跳读 Mock 心跳收到的请求；"发送后、记录前中断"的中断点叫 notify.deliver.after-send。
type Row = Record<string, unknown>;
const mails = async (r: Run) => (await r.read()).mockLog.flatMap((s) => s.mail);
const mailsIn = async (r: Run, step: string) => (await r.read()).mockLog.filter((s) => s.step.endsWith(`:${step}`)).flatMap((s) => s.mail);
const beatsIn = async (r: Run, step: string) => (await r.read()).mockLog.filter((s) => s.step.endsWith(`:${step}`)).flatMap((s) => s.requests).filter((q) => q.adapter === "heartbeat" && q.key === "GET heartbeat ok");

test("notify:once 正常情况下同一事件只发一次；发送后、记录前连续中断两次，总共也只发两次，第二次注明可能重复", async ({ run }) => {
  await run.scenario("notify-once");
  expect(await mails(run)).toHaveLength(1);
  const [n] = await run.rows("notifications");
  expect(n).toMatchObject({ status: "sent" });
  expect((await run.rows("delivery_attempts")).filter((a) => a.produced_by === "notify.deliver" && a.outcome === "sent")).toHaveLength(1);

  const crashed = await run.child("crash");
  await crashed.scenario("notify-once", { variant: "crash-after-send" });
  const sent = await mails(crashed);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.subject).toContain("可能重复");
  expect(sent[0]?.subject).not.toContain("可能重复");
});

test("notify:fallback 跨三个不同事件各明确失败一次：这一轮不发成功心跳，记送达失败；结果不明不算次数；之后发送成功一次，下一轮恢复心跳；重启后计数不丢", async ({ run }) => {
  // 收尾返修（a7 F23）：场景把 e1–e5 的产生时间写死后，每一轮投递谁、按什么顺序都确定了，按投递记录逐次核对（plan 4.7：
  // 明确失败下一轮再试；结果不明只再发一次、标题注明"可能重复"；同一事件最多 2 次）。每个事件的结果按尝试号排好。
  const attemptsBy = async (): Promise<Record<string, string[]>> => {
    const keyOf = new Map((await run.rows("notifications")).map((x) => [String(x.id), String(x.event_key)]));
    const out: Record<string, string[]> = {};
    const rows = (await run.rows("delivery_attempts")).filter((a) => a.produced_by === "notify.deliver" && a.outcome !== "started");
    for (const a of rows.sort((x, y) => Number(x.attempt) - Number(y.attempt))) (out[keyOf.get(String(a.notification_id)) ?? "?"] ??= []).push(String(a.outcome));
    return out;
  };
  await run.scenario("notify-fallback", { step: "s1" });
  expect(await beatsIn(run, "s1")).toHaveLength(1);
  expect(await attemptsBy()).toEqual({ e1: ["failed"], e2: ["unknown"], e3: ["failed"] });
  await run.scenario("notify-fallback", { step: "s2" });
  expect(await beatsIn(run, "s2")).toEqual([]);
  // 改正（发起人 2026-12-29 定，报告第 9 条、a7 #13）：事件时刻写死后，e1、e2、e3 在 s2 都用满了 2 次（plan 4.7"同一事件最多 2 次，之后只留在状态页"），
  // 记 given_up；只失败过 1 次、下一轮还要再试的 e4 记 failed（docs/wiring.md"场景约定·送达状态"）。原来的"failed 恰好是 e1、e3、e4"按哪种读法都过不了正确实现。
  const notes = await run.rows("notifications");
  expect(notes.filter((x) => x.status === "failed").map((x) => x.event_key).sort()).toEqual(["e4"]);
  expect(notes.filter((x) => x.status === "given_up").map((x) => x.event_key).sort()).toEqual(["e1", "e2", "e3"]);
  expect(await attemptsBy()).toEqual({ e1: ["failed", "failed"], e2: ["unknown", "failed"], e3: ["failed", "failed"], e4: ["failed"] });
  // 只有结果不明后重发的那一封（e2）标题注明"可能重复"（邮件带的事件键见 docs/wiring.md"邮件带的事件键"）。
  const s2 = await mailsIn(run, "s2");
  expect(s2.filter((m) => m.subject.includes("可能重复")).map((m) => m.events)).toEqual([["e2"]]);
  const restarted = await run.scenario("notify-fallback", { step: "restart" });
  // E1b 收尾补修（chk3 G3-c-02，plan 4.7"第 3 次失败后重启"）：restart 步在部署上换新的执行单元——调试入口把它放进新的工作线程
  // （src/lib/debug/restart-isolation.ts），新的模块实例里这是第一次运行，之前各步的进程内存带不过来。
  expect(restarted.isolation?.map((x) => x.steps)).toEqual([["restart"]]);
  expect(restarted.isolation?.[0]?.instance.thread).toBeGreaterThan(0);
  expect(restarted.isolation?.[0]?.instance.calls).toBe(1);
  // E1b 返修（l2，G-g5-05）：restart、s5 两步在心跳之前各跑一次 foundation.self-check，这一轮除心跳自身之外有应跑且成功的任务
  // （W-19 cycleHealthy 要求至少一个应跑任务）；restart 不发心跳只能是因为跨事件的失败计数没丢，s5 恰好一次心跳证明成功投递后恢复。
  expect((await run.jobIn("restart", "foundation.self-check")).status).toBe("ok");
  expect(await beatsIn(run, "restart")).toEqual([]);
  await run.scenario("notify-fallback", { step: "s4" });
  // 用满 2 次的 e1、e2、e3 不再发；e4 第二次、e5 第一次都发成功。
  expect(await attemptsBy()).toEqual({ e1: ["failed", "failed"], e2: ["unknown", "failed"], e3: ["failed", "failed"], e4: ["failed", "sent"], e5: ["sent"] });
  await run.scenario("notify-fallback", { step: "s5" });
  expect((await run.jobIn("s5", "foundation.self-check")).status).toBe("ok");
  expect(await beatsIn(run, "s5")).toHaveLength(1);
});

test("notify:reminders 卖出建议前 7 天每天一次，之后每周一次；稍后停 7 天，拒绝停止", async ({ run }) => {
  const reminders = async (r: Run) => (await r.rows("notifications")).filter((x: Row) => x.template === "reminder" && x.produced_by === "notify.reminders").length;
  const days = ["01-06", "01-07", "01-08", "01-09", "01-10", "01-11", "01-12"];
  for (const [i, d] of days.entries()) {
    await run.scenario("notify-reminders", { step: `d${d}` });
    expect(await reminders(run), d).toBe(i + 1);
  }
  for (const d of ["01-13", "01-14", "01-15", "01-16", "01-17", "01-18"]) await run.scenario("notify-reminders", { step: `d${d}` });
  expect(await reminders(run)).toBe(7);
  await run.scenario("notify-reminders", { step: "d01-19" });
  expect(await reminders(run)).toBe(8);
  await run.scenario("notify-reminders", { step: "d01-26" });
  expect(await reminders(run)).toBe(9);

  const later = await run.child("later");
  for (const d of ["01-06", "01-09", "01-11"]) await later.scenario("notify-reminders-later", { step: `d${d}` });
  expect(await reminders(later)).toBe(0);
  for (const d of ["01-12", "01-13"]) await later.scenario("notify-reminders-later", { step: `d${d}` });
  expect(await reminders(later)).toBeGreaterThan(0);

  const rejected = await run.child("rejected");
  await rejected.scenario("notify-reminders-rejected");
  expect(await reminders(rejected)).toBe(0);
});

test("notify:quiet-month 没有任何动作的一个月只有一封月报，写明每个条件为什么不满足", async ({ run }) => {
  await run.scenario("notify-quiet-month");
  const reports = (await run.rows("notifications")).filter((x) => x.template === "monthly-report");
  expect(reports).toHaveLength(1);
  expect(reports[0]?.produced_by).toBe("notify.monthly");
  // 收尾返修（a7 F25）：不只是通知行只有一条，Mock 发信也只真的收到一封月报（两步都跑了 notify.deliver）。
  const sentMonthly = [...(await mailsIn(run, "monthly")), ...(await mailsIn(run, "again"))];
  expect(sentMonthly).toHaveLength(1);
  expect(sentMonthly[0]?.events).toEqual([reports[0]?.event_key]);
  const conditions = ((reports[0]?.params as Row).conditions ?? []) as string[];
  for (const key of ["phase1-delivered", "financing-rate", "rent-collected", "current-ratio", "share-growth", "trend-confirmed"]) expect(conditions.join("\n")).toContain(key);
  expect(conditions.length).toBeGreaterThanOrEqual(12);
  expect(conditions.every((c) => c.includes(":") && c.split(":")[1]?.trim() !== "")).toBe(true);
});

test("notify:merge-day 同一天两件一般事项合成一封；同一天的成交单独一封；到账邮件单独发到跟投人邮箱，汇总里没有它；别的模板写了发起人以外的收件人不发并记原因", async ({ run }) => {
  await run.scenario("notify-merge-day", { step: "daytime" });
  const day = await mailsIn(run, "daytime");
  expect(day).toHaveLength(2);
  expect(day.filter((m) => m.to === "follower_a@example.com")).toHaveLength(1);
  expect(day.filter((m) => m.to === "stranger@example.com")).toEqual([]);
  await run.scenario("notify-merge-day", { step: "digest" });
  const night = await mailsIn(run, "digest");
  expect(night).toHaveLength(1);
  expect(night[0]?.to).not.toBe("follower_a@example.com");
  const notes = await run.rows("notifications");
  expect(notes.find((x) => x.event_key === "bad-1")).toMatchObject({ status: "refused" });
  expect(String(notes.find((x) => x.event_key === "bad-1")?.status_reason ?? "")).not.toBe("");
  // 地基返修 a5 F29：两件一般事项的记录都在（不是删光了让 every 白过），而且都并进了这封汇总。
  const general = notes.filter((x) => ["digest-1", "digest-2"].includes(String(x.event_key)));
  expect(general.map((x) => x.event_key).sort()).toEqual(["digest-1", "digest-2"]);
  expect(general.every((x) => x.status === "merged" || x.status === "sent")).toBe(true);
  // 到账邮件单独发：它的通知是"已发"，不在汇总里。
  expect(notes.filter((x) => x.recipient === "follower_a@example.com").map((x) => x.status)).toEqual(["sent"]);
  // 收尾返修（a5 F29）：晚间汇总那一封正好包含两件一般事项，没有到账那封（follower-1）、成交（fill-1）和被拒的 bad-1。
  expect([...(night[0]?.events ?? [])].sort()).toEqual(["digest-1", "digest-2"]);
  // 到账那封单独发给跟投人，只含它自己。
  expect(day.filter((m) => m.to === "follower_a@example.com").map((m) => m.events)).toEqual([["follower-1"]]);
});

test("notify:monthly-shares 有持仓且 POSITION_SOURCE 为 fills 时，月报写出账本股数，请发起人与 App 核对", async ({ run }) => {
  await run.scenario("notify-monthly-shares");
  const report = (await run.rows("notifications")).find((x) => x.template === "monthly-report");
  expect(report?.produced_by).toBe("notify.monthly");
  expect((report?.params as Row).sharesToVerify).toBe("32");
});

test("notify:heartbeat 有任务漏跑或失败，不发成功心跳", async ({ run }) => {
  await run.scenario("notify-heartbeat");
  expect(await beatsIn(run, "healthy")).toHaveLength(1);
  for (const variant of ["failed", "missed"]) {
    const r = await run.child(variant);
    await r.scenario("notify-heartbeat", { variant });
    expect(await beatsIn(r, variant), variant).toEqual([]);
  }
});

test("notify:heartbeat-body 返回 200 但正文是 OK (not found)，当作没送到，记为心跳失败，并写入一条状态级通知", async ({ run }) => {
  // CR-008：状态页上看得到这一条由 console:status 证明（状态页归 console，notify 不依赖 console），本用例不打开状态页。
  await run.scenario("notify-heartbeat-body");
  expect((await run.job("notify.heartbeat")).status).not.toBe("crashed");
  const flagged = (await run.rows("notifications")).filter((x) => x.template === "heartbeat-failed" && x.produced_by === "notify.heartbeat");
  expect(flagged).toHaveLength(1);
  expect(flagged[0]).toMatchObject({ level: "status" });
  // 第一轮审查返修 R2-F18：心跳任务这一轮确实记为失败（不是成功、也不是跳过），心跳端点确实被请求过。
  expect((await run.job("notify.heartbeat")).status).toBe("failed");
  expect((await run.read()).mockLog.flatMap((x) => x.requests).some((q) => q.adapter === "heartbeat")).toBe(true);
});

test("notify:waiting-owner 场景等你处理：一张付款单 48 小时没处理，只再提醒一次；同时邮件发不出去，送达失败和处理已超期两种状态分别记着", async ({ run }) => {
  // 收尾返修（a7 F26）：按步核对。first 时付款单才 47 小时，不提醒也不记处理已超期（不到 48 小时不催）；
  // night 那一步邮件发不出去也不在夜里反复重试：Mock 发信最多只收到一次。
  // E1b 返修（l2，G-g5-06，发起人定：保留 plan 4.7）："超过 48 小时没解决的问题"是立即发邮件的一类，夜里（59 小时）照常投递一次；
  // 明确失败下一轮再试，次日（71 小时）那一轮是第 2 次，仍失败就用满"同一事件最多 2 次"，记 given_up（docs/wiring.md"场景约定·送达状态"）。
  // 原来要求最终为 failed，只有把首次投递推迟到次日才成立，与 plan 4.7 冲突，改正为 given_up；"只再提醒一次"、两种状态分别记着的断言照旧。
  const ownerFlags = async () => (await run.rows("notifications")).filter((x) => (x.template === "reminder" || x.template === "overdue-issue") && x.produced_by === "notify.reminders");
  const attemptsOf = async (id: unknown) => (await run.rows("delivery_attempts")).filter((a) => a.notification_id === id && a.produced_by === "notify.deliver" && a.outcome !== "started").map((a) => String(a.outcome));
  await run.scenario("notify-waiting-owner", { step: "first" });
  expect(await ownerFlags()).toEqual([]);
  // E1b 第二轮返修（l2，G2-g5-04，发起人照推荐批准追加；投递时点与重试照 plan 4.7 不变）：47 小时一封都不发；
  // night（59 小时）、next-day（71 小时）各恰好调用一次 Mock 发信，两封的事件键都只指向同一条付款提醒——只写失败记录、不真的调发信适配器的实现在这里失败。
  expect(await mailsIn(run, "first")).toEqual([]);
  await run.scenario("notify-waiting-owner", { step: "night" });
  expect((await mailsIn(run, "night")).length).toBeLessThanOrEqual(1);
  const nightReminders = (await ownerFlags()).filter((x) => x.template === "reminder");
  expect(nightReminders).toHaveLength(1);
  expect(await attemptsOf(nightReminders[0]?.id)).toEqual(["failed"]);
  expect(nightReminders[0]).toMatchObject({ status: "failed" });
  await run.scenario("notify-waiting-owner", { step: "next-day" });
  const notes = await run.rows("notifications");
  const reminders = notes.filter((x) => x.template === "reminder" && x.produced_by === "notify.reminders");
  expect(reminders).toHaveLength(1);
  expect(reminders[0]).toMatchObject({ status: "given_up" });
  expect(await attemptsOf(reminders[0]?.id)).toEqual(["failed", "failed"]);
  for (const step of ["night", "next-day"]) {
    const sent = await mailsIn(run, step);
    expect(sent, step).toHaveLength(1);
    expect(sent[0]?.events, step).toEqual([reminders[0]?.event_key]);
  }
  const overdue = notes.filter((x) => x.template === "overdue-issue" && x.produced_by === "notify.reminders");
  expect(overdue).toHaveLength(1);
  expect(overdue[0]).toMatchObject({ level: "status" });
  expect((await run.rows("delivery_attempts")).filter((a) => a.outcome === "failed").length).toBeGreaterThan(0);
});

test("notify:daily-budget 同一天 26 件要发的事：前 20 封照发；之后的成交、暂停、赎回、付款类照发，其余并进 21:30 的汇总", async ({ run }) => {
  // 第三次审查 F17：第 20 封之后四类例外各有一件（原来缺赎回），另有两件其余类，所以是 26 件、白天发 24 封（原为 25 件、23 封）。
  await run.scenario("notify-daily-budget", { step: "daytime" });
  expect(await mailsIn(run, "daytime")).toHaveLength(24);
  const notes = await run.rows("notifications");
  for (const k of ["fill-c", "pause-a", "redeem-a", "payout-a"]) expect(notes.find((x) => x.event_key === k), k).toMatchObject({ status: "sent" });
  for (const k of ["other-a", "other-b"]) expect(notes.find((x) => x.event_key === k)?.status, k).not.toBe("sent");
  await run.scenario("notify-daily-budget", { step: "digest" });
  expect(await mailsIn(run, "digest")).toHaveLength(1);
  // 地基返修 a5 F29：超额的两件其余类都在，都并进了 21:30 的汇总。
  const merged = (await run.rows("notifications")).filter((x) => ["other-a", "other-b"].includes(String(x.event_key)));
  expect(merged.map((x) => [x.event_key, x.status]).sort()).toEqual([["other-a", "merged"], ["other-b", "merged"]]);
  // 收尾返修（a5 F29）：21:30 那一封汇总正好包含这两件其余类，没有已经照发的例外类。
  const digest = await mailsIn(run, "digest");
  expect([...(digest[0]?.events ?? [])].sort()).toEqual(["other-a", "other-b"]);
});
