import { skipUnlessDelivered } from "../support/delivered";
import { expect, test } from "../support/fixtures";

skipUnlessDelivered("prices");

// prices 的锁定验收（docs/plan.md 4.1）。读数写进 prices 自己建的 price_readings（列见 src/lib/contracts/price-reading.ts），
// 由任务 prices.daily 写入（produced_by 必须等于它）。"无法判断"即 usable = false 且写明原因，不用旧数据顶替。
type Reading = Record<string, unknown> & { trading_day: string; usable: boolean };
const dayOf = (r: Record<string, unknown>) => String(r.trading_day).slice(0, 10);
const num = (v: unknown) => Number(v);

test("prices:readings 场景行情正常：写出当日指标、两源收盘价和来源；重复运行仍只有一条（勘误演练）", async ({ run }) => {
  await run.scenario("prices-normal");
  await run.scenario("prices-normal", { attempt: 2 });
  const rows = (await run.rows("price_readings")) as Reading[];
  const today = rows.filter((r) => dayOf(r) === "2027-01-04");
  expect(today).toHaveLength(1);
  const r = today[0] as Reading;
  expect(r).toMatchObject({ usable: true, produced_by: "prices.daily", source_primary: "tiingo", source_secondary: "alpaca" });
  expect(num(r.close_primary)).toBeCloseTo(3.0, 2);
  expect(num(r.close_secondary)).toBeCloseTo(3.01, 2);
  for (const k of ["high_13w", "ma_10w", "ma_10m"]) expect(r[k], k).not.toBeNull();
  expect((await run.job("prices.daily")).status).toBe("ok");
});

test("prices:source-mismatch 场景两源不一致：收盘价相差超过 0.5%，当天标无法判断", async ({ run }) => {
  await run.scenario("prices-mismatch");
  const r = ((await run.rows("price_readings")) as Reading[]).find((x) => dayOf(x) === "2027-01-04");
  expect(r).toMatchObject({ usable: false, produced_by: "prices.daily" });
  expect(String(r?.reason ?? "")).not.toBe("");
});

test("prices:indicators 场景固定历史：13 周高点、10 周均线、10 个月均线与手算结果一致，误差不超过 0.01", async ({ run }) => {
  // 手算（每周一个价，第 k 周收 2.00 + 0.01k；读数日 2027-01-29 是第 55 周、也是一月最后一个交易日）。
  // 例外（收尾返修 a7 F9，让"把本周算进 13 周高点"的错误算法超出容差）：第 55 周（本周）收 2.60，第 46 周收 2.41，2026-04-30 当天收 2.11；
  // 三处一起调过，下面三个预期值仍精确成立：
  //   13 周高点 = 此前 13 周（不含本周）周收盘的最高 = 2.54；10 周均线 = 含本周的最近 10 个周收盘的平均 = 2.505；
  //   10 个月均线 = 含本月的最近 10 个月末收盘的平均 = 2.357。
  await run.scenario("prices-history");
  const r = ((await run.rows("price_readings")) as Reading[]).find((x) => dayOf(x) === "2027-01-29");
  expect(r).toMatchObject({ usable: true, produced_by: "prices.daily" });
  expect(Math.abs(num(r?.high_13w) - 2.54)).toBeLessThanOrEqual(0.01);
  expect(Math.abs(num(r?.ma_10w) - 2.505)).toBeLessThanOrEqual(0.01);
  expect(Math.abs(num(r?.ma_10m) - 2.357)).toBeLessThanOrEqual(0.01);
});

test("prices:signals 场景周线突破：第一周不确认，第二周站稳才确认；第二周跌回则不确认", async ({ run }) => {
  await run.scenario("prices-weekly-breakout");
  const rows = (await run.rows("price_readings")) as Reading[];
  expect(rows.find((x) => dayOf(x) === "2027-01-15")).toMatchObject({ weekly_signal: false, produced_by: "prices.daily" });
  const confirmed = rows.find((x) => dayOf(x) === "2027-01-22");
  expect(confirmed).toMatchObject({ weekly_signal: true, produced_by: "prices.daily" });
  expect(num(confirmed?.breakout)).toBeCloseTo(3.0, 2);

  const fallback = await run.child("fallback");
  await fallback.scenario("prices-weekly-breakout", { variant: "fallback" });
  const later = ((await fallback.rows("price_readings")) as Reading[]).find((x) => dayOf(x) === "2027-01-22");
  expect(later).toMatchObject({ weekly_signal: false, produced_by: "prices.daily" });
});

test("prices:split 场景拆合股：历史价整体重算，不误报突破", async ({ run }) => {
  await run.scenario("prices-split");
  const r = ((await run.rows("price_readings")) as Reading[]).find((x) => dayOf(x) === "2027-01-15");
  expect(r).toMatchObject({ usable: true, weekly_signal: false, produced_by: "prices.daily" });
  expect(num(r?.close_primary)).toBeCloseTo(3.0, 2);
  expect(num(r?.high_13w)).toBeCloseTo(3.0, 2);
  // E1b 第二轮返修（l2，G2-g6-06，发起人照推荐批准追加）：上面只有拆合股之后一步，两源直接给复权后的历史，库里没有旧口径的历史可留。
  // 追加两步：before-split（2027-01-08 收盘后）两源给拆合股之前的价（0.30），任务写下旧口径；after-split 换成复权后的两源行情重跑。
  // 同一个交易日只有一条读数，已按新口径重算（2027-01-08 变成 3.00），当日没有虚假突破；留着旧历史只追加新一天的实现会在这里报突破而失败。
  const two = await run.child("two-step");
  await two.scenario("prices-split", { variant: "two-step", step: "before-split" });
  const old = ((await two.rows("price_readings")) as Reading[]).filter((x) => dayOf(x) === "2027-01-08");
  expect(old).toHaveLength(1);
  expect(old[0]).toMatchObject({ usable: true, produced_by: "prices.daily" });
  expect(num(old[0]?.close_primary)).toBeCloseTo(0.3, 2);
  // E1b 第二轮收尾（G2-g6-06 的 price_bars 一半，最少列见 src/lib/contracts/price-reading.ts 开头）：第一步写下旧口径的日线。
  type Bar = Record<string, unknown> & { source: string; trading_day: string };
  const barsOld = ((await two.rows("price_bars")) as Bar[]).filter((x) => dayOf(x) === "2027-01-08");
  expect(barsOld.length).toBeGreaterThan(0);
  expect(new Set(barsOld.map((x) => x.source)).size).toBe(barsOld.length);
  for (const b of barsOld) {
    expect(b.produced_by).toBe("prices.daily");
    expect(num(b.adj_close)).toBeCloseTo(0.3, 2);
  }
  await two.scenario("prices-split", { variant: "two-step", step: "after-split" });
  const after = (await two.rows("price_readings")) as Reading[];
  expect(after).toHaveLength(new Set(after.map(dayOf)).size);
  const redone = after.filter((x) => dayOf(x) === "2027-01-08");
  expect(redone).toHaveLength(1);
  expect(num(redone[0]?.close_primary)).toBeCloseTo(3.0, 2);
  const today = after.find((x) => dayOf(x) === "2027-01-15");
  expect(today).toMatchObject({ usable: true, weekly_signal: false, produced_by: "prices.daily" });
  expect(num(today?.close_primary)).toBeCloseTo(3.0, 2);
  expect(num(today?.high_13w)).toBeCloseTo(3.0, 2);
  // price_bars 同样整体改写：同一来源同一交易日只有一条，2027-01-08 已按新口径变成 3.00，来源个数不变。
  const bars = (await two.rows("price_bars")) as Bar[];
  expect(bars).toHaveLength(new Set(bars.map((x) => `${x.source}|${dayOf(x)}`)).size);
  const barsNew = bars.filter((x) => dayOf(x) === "2027-01-08");
  expect(new Set(barsNew.map((x) => x.source))).toEqual(new Set(barsOld.map((x) => x.source)));
  for (const x of barsNew) expect(num(x.adj_close)).toBeCloseTo(3.0, 2);
  for (const step of ["before-split", "after-split"]) expect((await two.jobIn(step, "prices.daily")).status, step).toBe("ok");
});

test("prices:missing 场景缺一天数据：缺数、收盘价为 0 或形状不对标无法判断，不用旧数据顶替；连续 3 个交易日就停买", async ({ run }) => {
  for (const variant of ["missing-day", "zero-close", "bad-shape"]) {
    const r = await run.child(variant);
    await r.scenario("prices-missing", { variant });
    const today = ((await r.rows("price_readings")) as Reading[]).find((x) => dayOf(x) === "2027-01-06");
    expect(today, variant).toMatchObject({ usable: false, produced_by: "prices.daily" });
    expect(num(today?.close_primary), variant).not.toBe(3.0);
  }
  const three = await run.child("three");
  await three.scenario("prices-missing", { variant: "three-days", step: "day-1" });
  await three.scenario("prices-missing", { variant: "three-days", step: "day-2" });
  expect((await three.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
  await three.scenario("prices-missing", { variant: "three-days", step: "day-3" });
  const state = (await three.rows("system_state"))[0];
  expect(state).toMatchObject({ pause_level: "buy", produced_by: "fixture" });
  const events = await three.rows("state_events");
  expect(events.filter((e) => e.to_value === "buy" && e.produced_by === "prices.daily")).toHaveLength(1);
});
