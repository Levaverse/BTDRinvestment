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
