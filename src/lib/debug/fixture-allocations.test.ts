import Decimal from "decimal.js";
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FollowLockSchema, snapshotReadable } from "@/lib/contracts/follow";
import { allocateLargestRemainder } from "@/lib/money";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR } from "./scenario";

// 锁定场景里预置的合并仓位分摊（follow_allocations）必须和 plan 2.9"舍入"、docs/wiring.md"合并仓位分摊"一致：
// 股数、手续费都按成交所用快照用最大余数法分，合计等于这笔成交；金额等于股数 × 成交价。
// 赎回卖出（purpose 为 redeem-sell）只属于那一位跟投人，只核对合计与金额。（审查返修 R2-F14、R2-F15）
type Row = Record<string, unknown>;
type Share = { holder: string; numerator: string; denominator: string };

function combos(): Array<{ label: string; tables: Record<string, Row[]> }> {
  const out: Array<{ label: string; tables: Record<string, Row[]> }> = [];
  for (const f of readdirSync(SCENARIO_DIR).filter((x) => x.endsWith(".json")).sort()) {
    const base = loadScenario(f.slice(0, -5));
    for (const v of [undefined, ...Object.keys(base.variants)]) {
      const s = applyVariant(base, v);
      const tables: Record<string, Row[]> = {};
      for (const seed of [s.seed, ...s.steps.map((st) => st.seed ?? {})]) for (const [t, rows] of Object.entries(seed)) tables[t] = [...(tables[t] ?? []), ...rows];
      if ((tables.follow_allocations ?? []).length) out.push({ label: v ? `${base.name}#${v}` : base.name, tables });
    }
  }
  return out;
}

describe("场景里的合并仓位分摊", () => {
  const all = combos();
  it("有分摊行的场景都找得到", () => {
    expect(all.map((c) => c.label)).toEqual(expect.arrayContaining(["allocation-pool", "follow-view", "follow-redeem-cash", "follow-passive#cleared", "trading-redeem-sell"]));
  });
  for (const { label, tables } of all) {
    it(label, () => {
      const byFill = new Map<string, Row[]>();
      for (const a of tables.follow_allocations ?? []) byFill.set(String(a.fill_id), [...(byFill.get(String(a.fill_id)) ?? []), a]);
      for (const [fillId, rows] of byFill) {
        const where = `${label} 成交 ${fillId}`;
        const fill = (tables.fills ?? []).find((x) => x.execution_id === fillId);
        expect(fill, where).toBeDefined();
        const order = (tables.order_intents ?? []).find((x) => x.id === fill?.order_intent_id);
        expect(order, where).toBeDefined();
        const sign = order?.side === "SELL" ? -1 : 1;
        const qty = new Decimal(String(fill?.quantity)).mul(sign);
        const sum = rows.reduce((acc, r) => acc.plus(String(r.shares)), new Decimal(0));
        expect(sum.toFixed(), `${where} 股数合计`).toBe(qty.toFixed());
        for (const r of rows) {
          expect(new Decimal(String(r.amount)).toFixed(6), `${where} ${String(r.holder)} 金额`).toBe(new Decimal(String(r.shares)).abs().mul(String(fill?.price)).toFixed(6));
        }
        const fillsOfOrder = (tables.fills ?? []).filter((x) => x.order_intent_id === fill?.order_intent_id).length;
        const fee = order?.fee === undefined || order.fee === null ? null : String(order.fee);
        if (fee !== null && fillsOfOrder === 1) {
          const feeSum = rows.reduce((acc, r) => acc.plus(String(r.fee)), new Decimal(0));
          expect(feeSum.toFixed(2), `${where} 手续费合计`).toBe(new Decimal(fee).toFixed(2));
        }
        if (order?.purpose === "redeem-sell") continue;
        const lock = (tables.follow_locks ?? []).find((x) => Number(x.version) === Number(rows[0]?.lock_version));
        const shares = (lock?.shares ?? []) as Share[];
        expect(shares.length, `${where} 快照`).toBeGreaterThan(0);
        const den = String(shares[0]?.denominator);
        const want = allocateLargestRemainder(qty.abs(), shares, den, "1");
        for (const r of rows) expect(new Decimal(String(r.shares)).abs().toFixed(), `${where} ${String(r.holder)} 股数`).toBe(new Decimal(want[String(r.holder)] ?? "0").toFixed());
        expect(rows.map((r) => String(r.holder)).sort(), `${where} 持有人`).toEqual(Object.keys(want).filter((h) => want[h] !== "0").sort());
        if (fee !== null && fillsOfOrder === 1) {
          const wantFee = allocateLargestRemainder(fee, shares, den, "0.01");
          for (const r of rows) expect(new Decimal(String(r.fee)).toFixed(2), `${where} ${String(r.holder)} 手续费`).toBe(new Decimal(wantFee[String(r.holder)] ?? "0").toFixed(2));
        }
      }
    });
  }
});

describe("场景里的已冻结快照", () => {
  // 预置了总本金的已冻结快照都要能被 lockedPrincipal 读出（审查返修 R1-F3）；故意读不到的变体不写总本金。
  it("写了总本金的都可读，没写总本金的只有故意读不到的变体", () => {
    const unreadable: string[] = [];
    let readable = 0;
    for (const f of readdirSync(SCENARIO_DIR).filter((x) => x.endsWith(".json")).sort()) {
      const base = loadScenario(f.slice(0, -5));
      for (const v of [undefined, ...Object.keys(base.variants)]) {
        const s = applyVariant(base, v);
        for (const lock of s.seed.follow_locks ?? []) {
          if (lock.state !== "frozen") continue;
          const label = v ? `${base.name}#${v}` : base.name;
          const parsed = FollowLockSchema.safeParse({
            scope: "e2e-fixture-check", version: Number(lock.version), state: "frozen", closedAt: null, frozenAt: null,
            ownerPrincipal: lock.owner_principal ?? null, totalPrincipal: lock.total_principal ?? null, shares: lock.shares ?? [],
          });
          if (parsed.success && snapshotReadable(parsed.data)) readable++;
          else unreadable.push(label);
        }
      }
    }
    expect(readable).toBeGreaterThan(10);
    expect(unreadable.sort()).toEqual(["follow-receive#frozen", "trading-lock-wait#unreadable"]);
  });
});

describe("follow-payout-verify 的处理顺序（第二次审查 F11）", () => {
  // W-10 按提交时间、编号排序，编号随运行范围变化；复用交易编号的凭证必须晚于正常凭证提交，锁定断言"正常的先核销成功"才在每次运行都成立。
  it("复用凭证的提交时间晚于正常凭证", () => {
    const s = loadScenario("follow-payout-verify");
    const refs: Record<string, string> = {};
    const rows = resolveValues(s.seed.commands ?? [], { scope: "e2e-bbb", clock: s.clock, refs });
    const at = (ref: string) => String(rows.find((r) => r.id === refs[ref])?.submitted_at);
    expect(at("@reused-proof") > at("@exact-proof")).toBe(true);
  });
});

describe("notify-daily-budget 的四类例外（第三次审查 F17）", () => {
  it("第 20 封之后成交、暂停、赎回、付款各有一件，按生成时间排在其余类之前", () => {
    const s = loadScenario("notify-daily-budget");
    const rows = resolveValues(s.seed.notifications ?? [], { scope: "e2e-budget", clock: s.clock, refs: {} }).slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const after = rows.slice(20).map((r) => String(r.template));
    expect(after).toEqual(expect.arrayContaining(["trade-fill", "auto-pause", "redemption", "payout-result"]));
    expect(new Set(rows.map((r) => String(r.created_at))).size).toBe(rows.length);
  });
});
