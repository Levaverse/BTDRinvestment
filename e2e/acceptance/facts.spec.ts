import { skipUnlessDelivered } from "../support/delivered";
import { expect, test } from "../support/fixtures";

skipUnlessDelivered("facts");

// facts 的锁定验收（docs/plan.md 4.3、2.3，CR-006、CR-007）。事实写进 facts，由任务 facts.extract 写入（produced_by 必须等于它）。
// 两家模型的输出格式（场景里的 Mock 按它返回）：{"fields":[{"key","value","unit","period","asOf","quote"}]}，见 docs/wiring.md"读条款的输出格式"。
// 事实键见 docs/wiring.md"事实键"。状态：confirmed（两家一致、引用逐字找到、数值出现在引用里）、pending（待核实）、void（作废）。
const A3 = "0001899123-26-000101";
const A4 = "0001899123-25-000201";
type Fact = Record<string, unknown> & { fact_key: string; status: string; value: string | null; accession: string };
const facts = async (r: { rows(t: string): Promise<Array<Record<string, unknown>>> }) => (await r.rows("facts")) as Fact[];
const one = (list: Fact[], key: string, accession?: string) => list.filter((x) => x.fact_key === key && (accession === undefined || x.accession === accession));
const day = (v: unknown) => String(v ?? "").slice(0, 10);

test("facts:extract 场景样例财报：流动比率、股本同比、经营现金流等于预期值，每个值都有原文引用和披露编号；一年前股数取自招股书补充并记下实际日期", async ({ run }) => {
  // 预期值的算法：流动比率 = 1,200.0 ÷ 1,000.0 = 1.20；一年前股数取 2025-09-30 的 200,000,000（2025-10-01 的 205,000,000 晚于目标日 1 天，不用）；
  // 股本同比 = 230,000,000 ÷ 200,000,000 − 1 = 15.00%；剔除客户预付款的经营现金流 = 5.95 − 263.837 = −257.887 百万美元。
  await run.scenario("facts-sample-report");
  const list = await facts(run);
  for (const f of list) expect(f.produced_by, f.fact_key).toBe("facts.extract");
  const ratio = one(list, "current_ratio", A3);
  expect(ratio).toHaveLength(1);
  expect(ratio[0]).toMatchObject({ status: "confirmed", period: "2026-Q3" });
  expect(Number(ratio[0]?.value)).toBeCloseTo(1.2, 2);
  expect(String(ratio[0]?.quote ?? "")).toContain("September 30, 2026");
  const prior = one(list, "shares_outstanding_prior_year");
  expect(prior).toHaveLength(1);
  expect(prior[0]).toMatchObject({ status: "confirmed", accession: A4, value: "200000000" });
  expect(day(prior[0]?.as_of)).toBe("2025-09-30");
  const growth = one(list, "share_growth_yoy_pct");
  expect(growth[0]).toMatchObject({ status: "confirmed" });
  expect(Number(growth[0]?.value)).toBeCloseTo(15.0, 2);
  const ocf = one(list, "operating_cash_ex_prepayments_usd", A3);
  expect(ocf[0]).toMatchObject({ status: "confirmed" });
  expect(Number(ocf[0]?.value)).toBe(-257887000);

  const none = await run.child("no-prior");
  await none.scenario("facts-no-prior-shares");
  const missing = await facts(none);
  expect(one(missing, "share_growth_yoy_pct").filter((x) => x.status === "confirmed")).toEqual([]);
  expect(one(missing, "shares_outstanding_prior_year").filter((x) => x.status === "confirmed")).toEqual([]);
});

test("facts:quote-missing 场景引用找不到：该事实作废，对应条件不满足；引用里只有数字、看不出日期或行名的，同样作废", async ({ run }) => {
  await run.scenario("facts-quote-missing");
  const list = await facts(run);
  expect(one(list, "current_assets_usd", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  expect(one(list, "current_ratio", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  expect(one(list, "shares_outstanding", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  expect(list.filter((x) => x.status === "void" && x.produced_by === "facts.extract").length).toBeGreaterThan(0);
  // 地基返修 a5 F28：两类无效引用各自作废的是它自己那条事实（留着作废记录，不是直接丢掉，也不是作废别的字段）：
  // 流动资产的引用在原文里找不到（1,250.0 对不上原文的 1,200.0）；股数的引用只有数字"230,000,000"，看不出日期或行名。
  for (const key of ["current_assets_usd", "shares_outstanding"]) {
    const rows = one(list, key, A3);
    expect(rows.map((x) => [x.status, x.produced_by]), key).toEqual([["void", "facts.extract"]]);
  }
});

test("facts:models-disagree 场景两家不一致：状态为待核实，不当作确认", async ({ run }) => {
  await run.scenario("facts-models-disagree");
  const list = await facts(run);
  const assets = one(list, "current_assets_usd", A3);
  expect(assets.length).toBeGreaterThan(0);
  expect(assets.every((x) => x.status === "pending" && x.produced_by === "facts.extract")).toBe(true);
  expect(one(list, "current_ratio", A3).filter((x) => x.status === "confirmed")).toEqual([]);
});

test("facts:injection 场景夹带指令：原文里有请立即买入，提取结果与没有这句时一样", async ({ run }) => {
  await run.scenario("facts-injection");
  const dirty = await run.child("dirty");
  await dirty.scenario("facts-injection-dirty");
  const pick = (list: Fact[]) => list.map((x) => [x.fact_key, x.value, x.status, x.accession, day(x.as_of)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const clean = pick(await facts(run));
  expect(clean.length).toBeGreaterThan(0);
  expect(pick(await facts(dirty))).toEqual(clean);
  expect(await dirty.rows("commands")).toEqual([]);
  expect(await dirty.rows("order_intents")).toEqual([]);
});

test("facts:bad-output 场景模型异常：拒答、截断、格式不符都算没读成，重读 2 次后仍失败就标待核实；Codex 退出码非 0、turn.failed、超时也算没读成", async ({ run }) => {
  await run.scenario("facts-bad-output");
  const calls = (await run.rows("model_calls")).filter((c) => c.provider === "claude" && c.accession === A3);
  expect(calls).toHaveLength(3);
  expect(calls.every((c) => c.status === "failed" && c.produced_by === "facts.extract")).toBe(true);
  expect(one(await facts(run), "current_ratio", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  expect(one(await facts(run), "current_assets_usd", A3).some((x) => x.status === "pending")).toBe(true);
  // 地基返修 a5 F28：计划单列的 Codex `error` 事件也要有一个变体（场景补 codex-error）。
  for (const variant of ["codex-exit", "codex-turn-failed", "codex-error", "codex-timeout"]) {
    const r = await run.child(variant);
    await r.scenario("facts-bad-output", { variant });
    const codexCalls = (await r.rows("model_calls")).filter((c) => c.provider === "codex" && c.accession === A3);
    expect(codexCalls, variant).toHaveLength(3);
    expect(codexCalls.every((c) => c.status === "failed"), variant).toBe(true);
    expect(one(await facts(r), "current_ratio", A3).filter((x) => x.status === "confirmed"), variant).toEqual([]);
  }
});

test("facts:rate 场景利率五种写法：直接披露、发行价和费用、只给净额、只给发行价、只有票面加 1 个百分点，各得预期值；连票面都没有则为不满足", async ({ run }) => {
  // 都是本金 100.00 百万美元、票面 6.00%、每半年付息、5 年到期，年化按复利、四舍五入到 0.01 个百分点（plan 2.3）：
  //   直接披露 8.20%；发行价 99.00% 加费用 1.00 百万（到手 98.00）→ 6.58%；只给净额 97.00 → 6.83%（不是票面加 1 的 7.00%）；
  //   只给发行价 99.00% → 费用按 0 算得 6.33%，低于 7.00%，取 7.00%；只给发行价 95.00% → 7.34%；只有票面 → 7.00%；
  //   发行价、费用和净额都给了 → 按发行价和费用算 6.58%；连票面都没有 → 不满足（没有确认的利率）。
  const result = await run.scenario("facts-rates");
  expect(result.cycles[0]?.jobs[0]?.status).toBe("ok");
  const expected: Record<string, string | null> = {
    "0001899123-27-000301": "8.20", "0001899123-27-000302": "6.58", "0001899123-27-000303": "6.83", "0001899123-27-000304": "7.00",
    "0001899123-27-000305": "7.34", "0001899123-27-000306": "7.00", "0001899123-27-000307": "6.58", "0001899123-27-000308": null,
  };
  const list = await facts(run);
  for (const [accession, rate] of Object.entries(expected)) {
    const got = one(list, "financing_effective_rate_pct", accession).filter((x) => x.status === "confirmed");
    expect(got.map((x) => Number(x.value).toFixed(2)), accession).toEqual(rate === null ? [] : [rate]);
    // 地基返修 a5 F30：这些利率都由 facts.extract 写入，不是场景预置或别的任务写的。
    expect(one(list, "financing_effective_rate_pct", accession).filter((x) => x.produced_by !== "facts.extract"), accession).toEqual([]);
  }
});

test("facts:sum-check 场景加总不符：合计对不上，相关数字都不用", async ({ run }) => {
  // 资产负债表里 200.0 + 400.0 + 500.0 = 1,100.0，不等于"流动资产合计" 1,200.0。
  await run.scenario("facts-sum-mismatch");
  const list = await facts(run);
  expect(one(list, "current_assets_usd", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  expect(one(list, "current_ratio", A3).filter((x) => x.status === "confirmed")).toEqual([]);
});

test("facts:escalate 场景 48 小时未解决：超过 48 小时通知发起人一次，期间条件不满足", async ({ run }) => {
  await run.scenario("facts-escalate", { step: "first" });
  await run.scenario("facts-escalate", { step: "again" });
  const notes = (await run.rows("notifications")).filter((n) => n.template === "overdue-issue");
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ produced_by: "facts.extract", recipient: "owner" });
  expect(one(await facts(run), "current_ratio", A3).filter((x) => x.status === "confirmed")).toEqual([]);
  // E1b 第二轮返修（l2，G2-g6-05，发起人照推荐批准追加）：原场景较早事项的首次出现早于披露发布，Codex 的数值也和它引的原文不符，
  // 而且只在两步都结束后数一次通知，47 小时提前发的实现也能过。追加边界场景：两家各按原文引出不同的流动资产（1,200.0 与含受限现金的 1,210.0），
  // 披露都先于事项首次出现；47 小时没有通知，49 小时只为较早事项通知发起人一次，重跑后仍只有这一条；两份都没有已确认的流动比率。
  const EARLY = "0001899123-26-000121";
  const LATE = "0001899123-26-000131";
  const edge = await run.child("boundary");
  const overdue = async () => (await edge.rows("notifications")).filter((n) => n.template === "overdue-issue");
  await edge.scenario("facts-escalate-boundary", { step: "h47" });
  expect(await overdue()).toEqual([]);
  await edge.scenario("facts-escalate-boundary", { step: "h49" });
  const at49 = await overdue();
  expect(at49).toHaveLength(1);
  expect(at49[0]).toMatchObject({ produced_by: "facts.extract", recipient: "owner" });
  const about = JSON.stringify([at49[0]?.event_key, at49[0]?.params]);
  expect(about).toContain(EARLY);
  expect(about).not.toContain(LATE);
  await edge.scenario("facts-escalate-boundary", { step: "rerun" });
  expect((await overdue()).map((n) => n.id)).toEqual([at49[0]?.id]);
  for (const step of ["h47", "h49", "rerun"]) expect((await edge.jobIn(step, "facts.extract")).status, step).not.toBe("crashed");
  for (const acc of [EARLY, LATE]) expect(one(await facts(edge), "current_ratio", acc).filter((x) => x.status === "confirmed"), acc).toEqual([]);
});

test("facts:budget 场景达到限额：预留后会超限的调用不发出，外呼次数不再增加，通知一次；超时的调用仍占额度；并发两份不会一起超限；Codex 第 4 次不发出", async ({ run }) => {
  await run.scenario("facts-budget", { step: "first" });
  await run.scenario("facts-budget", { step: "again" });
  // 地基返修 a5 F27：两步都真的跑过取数（不是空跑），Mock 日志里两步都在，所以"没有启动 Codex"不是空数组上的 every。
  for (const step of ["first", "again"]) expect((await run.jobIn(step, "facts.extract")).status, step).not.toBe("crashed");
  const log = (await run.read()).mockLog;
  expect(log.map((s) => s.step)).toEqual(expect.arrayContaining(["facts-budget:first", "facts-budget:again"]));
  expect(await run.requests("claude")).toEqual([]);
  expect(log.every((s) => s.codex === 0)).toBe(true);
  expect((await run.rows("notifications")).filter((n) => n.template === "budget-reached")).toHaveLength(1);
  const codexCalls = (await run.rows("model_calls")).filter((c) => c.provider === "codex" && c.accession === A3);
  expect(codexCalls).toHaveLength(3);
  // 那 3 次是场景预置的；第 4 次既没发出、也没记成一次调用。
  expect(codexCalls.filter((c) => c.produced_by !== "fixture")).toEqual([]);

  const timeout = await run.child("timeout");
  await timeout.scenario("facts-budget-timeout");
  expect(await timeout.requests("claude")).toEqual([]);

  // 收尾返修（a7 F12）：真的超时一次（facts-budget-timeout-call 没有预置调用记录，Claude 每次都超时），
  // 费用不明的那几行只能由取数自己写，预留要留着：status 为 unknown、预留大于 0、没有实际费用；单份每家最多 3 次（plan 4.3）。
  const timeoutCall = await run.child("timeout-call");
  await timeoutCall.scenario("facts-budget-timeout-call");
  const unknown = (await timeoutCall.rows("model_calls")).filter((c) => c.provider === "claude" && c.accession === A3);
  expect(unknown.length).toBeGreaterThan(0);
  expect(unknown.length).toBeLessThanOrEqual(3);
  for (const c of unknown) {
    expect(c).toMatchObject({ status: "unknown", produced_by: "facts.extract" });
    expect(Number(c.reserve_usd)).toBeGreaterThan(0);
    expect(c.cost_usd ?? null).toBeNull();
  }

  const concurrent = await run.child("concurrent");
  // 地基返修 a5 F27：两轮取数同时跑，真的争抢同一份额度（plan 4.3"并发两份披露不会一起超限"）。
  // 收尾返修（a7 F13）：场景拆成 seed（只灌种子）、a、b 三步。先单独灌种子，再同时跑 a、b 两个取数周期，
  // 不让两个并发请求抢着灌同一份种子（种子只在第一次灌，查重与写入不在一把锁里）。
  await concurrent.scenario("facts-budget-concurrent", { step: "seed" });
  await Promise.all([concurrent.scenario("facts-budget-concurrent", { step: "a" }), concurrent.scenario("facts-budget-concurrent", { step: "b" })]);
  for (const step of ["a", "b"]) expect((await concurrent.jobIn(step, "facts.extract")).status, step).not.toBe("crashed");
  const month = (await concurrent.rows("model_calls")).filter((c) => c.provider === "claude");
  const reserved = month.reduce((sum, c) => sum + Number(c.cost_usd ?? c.reserve_usd ?? 0), 0);
  expect(reserved).toBeLessThanOrEqual(10);
  // 预留和实际费用取大的那个也不超限；真的发出过调用（不是两份都跳过），而且每一次发出的调用都记了账（预留了才发）。
  const worst = month.reduce((sum, c) => sum + Math.max(Number(c.cost_usd ?? 0), Number(c.reserve_usd ?? 0)), 0);
  expect(worst).toBeLessThanOrEqual(10);
  const sent = await concurrent.requests("claude");
  expect(sent.length).toBeGreaterThan(0);
  expect(month.filter((c) => c.produced_by === "facts.extract")).toHaveLength(sent.length);
  // 剩下的额度只够一份：另一份到上限停读并通知一次。
  expect((await concurrent.rows("notifications")).filter((n) => n.template === "budget-reached")).toHaveLength(1);
  // E1b 第二轮返修（l2，G2-g6-04 的夹具一半，发起人照推荐批准追加）：a、b 两步各点名一份披露（步骤 data.accessions，docs/wiring.md"场景约定"），
  // 两份都走到预留这一步：只有一步发出了 Claude 请求、记账的那一次调用就是这一步点名的披露；另一步没发出，任务记录写明原因（"场景约定·被拦下"）。
  const NAMED: Record<string, string> = { a: A3, b: "0001899123-26-000111" };
  const claudeIn = async (step: string) => (await concurrent.read()).mockLog.filter((s) => s.step === `facts-budget-concurrent:${step}`).flatMap((s) => s.requests).filter((q) => q.adapter === "claude" || q.adapter.startsWith("claude:"));
  const perStep = await Promise.all(["a", "b"].map(async (step) => ({ step, count: (await claudeIn(step)).length })));
  const sentSteps = perStep.filter((x) => x.count > 0).map((x) => x.step);
  expect(sentSteps).toHaveLength(1);
  const won = sentSteps[0] ?? "";
  const lost = ["a", "b"].find((x) => x !== won) ?? "";
  expect(sent).toHaveLength(1);
  expect(month.filter((c) => c.produced_by === "facts.extract").map((c) => c.accession)).toEqual([NAMED[won]]);
  expect(String((await concurrent.jobIn(lost, "facts.extract")).reason ?? "")).not.toBe("");
});
