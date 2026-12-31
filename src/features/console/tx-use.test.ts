import { describe, expect, it } from "vitest";
import { occupiedTx, txUse } from "./tx-use";

const tx = (b: string) => "0x" + b.repeat(32);
type Payouts = Parameters<typeof occupiedTx>[0];
type Commands = Parameters<typeof occupiedTx>[1];
const proof = (hash: string, verifyStatus: Commands[number]["verifyStatus"], execStatus: Commands[number]["execStatus"]): Commands[number] => ({ kind: "payout-proof", payload: { txHash: hash }, verifyStatus, execStatus });

describe("付款凭证的交易编号能不能再提交（C12 F3）", () => {
  it("付款单占着的编号算用过，不分大小写；核对中的、指令还没处理完的算处理中", () => {
    const payouts: Payouts = [
      { status: "paid", txHash: tx("c1") },
      { status: "mismatch", txHash: tx("c2") },
      { status: "awaiting_chain", txHash: tx("c3") },
      { status: "pending", txHash: null },
    ];
    const occupied = occupiedTx(payouts, [proof(tx("d1"), "pending", "pending"), proof(tx("d2"), "verified", "pending")]);
    expect(txUse(tx("C1").replace("0X", "0x"), occupied)).toBe("used");
    expect(txUse(tx("c2"), occupied)).toBe("used");
    for (const t of ["c3", "d1", "d2"]) expect(txUse(tx(t), occupied), t).toBe("in-flight");
  });

  it("核验没过的、执行后没核销的凭证不占编号，可以改交到正确的付款单", () => {
    const occupied = occupiedTx([{ status: "mismatch", txHash: null }], [proof(tx("e1"), "failed", "skipped"), proof(tx("e2"), "expired", "skipped"), proof(tx("e3"), "verified", "failed"), proof(tx("e4"), "verified", "done")]);
    for (const t of ["e1", "e2", "e3", "e4"]) expect(txUse(tx(t), occupied), t).toBe("free");
  });
});
