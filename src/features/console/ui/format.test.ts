import { describe, expect, it } from "vitest";
import { amountText } from "./format";

describe("金额照实显示（C12 F1）", () => {
  it.each([
    ["619.005000", "619.005"],
    ["619.000000", "619.00"],
    ["619", "619.00"],
    ["0.000001", "0.000001"],
    ["2.940000", "2.94"],
    ["120.5", "120.50"],
  ])("%s → %s", (from, to) => expect(amountText(from)).toBe(to));
});
