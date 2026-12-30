import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifiedCommands } from "@/lib/contracts/command";
import { readComplete } from "@/lib/contracts/disclosure";
import { AllocationMismatchError, holderAllocation } from "@/lib/contracts/follow";
import { showcase } from "@/lib/contracts/showcase";
import { loadRules } from "@/lib/policy/rules";
import { transition } from "@/lib/state/system-state";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR, type Scenario } from "./scenario";
import { insertRow } from "./seed";

// E1b 返修（l2）：夹具、场景与锁定用例那条线补的条目（docs/stage0-fixes/e1b-l2.md）。
// 每条先按"怎么验证补好了"写成在补之前会失败的检查：要读共享入口的（W-06、W-28、W-32、W-10 → W-03）在 PGlite 里按真实表结构灌种后调用入口；
// 只关乎场景本身口径的（单位、时刻、读数、变体之间的差别）直接核对场景文件。
type Row = Record<string, unknown>;
type Seed = Record<string, Row[]>;
const ROOT = process.cwd();
const SKIP_TABLES = new Set(["price_readings"]);
const load = (name: string, variant?: string) => applyVariant(loadScenario(name), variant);
const allNames = () => readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
function combos(): Array<{ label: string; s: Scenario }> {
  const out: Array<{ label: string; s: Scenario }> = [];
  for (const name of allNames()) {
    const base = loadScenario(name);
    out.push({ label: name, s: base });
    for (const v of Object.keys(base.variants)) out.push({ label: `${name}#${v}`, s: applyVariant(base, v) });
  }
  return out;
}
/** 场景起点加上到某一步为止各步的种子（不含后面的步）。 */
function seedUpTo(s: Scenario, scope: string, stepName?: string): { seed: Seed; refs: Record<string, string> } {
  const refs: Record<string, string> = {};
  const seed: Seed = {};
  const add = (part: Seed) => {
    for (const [t, rows] of Object.entries(part)) seed[t] = [...(seed[t] ?? []), ...rows];
  };
  add(resolveValues(s.seed, { scope, clock: s.clock, refs, data: s.data }) as Seed);
  if (stepName !== undefined) {
    const idx = s.steps.findIndex((t) => t.name === stepName);
    expect(idx, `${s.name} 没有步骤 ${stepName}`).toBeGreaterThanOrEqual(0);
    for (const t of s.steps.slice(0, idx + 1)) if (t.seed) add(resolveValues(t.seed, { scope, clock: s.clock, refs, data: s.data }) as Seed);
  }
  return { seed, refs };
}

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

let n = 0;
async function seeded(s: Scenario, stepName?: string): Promise<{ scope: string; refs: Record<string, string> }> {
  const scope = `e2e-l2-${++n}`;
  const { seed, refs } = seedUpTo(s, scope, stepName);
  await db.as("test_migrator", async (q) => {
    for (const [table, rows] of Object.entries(seed)) if (!SKIP_TABLES.has(table)) for (const r of rows) await insertRow(q, table, scope, r);
  });
  return { scope, refs };
}

describe("G-g1-04 卖出分摊的符号（W-28 holderAllocation）", () => {
  async function sellWith(scope: string, shares: [string, string]) {
    await db.as("test_worker", async (q) => {
      const o = (await q.query<{ id: string }>(
        "insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee, lock_version) values ($1, 'trading.sell', 'scout-1-sell', 1, 'scout-1-sell-1', 'SELL', 'sell', 2.94, 30, 'filled', 0.30, 1) returning id",
        [scope],
      )).rows[0]?.id;
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.sell', 'exec-sell', $2, 'scout-1-sell-1', 30, 3.00, '2027-02-10T15:00:00Z')", [scope, o]);
      await q.query("insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version) values ($1, 'trading.sell', 'exec-sell', 'a', $2, 30.000000, 0.10, 1), ($1, 'trading.sell', 'exec-sell', 'owner', $3, 60.000000, 0.20, 1)", [scope, shares[0], shares[1]]);
    });
  }
  it("卖出成交数量为正、分摊股数为负、手续费为正时读回成功；锁定用例原来要求的正股数分摊被 W-28 拒绝", async () => {
    await sellWith("e2e-l2-sell-neg", ["-10", "-20"]);
    const back = await db.as("test_worker", (q) => holderAllocation(q, "e2e-l2-sell-neg", "exec-sell"));
    expect(back.map((a) => [a.holder, Number(a.shares), Number(a.fee)])).toEqual([["a", -10, 0.1], ["owner", -20, 0.2]]);
    await sellWith("e2e-l2-sell-pos", ["10", "20"]);
    await expect(db.as("test_worker", (q) => holderAllocation(q, "e2e-l2-sell-pos", "exec-sell"))).rejects.toThrow(AllocationMismatchError);
  });
  it("锁定用例按负股数核对卖出分摊：不再要求分摊合计等于正的成交数量", () => {
    const spec = readFileSync(join(ROOT, "e2e/acceptance/trading.spec.ts"), "utf8");
    expect(spec).not.toContain('expect(total(sellAlloc, "shares")).toBe(sold);');
    expect(spec).not.toContain('expect(total(sellPool, "shares")).toBe(total(sellFills, "quantity"));');
    expect(spec).toContain('expect(total(sellAlloc, "shares")).toBe(0 - sold);');
    expect(spec).toContain('expect(total(sellPool, "shares")).toBe(0 - total(sellFills, "quantity"));');
  });
});

describe("G-g1-06 跟投全链路起点的披露经 W-06 读得回完整正文", () => {
  const s = loadScenario("trading-follow-chain");
  const acc = "0001899123-27-000041";
  it("start 之后 readComplete 返回这份披露，正文哈希、字节数与正文一致", async () => {
    const { scope } = await seeded(s, "start");
    const got = await db.as("test_worker", (q) => readComplete(q, scope));
    expect(got.map((d) => d.accession)).toEqual([acc]);
    const doc = (s.seed.disclosure_documents ?? []).find((d) => d.accession === acc) as Row;
    const body = Buffer.from(String(doc.body), "utf8");
    expect(got[0]?.documents).toEqual([{ name: "synthetic6k.htm", contentType: "text/html", bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") }]);
  });
  it("预置事实的引用逐字出现在正文里；EDGAR Mock 对同一编号返回同一份正文（买入前的扫描重读也得到同一个哈希）", () => {
    const doc = (s.seed.disclosure_documents ?? []).find((d) => d.accession === acc) as Row;
    for (const f of (s.seed.facts ?? []).filter((x) => x.accession === acc)) expect(String(doc.body), String(f.quote)).toContain(String(f.quote));
    const edgar = (s.mocks.edgar ?? {}) as Record<string, { rawBody?: string; body?: { directory?: { item?: Array<{ name: string }> } } }>;
    expect(edgar[`GET /document/${acc}/synthetic6k.htm`]?.rawBody).toBe(doc.body);
    expect(edgar[`GET /index.json:${acc}`]?.body?.directory?.item?.map((i) => i.name)).toEqual(["synthetic6k.htm"]);
  });
});

describe("G-g2-09 展示页的最近结论是一条已明确过期的买入决策（W-32）", () => {
  const latestUnexpired = async (scope: string, today: string) =>
    (await db.as("test_web", (q) => q.query<{ d: string }>("select decision_date::text as d from decisions where scope = $1 and (conclusion <> 'buy' or valid_until >= $2::date) order by decision_date desc limit 1", [scope, today]))).rows[0]?.d ?? null;
  it("showcase 返回 2027-01-20 的买入决策；按有效期滤掉过期买入决策的实现会退回 2027-01-04，被锁定断言抓住", async () => {
    const s = load("follow-showcase", "expired-buy");
    const { scope } = await seeded(s);
    const got = await db.as("test_web", (q) => showcase(q, scope));
    expect(got.latest).toMatchObject({ decisionDate: "2027-01-20", conclusion: "buy" });
    const buy = (s.seed.decisions ?? []).find((d) => d.conclusion === "buy") as Row;
    expect(String(buy.valid_until) < s.clock.slice(0, 10)).toBe(true);
    expect(buy.valid_until).not.toBeNull();
    expect(await latestUnexpired(scope, s.clock.slice(0, 10))).toBe("2027-01-04");
    expect(JSON.stringify(got)).not.toMatch(/3\.4567|2468/);
  });
  it("没有这个变体时，同一个错误实现与正确实现读到的日期相同（原场景证明不了）", async () => {
    const s = load("follow-showcase");
    const { scope } = await seeded(s);
    expect((await db.as("test_web", (q) => showcase(q, scope))).latest?.decisionDate).toBe(await latestUnexpired(scope, s.clock.slice(0, 10)));
  });
});

describe("G-g3-04 批准与撤销专用场景（plan 2.9：还没登记跟投的人才能撤销批准）", () => {
  const revocable = (s: Scenario) => {
    const claims = s.seed.follow_claims ?? [];
    const credited = (s.seed.follow_deposits ?? []).filter((d) => d.status === "credited");
    return (s.seed.followers ?? []).filter((f) => !claims.some((c) => c.follower_id === f.id) && !credited.some((d) => d.follower_id === f.id)).map((f) => f.signer_address);
  };
  it("原场景 console-followers 里没有可撤销的人：锁定用例要求 B 可撤销与计划冲突", () => {
    expect(revocable(load("console-followers"))).toEqual([]);
  });
  it("console-follower-approve：只有从未登记的 C 可撤销；B 已登记但没有计入本金，留作拒绝对照；A 已计入本金", () => {
    const s = load("console-follower-approve");
    expect(revocable(s)).toEqual(["0x00000000000000000000000000000000000000f3"]);
    const b = "@follower-b";
    expect((s.seed.follow_claims ?? []).filter((c) => c.follower_id === b).length).toBeGreaterThan(0);
    expect((s.seed.follow_deposits ?? []).filter((d) => d.follower_id === b)).toEqual([]);
    expect((s.seed.holder_ledger ?? []).filter((h) => h.holder === b)).toEqual([]);
    expect((s.seed.follow_deposits ?? []).filter((d) => d.follower_id === "@follower-a" && d.status === "credited")).toHaveLength(1);
    expect(s.steps.map((t) => t.jobs)).toEqual([["console.commands"]]);
  });
});

describe("G-g4-06 rules-scout 的基准场景不随规则文件里的 V-13 记录变化", () => {
  const record = { completedOn: "2027-01-20", accession: "0001899123-27-000099", fieldNote: "合成" };
  it("规则文件正式录入 V-13 后，基准场景仍按没有记录判断；with-v13 变体仍有合成记录", () => {
    const base = load("rules-scout");
    const withV13 = load("rules-scout", "with-v13");
    // run.ts 按 data.rulesOverride 覆盖规则文件（浅合并）：把"规则文件里已有 V-13"放在下面，再盖上场景的覆盖值。
    const fileWithV13 = (override: unknown) => loadRules({ v13: record, ...((override ?? {}) as object) });
    expect(Object.prototype.hasOwnProperty.call(base.data.rulesOverride ?? {}, "v13")).toBe(true);
    expect(fileWithV13(base.data.rulesOverride).v13).toBeNull();
    expect(fileWithV13(withV13.data.rulesOverride).v13).toMatchObject({ accession: "0001899123-27-000021" });
  });
});

describe("G-g4-07 场景预置的事实单位与 docs/wiring.md 的事实键表一致", () => {
  function unitTable(): Map<string, string> {
    const md = readFileSync(join(ROOT, "docs/wiring.md"), "utf8");
    const section = md.slice(md.indexOf("## 事实键"), md.indexOf("## 读条款的输出格式"));
    const out = new Map<string, string>();
    for (const line of section.split("\n")) {
      const cells = line.split("|").map((c) => c.trim());
      if (cells.length < 4 || !cells[1]?.startsWith("`")) continue;
      const keys = (cells[1] ?? "").split("、").map((k) => k.replace(/`/g, "").trim());
      const units = (cells[2] ?? "").split("、").map((u) => u.trim());
      keys.forEach((k, i) => out.set(k, (units.length === 1 ? units[0] : units[i]) ?? ""));
    }
    return out;
  }
  it("每一行事实都写了契约单位（不是 n/a），键都在表里", () => {
    const table = unitTable();
    expect(table.get("current_ratio")).toBe("ratio");
    expect(table.get("offering_announced_on")).toBe("date");
    expect(table.get("rent_full_quarters")).toBe("quarters");
    const bad: string[] = [];
    for (const { label, s } of combos()) {
      for (const seed of [s.seed, ...s.steps.map((t) => t.seed ?? {})]) {
        for (const f of seed.facts ?? []) {
          const want = table.get(String(f.fact_key));
          if (want === undefined || f.unit !== want) bad.push(`${label}：${String(f.fact_key)} 写的是 ${String(f.unit)}，契约是 ${String(want)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("G-g4-08 rules-current 的读数按 CR-007 登记的 V-6 实测值", () => {
  it("流动比率 0.8165、总股本同比 24.56%、剔除预付款后的经营现金流 −2.58 亿美元，三档各按自己的原因不满足", () => {
    const s = load("rules-current");
    const facts = s.seed.facts ?? [];
    const v = (k: string) => facts.filter((f) => f.fact_key === k).map((f) => String(f.value));
    expect(v("current_ratio")).toEqual(["0.8165"]);
    expect(v("share_growth_yoy_pct")).toEqual(["24.56"]);
    expect(v("operating_cash_ex_prepayments_usd")).toEqual(["-257887000"]);
    const r = loadRules();
    expect(Number(v("current_ratio")[0]) < Number(r.thresholds.currentRatioMin)).toBe(true);
    expect(Number(v("share_growth_yoy_pct")[0]) > Number(r.thresholds.shareGrowthMaxPct)).toBe(true);
    expect(v("phase1_delivered")).toEqual(["false"]);
    expect(v("operating_cash_improved")).toEqual(["false"]);
  });
});

describe("G-g4-09 从停买经已核验的恢复指令开始（W-10 → W-03）", () => {
  it("场景只预置停买和一条已核验未执行的恢复指令；verifiedCommands 读得到，transition 执行后原依据进入已知晓", async () => {
    const s = load("rules-red-flag-ack-resume");
    expect(s.seed.system_state?.[0]).toMatchObject({ pause_level: "buy" });
    expect((s.seed.red_flags ?? []).every((f) => f.acknowledged_at === undefined)).toBe(true);
    const { scope, refs } = await seeded(s);
    const now = new Date(String(s.steps[0]?.clock));
    const cmd = refs["@resume-verified"];
    await db.as("test_worker", async (q) => {
      expect((await verifiedCommands(q, scope, now, ["resume"])).map((c) => c.id)).toEqual([cmd]);
      const r = await transition(q, { kind: "resume", scope, commandId: String(cmd), actor: "owner", producedBy: "rules.decide", now });
      expect(r.ok).toBe(true);
      expect(r.state.pauseLevel).toBe("none");
      expect(r.state.acknowledgedFlags).toEqual([expect.objectContaining({ flag: "R4", basis: "0001899123-27-000022" })]);
      expect(await verifiedCommands(q, scope, now, ["resume"])).toEqual([]);
      const again = await transition(q, { kind: "resume", scope, commandId: String(cmd), actor: "owner", producedBy: "rules.decide", now });
      expect(again.ok).toBe(false);
    });
  });
  it("new-basis 变体带来一份新的增发公告（另一个披露编号），同依据之外的新依据", () => {
    const s = load("rules-red-flag-ack-resume", "new-basis");
    expect((s.seed.facts ?? []).filter((f) => f.fact_key === "offering_announced_on").map((f) => f.accession).sort()).toEqual(["0001899123-27-000022", "0001899123-27-000031"]);
  });
});

describe("G-g4-10 只触发 R3 的变体", () => {
  const R = loadRules().redFlags as unknown as Record<string, Record<string, unknown>>;
  /** 按披露时间取每个事实键最新的一条（更正披露覆盖旧值）。 */
  function latest(s: Scenario, step: string): Map<string, string> {
    const { seed } = seedUpTo(s, "e2e-l2-static", step);
    const filed = new Map((seed.disclosures ?? []).map((d) => [String(d.accession), Date.parse(String(d.filed_at))]));
    const out = new Map<string, { v: string; at: number }>();
    for (const f of seed.facts ?? []) {
      const at = filed.get(String(f.accession)) ?? 0;
      const prev = out.get(String(f.fact_key));
      if (!prev || at >= prev.at) out.set(String(f.fact_key), { v: String(f.value), at });
    }
    return new Map([...out].map(([k, x]) => [k, x.v]));
  }
  const num = (m: Map<string, string>, k: string) => Number(m.get(k) ?? NaN);
  const r3 = (m: Map<string, string>) =>
    num(m, "rent_full_quarters") >= Number(R.R3?.afterFullQuarters) &&
    num(m, "operating_cash_ex_prepayments_usd") < num(m, "interest_expense_usd") + (m.has("maintenance_capex_usd") ? num(m, "maintenance_capex_usd") : 0) &&
    (num(m, "atm_quarter_net_usd") > Number(R.R3?.offeringUsd) || m.get("other_offering") === "true");
  const r4 = (m: Map<string, string>) => num(m, "atm_quarter_net_usd") > Number(R.R4?.atmQuarterUsd) || m.get("atm_new_or_expanded") === "true" || m.has("offering_announced_on");
  it("原 R3 变体同时满足 R4（随市增发净筹 1.5 亿），第二天更正现金流后 R4 仍在", () => {
    const s = load("rules-red-flags", "R3");
    expect([r3(latest(s, "day-1")), r4(latest(s, "day-1"))]).toEqual([true, true]);
    expect([r3(latest(s, "day-2")), r4(latest(s, "day-2"))]).toEqual([false, true]);
  });
  it("R3-only：第一天只有 R3，第二天更正披露后 R3 也不成立（证明不自动恢复）", () => {
    const s = load("rules-red-flags", "R3-only");
    expect([r3(latest(s, "day-1")), r4(latest(s, "day-1"))]).toEqual([true, false]);
    expect([r3(latest(s, "day-2")), r4(latest(s, "day-2"))]).toEqual([false, false]);
    expect(s.steps.map((t) => t.name)).toEqual(["day-1", "day-2"]);
  });
});

describe("G-g4-11 回放的对照场景只改趋势确认日", () => {
  it("rules-replay-late-trend 与 rules-replay 只差 2027-01-11 到 01-15 的周线信号，第一个趋势确认日从 01-11 移到 01-19", () => {
    const a = load("rules-replay");
    const b = load("rules-replay-late-trend");
    const first = (s: Scenario) => (s.seed.price_readings ?? []).find((p) => p.weekly_signal === true || p.monthly_signal === true)?.trading_day;
    expect([first(a), first(b)]).toEqual(["2027-01-11", "2027-01-19"]);
    const pa = a.seed.price_readings ?? [];
    const pb = b.seed.price_readings ?? [];
    expect(pb.map((p) => p.trading_day)).toEqual(pa.map((p) => p.trading_day));
    const changed = pa.filter((p, i) => JSON.stringify(p) !== JSON.stringify(pb[i])).map((p) => p.trading_day);
    expect(changed).toEqual(["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15"]);
    const withoutReadings = (seed: Seed) => Object.fromEntries(Object.entries(seed).filter(([t]) => t !== "price_readings"));
    expect(withoutReadings(b.seed)).toEqual(withoutReadings(a.seed));
    expect([b.steps, b.data, b.clock]).toEqual([a.steps, a.data, a.clock]);
  });
});

describe("G-g5-04 固定时钟的场景预置通知时写明产生时间", () => {
  it("每条预置通知都有 created_at，且不晚于写入它的那一步的时钟", () => {
    const bad: string[] = [];
    for (const { label, s } of combos()) {
      if (s.clockIsNow) continue;
      const ctx = { scope: "e2e-l2-static", clock: s.clock, refs: {} as Record<string, string>, data: s.data };
      const check = (rows: Row[] | undefined, at: number, where: string) => {
        for (const r of rows ?? []) {
          if (r.created_at === undefined) bad.push(`${label}${where}：${String(r.event_key)} 没写 created_at`);
          else if (Date.parse(String(resolveValues(r.created_at, ctx))) > at) bad.push(`${label}${where}：${String(r.event_key)} 晚于时钟`);
        }
      };
      check(s.seed.notifications, Date.parse(s.clock), "");
      for (const t of s.steps) check(t.seed?.notifications, Date.parse(t.clock ? String(resolveValues(t.clock, ctx)) : s.clock), `#${t.name}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("G-g5-05 要证明发或不发心跳的步骤，心跳之外还有应跑的任务", () => {
  it("跑 notify.heartbeat 的每一步都另有至少一个任务；notify-fallback 的 restart、s5 在心跳前跑 foundation.self-check", () => {
    const bad: string[] = [];
    for (const { label, s } of combos()) for (const t of s.steps) if (t.jobs.includes("notify.heartbeat") && t.jobs.length < 2) bad.push(`${label}#${t.name}`);
    expect(bad).toEqual([]);
    const f = load("notify-fallback");
    for (const name of ["restart", "s5"]) expect(f.steps.find((t) => t.name === name)?.jobs).toEqual(["foundation.self-check", "notify.heartbeat"]);
  });
});

describe("G-g5-06 等你处理：夜里照常投递，次日第 2 次仍失败即用满（plan 4.7）", () => {
  it("first 47 小时不提醒；night 59 小时、next-day 71 小时都超过 48 小时，各投递一次，Mock 都明确失败：照计划最终为 given_up", () => {
    const s = load("notify-waiting-owner");
    const ctx = { scope: "e2e-l2-static", clock: s.clock, refs: {} as Record<string, string>, data: s.data };
    const created = Date.parse(String(resolveValues((s.seed.payouts ?? []).find((p) => p.id === "@payout")?.created_at, ctx)));
    const age = (step: string) => (Date.parse(String(resolveValues(s.steps.find((t) => t.name === step)?.clock ?? s.clock, ctx))) - created) / 3_600_000;
    expect([age("first"), age("night"), age("next-day")]).toEqual([47, 59, 71]);
    expect(s.steps.map((t) => t.jobs.filter((j) => j === "notify.deliver").length)).toEqual([1, 1, 1]);
    const outcomes = ((s.mocks.mailer ?? []) as Array<{ outcome: string }>).map((m) => m.outcome);
    expect(new Set(outcomes)).toEqual(new Set(["failed"]));
    // 投递次数：超过 48 小时后的每一步各一次（night、next-day），同一事件最多 2 次 → 第 2 次仍失败记 given_up。
    const attempts = ["first", "night", "next-day"].filter((st) => age(st) > 48).length;
    expect(attempts).toBe(2);
    const spec = readFileSync(join(ROOT, "e2e/acceptance/notify.spec.ts"), "utf8");
    const body = spec.slice(spec.indexOf('test("notify:waiting-owner'), spec.indexOf('test("notify:daily-budget'));
    expect(body).toContain('expect(reminders[0]).toMatchObject({ status: "given_up" });');
    expect(body).not.toContain('expect(reminders[0]).toMatchObject({ status: "failed" });');
  });
});
