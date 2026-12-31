import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { dec, DecimalString, iso, IsoTime, Scope } from "./common";

// Redemption：follow 提供，trading、console、notify 使用（W-27）。每位跟投人同一时间最多一条处理中的（唯一索引）。
export const RedemptionSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  followerId: z.string().uuid(),
  trigger: z.enum(["self", "cleared", "expiry", "end_follow"]),
  signature: z.string().nullable(),
  typedMessage: z.unknown().nullable(),
  appId: z.string().nullable(),
  chainId: z.number().int().nullable(),
  nonce: z.string().nullable(),
  signedAt: IsoTime.nullable(),
  submittedAt: IsoTime,
  verifyStatus: z.enum(["pending", "verified", "rejected"]),
  execStatus: z.enum(["pending", "selling", "payable", "paid", "stopped", "done"]),
  soldShares: DecimalString,
});
export type Redemption = z.infer<typeof RedemptionSchema>;

/** 已核验、还在处理中的赎回；没核验的不返回。 */
export async function pendingRedemptions(db: Queryable, scope: string): Promise<Redemption[]> {
  const found = await db.query<Record<string, unknown>>(
    "select * from redemptions where scope = $1 and verify_status = 'verified' and exec_status in ('pending', 'selling') order by submitted_at, id",
    [scope],
  );
  return found.rows.map((r) =>
    RedemptionSchema.parse({
      scope, id: r.id, followerId: r.follower_id, trigger: r.trigger_kind, signature: r.signature ?? null, typedMessage: r.typed_message ?? null, appId: r.app_id ?? null,
      chainId: r.chain_id === null || r.chain_id === undefined ? null : Number(r.chain_id), nonce: r.nonce ?? null, signedAt: iso(r.signed_at), submittedAt: iso(r.submitted_at),
      verifyStatus: r.verify_status, execStatus: r.exec_status, soldShares: dec(r.sold_shares) ?? "0",
    }),
  );
}
