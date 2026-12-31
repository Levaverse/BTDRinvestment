import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { enabledChainsFor } from "@/lib/policy/receive";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { assignmentPath, claimCandidates, followerFunding, judgeAssignedTransfer, revocationCheck, transferClaimedBy, type AssignedTxLookup } from "./follow";

// E1b 第二轮返修（l1）：contract-gaps-r2.md 里归 l1 的 W-31 条目（G2-g3-04 撤销判定、G2-g2-01 人工指定归属）。
// 合成值照锁定场景的形状写（follow-claim 的 none 变体、console-follower-approve），不依赖场景文件本身。

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OWNER_WALLET = "0x00000000000000000000000000000000000000B0";
const TX_ASSIGNED = "0x" + "e1aa".padStart(64, "0");

describe("E1b 第二轮 l1：W-31 追加", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);

  const ids = { a: "00000000-0000-4000-8000-0000000002a1", b: "00000000-0000-4000-8000-0000000002b1", c: "00000000-0000-4000-8000-0000000002c1", d: "00000000-0000-4000-8000-0000000002d1", e: "00000000-0000-4000-8000-0000000002e1" };
  const s = "e2e-l1b-revoke";
  beforeAll(async () => {
    await w(async (q) => {
      await q.query(
        `insert into followers (scope, produced_by, id, privy_user_id, signer_address, email, approved_at, status) values
          ($1, 'fixture', $2, 'did:privy:l1bfollowera00000000000', '0x00000000000000000000000000000000000000f1', 'a@example.com', '2027-01-01T00:00:00Z', 'approved'),
          ($1, 'fixture', $3, 'did:privy:l1bfollowerb00000000000', '0x00000000000000000000000000000000000000f2', 'b@example.com', '2027-01-02T00:00:00Z', 'approved'),
          ($1, 'fixture', $4, 'did:privy:l1bfollowerc00000000000', '0x00000000000000000000000000000000000000f3', 'c@example.com', '2027-01-03T00:00:00Z', 'approved'),
          ($1, 'fixture', $5, 'did:privy:l1bfollowerd00000000000', '0x00000000000000000000000000000000000000f4', 'd@example.com', '2027-01-04T00:00:00Z', 'revoked'),
          ($1, 'fixture', $6, 'did:privy:l1bfollowere00000000000', '0x00000000000000000000000000000000000000f5', 'e@example.com', '2027-01-05T00:00:00Z', 'approved')`,
        [s, ids.a, ids.b, ids.c, ids.d, ids.e],
      );
      // A：已计入本金 500，但充值记录指向一条不存在的登记（迁移不约束 claim_id 指向现存登记）——"有本金、缺登记"。
      await q.query("insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, status) values ($1, 'fixture', gen_random_uuid(), $2, 'dep-l1b-a', 500, 'credited')", [s, ids.a]);
      // B：有登记，零本金。
      await q.query("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'fixture', $2, 8453, 300, '0xc4', 'seen')", [s, ids.b]);
      // E：没有登记，有一条待核实的充值记录（零本金）。
      await q.query("insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, status) values ($1, 'fixture', gen_random_uuid(), $2, 'dep-l1b-e', 'pending_review')", [s, ids.e]);
      // C：从未登记、零本金。
    });
  });

  it("G2-g3-04 缺口：followerFunding 把\"有已计入本金、没有登记\"的 A 判成可撤销（新代码：不可撤销）", async () => {
    const rows = await db.as("test_web", (q) => followerFunding(q, s), { viewer: "owner" });
    expect(rows.map((r) => [r.followerId, r.creditedPrincipal, r.everRegistered, r.revocable])).toEqual([
      [ids.a, "500.00", false, false],
      [ids.b, "0.00", true, false],
      [ids.c, "0.00", false, true],
      [ids.e, "0.00", false, false],
    ]);
  });

  it("G2-g3-04 revocationCheck：有登记零本金、有本金缺登记、只有充值记录都不能撤销（409 follower-has-claims，basis 逐项列出）；从未登记零本金可撤销；不在名单 not-approved", async () => {
    const check = (id: string, forUpdate = false) => db.as("test_web", (q) => revocationCheck(q, s, id, { forUpdate }), { viewer: "owner" });
    expect(await check(ids.b)).toEqual({ revocable: false, followerId: ids.b, reason: "follower-has-claims", basis: ["claims"] });
    expect(await check(ids.a)).toEqual({ revocable: false, followerId: ids.a, reason: "follower-has-claims", basis: ["principal", "deposits"] });
    expect(await check(ids.e)).toEqual({ revocable: false, followerId: ids.e, reason: "follower-has-claims", basis: ["deposits"] });
    expect(await check(ids.c)).toEqual({ revocable: true, followerId: ids.c });
    expect(await check(ids.d)).toEqual({ revocable: false, followerId: ids.d, reason: "not-approved", basis: [] });
    expect(await check("00000000-0000-4000-8000-000000000999")).toEqual({ revocable: false, followerId: "00000000-0000-4000-8000-000000000999", reason: "not-approved", basis: [] });
    // follow.commands 执行撤销时在 system 身份下锁住这一行再判。
    expect(await db.as("test_worker", (q) => revocationCheck(q, s, ids.c, { forUpdate: true }), { viewer: "system" })).toEqual({ revocable: true, followerId: ids.c });
    // 别的运行范围看不到这些人。
    expect(await db.as("test_web", (q) => revocationCheck(q, "e2e-l1b-revoke-other", ids.c), { viewer: "owner" })).toMatchObject({ reason: "not-approved" });
  });

  it("G2-g2-01 assignmentPath：候选为空时允许按交易编号指定；有候选时仍只认候选；登记不是待核实、交易编号写法不对都拒绝", async () => {
    const sc = "e2e-l1b-assign";
    const tx1 = "0x" + "a1".repeat(32);
    const made = await w(async (q) => {
      const ins = (status: string, candidates: unknown) =>
        q.query<{ id: string }>("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status, candidates) values ($1, 'fixture', gen_random_uuid(), 8453, 500, '0xc3', $2, $3::jsonb) returning id", [sc, status, JSON.stringify(candidates)]);
      return {
        none: (await ins("pending_review", [])).rows[0]?.id as string,
        two: (await ins("pending_review", [{ txHash: tx1, amount: "500.000000", blockTime: "2027-02-03T14:45:00Z" }, { txHash: "0x" + "a2".repeat(32), amount: "500.000000", blockTime: "2027-02-03T14:50:00Z" }])).rows[0]?.id as string,
        searching: (await ins("searching", [])).rows[0]?.id as string,
      };
    });
    const read = (id: string) => db.as("test_web", (q) => claimCandidates(q, sc, id), { viewer: "owner" });
    const none = await read(made.none);
    // 原 W-31 契约（候选里必须有）在 none 上走不通：isCandidate 对空候选永远是 false。
    expect("candidates" in none && none.candidates).toEqual([]);
    expect(assignmentPath(none, TX_ASSIGNED)).toEqual({ path: "by-hash" });
    expect(assignmentPath(none, "0x12")).toEqual({ path: "rejected", reason: "bad-tx-hash" });
    const two = await read(made.two);
    expect(assignmentPath(two, tx1)).toEqual({ path: "candidate" });
    expect(assignmentPath(two, TX_ASSIGNED)).toEqual({ path: "rejected", reason: "not-a-candidate" });
    expect(assignmentPath(await read(made.searching), TX_ASSIGNED)).toEqual({ path: "rejected", reason: "claim-unavailable", detail: "not-pending-review" });
  });

  it("G2-g2-01 judgeAssignedTransfer：按 W-24 回执逐项核对链、原生 USDC、收款地址、金额、最终确认、未被占用；不看认领窗口", () => {
    const [chain] = enabledChainsFor("e2e-l1b-assign", [{ chainId: 8453, available: true }]);
    expect(chain).toMatchObject({ chainId: 8453, usdc: USDC_BASE, receiveAddress: OWNER_WALLET });
    const claim = { chainId: 8453, amount: "500.000000" };
    const log = { logIndex: 0, contract: USDC_BASE, to: OWNER_WALLET, isUsdc: true, value: "500.000000" };
    // follow-claim@none 的 e1aa：区块时间在认领窗口之前（登记前 25 分钟以外），已最终确认。
    const good: AssignedTxLookup = { found: true, chainId: 8453, txHash: TX_ASSIGNED, blockTime: "2027-02-03T14:35:00Z", finalized: true, success: true, transfers: [log] };
    const judge = (lookup: AssignedTxLookup, claimedBy: string | null = null, c: typeof chain | null = chain!) => judgeAssignedTransfer({ claim, lookup, chain: c, claimedBy });
    expect(judge(good)).toEqual({ ok: true, txHash: TX_ASSIGNED, chainId: 8453, amount: "500.000000", blockTime: "2027-02-03T14:35:00.000Z", logIndex: 0 });
    // 收款地址大小写不同也算同一个地址。
    expect(judge({ ...good, transfers: [{ ...log, to: OWNER_WALLET.toLowerCase(), contract: USDC_BASE.toLowerCase() }] }).ok).toBe(true);
    expect(judge(good, null, null)).toMatchObject({ ok: false, reason: "chain-not-open" });
    expect(judge({ found: false, chainId: 8453, txHash: TX_ASSIGNED })).toMatchObject({ ok: false, reason: "not-found" });
    expect(judge({ ...good, chainId: 42161 })).toMatchObject({ ok: false, reason: "wrong-chain" });
    expect(judge({ ...good, success: false })).toMatchObject({ ok: false, reason: "tx-failed" });
    expect(judge({ ...good, finalized: false })).toEqual({ ok: false, reason: "not-finalized", retryable: true });
    expect(judge({ ...good, transfers: [{ ...log, contract: "0x00000000000000000000000000000000000000ff", isUsdc: false, value: null }] })).toMatchObject({ reason: "wrong-token" });
    expect(judge({ ...good, transfers: [{ ...log, to: "0x00000000000000000000000000000000000000b9" }] })).toMatchObject({ reason: "wrong-address" });
    expect(judge({ ...good, transfers: [{ ...log, value: "499.990000" }] })).toMatchObject({ reason: "amount-mismatch" });
    expect(judge({ ...good, transfers: [] })).toMatchObject({ reason: "no-transfer" });
    expect(judge({ ...good, transfers: [log, { ...log, logIndex: 1 }] })).toMatchObject({ reason: "ambiguous" });
    expect(judge(good, "00000000-0000-4000-8000-000000000777")).toMatchObject({ ok: false, reason: "already-claimed", retryable: false });
  });

  it("G2-g2-01 transferClaimedBy：同范围同链已被别的登记认领的交易返回那条登记；自己、别的链、别的范围不算", async () => {
    const sc = "e2e-l1b-claimed";
    const own = await w(async (q) => {
      const other = (await q.query<{ id: string }>("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status, tx_hash) values ($1, 'fixture', gen_random_uuid(), 8453, 500, '0xc3', 'confirmed', $2) returning id", [sc, TX_ASSIGNED])).rows[0]?.id as string;
      const mine = (await q.query<{ id: string }>("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'fixture', gen_random_uuid(), 8453, 500, '0xc3', 'pending_review') returning id", [sc])).rows[0]?.id as string;
      return { other, mine };
    });
    const by = (scope: string, chainId: number, tx: string, except: string) => db.as("test_web", (q) => transferClaimedBy(q, scope, chainId, tx, except), { viewer: "owner" });
    expect(await by(sc, 8453, TX_ASSIGNED.toUpperCase().replace("0X", "0x"), own.mine)).toBe(own.other);
    expect(await by(sc, 8453, TX_ASSIGNED, own.other)).toBeNull();
    expect(await by(sc, 42161, TX_ASSIGNED, own.mine)).toBeNull();
    expect(await by("e2e-l1b-claimed-other", 8453, TX_ASSIGNED, own.mine)).toBeNull();
  });
});
