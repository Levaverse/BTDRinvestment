import { describe, expect, it } from "vitest";
import type { Transport } from "../transport";
import { createMarket, MAX_BAR_PAGES } from "./index";

// 第二次审查 F18：行情分页翻到上限还有下一页，日线不完整，要判为读不全。
function alpaca(pagesWithNext: number) {
  let calls = 0;
  const t: Transport = async (req) => {
    if (!req.key.startsWith("GET alpaca /v2/stocks/bars")) return { status: 500, headers: {}, text: "" };
    calls++;
    const bar = { t: `2027-01-${String(4 + (calls % 20)).padStart(2, "0")}T05:00:00Z`, o: 3, h: 3, l: 3, c: 3, v: 1 };
    return { status: 200, headers: {}, text: JSON.stringify({ bars: { BTDR: [bar] }, next_page_token: calls <= pagesWithNext ? `p${calls}` : null }) };
  };
  return { market: createMarket(t, { real: false }), calls: () => calls };
}

describe("Alpaca 日线翻页", () => {
  it("翻到上限还有下一页：第二源不可用（旧实现返回成功）", async () => {
    const a = alpaca(MAX_BAR_PAGES);
    const r = await a.market.readDailyBars("BTDR", "2026-01-01", "2027-01-05");
    expect(r.secondary).toMatchObject({ ok: false, reason: "pages-unfinished" });
    expect(a.calls()).toBe(MAX_BAR_PAGES);
  });
  it("最后一页没有下一页：照常返回全部日线", async () => {
    const a = alpaca(2);
    const r = await a.market.readDailyBars("BTDR", "2026-01-01", "2027-01-05");
    expect(r.secondary.ok).toBe(true);
    expect(a.calls()).toBe(3);
  });
});
