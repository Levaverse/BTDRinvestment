import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPrivy } from "./index";

// 第二次审查 F5：查用户时，服务端返回的账号编号必须就是查的那一个。
const sample = JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios/follow-approve.json"), "utf8")) as { mocks: { privy: Record<string, { body: unknown }> } };
const body = sample.mocks.privy["GET privy /v1/users"]?.body;
const privy = createPrivy(async () => ({ status: 200, headers: {}, text: JSON.stringify(body) }), { real: false });

describe("lookupUser", () => {
  it("返回的是别的账号：不批准", async () => {
    expect(await privy.lookupUser("did:privy:mockfollowerb000000000000")).toEqual({ ok: false, reason: "wrong-user", user: null });
  });
  it("返回的正是查的账号：照常判断", async () => {
    expect(await privy.lookupUser("did:privy:candidate0000000000000000")).toMatchObject({ ok: true, approvable: true });
  });
});

// 第四次审查 F23（plan 2.9、W-34）：签名钱包和登录邮箱只是非空字符串不够。
describe("签名钱包与登录邮箱的写法", () => {
  const id = "did:privy:" + "a".repeat(25);
  const user = (wallet: string, email: string) => ({
    id,
    linked_accounts: [{ type: "wallet", chain_type: "ethereum", wallet_client_type: "privy", address: wallet }, { type: "email", address: email }],
    mfa_methods: [{ type: "passkey" }],
  });
  const lookup = (body: unknown) => createPrivy(async () => ({ status: 200, headers: {}, text: JSON.stringify(body) }), { real: false }).lookupUser(id);
  it("钱包和邮箱都填 invalid：不批准", async () => {
    expect(await lookup(user("invalid", "invalid"))).toMatchObject({ ok: false, reason: "no-signer-wallet" });
  });
  it("钱包地址长度不对或不是十六进制：不批准；邮箱不像能收信的地址：不批准", async () => {
    expect(await lookup(user("0x1234", "a@example.com"))).toMatchObject({ ok: false, reason: "no-signer-wallet" });
    expect(await lookup(user("0x" + "zz".repeat(20), "a@example.com"))).toMatchObject({ ok: false, reason: "no-signer-wallet" });
    for (const email of ["invalid", "a@b", "a b@example.com", "@example.com"]) {
      expect(await lookup(user("0x00000000000000000000000000000000000000d1", email)), email).toMatchObject({ ok: false, reason: "no-email" });
    }
  });
  it("合法的钱包与邮箱：批准", async () => {
    expect(await lookup(user("0x00000000000000000000000000000000000000d1", "candidate@example.com"))).toMatchObject({ ok: true, user: { signerAddress: "0x00000000000000000000000000000000000000d1", email: "candidate@example.com" } });
  });
});
