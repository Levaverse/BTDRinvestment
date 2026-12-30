import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeWorstCaseUsd, quoteInSource } from "@/lib/adapters/llm/parse";
import { latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { factsForRules } from "@/lib/contracts/fact";
import { readPositions } from "@/lib/contracts/position";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR, type Scenario } from "@/lib/debug/scenario";
import { insertRow } from "@/lib/debug/seed";
import { readLedger } from "@/lib/ledger/holder-ledger";
import { enabledChainsFor } from "@/lib/policy/receive";
import { loadRules } from "@/lib/policy/rules";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { manualSellProblems } from "./manual-sell";
import { isCommandPost } from "./web-submit";

// E1b 第二轮返修（l2）：夹具、场景与锁定用例那条线补的条目（docs/stage0-fixes/e1b2-l2.md，条目编号见 contract-gaps-r2）。
// 每条先按"怎么验证补好了"写成在补之前会失败的检查：要读共享入口的（W-02 确认报价、W-07、W-09、W-25、W-33）在 PGlite 里按真实表结构灌种后调用入口；
// 只关乎锁定用例本身口径的（断言放在哪一步、核对了什么）静态核对 spec 文本；纯函数（manual-sell、web-submit）直接跑正例与反例。
type Row = Record<string, unknown>;
type Seed = Record<string, Row[]>;
const ROOT = process.cwd();
const SKIP_TABLES = new Set(["price_readings"]);
const load = (name: string, variant?: string) => applyVariant(loadScenario(name), variant);
const spec = (name: string) => readFileSync(join(ROOT, `e2e/acceptance/${name}.spec.ts`), "utf8");
/** 锁定用例里一条 test(...) 的正文（到下一条 test( 为止）。 */
function testBody(file: string, id: string): string {
  const src = spec(file);
  const start = src.indexOf(`test("${id} `);
  expect(start, `${file}.spec.ts 里没有 ${id}`).toBeGreaterThanOrEqual(0);
  const next = src.indexOf("\ntest(", start + 1);
  return src.slice(start, next < 0 ? undefined : next);
}
/** 场景在第一次用到时才读（场景或变体不存在时只让用到它的那条失败，不让整个文件收集失败）。 */
function lazy<T>(f: () => T): () => T {
  let v: { value: T } | null = null;
  return () => (v ??= { value: f() }).value;
}
const allNames = () => readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

let n = 0;
/** 场景起点加上到某一步为止各步的种子，灌进一个新范围（price_readings 由 prices 的迁移交付，这里不灌）。 */
async function seeded(s: Scenario, stepName?: string): Promise<{ scope: string; refs: Record<string, string> }> {
  const scope = `e2e-l2r2-${++n}`;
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
  await db.as("test_migrator", async (q) => {
    for (const [table, rows] of Object.entries(seed)) if (!SKIP_TABLES.has(table)) for (const r of rows) await insertRow(q, table, scope, r);
  });
  return { scope, refs };
}

describe("G2-g1-01 跟投全链路：冻结时核对 1500，赎回后当前版本为 1000、旧版保留（锁定勘误）", () => {
  const body = () => testBody("trading", "trading:follow-chain");
  it("follow:redeem-cash 要求赎回后的当前快照由 follow.redemptions 写（与原 follow-chain 结尾的要求冲突）", () => {
    expect(testBody("follow", "follow:redeem-cash")).toContain('expect(current).toMatchObject({ version: 2, produced_by: "follow.redemptions" });');
  });
  it("1500.00 与 follow.lock 的断言在 freeze 之后、buy 之前核对；结尾核对新旧两版、买入分摊记旧版、重跑不增快照", () => {
    const b = body();
    const freeze = b.indexOf('for (const name of ["moved-in", "decide", "freeze"]) await step(name);');
    const frozenCheck = b.indexOf('expect(usd(frozenLock?.total_principal)).toBe("1500.00");');
    const buy = b.indexOf('for (const name of ["buy", "redeem-open"]) await step(name);');
    expect(freeze).toBeGreaterThan(0);
    expect(frozenCheck).toBeGreaterThan(freeze);
    expect(buy).toBeGreaterThan(frozenCheck);
    expect(b).toContain('expect(frozenLock).toMatchObject({ state: "frozen", produced_by: "follow.lock" });');
    // 原来"流程结束时当前快照是 follow.lock 写的 1500.00"那一条不再出现在结尾（改正为下面几条，不是删掉）。
    expect(b).not.toMatch(/const lock = \(t\.follow_locks[^\n]*\n\s*expect\(lock\)\.toMatchObject\(\{ state: "frozen", produced_by: "follow\.lock" \}\);/);
    for (const line of [
      'expect(oldLock).toMatchObject({ state: "frozen", produced_by: "follow.lock", is_current: false, version: frozenLock?.version });',
      'expect(usd(oldLock?.total_principal)).toBe("1500.00");',
      'expect(lock).toMatchObject({ produced_by: "follow.redemptions" });',
      'expect(usd(lock?.total_principal)).toBe("1000.00");',
      "expect(t.follow_locks ?? []).toHaveLength(locksBeforeRerun);",
      "expect(pool.map((x) => n(x.lock_version))).toEqual(pool.map(() => n(frozenLock?.version)));",
    ])
      expect(b, line).toContain(line);
    expect(b.indexOf("const locksBeforeRerun")).toBeLessThan(b.indexOf('await step("rerun");'));
  });
});

describe("G2-g3-01 console-bound 也有合成确认报价（W-02 latestConfirmQuote）", () => {
  for (const name of ["console-bound", "console-sell"]) {
    it(`${name}：发起人确认时读得到 120 秒内的合成报价 3.00，价格下限 2.94 与建议原有的下限一致`, async () => {
      const s = load(name);
      const { scope } = await seeded(s);
      const quote = await db.as("test_web", (q) => latestConfirmQuote(q, scope, new Date(s.clock)), { viewer: "owner" });
      expect(quote).toMatchObject({ price: "3.00", priceFloor: "2.94", producedBy: "fixture" });
      const p1 = (s.seed.sell_proposals ?? []).find((p) => p.id === "@proposal-1");
      expect(p1?.price_floor).toBe("2.94");
    });
  }
  it("报价过期（采集后超过 120 秒）时不可用：页面不能提交确认", async () => {
    const s = load("console-bound");
    const { scope } = await seeded(s);
    const stale = await db.as("test_web", (q) => latestConfirmQuote(q, scope, new Date(new Date(s.clock).getTime() + 121_000)), { viewer: "owner" });
    expect(stale).toMatchObject({ status: "unavailable" });
  });
  it("console:bound 核对指令带确认价、核验后建议绑定这条指令", () => {
    const b = testBody("console", "console:bound");
    expect(b).toContain("expect(Number(payload.confirmedPrice)).toBe(3);");
    expect(b).toContain('await run.scenario("console-bound", { attempt: 2 });');
    expect(b).toContain("expect(bound.map((p) => p.id)).toEqual([id]);");
  });
});

describe("G2-g3-05 点击提交后先等这一次 W-36 的成功响应", () => {
  it("isCommandPost 只认 POST /api/commands", () => {
    expect(isCommandPost("https://preview.example.test/api/commands", "POST")).toBe(true);
    expect(isCommandPost("https://preview.example.test/api/commands", "post")).toBe(true);
    expect(isCommandPost("https://preview.example.test/api/commands", "GET")).toBe(false);
    expect(isCommandPost("https://preview.example.test/api/commands/x", "POST")).toBe(false);
    expect(isCommandPost("https://preview.example.test/api/follow/claims", "POST")).toBe(false);
    expect(isCommandPost("not a url", "POST")).toBe(false);
  });
  const CASES: Array<[string, string, string]> = [
    ["console:totp-lock", 'clickAndAwaitCommand(page, ui(page, "sell.approve"))', 'attempt: 10 }'],
    ["console:later-reject", 'clickAndAwaitCommand(page, ui(page, "sell.reject"))', 'await run.scenario("console-sell", { step: "verify", attempt: 2 });'],
    ["console:manual-sell", 'clickAndAwaitCommand(page, ui(page, "manualSell.submit"))', 'await run.scenario("console-sell", { step: "verify", attempt: 2 });'],
    ["console:resume", 'clickAndAwaitCommand(page, ui(page, "controls.resume"))', 'await run.scenario("console-controls", { attempt: 2 });'],
    ["console:end-follow", "clickAndAwaitCommand(page, confirm)", 'await run.scenario("console-followers", { attempt: 2 });'],
    ["console:payout-mark", 'clickAndAwaitCommand(page, ui(over, "payouts.settleManually"))', 'const settle = (await run.rows("commands"))'],
  ];
  for (const [id, wait, next] of CASES) {
    it(`${id}：等待在跑任务或读表之前`, () => {
      const b = testBody("console", id);
      expect(b.indexOf(wait), wait).toBeGreaterThan(0);
      expect(b.indexOf(next, b.indexOf(wait))).toBeGreaterThan(b.indexOf(wait));
    });
  }
  it("console:later-reject 第一次点击也等响应，再跳到下一条建议", () => {
    const b = testBody("console", "console:later-reject");
    expect(b.indexOf('clickAndAwaitCommand(page, ui(page, "sell.later"))')).toBeLessThan(b.indexOf('openProposal(page, run, "@proposal-2")'));
  });
});

describe("G2-g3-06 主动卖出的确认绑定本次提交、由核验任务写出（manualSellProblems）", () => {
  const cmd = { id: "c-1", kind: "manual-sell", produced_by: "console.web", verify_status: "pending", payload: { tier: "scout-1", shares: "10", priceFloor: "2.94", confirmedPrice: "3.00", expiresAt: "2027-01-07T21:00:00.000Z" } };
  const proposal = { id: "p-1", source: "manual", tier: "scout-1", shares: "10.00000000", price_floor: "2.940000", confirmed_price: "3.000000", valid_until: "2027-01-07T21:00:00+00:00", status: "confirmed", command_id: "c-1", produced_by: "console.commands" };
  const good = { before: { sell_proposals: [], commands: [cmd] }, after: { sell_proposals: [proposal], commands: [{ ...cmd, verify_status: "verified" }] } };
  it("正例：没有问题", () => {
    expect(manualSellProblems(good)).toEqual([]);
  });
  it("反例：场景预置一条同样的建议、跳过核验任务——原锁定断言（条数、档、股数、confirmed）照样能过，新增检查报错", () => {
    const preseeded = { ...proposal, produced_by: "fixture", command_id: null };
    const bad = { before: { sell_proposals: [preseeded], commands: [cmd] }, after: { sell_proposals: [preseeded], commands: [cmd] } };
    const manual = bad.after.sell_proposals.filter((p) => p.source === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0]).toMatchObject({ tier: "scout-1", status: "confirmed" });
    expect(Number(manual[0]?.shares)).toBe(10);
    expect(manualSellProblems(bad).length).toBeGreaterThan(0);
  });
  it("反例：建议指向的指令没核验、种类不对、价格或有效期与指令不一致，都报错", () => {
    expect(manualSellProblems({ ...good, after: { ...good.after, commands: [cmd] } })).not.toEqual([]);
    expect(manualSellProblems({ ...good, after: { ...good.after, commands: [{ ...cmd, kind: "sell", verify_status: "verified" }] } })).not.toEqual([]);
    expect(manualSellProblems({ ...good, after: { ...good.after, sell_proposals: [{ ...proposal, confirmed_price: "2.99" }] } })).not.toEqual([]);
    expect(manualSellProblems({ ...good, after: { ...good.after, sell_proposals: [{ ...proposal, valid_until: "2027-01-07T20:00:00Z" }] } })).not.toEqual([]);
    expect(manualSellProblems({ ...good, before: { ...good.before, commands: [] } })).not.toEqual([]);
  });
  it("锁定用例在核验任务之前取快照，并断言问题清单为空", () => {
    const b = testBody("console", "console:manual-sell");
    expect(b.indexOf("const before = await tablesNow();")).toBeLessThan(b.indexOf('await run.scenario("console-sell", { step: "verify", attempt: 2 });'));
    expect(b).toContain("expect(manualSellProblems({ before, after: await tablesNow() })).toEqual([]);");
  });
});

describe("G2-g4-01 预置买入决策的条件键与规则文件一致（W-09 conditionsAtBuy）", () => {
  const rules = loadRules();
  it("rules-sell-others@condition-broken：确认仓的持仓带着规则文件登记的三条基本面条件", async () => {
    const { scope } = await seeded(load("rules-sell-others", "condition-broken"));
    const positions = await db.as("test_worker", (q) => readPositions(q, scope));
    const confirm = positions.find((p) => p.tier === "confirm");
    const factKeys = (rules.conditions.confirm ?? []).filter((c) => c.fact !== undefined).map((c) => c.key);
    expect(factKeys.sort()).toEqual(["ai-cloud-margin-2q", "operating-cash-improved", "rent-collected"]);
    expect(confirm?.conditionsAtBuy).toEqual(expect.arrayContaining(factKeys));
  });
  it("举一反三：所有场景（含变体、步骤）预置的决策 results 里的条件键都在规则文件这一档里登记过", () => {
    const keys = Object.fromEntries(Object.entries(rules.conditions).map(([tier, cs]) => [tier, new Set((cs ?? []).map((c) => c.key))]));
    const bad: string[] = [];
    const walk = (o: unknown, where: string) => {
      if (Array.isArray(o)) o.forEach((x) => walk(x, where));
      else if (o && typeof o === "object") {
        const rec = o as Record<string, unknown>;
        for (const d of Array.isArray(rec.decisions) ? (rec.decisions as Row[]) : [])
          for (const r of Array.isArray(d.results) ? (d.results as Row[]) : []) if (!keys[String(r.tier)]?.has(String(r.key))) bad.push(`${where} ${String(r.tier)}/${String(r.key)}`);
        for (const v of Object.values(rec)) walk(v, where);
      }
    };
    for (const name of allNames()) walk(JSON.parse(readFileSync(join(SCENARIO_DIR, `${name}.json`), "utf8")), name);
    expect(bad).toEqual([]);
  });
});

describe("G2-g4-03 只触发 R3：第二天重算成功且当天决策已无 R3", () => {
  it("锁定用例核对两天 rules.decide 成功、第一天有 R3、第二天没有", () => {
    const b = testBody("rules", "rules:red-flags");
    for (const line of ['await ranOk(r3, "day-1");', 'await ranOk(r3, "day-2");', '(await decisionOn(r3, "2027-01-05")).red_flags', '(await decisionOn(r3, "2027-01-06")).red_flags'])
      expect(b, line).toContain(line);
  });
  it("场景前提：day-2 的更正披露晚于 day-1、早于 day-2 的判断时刻，剔除预付款后的经营现金流高于利息加维护支出", () => {
    const s = load("rules-red-flags", "R3-only");
    const [d1, d2] = s.steps;
    const seed = d2?.seed ?? {};
    const filed = String((seed.disclosures ?? [])[0]?.filed_at);
    expect(Date.parse(filed)).toBeGreaterThan(Date.parse(String(d1?.clock)));
    expect(Date.parse(filed)).toBeLessThan(Date.parse(String(d2?.clock)));
    const ocf = Number((seed.facts ?? []).find((f) => f.fact_key === "operating_cash_ex_prepayments_usd")?.value);
    const base = (k: string) => Number((s.seed.facts ?? []).find((f) => f.fact_key === k)?.value);
    expect(ocf).toBeGreaterThan(base("interest_expense_usd") + base("maintenance_capex_usd"));
  });
});

describe("G2-g4-04 先恢复、之后才收到新披露的两步变体", () => {
  const sOf = lazy(() => load("rules-red-flag-ack-resume", "resume-then-new-basis"));
  it("第一步不带新依据；第二步才灌入发布时刻晚于恢复（第一步时钟、指令核验时刻）的新披露和事实", () => {
    expect(sOf().steps.map((t) => [t.name, t.jobs])).toEqual([["resume", ["rules.decide"]], ["new-disclosure", ["rules.decide"]]]);
    expect(sOf().steps[0]?.seed).toBeUndefined();
    const fresh = (sOf().seed.disclosures ?? []).map((d) => d.accession);
    expect(fresh).not.toContain("0001899123-27-000032");
    expect(fresh).not.toContain("0001899123-27-000031");
    const seed = sOf().steps[1]?.seed ?? {};
    const filed = Date.parse(String((seed.disclosures ?? [])[0]?.filed_at));
    const verified = Date.parse(String((sOf().seed.commands ?? [])[0]?.verified_at));
    expect(filed).toBeGreaterThan(Date.parse(String(sOf().steps[0]?.clock)));
    expect(filed).toBeGreaterThan(verified);
    expect(filed).toBeLessThan(Date.parse(String(sOf().steps[1]?.clock)));
    expect((seed.facts ?? []).map((f) => [f.fact_key, f.accession])).toEqual([["offering_announced_on", "0001899123-27-000032"]]);
  });
  it("第一步时 W-07 读不到新依据，第二步之后读得到", async () => {
    const one = await seeded(sOf(), "resume");
    const at1 = await db.as("test_worker", (q) => factsForRules(q, one.scope, { keys: ["offering_announced_on"], cutoff: String(sOf().steps[0]?.clock) }));
    expect(at1.map((f) => f.accession)).toEqual(["0001899123-27-000022"]);
    const two = await seeded(sOf(), "new-disclosure");
    const at2 = await db.as("test_worker", (q) => factsForRules(q, two.scope, { keys: ["offering_announced_on"], cutoff: String(sOf().steps[1]?.clock) }));
    expect(at2.map((f) => f.accession).sort()).toEqual(["0001899123-27-000022", "0001899123-27-000032"]);
  });
  it("锁定用例两步分别跑并核对", () => {
    const b = testBody("rules", "rules:red-flag-ack");
    expect(b).toContain('{ variant: "resume-then-new-basis", step: "resume" }');
    expect(b).toContain('{ variant: "resume-then-new-basis", step: "new-disclosure" }');
    expect(b.indexOf('step: "resume" }')).toBeLessThan(b.indexOf('step: "new-disclosure" }'));
  });
});

describe("G2-g4-05 回放对照：只延后一项必需事实的发布时间", () => {
  const baseOf = lazy(() => loadScenario("rules-replay"));
  const lateOf = lazy(() => loadScenario("rules-replay-late-fact"));
  const KEYS = ["tydal_rent_collected", "ai_cloud_margin_positive_2q", "operating_cash_improved"];
  it("和 rules-replay 只差这一项事实与它的披露：行情、步骤、其余事实相同", () => {
    expect(lateOf().seed.price_readings).toEqual(baseOf().seed.price_readings);
    expect(lateOf().steps).toEqual(baseOf().steps);
    expect(lateOf().data).toEqual(baseOf().data);
    const strip = (rows: Row[] | undefined) => (rows ?? []).filter((f) => f.fact_key !== "operating_cash_improved");
    expect(strip(lateOf().seed.facts)).toEqual(strip(baseOf().seed.facts));
    expect((lateOf().seed.disclosures ?? []).slice(0, (baseOf().seed.disclosures ?? []).length)).toEqual(baseOf().seed.disclosures);
  });
  it("按每天的判断时刻截止读 W-07：第一个三项齐备、周线确认的日子是 2027-01-25；按整段结束时刻统一读则提前到 2027-01-11", async () => {
    const { scope } = await seeded(lateOf());
    const days = ((lateOf().seed.price_readings ?? []) as Row[]).filter((r) => r.weekly_signal === true).map((r) => String(r.trading_day));
    const allMet = async (cutoff: string) => {
      const got = await db.as("test_worker", (q) => factsForRules(q, scope, { keys: KEYS, cutoff }));
      return KEYS.every((k) => got.some((f) => f.key === k && f.status === "confirmed" && f.value === "true"));
    };
    const nextMorning = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 25.5 * 3_600_000).toISOString();
    let first: string | null = null;
    for (const d of days) if (first === null && (await allMet(nextMorning(d)))) first = d;
    expect(first).toBe("2027-01-25");
    let wrong: string | null = null;
    for (const d of days) if (wrong === null && (await allMet("2027-02-27T01:30:00Z"))) wrong = d;
    expect(wrong).toBe("2027-01-11");
  });
  it("锁定用例对这个场景核对发布前无触发、发布后才有、两轮一致", () => {
    const b = testBody("rules", "rules:replay");
    expect(b).toContain('await lateFact.scenario("rules-replay-late-fact");');
    expect(b).toContain('expect(factDates).toContain("2027-01-25");');
    expect(b).toContain("expect(factSecond.details.triggers).toEqual(factFirst.details.triggers);");
  });
});

describe("G2-g4-06 rules-current 的三项读数对应同一份 V-6 记录（第三季度、截止日、来源）", () => {
  const sOf = lazy(() => loadScenario("rules-current"));
  const V6 = "0001899123-26-000090";
  const KEYS = ["current_ratio", "share_growth_yoy_pct", "operating_cash_ex_prepayments_usd"];
  it("期间 2026-Q3、截止 2026-09-30、同一个披露编号，数值仍是 CR-007 登记的实测值，引用带日期与来源说明", () => {
    const rows = (sOf().seed.facts ?? []).filter((f) => KEYS.includes(String(f.fact_key)));
    expect(rows.map((f) => [f.fact_key, f.value, f.period, f.as_of, f.accession])).toEqual([
      ["operating_cash_ex_prepayments_usd", "-257887000", "2026-Q3", "2026-09-30", V6],
      ["current_ratio", "0.8165", "2026-Q3", "2026-09-30", V6],
      ["share_growth_yoy_pct", "24.56", "2026-Q3", "2026-09-30", V6],
    ]);
    for (const f of rows) {
      expect(String(f.quote), String(f.fact_key)).toContain("September 30, 2026");
      expect(String(f.quote), String(f.fact_key)).toContain("CR-007");
    }
    const disc = (sOf().seed.disclosures ?? []).find((d) => d.accession === V6);
    expect(Date.parse(String(disc?.filed_at))).toBeLessThan(Date.parse(sOf().clock));
  });
  it("经 W-07 读回带截止日", async () => {
    const { scope } = await seeded(sOf());
    const got = await db.as("test_worker", (q) => factsForRules(q, scope, { keys: KEYS, cutoff: sOf().clock }));
    expect(got.map((f) => [f.key, f.period, f.asOf, f.accession]).sort()).toEqual(KEYS.map((k) => [k, "2026-Q3", "2026-09-30", V6]).sort());
  });
  it("锁定用例追加期间、截止日和依据的读回断言", () => {
    const b = testBody("rules", "rules:current-no-buy");
    expect(b).toContain('const V6 = "0001899123-26-000090";');
    expect(b).toContain('[["2026-Q3", "2026-09-30", V6]]');
  });
});

describe("G2-g4-07 先锋仓第二笔：成交之后才公布的增发、条款撤回", () => {
  const FILL = "2027-01-05T15:30:00.000Z";
  for (const [variant, key, acc] of [["offering-after-fill", "large_low_offering", "0001899123-27-000035"], ["terms-withdrawn-after-fill", "financing_terms_changed", "0001899123-27-000036"]] as const) {
    it(`${variant}：否决事实的披露晚于第一笔成交、早于第二笔判断；成交时读不到，判断时读得到`, async () => {
      const s = load("rules-scout-second", variant);
      const disc = (s.seed.disclosures ?? []).find((d) => d.accession === acc);
      expect(Date.parse(String(disc?.filed_at))).toBeGreaterThan(Date.parse(FILL));
      expect(Date.parse(String(disc?.filed_at))).toBeLessThan(Date.parse(String(s.steps[0]?.clock)));
      const { scope } = await seeded(s);
      const atFill = await db.as("test_worker", (q) => factsForRules(q, scope, { keys: [key], cutoff: FILL }));
      expect(atFill.map((f) => [f.value, f.accession])).toEqual([["false", "0001899123-27-000021"]]);
      const atDecision = await db.as("test_worker", (q) => factsForRules(q, scope, { keys: [key], cutoff: String(s.steps[0]?.clock) }));
      expect(atDecision.map((f) => [f.value, f.accession])).toEqual(expect.arrayContaining([["true", acc]]));
      // 只引入对应的否决事实：另一项仍是成交前的"否"。
      const other = key === "large_low_offering" ? "financing_terms_changed" : "large_low_offering";
      const rest = await db.as("test_worker", (q) => factsForRules(q, scope, { keys: [other], cutoff: String(s.steps[0]?.clock) }));
      expect(rest.map((f) => f.value)).toEqual(["false"]);
    });
  }
  it("原来的两个否决变体引用的是成交之前就公布的披露（缺口所在）", () => {
    for (const variant of ["offering", "terms-withdrawn"]) {
      const s = load("rules-scout-second", variant);
      const veto = (s.seed.facts ?? []).find((f) => f.value === "true" && ["large_low_offering", "financing_terms_changed"].includes(String(f.fact_key)));
      const disc = (s.seed.disclosures ?? []).find((d) => d.accession === veto?.accession);
      expect(Date.parse(String(disc?.filed_at)), variant).toBeLessThan(Date.parse(FILL));
    }
  });
});

describe("G2-g4-08 重复轮次与负向分支核对任务成功", () => {
  it("rules.spec 有 ranOk，并用在 once-a-day 两轮、sell-scout、sell-others 每个变体", () => {
    expect(spec("rules")).toContain('expect(j.status, `${step} ${job}`).toBe("ok");');
    // E1b 第三轮返修（G3-b-02，照推荐改正）：第二轮允许以带当天日期原因的 skipped 结束；两轮都核对状态、来源和结束时刻。
    const once = testBody("rules", "rules:once-a-day");
    expect(once).toContain('await ranOk(run, "first");');
    for (const kept of ['expect(["ok", "skipped"], "again rules.decide").toContain(again.status);', 'expect(onceADayAgainProblems({ date: "2027-01-05", first, again, decisions: await run.rows("decisions") }), "again rules.decide").toEqual([]);', 'expect(again.produced_by, "again rules.decide").toBe("foundation.run-cycle");', 'expect(again.finished_at, "again rules.decide").toBeTruthy();']) expect(once).toContain(kept);
    for (const id of ["rules:sell-scout", "rules:sell-others"]) expect(testBody("rules", id), id).toContain('await ranOk(r, "main");');
  });
});

describe("G2-g5-04 等你处理：夜里和次日各恰好一次 Mock 发信，事件键指向同一条付款提醒", () => {
  it("锁定用例追加 47 小时零封、两步各一封且事件键相同", () => {
    const b = testBody("notify", "notify:waiting-owner");
    expect(b).toContain('expect(await mailsIn(run, "first")).toEqual([]);');
    expect(b).toContain('for (const step of ["night", "next-day"]) {');
    expect(b).toContain("expect(sent, step).toHaveLength(1);");
    expect(b).toContain("expect(sent[0]?.events, step).toEqual([reminders[0]?.event_key]);");
  });
  it("场景的 Mock 发信每次都失败：两步都只写失败记录、不调发信适配器的实现读不到 mail 条目（Mock 发信每次调用都记一条，src/lib/adapters/mailer）", () => {
    const s = loadScenario("notify-waiting-owner");
    expect(s.mocks.mailer).toEqual([{ outcome: "failed", detail: "535 synthetic bad credentials" }]);
    expect(s.steps.map((t) => t.name)).toEqual(["first", "night", "next-day"]);
  });
});

describe("G2-g2-05 批准跟投的核对信息带开放的链和收款地址（W-25）", () => {
  it("follow-approve：chain_checks 判 Base 可用、Arbitrum 不可用，enabledChainsFor 只列 Base（补之前没有记录，开放的链为空）", async () => {
    const { scope } = await seeded(load("follow-approve"));
    const checks = await db.as("test_worker", (q) => q.query<{ chain_id: number; available: boolean }>("select chain_id, available from chain_checks where scope = $1 order by chain_id", [scope]));
    const open = enabledChainsFor(scope, checks.rows.map((r) => ({ chainId: r.chain_id, available: r.available })));
    expect(open.map((c) => [c.chainId, c.receiveAddress])).toEqual([[8453, "0x00000000000000000000000000000000000000B0"]]);
  });
  it("三个拒绝变体继承同样的链状态", () => {
    for (const v of ["no-wallet", "sms-only", "no-email"]) expect(load("follow-approve", v).seed.chain_checks?.map((c) => [c.chain_id, c.available]), v).toEqual([[8453, true], [42161, false]]);
  });
  it("锁定用例核对核对信息里有收款地址和 Base、没有 Arbitrum", () => {
    const b = testBody("follow", "follow:approve");
    expect(b).toContain('expect(infoText).toContain("0x00000000000000000000000000000000000000b0");');
    expect(b).toContain('expect(infoText).not.toContain("42161");');
  });
});

describe("G2-g2-03（夹具一半）付款核对场景有跟投人 A 的应付余额", () => {
  it("follow-payout-verify：A 的应付 = 每张未付付款单（含冻结的）金额加提现费 1.00 之和，经 W-33 readLedger 读得到", async () => {
    const s = loadScenario("follow-payout-verify");
    const { scope, refs } = await seeded(s);
    const ledger = await db.as("test_worker", (q) => readLedger(q, scope));
    const a = ledger.find((h) => h.holder === refs["@follower-a"]);
    const sheets = (s.seed.payouts ?? []).filter((p) => p.follower_id === "@follower-a" && ["awaiting_chain", "frozen", "pending"].includes(String(p.status)));
    expect(sheets).toHaveLength(8);
    const expected = sheets.reduce((sum, p) => sum.plus(String(p.amount)).plus("1.00"), new Decimal(0));
    expect(new Decimal(String(a?.payable)).eq(expected)).toBe(true);
    expect(new Decimal(String(a?.paidOut)).isZero()).toBe(true);
  });
});

describe("G2-g6-04（夹具一半）并发额度：两步各点名一份披露", () => {
  const sOf = lazy(() => loadScenario("facts-budget-concurrent"));
  it("a、b 两步的 data.accessions 各点名一份，合起来正好是场景里的两份披露", () => {
    const named = (step: string) => (sOf().steps.find((t) => t.name === step)?.data?.accessions ?? []) as string[];
    expect(named("a")).toEqual(["0001899123-26-000101"]);
    expect(named("b")).toEqual(["0001899123-26-000111"]);
    expect([...named("a"), ...named("b")].sort()).toEqual((sOf().seed.disclosures ?? []).map((d) => String(d.accession)).sort());
    expect(sOf().steps.find((t) => t.name === "seed")?.data).toBeUndefined();
  });
  it("额度前提：已结算 9.84，余下只够一次最坏预留，不够两次", () => {
    const spent = (sOf().seed.model_calls ?? []).reduce((sum, c) => sum.plus(String(c.cost_usd ?? c.reserve_usd ?? "0")), new Decimal(0));
    const worst = new Decimal(claudeWorstCaseUsd());
    expect(spent.plus(worst).lte(10)).toBe(true);
    expect(spent.plus(worst.mul(2)).gt(10)).toBe(true);
  });
  it("锁定用例核对发出的那一次就是那一步点名的披露、另一步写明原因", () => {
    const b = testBody("facts", "facts:budget");
    expect(b).toContain("expect(sentSteps).toHaveLength(1);");
    expect(b).toContain("const lost = [\"a\", \"b\"].find((x) => x !== won) ?? \"\";");
    expect(b).toContain('expect(month.filter((c) => c.produced_by === "facts.extract").map((c) => c.accession)).toEqual([NAMED[won]]);');
  });
});

describe("G2-g6-05 48 小时边界场景", () => {
  const sOf = lazy(() => loadScenario("facts-escalate-boundary"));
  const EARLY = "0001899123-26-000121";
  const LATE = "0001899123-26-000131";
  const at = (v: unknown) => Date.parse(resolveValues(String(v), { scope: "e2e-x", clock: sOf().clock, refs: {} }));
  it("披露先于事项首次出现；47 小时、49 小时、重跑三步的时钟对得上", () => {
    for (const acc of [EARLY, LATE]) {
      const filed = at((sOf().seed.disclosures ?? []).find((d) => d.accession === acc)?.filed_at);
      for (const f of (sOf().seed.facts ?? []).filter((x) => x.accession === acc)) expect(at(f.first_seen_at), `${acc} ${String(f.fact_key)}`).toBeGreaterThan(filed);
    }
    const early = at((sOf().seed.facts ?? []).find((f) => f.accession === EARLY)?.first_seen_at);
    const late = at((sOf().seed.facts ?? []).find((f) => f.accession === LATE)?.first_seen_at);
    const clocks = Object.fromEntries(sOf().steps.map((t) => [t.name, at(t.clock ?? sOf().clock)]));
    expect(((clocks.h47 ?? 0) - early) / 3_600_000).toBe(47);
    expect(((clocks.h49 ?? 0) - early) / 3_600_000).toBe(49);
    expect(((clocks.rerun ?? 0) - early) / 3_600_000).toBe(50);
    expect(((clocks.rerun ?? 0) - late) / 3_600_000).toBeLessThan(48);
  });
  it("两家各给不同的流动资产数值，引用都逐字在两份正文里、数值出现在引用里；正文的字节数与哈希与正文一致", () => {
    const claudeText = ((sOf().mocks.claude as Record<string, Array<{ body: { content: Array<{ text: string }> } }>>)["POST /v1/messages"]?.[0]?.body.content[0]?.text ?? "{}") as string;
    const codexText = ((sOf().mocks.codex as Array<{ lastMessage: string }>)[0]?.lastMessage ?? "{}") as string;
    const pick = (t: string) => (JSON.parse(t) as { fields: Array<{ key: string; value: string; quote: string }> }).fields.find((f) => f.key === "current_assets_usd");
    const [c, x] = [pick(claudeText), pick(codexText)];
    expect(c?.value).not.toBe(x?.value);
    for (const doc of sOf().seed.disclosure_documents ?? []) {
      const body = String(doc.body);
      for (const f of [c, x]) {
        expect(quoteInSource(f?.quote ?? null, body), `${String(doc.accession)} ${f?.quote}`).toBe(true);
        expect(String(f?.quote)).toContain(new Decimal(String(f?.value)).div(1_000_000).toFixed(1).replace(/\B(?=(\d{3})+(?!\d))/g, ","));
      }
      const bytes = Buffer.from(body, "utf8");
      expect(doc.bytes).toBe(bytes.length);
      expect(doc.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
  });
  it("锁定用例在 47 小时、49 小时、重跑三处读回", () => {
    const b = testBody("facts", "facts:escalate");
    for (const step of ["h47", "h49", "rerun"]) expect(b).toContain(`await edge.scenario("facts-escalate-boundary", { step: "${step}" });`);
    expect(b).toContain("expect((await overdue()).map((n) => n.id)).toEqual([at49[0]?.id]);");
  });
});

describe("G2-g6-06 拆合股两步场景：先写旧口径历史，再用复权行情重跑", () => {
  type Tiingo = { date: string; close: number; adjClose: number; splitFactor: number };
  type Alpaca = { bars: { BTDR: Array<{ t: string; c: number }> } };
  const sOf = lazy(() => load("prices-split", "two-step"));
  const market = (step?: string) => ({ ...(sOf().mocks.market as Record<string, { body: unknown }>), ...((sOf().steps.find((t) => t.name === step)?.mocks?.market ?? {}) as Record<string, { body: unknown }>) });
  const closes = (step: string) => {
    const m = market(step);
    return {
      tiingo: (m["GET tiingo /daily/prices"]?.body as Tiingo[]).map((r) => [r.date.slice(0, 10), r.adjClose] as const),
      alpaca: (m["GET alpaca /v2/stocks/bars"]?.body as Alpaca).bars.BTDR.map((b) => [b.t.slice(0, 10), b.c] as const),
    };
  };
  it("before-split 两源都是拆合股前的口径（0.30），截至 2027-01-08；after-split 两源都是复权后的口径（3.00），截至 2027-01-15", () => {
    const before = closes("before-split");
    const after = closes("after-split");
    for (const src of [before.tiingo, before.alpaca]) {
      expect(src.at(-1)?.[0]).toBe("2027-01-08");
      expect(new Set(src.map((x) => x[1]))).toEqual(new Set([0.3]));
    }
    for (const src of [after.tiingo, after.alpaca]) {
      expect(src.at(-1)?.[0]).toBe("2027-01-15");
      expect(new Set(src.map((x) => x[1]))).toEqual(new Set([3]));
    }
    expect(sOf().steps.map((t) => [t.name, t.clock, t.jobs])).toEqual([["before-split", "2027-01-09T01:30:00Z", ["prices.daily"]], ["after-split", "2027-01-16T01:30:00Z", ["prices.daily"]]]);
  });
  it("对照：保留旧历史、只追加新日子时，2027-01-15 那一周的周收盘远高于之前 13 周的最高（误报突破）；整体重算后不高于", () => {
    const before = new Map(closes("before-split").tiingo);
    const after = closes("after-split").tiingo;
    const kept = after.map(([d, c]) => [d, before.get(d) ?? c] as const);
    // 周线信号拿本周（2027-01-11 到 01-15）的周收盘和之前 13 周比。
    const prior13w = (rows: ReadonlyArray<readonly [string, number]>) => Math.max(...rows.filter(([d]) => d < "2027-01-11" && d >= "2026-10-12").map(([, c]) => c));
    expect(3 > prior13w(kept)).toBe(true);
    expect(3 > prior13w(after)).toBe(false);
  });
  it("锁定用例两步读回：同一交易日一条、已按新口径重算、当日没有突破", () => {
    const b = testBody("prices", "prices:split");
    expect(b).toContain('await two.scenario("prices-split", { variant: "two-step", step: "before-split" });');
    expect(b).toContain('await two.scenario("prices-split", { variant: "two-step", step: "after-split" });');
    expect(b).toContain("expect(num(redone[0]?.close_primary)).toBeCloseTo(3.0, 2);");
    expect(b).toContain('expect(today).toMatchObject({ usable: true, weekly_signal: false, produced_by: "prices.daily" });');
  });
});
