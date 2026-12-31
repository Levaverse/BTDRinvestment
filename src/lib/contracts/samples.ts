// 每个契约一份合成样例（plan 3.1"契约与共享代码"）：板块用占位实现、写单元测试时照这个形状造数据。全是假值。
import type { Command } from "./command";
import type { Decision } from "./decision";
import type { Disclosure } from "./disclosure";
import type { Fact } from "./fact";
import type { Follower, FollowAllocation, FollowClaim, FollowLock } from "./follow";
import type { Fill, OrderIntent } from "./order";
import type { Payout } from "./payout";
import type { Position } from "./position";
import type { PriceReading } from "./price-reading";
import type { Redemption } from "./redemption";
import type { ScanReceipt } from "./scan-receipt";
import type { SellProposal } from "./sell-proposal";
import type { Showcase } from "./showcase";
import type { SystemState } from "./system-state";

const scope = "e2e-sample-0001";
export const SAMPLE_UUID = "00000000-0000-4000-8000-00000000c0de";

export const samples = {
  disclosure: { scope, accession: "0000000000-27-000001", form: "6-K", filedAt: "2027-01-05T21:05:00.000Z", url: "https://example.com/synthetic6k.htm", sourceHash: "0".repeat(64), complete: true, documents: [{ name: "synthetic6k.htm", contentType: "text/html", bytes: 1200, sha256: "1".repeat(64) }] } satisfies Disclosure,
  priceReading: { scope, tradingDay: "2027-01-05", closePrimary: "3.00", closeSecondary: "3.01", sources: { primary: "tiingo", secondary: "alpaca" }, usable: true, high13w: "3.10", ma10w: "2.80", ma10m: "2.60", breakout: null, signals: { weekly: false, monthly: true }, reason: null, producedBy: "prices.readings" } satisfies PriceReading,
  fact: { scope, key: "current_ratio", value: "1.12", unit: "ratio", period: "2026-Q3", asOf: "2026-09-30", accession: "0000000000-26-000010", quote: "As of September 30, 2026, total current assets were 1.12 times current liabilities", method: "code", status: "confirmed", producedBy: "facts.extract" } satisfies Fact,
  decision: { scope, id: SAMPLE_UUID, decisionDate: "2027-01-05", ruleVersion: "rules.v1", ruleRevision: "rules.v1", results: [{ tier: "scout-1", key: "phase1-delivered", state: "met", basis: "0000000000-27-000001" }], redFlags: [], conclusion: "buy", tier: "scout-1", tranche: 1, ratio: "0.10", validUntil: "2027-01-19", chaseCap: "3.90", producedBy: "rules.decide" } satisfies Decision,
  sellProposal: { scope, id: SAMPLE_UUID, source: "rules", tier: "scout-1", shares: "32", reason: "R4", reasonKey: "R4:0000000000-27-000002", priceFloor: "2.94", validUntil: "2027-01-06T21:00:00.000Z", status: "open" } satisfies SellProposal,
  command: { scope, id: SAMPLE_UUID, kind: "sell", target: SAMPLE_UUID, payload: { shares: "32" }, submittedAt: "2027-01-06T15:00:00.000Z", verifyStatus: "verified", execStatus: "pending", verifiedAt: "2027-01-06T15:05:00.000Z" } satisfies Command,
  orderIntent: { scope, intentKey: "scout-1", attempt: 1, clientOrderId: "scout-1-1-0123456789abcdef0123456789", side: "BUY", purpose: "buy", limitPrice: "3.06", quantity: "32", status: "filled", fee: "0.17" } satisfies OrderIntent,
  fill: { scope, executionId: "exec_1", clientOrderId: "scout-1-1-0123456789abcdef0123456789", quantity: "32", price: "3.05", filledAt: "2027-01-06T15:02:00.000Z" } satisfies Fill,
  position: { scope, tier: "scout-1", shares: "32", cost: "97.60", boughtOn: "2027-01-06", lastBoughtOn: "2027-01-06", conditionsAtBuy: ["phase1-delivered"] } satisfies Position,
  systemState: { scope, mode: "live", pauseLevel: "none", pauseReasons: [], acknowledgedFlags: [], followSwitch: "off", followEverOn: false, updatedAt: "2027-01-06T15:00:00.000Z", updatedBy: "set-mode.sh" } satisfies SystemState,
  scanReceipt: { scope, scannedAt: "2027-01-06T14:45:00.000Z", complete: true, latestAccession: "0000000000-27-000001", allJudged: true } satisfies ScanReceipt,
  follower: { scope, id: SAMPLE_UUID, privyUserId: "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", signerAddress: "0x00000000000000000000000000000000000000f1", email: "follower_0001@example.com", approvedAt: "2027-01-02T10:00:00.000Z", status: "approved", testAccount: false } satisfies Follower,
  followClaim: { scope, id: SAMPLE_UUID, followerId: SAMPLE_UUID, chainId: 8453, amount: "500.000000", payoutAddress: "0x00000000000000000000000000000000000000c3", registeredAt: "2027-01-05T15:00:00.000Z", windowStart: "2027-01-05T14:40:00.000Z", windowEnd: "2027-01-05T16:00:00.000Z", txHash: null, status: "searching", reason: null } satisfies FollowClaim,
  followLock: { scope, version: 1, state: "frozen", closedAt: "2027-01-05T20:30:00.000Z", frozenAt: "2027-01-06T20:30:00.000Z", ownerPrincipal: "1000.000000", totalPrincipal: "1500.000000", shares: [{ holder: "owner", principal: "1000.000000", numerator: "1000.000000", denominator: "1500.000000", share: "0.666666666667" }, { holder: SAMPLE_UUID, principal: "500.000000", numerator: "500.000000", denominator: "1500.000000", share: "0.333333333333" }] } satisfies FollowLock,
  followAllocation: { scope, fillId: "exec_1", holder: SAMPLE_UUID, shares: "33", amount: "100.650000", fee: "0.17", lockVersion: 1 } satisfies FollowAllocation,
  redemption: { scope, id: SAMPLE_UUID, followerId: SAMPLE_UUID, trigger: "self", signature: "0x" + "ab".repeat(65), typedMessage: { appId: "app_test_0001" }, appId: "app_test_0001", chainId: 8453, nonce: "nonce_0001", signedAt: "2027-03-01T15:00:00.000Z", submittedAt: "2027-03-01T15:01:00.000Z", verifyStatus: "verified", execStatus: "pending", soldShares: "0" } satisfies Redemption,
  payout: { scope, id: SAMPLE_UUID, version: 1, previousId: null, voidReason: null, kind: "redemption", redemptionId: SAMPLE_UUID, refundDepositId: null, refundClaimId: null, payoutAddress: "0x00000000000000000000000000000000000000c3", chainId: 8453, usdcContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "619.00", status: "pending", mismatchReason: null, txHash: null, createdAt: "2027-06-01T14:00:00.000Z" } satisfies Payout,
  showcase: { scope, latest: { decisionDate: "2027-01-05", conclusion: "no-buy", ruleVersion: "rules.v1" }, conditions: [{ tier: "scout-1", key: "phase1-delivered", state: "unmet" }] } satisfies Showcase,
};
