import { describe, expect, it } from "vitest";
import { occupiedTx, txUse } from "./tx-use";

const tx = (b: string) => "0x" + b.repeat(32);
const BASE = 8453;
const ARBITRUM = 42161;
type Payouts = Parameters<typeof occupiedTx>[0];
type Commands = Parameters<typeof occupiedTx>[1];
const payout = (id: string, chainId: number, status: Payouts[number]["status"], txHash: string | null): Payouts[number] => ({ id, chainId, status, txHash });
const proof = (target: string, hash: string, verifyStatus: Commands[number]["verifyStatus"], execStatus: Commands[number]["execStatus"]): Commands[number] => ({ kind: "payout-proof", target, payload: { txHash: hash }, verifyStatus, execStatus });

describe("付款凭证的交易编号能不能再提交（C12 F3、C14 F2）", () => {
  it("付款单占着的编号算用过，不分大小写；核对中的、指令还没处理完的算处理中", () => {
    const payouts = [payout("a", BASE, "paid", tx("c1")), payout("b", BASE, "mismatch", tx("c2")), payout("c", BASE, "awaiting_chain", tx("c3")), payout("d", BASE, "pending", null)];
    const occupied = occupiedTx(payouts, [proof("d", tx("d1"), "pending", "pending"), proof("d", tx("d2"), "verified", "pending")]);
    expect(txUse(BASE, tx("C1"), occupied)).toBe("used");
    expect(txUse(BASE, tx("c2"), occupied)).toBe("used");
    for (const t of ["c3", "d1", "d2"]) expect(txUse(BASE, tx(t), occupied), t).toBe("in-flight");
  });

  it("核验没过的、执行后没核销的凭证不占编号，可以改交到正确的付款单", () => {
    const occupied = occupiedTx([payout("a", BASE, "mismatch", null)], [proof("a", tx("e1"), "failed", "skipped"), proof("a", tx("e2"), "expired", "skipped"), proof("a", tx("e3"), "verified", "failed"), proof("a", tx("e4"), "verified", "done")]);
    for (const t of ["e1", "e2", "e3", "e4"]) expect(txUse(BASE, tx(t), occupied), t).toBe("free");
  });

  it("不同链上编号相同的是两笔：已付的、在途的都只占自己那条链", () => {
    const occupied = occupiedTx([payout("a", BASE, "paid", tx("c1")), payout("b", ARBITRUM, "pending", null)], [proof("b", tx("d1"), "pending", "pending")]);
    expect([txUse(BASE, tx("c1"), occupied), txUse(ARBITRUM, tx("c1"), occupied)]).toEqual(["used", "free"]);
    expect([txUse(ARBITRUM, tx("d1"), occupied), txUse(BASE, tx("d1"), occupied)]).toEqual(["in-flight", "free"]);
  });
});
