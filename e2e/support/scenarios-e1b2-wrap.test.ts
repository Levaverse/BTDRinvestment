import { readdirSync, readFileSync } from "node:fs";
import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR, scopedId, type Scenario } from "@/lib/debug/scenario";
import { insertRow } from "@/lib/debug/seed";
import { payOutForPayout, readLedger, redemptionSettlement } from "@/lib/ledger/holder-ledger";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// E1b 第二轮返修收尾（docs/contract-gaps.md"第二轮（被审 dab7e93）"）：三条线都要别人配合的地方，以及收尾自己的条目。
// 只读场景与登记的核对直接读文件；要读共享入口的（W-33 结算记录与核销过账）在 PGlite 里按真实表结构灌种后调用入口。
type Row = Record<string, unknown>;
type Tok = { type: string; value: string };
type Block = { id: string | null; startTok: number; endTok: number };
type Link = { id: string; provider: string; consumers: string[]; consumerCases: string[]; entry: string; proof: string[] };
type Lib = { parseWiring(text: string): { links: Link[] }; testBlocks(text: string): { blocks: Block[]; tokens: Tok[] } };
type Case = { id: string; module: string; contracts: string[]; routes: Array<{ extra?: string; kind?: string; method?: string }> };

const LIB = "../../.ai/bin/acceptance-lib.mjs";
let lib: Lib;
let db: TestDb;
beforeAll(async () => {
  lib = (await import(/* @vite-ignore */ LIB)) as Lib;
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

const registry = () => JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Case[] };
const links = () => lib.parseWiring(readFileSync("docs/wiring.md", "utf8")).links;
const NAMES = () => new Set(readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)));

describe("场景写法 \"~ref:<前缀>@<名字>\"（G2-g2-03 的夹具：关联单号 = 固定前缀 + 本次运行的编号）", () => {
  it("解析成前缀接上按范围推导的编号，并记进 refs；原有的 \"R4:@proposal-1\" 这类字面值照旧不动", () => {
    const refs: Record<string, string> = {};
    const out = resolveValues({ a: "~ref:redemption-settlement:@exact-r", b: "R4:@proposal-1", c: "@exact-r" }, { scope: "e2e-ref-1", clock: "2027-02-01T16:00:00Z", refs });
    const id = scopedId("e2e-ref-1", "@exact-r");
    expect(out).toEqual({ a: `redemption-settlement:${id}`, b: "R4:@proposal-1", c: id });
    expect(refs["@exact-r"]).toBe(id);
    // 别的运行推导出别的编号：并行运行互不冲突。
    expect(resolveValues("~ref:x:@exact-r", { scope: "e2e-ref-2", clock: "2027-02-01T16:00:00Z", refs: {} })).not.toBe(out.a);
  });
  it("场景文件里每个以 ~ref: 开头的值都合这个写法（写错了会原样当字面值写进库，这里先拦下）", () => {
    const bad: string[] = [];
    const walk = (v: unknown, where: string) => {
      if (typeof v === "string") {
        if (v.startsWith("~ref:") && !/^~ref:[A-Za-z0-9_.:-]{1,80}?@[a-z0-9][a-z0-9-]{0,60}$/.test(v)) bad.push(`${where}：${v}`);
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
    };
    let used = 0;
    for (const n of NAMES()) {
      const raw = readFileSync(`${SCENARIO_DIR}/${n}.json`, "utf8");
      used += raw.split('"~ref:').length - 1;
      walk(JSON.parse(raw), n);
    }
    expect(bad).toEqual([]);
    expect(used).toBeGreaterThanOrEqual(8);
  });
});

describe("G2-g2-03 付款核对：结算记录给出提现费快照，核销过账与锁定断言一致", () => {
  let n = 0;
  async function seeded(s: Scenario): Promise<{ scope: string; refs: Record<string, string> }> {
    const scope = `e2e-wrap2-${++n}`;
    const refs: Record<string, string> = {};
    const seed = resolveValues(s.seed, { scope, clock: s.clock, refs, data: s.data }) as Record<string, Row[]>;
    await db.as("test_worker", async (q) => {
      for (const [t, rows] of Object.entries(seed)) for (const r of rows) await insertRow(q, t, scope, r);
    }, { viewer: "system" });
    return { scope, refs };
  }
  it("每张付款单的赎回都有结算记录：已结算、提现费 1.00、应付等于付款单金额；A 的应付 = 各单金额加提现费之和", async () => {
    const s = loadScenario("follow-payout-verify");
    const { scope, refs } = await seeded(s);
    const sheets = (s.seed.payouts ?? []).filter((p) => p.follower_id === "@follower-a");
    expect(sheets).toHaveLength(8);
    let sum = new Decimal(0);
    for (const p of sheets) {
      const r = await db.as("test_worker", (q) => redemptionSettlement(q, scope, refs[String(p.redemption_id)] ?? ""), { viewer: "system" });
      expect(r, String(p.id)).toMatchObject({ status: "settled", follower: refs["@follower-a"], withdrawFee: "1.000000" });
      expect(new Decimal(String((r as { payable: string }).payable)).eq(String(p.amount)), String(p.id)).toBe(true);
      sum = sum.plus(String(p.amount)).plus("1");
    }
    const a = (await db.as("test_worker", (q) => readLedger(q, scope), { viewer: "system" })).find((h) => h.holder === refs["@follower-a"]);
    expect(new Decimal(String(a?.payable)).eq(sum)).toBe(true);
  });
  it("照锁定断言的口径过账：精确 620、少付 619.99、多付只记 620；已付出 1859.99、应付余 2581.01；重跑不重复", async () => {
    const s = loadScenario("follow-payout-verify");
    const { scope, refs } = await seeded(s);
    const follower = refs["@follower-a"] ?? "";
    const tx = (k: number) => `0x${"0".repeat(60)}f00${k}`;
    const post = (ref: string, k: number, transferred: string) =>
      db.as("test_worker", (q) => payOutForPayout(q, { scope, holder: follower, payoutId: refs[ref] ?? "", txHash: tx(k), sheetAmount: "619.00", transferred, withdrawFee: "1.000000", lockVersion: null, producedBy: "follow.payouts" }), { viewer: "system" });
    for (let round = 0; round < 2; round++) {
      await post("@exact", 1, "619.00");
      await post("@short", 2, "618.99");
      await post("@over", 3, "619.01");
    }
    const a = (await db.as("test_worker", (q) => readLedger(q, scope), { viewer: "system" })).find((h) => h.holder === follower);
    expect(new Decimal(String(a?.paidOut)).eq("1859.99")).toBe(true);
    expect(new Decimal(String(a?.payable)).eq("2581.01")).toBe(true);
    const moves = await db.as("test_worker", async (q) => (await q.query<{ ref: string; amount: string }>("select ref, amount::text from holder_ledger_moves where scope = $1 and kind = 'pay_out' order by ref", [scope])).rows, { viewer: "system" });
    expect(moves.map((m) => Number(m.amount)).sort()).toEqual([619.99, 620, 620]);
    expect(moves.map((m) => m.ref).sort()).toEqual([["@exact", 1], ["@short", 2], ["@over", 3]].map(([r, k]) => `payout:${refs[r as string]}:${tx(k as number)}`).sort());
  });
  it("锁定用例 follow:payout-verify 追加了这些账本断言（原有断言都在）", () => {
    const src = readFileSync("e2e/acceptance/follow.spec.ts", "utf8");
    const body = src.slice(src.indexOf('test("follow:payout-verify '), src.indexOf("\ntest(", src.indexOf('test("follow:payout-verify ') + 1));
    for (const needle of ['expect(byRef("@exact")).toMatchObject({ status: "paid" });', "1859.99", "2581.01", "toBe(619.99)", '["@wrong-address", "@before-sheet", "@wrong-chain", "@reused", "@frozen"]', 'expect(nameOf("payouts.paid")).toBe("已付");']) {
      expect(body, needle).toContain(needle);
    }
  });
});

describe("G2-g6-03、G2-g5-01：每条用例都登记了开跑预检 GET /api/health，业务用例经 W-38 接线", () => {
  it("134 条用例的 routes 都有 GET /api/health（global-setup.ts 每轮先调一次）", () => {
    const missing = registry().cases.filter((c) => !c.routes.some((r) => r.extra === "/api/health" && r.method === "GET" && r.kind === "api")).map((c) => c.id);
    expect(registry().cases.length).toBeGreaterThanOrEqual(134);
    expect(missing).toEqual([]);
  });
  it("W-38 的入口是 /api/health，提供者 foundation、证明用例 foundation:home-health；业务用例都引用它，地基用例不引用（地基自有入口）", () => {
    const w38 = links().find((l) => l.id === "W-38");
    expect(w38?.provider).toBe("foundation");
    expect(w38?.entry).toBe("/api/health");
    expect(w38?.proof).toEqual(["foundation:home-health"]);
    const biz = registry().cases.filter((c) => c.module !== "foundation");
    expect(biz.filter((c) => !c.contracts.includes("W-38")).map((c) => c.id)).toEqual([]);
    expect(registry().cases.filter((c) => c.module === "foundation" && c.contracts.includes("W-38")).map((c) => c.id)).toEqual([]);
    expect([...(w38?.consumerCases ?? [])].sort()).toEqual(biz.map((c) => c.id).sort());
  });
});

describe("G2-g2-06 等：网页提交入口与板块自有用例双向登记", () => {
  // 板块自有的路由契约矩阵直接判通过，看不出锁定用例与提交契约是否登记过：按 routes 里实际 POST 的入口核对。
  const ENTRY: Record<string, string> = { "/api/follow/claims": "W-35", "/api/commands": "W-36", "/api/follow/redemptions": "W-37" };
  it("POST 了 W-35 到 W-37 入口的每条用例：contracts 引用对应编号，接线行的消费者用例列出它", () => {
    const problems: string[] = [];
    const all = links();
    for (const c of registry().cases) {
      for (const r of c.routes) {
        const w = r.method === "POST" && r.extra ? ENTRY[r.extra] : undefined;
        if (!w) continue;
        if (!c.contracts.includes(w)) problems.push(`${c.id}：contracts 没有 ${w}`);
        if (!all.find((l) => l.id === w)?.consumerCases.includes(c.id)) problems.push(`${c.id}：${w} 的消费者用例没列它`);
      }
    }
    expect(problems).toEqual([]);
  });
});

/** 用例用了哪些场景：test 块里出现的、等于某个场景文件名的字符串（同 src/lib/debug/w05-premise.test.ts）。 */
function scenariosByCase(): Map<string, string[]> {
  const names = NAMES();
  const out = new Map<string, string[]>();
  for (const f of readdirSync("e2e/acceptance").filter((x) => x.endsWith(".spec.ts"))) {
    const { blocks, tokens } = lib.testBlocks(readFileSync(`e2e/acceptance/${f}`, "utf8"));
    for (const b of blocks) {
      if (!b.id) continue;
      const found = new Set<string>();
      for (let k = b.startTok; k <= b.endTok; k++) {
        const t = tokens[k];
        if (t && (t.type === "str" || t.type === "tpl") && names.has(t.value)) found.add(t.value);
      }
      out.set(b.id, [...found]);
    }
  }
  return out;
}
/** 场景（含变体、每一步）预置了哪些表。 */
function seededTables(name: string): Set<string> {
  const s = loadScenario(name);
  const out = new Set<string>();
  for (const v of [undefined, ...Object.keys(s.variants)]) {
    const a = applyVariant(s, v);
    for (const [t, rows] of Object.entries(a.seed)) if (rows.length) out.add(t);
    for (const st of a.steps) for (const [t, rows] of Object.entries(st.seed ?? {})) if (rows.length) out.add(t);
  }
  return out;
}

describe("G2-g2-06 举一反三：134 条用例的登记与接线表核一遍（场景预置的上游表 ↔ 接线登记）", () => {
  // 接线表里"占位实现"写"场景预置 X 行"的各行：消费者板块的用例预置了 X，就按"消费者先用占位实现通过自己的验收"（plan 第 6 节）经这一行读它，
  // 登记要引用这一行。下面是核过、确实不经这一行读的例外，每条写明理由；新增的例外要在这里写理由，不写就红。
  const SEEDED: Record<string, string> = { "W-05": "price_readings", "W-06": "disclosures", "W-07": "facts", "W-08": "decisions", "W-09": "fills", "W-10": "commands", "W-11": "sell_proposals", "W-20": "scan_receipts", "W-26": "follow_locks", "W-27": "redemptions", "W-28": "follow_allocations", "W-29": "payouts", "W-31": "followers" };
  // 地基修订 4 返修第 1 轮 F1：只放回执的 trading 场景起点补了回执点名的那一份披露（和取数、判断凭据），只给 W-20 latestScanCovering
  // 核对"回执点名的披露在表里、凭据齐"用；这些用例不经 W-06 readComplete 读披露正文。
  const W20_ONLY = "披露行只为 W-20 latestScanCovering 核对回执点名的那一份（地基修订 4 返修第 1 轮 F1）而预置，不经 W-06 readComplete 读";
  const w06 = ["cap", "expiry", "guards", "lock-wait", "mismatch", "paused", "permissions", "pool-allocation", "sell-confirmed", "sell-denied", "shadow", "token-found", "trial", "trial-gate", "trial-partial", "two-failures", "unknown-halt"];
  const EXEMPT: Record<string, string> = {
    ...Object.fromEntries(w06.map((c) => [`W-06 trading:${c}`, W20_ONLY])),
    "W-08 follow:public-view": "访客页经 W-32 showcase 的展示视图读决策，不经 activeDecision",
    "W-08 trading:mismatch": "对账（trading.reconcile）不读买入决策",
    "W-08 trading:token-found": "对账（trading.reconcile）不读买入决策",
    "W-08 trading:sell-confirmed": "plan 2.6：确认过的卖出凭据是已核验的确认（W-10、W-11），不看买入决策",
    "W-08 trading:sell-denied": "同上",
    "W-09 console:sell-confirm": "建议详情页与卖出确认的提交只读建议（W-11）和确认价（W-02），不读持仓；成交行来自共用的 console-base",
    "W-09 console:totp-late": "同上",
    "W-09 console:totp-replay": "同上",
    "W-09 console:totp-lock": "同上",
    "W-09 console:double-submit": "同上",
    "W-09 console:bound": "同上",
    "W-09 console:later-reject": "同上",
    "W-09 console:mobile": "同上",
    "W-11 trading:cap": "unsettled 变体里的建议是已用过的历史行，只给已成交的卖单作引用；授权额度不读建议",
    "W-11 console:status": "状态页不列卖出建议；建议行来自共用的 console-base",
    "W-20 trading:mismatch": "plan 2.6 第 5 项（披露已扫描并判断）只对买入，对账不看扫描回执",
    "W-20 trading:token-found": "同上",
    "W-20 trading:trial": "plan 2.6 第 5 项试单一栏是\"不要\"",
    "W-20 trading:trial-partial": "同上",
    "W-20 trading:trial-gate": "同上",
    "W-20 trading:sell-confirmed": "plan 2.6 第 5 项确认过的卖出一栏是\"不要\"",
    "W-20 trading:sell-denied": "同上",
    "W-28 trading:cap": "follow_allocations 由 trading 自己写（W-28 的提供者），trading 读自己写的分摊不经跨板块接线",
    "W-28 trading:redeem-sell": "同上",
    "W-28 trading:redeem-guard": "同上",
    "W-28 trading:expiry": "同上",
    "W-31 console:auth": "只核对登录、403 与页面可达，不核对名单数据",
    "W-31 console:payout-mark": "付款页经 W-29 读付款单；名单行只因付款单指向跟投人而预置",
    "W-31 console:payout-readdress": "同上",
    "W-31 follow:auth": "E1b 第三轮（G3-a-02）：W-31 加了 follow 只为 follow:claim 的人工指定（follow.commands 经 assignmentPath、judgeAssignedTransfer）；followers 由 follow 自己写（W-31 的提供者），这条用例读自己写的名单不经跨板块接线",
    "W-31 follow:public-view": "同上",
    "W-31 follow:apply": "同上",
    "W-31 follow:approve": "同上",
    "W-31 follow:approved-view": "同上",
    "W-31 follow:switch-off": "同上",
    "W-31 follow:mobile": "同上",
    "W-31 follow:receive-page": "同上",
    "W-31 follow:claim-once": "同上",
    "W-31 follow:lock": "同上",
    "W-31 follow:moved-in": "同上",
    "W-31 follow:redeem-sign": "同上",
    "W-31 follow:redeem-once": "同上",
    "W-31 follow:redeem-cash": "同上",
    "W-31 follow:passive": "同上",
    "W-31 follow:settlement": "同上",
    "W-31 follow:payout-sheet": "同上",
    "W-31 follow:payout-verify": "同上",
  };
  it("每条消费者用例：预置了某一行的上游表，就引用这一行，或者在例外表里写明理由；例外表里没有已经不成立的条目", () => {
    const byCase = scenariosByCase();
    const all = links();
    const reg = registry().cases;
    const unexplained: string[] = [];
    const used = new Set<string>();
    for (const [w, table] of Object.entries(SEEDED)) {
      const link = all.find((l) => l.id === w);
      expect(link?.entry, w).toBeDefined();
      for (const c of reg) {
        if (!link?.consumers.includes(c.module)) continue;
        if (!(byCase.get(c.id) ?? []).some((n) => seededTables(n).has(table))) continue;
        if (c.contracts.includes(w)) continue;
        const key = `${w} ${c.id}`;
        if (EXEMPT[key]) used.add(key);
        else unexplained.push(`${key}：预置了 ${table}，登记没引用 ${w}`);
      }
    }
    expect(unexplained).toEqual([]);
    expect(Object.keys(EXEMPT).filter((k) => !used.has(k))).toEqual([]);
  });
  it("这一轮收尾补登的：G2-g1-02、G2-g4-02、G2-g5-05，以及 rules.decide 与下单类任务读系统状态（E1c rules、trading gaps）", () => {
    const all = links();
    const has = (w: string, id: string) => all.find((l) => l.id === w)?.consumerCases.includes(id) === true && registry().cases.find((c) => c.id === id)?.contracts.includes(w) === true;
    for (const w of ["W-08", "W-10", "W-11"]) expect(has(w, "trading:pool-allocation"), w).toBe(true);
    for (const id of ["rules:sell-scout", "rules:sell-others"]) expect(has("W-14", id), id).toBe(true);
    expect(has("W-08", "notify:monthly-shares")).toBe(true);
    expect(has("W-09", "notify:quiet-month")).toBe(true);
    const byCase = scenariosByCase();
    for (const c of registry().cases.filter((x) => x.module === "rules")) {
      const runsDecide = (byCase.get(c.id) ?? []).some((n) => loadScenario(n).steps.some((st) => st.jobs.includes("rules.decide")));
      if (runsDecide) expect(has("W-03", c.id), c.id).toBe(true);
    }
    // plan 2.6 第 1 项：下单类任务每次都判模式（W-22 列的就是跑下单类任务的用例）。
    for (const id of all.find((l) => l.id === "W-22")?.consumerCases ?? []) if (id.startsWith("trading:")) expect(has("W-03", id), id).toBe(true);
  });
});

describe("E1b 第二轮收尾追加的锁定断言（静态核对：原有断言都在，追加的在对的位置）", () => {
  const block = (file: string, name: string) => {
    const src = readFileSync(file, "utf8");
    const start = src.indexOf(`test("${name}`);
    expect(start, name).toBeGreaterThan(-1);
    const next = src.indexOf("\ntest(", start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  };

  it("G2-g6-06：prices:split 的 two-step 子运行两步都读 price_bars，按 (来源, 交易日) 无重复，adj_close 0.30 → 3.00；price_readings 的原断言都在", () => {
    const b = block("e2e/acceptance/prices.spec.ts", "prices:split");
    const first = b.indexOf('step: "before-split"');
    const second = b.indexOf('step: "after-split"');
    const oldBars = b.indexOf('two.rows("price_bars")');
    const newBars = b.lastIndexOf('two.rows("price_bars")');
    expect(first).toBeGreaterThan(-1);
    expect(oldBars).toBeGreaterThan(first);
    expect(oldBars).toBeLessThan(second);
    expect(newBars).toBeGreaterThan(second);
    expect(b).toContain("toBeCloseTo(0.3, 2)");
    expect(b).toContain("num(x.adj_close)).toBeCloseTo(3.0, 2)");
    expect(b).toContain("`${x.source}|${dayOf(x)}`");
    for (const kept of ["expect(old).toHaveLength(1)", "expect(redone).toHaveLength(1)", "num(today?.high_13w)).toBeCloseTo(3.0, 2)"]) expect(b).toContain(kept);
    const contract = readFileSync("src/lib/contracts/price-reading.ts", "utf8");
    for (const col of ["price_bars", "adj_close", "(scope, source, trading_day)"]) expect(contract).toContain(col);
  });

  it("E1c M-18：console:assign-transfer 在填好动态码、没选候选时再断言一次按钮是灰的（排在选候选之前；填的是 wrongCode()，不多占一次 code()）", () => {
    const b = block("e2e/acceptance/console.spec.ts", "console:assign-transfer");
    const firstDisabled = b.indexOf('toBeDisabled()');
    // E1b 第三轮返修（G3-b-04）：选候选前的那一次填码改经 fillIfEnabled（输入框没启用时不填），位置与填的值照旧核对。
    const fill = b.indexOf('fillIfEnabled(ui(row, "followers.code")', firstDisabled);
    const secondDisabled = b.indexOf('toBeDisabled()', firstDisabled + 1);
    expect(firstDisabled).toBeGreaterThan(-1);
    expect(fill).toBeGreaterThan(firstDisabled);
    expect(secondDisabled).toBeGreaterThan(fill);
    expect(b.slice(fill, secondDisabled)).toContain("wrongCode()");
    expect(secondDisabled).toBeLessThan(b.indexOf(".check()"));
  });
});
