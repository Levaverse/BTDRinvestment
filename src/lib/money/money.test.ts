import { describe, expect, it } from "vitest";
import {
  allocateLargestRemainder, availableToBuy, buyLimitPrice, buyQuantity, clientOrderId, floorToStep, redeemSellLimitPrice, reservation, sellLimitPrice, settleRedemption,
} from "./index";

describe("金额舍入（plan 2.1）", () => {
  it("买入限价：参考价 × 1.02 与上限取小，向下到分", () => {
    expect(buyLimitPrice("3.00", "100")).toBe("3.06");
    expect(buyLimitPrice("3.333", "100")).toBe("3.39");
    expect(buyLimitPrice("3.00", "3.01")).toBe("3.01");
  });
  it("卖出限价：参考价 × 0.98 与价格下限取大，向上到分", () => {
    expect(sellLimitPrice("3.00", "2.90")).toBe("2.94");
    expect(sellLimitPrice("3.00", "2.95")).toBe("2.95");
  });
  it("赎回卖出限价：3.00 → 2.94，3.01 → 2.95（plan 2.9 的例子）", () => {
    expect(redeemSellLimitPrice("3.00")).toBe("2.94");
    expect(redeemSellLimitPrice("3.01")).toBe("2.95");
  });
  it("股数：100 USDC、限价 3.06 → 32 股；预留 3.06 × 32 + 0.50 = 98.42", () => {
    expect(buyQuantity("100", "3.06")).toBe("32");
    expect(reservation("3.06", "32")).toBe("98.42");
    expect(buyQuantity("0.40", "3.06")).toBe("0");
  });
  it("可用金额三者取最小", () => {
    expect(availableToBuy("100", "40.5", "900")).toBe("40.5");
  });
  it("按步长向下取整", () => {
    expect(floorToStep("32.99", "1")).toBe("32");
    expect(floorToStep("619.005", "0.01")).toBe("619.00");
    expect(floorToStep("1.23456789", "0.000001")).toBe("1.234567");
  });
});

describe("clientOrderId 推导（BN-09）", () => {
  it("36 位、格式合规、同输入同输出、换尝试号就换编号", () => {
    const a = clientOrderId("live", "scout-1", 1);
    expect(a).toHaveLength(36);
    expect(a).toMatch(/^[a-zA-Z0-9-_]{32,36}$/);
    expect(clientOrderId("live", "scout-1", 1)).toBe(a);
    expect(clientOrderId("live", "scout-1", 2)).not.toBe(a);
    expect(clientOrderId("e2e-x-1", "scout-1", 1)).not.toBe(a);
  });
  it("唯一键或尝试号不合规就拒绝", () => {
    expect(() => clientOrderId("live", "Scout_1", 1)).toThrow();
    expect(() => clientOrderId("live", "scout-1", 0)).toThrow();
  });
});

describe("最大余数法（Q12）", () => {
  it("99 股按 1/3、2/3：A 33 股、发起人 66 股", () => {
    expect(allocateLargestRemainder("99", [{ holder: "A", numerator: "500" }, { holder: "owner", numerator: "1000" }], "1500", "1")).toEqual({ A: "33", owner: "66" });
  });
  it("手续费 0.50：A 0.17、发起人 0.33；合计等于 0.50", () => {
    const r = allocateLargestRemainder("0.50", [{ holder: "A", numerator: "1" }, { holder: "owner", numerator: "2" }], "3", "0.01");
    expect(r).toEqual({ A: "0.17", owner: "0.33" });
  });
  it("平局给发起人", () => {
    expect(allocateLargestRemainder("1", [{ holder: "A", numerator: "1" }, { holder: "owner", numerator: "1" }], "2", "1")).toEqual({ A: "0", owner: "1" });
  });
});

describe("赎回算账（plan 2.9 的例子）", () => {
  it("所得 650、本金 500、提现费 1 → 发起人 30、应付 619", () => {
    expect(settleRedemption({ proceeds: "650.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01" })).toEqual({ profit: "150.00", ownerTake: "30.00", payable: "619.00" });
  });
  it("所得 450 → 发起人 0、应付 449", () => {
    expect(settleRedemption({ proceeds: "450.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01" })).toEqual({ profit: "-50.00", ownerTake: "0.00", payable: "449.00" });
  });
  it("算出 619.005 时应付 619.00", () => {
    expect(settleRedemption({ proceeds: "620.005", principal: "620.005", withdrawFee: "1.00", withdrawMultiple: "0.01" }).payable).toBe("619.00");
  });
});

describe("地基返修 a3：分摊、预留与赎回算账的精度", () => {
  it("F2 余数数学上相同就平局给发起人：0.50 按 4:1:1 → 发起人 0.34、A 0.08、B 0.08", () => {
    expect(allocateLargestRemainder("0.50", [{ holder: "owner", numerator: 4 }, { holder: "A", numerator: 1 }, { holder: "B", numerator: 1 }], 6, "0.01")).toEqual({ owner: "0.34", A: "0.08", B: "0.08" });
    // 本金写成 6 位小数的原值（plan 2.9"份额按本金原值存"）同样按精确余数比较：A、B 余数都正好是 0.5，按名字给 A。
    expect(allocateLargestRemainder("50", [{ holder: "A", numerator: "333.333333" }, { holder: "owner", numerator: "666.666666" }, { holder: "B", numerator: "333.333333" }], "1333.333332", "1")).toEqual({ A: "13", owner: "25", B: "12" });
  });
  it("F3 总额不是步长的整数倍就拒绝，不悄悄舍掉尾数", () => {
    expect(() => allocateLargestRemainder("0.505", [{ holder: "owner", numerator: 2 }, { holder: "A", numerator: 1 }], 3, "0.01")).toThrow(/步长/);
    expect(allocateLargestRemainder("0.505", [{ holder: "owner", numerator: 2 }, { holder: "A", numerator: 1 }], 3, "0.000001")).toEqual({ owner: "0.336667", A: "0.168333" });
  });
  it("F4 预留不少于限价 × 股数 + 0.50：碎股 0.001 股 × 3.00 → 0.503；整股照旧写到分", () => {
    const q = buyQuantity("0.503", "3.00", "0.001");
    expect(q).toBe("0.001");
    expect(reservation("3.00", q)).toBe("0.503");
    expect(reservation("3.05", "32")).toBe("98.10");
    expect(reservation("3.333333", "0.00000001")).toBe("0.500001");
  });
  it("F5 盈利按 6 位原值；缺提现精度就拒绝，不擅自按分取", () => {
    expect(settleRedemption({ proceeds: "650.005", principal: "500", withdrawFee: "1", withdrawMultiple: "0.000001" })).toEqual({ profit: "150.005", ownerTake: "30.00", payable: "619.005000" });
    expect(() => settleRedemption({ proceeds: "650.005", principal: "500", withdrawFee: "1" } as Parameters<typeof settleRedemption>[0])).toThrow(/提现精度/);
  });
});
