import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { redeemTypedData, verifyRedeem, type RedeemMessage } from "./eip712";

// 固定的测试私钥（公开的测试向量，不放任何资金）。
const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const base: RedeemMessage = { appId: "app_test_0001", signer: account.address, nonce: "nonce_0001", signedAt: "2027-03-01T15:00:00Z" };
const expected = { appId: "app_test_0001", chainIds: [8453], signer: account.address };
const sign = (chainId: number, message: RedeemMessage) => account.signTypedData(redeemTypedData(chainId, message));

describe("赎回签名（W-30）", () => {
  it("正确的签名核验通过", async () => {
    const signature = await sign(8453, base);
    expect(await verifyRedeem({ chainId: 8453, message: base, signature, submittedAt: new Date("2027-03-01T15:01:00Z"), expected })).toMatchObject({ ok: true });
  });
  it("改了应用编号、链编号、地址、一次性编号或签名时间中任一项都被拒", async () => {
    const signature = await sign(8453, base);
    const at = new Date("2027-03-01T15:01:00Z");
    const cases: Array<[number, RedeemMessage, string]> = [
      [8453, { ...base, appId: "app_other_0002" }, "wrong-app"],
      [1, base, "wrong-chain"],
      [8453, { ...base, signer: "0x00000000000000000000000000000000000000f1" }, "wrong-signer"],
      [8453, { ...base, nonce: "nonce_0002" }, "recovered-mismatch"],
      [8453, { ...base, signedAt: "2027-03-01T15:00:30Z" }, "recovered-mismatch"],
    ];
    for (const [chainId, message, reason] of cases) {
      const r = await verifyRedeem({ chainId, message, signature, submittedAt: at, expected: { ...expected, chainIds: [8453, 1] } });
      expect(r, reason).toEqual({ ok: false, reason: chainId === 1 ? "recovered-mismatch" : reason });
    }
  });
  it("恢复出的地址不是登记的签名钱包也被拒", async () => {
    const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
    const message = { ...base, signer: account.address };
    const signature = await other.signTypedData(redeemTypedData(8453, message));
    expect(await verifyRedeem({ chainId: 8453, message, signature, submittedAt: new Date("2027-03-01T15:01:00Z"), expected })).toEqual({ ok: false, reason: "recovered-mismatch" });
  });
  it("签名时间与提交时间相差超过 5 分钟被拒；比 65 字节长的签名被拒", async () => {
    const signature = await sign(8453, base);
    expect(await verifyRedeem({ chainId: 8453, message: base, signature, submittedAt: new Date("2027-03-01T15:06:01Z"), expected })).toEqual({ ok: false, reason: "stale" });
    expect(await verifyRedeem({ chainId: 8453, message: base, signature: signature + "00".repeat(65), submittedAt: new Date("2027-03-01T15:01:00Z"), expected })).toEqual({ ok: false, reason: "signature-not-65-bytes" });
  });
  it("地基返修 a3 F18：提交时间读不出、签名日期不是真实日期（2027-02-29），都拒绝", async () => {
    const invalidSubmit = await sign(8453, base);
    expect(await verifyRedeem({ chainId: 8453, message: base, signature: invalidSubmit, submittedAt: new Date(Number.NaN), expected })).toEqual({ ok: false, reason: "bad-submitted-at" });
    const feb29 = { ...base, signedAt: "2027-02-29T15:00:00Z" };
    const signature = await sign(8453, feb29);
    expect(await verifyRedeem({ chainId: 8453, message: feb29, signature, submittedAt: new Date("2027-03-01T15:00:00Z"), expected })).toEqual({ ok: false, reason: "bad-signed-at" });
    const fraction = { ...base, signedAt: "2027-03-01T15:00:00.250Z" };
    expect(await verifyRedeem({ chainId: 8453, message: fraction, signature: await sign(8453, fraction), submittedAt: new Date("2027-03-01T15:01:00Z"), expected })).toMatchObject({ ok: true });
  });
});
