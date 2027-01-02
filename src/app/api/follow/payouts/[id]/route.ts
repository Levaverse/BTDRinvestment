import { apiDenied, requireOwner } from "@/lib/auth/session";
import { reject } from "@/features/follow/api";

export const dynamic = "force-dynamic";

// 付款单生成后不能修改（plan 2.9"算账与付款"）：要改收款地址，走控制台的"登记新收款地址"指令（作废旧版本、生成新版本）。
// 没登录 401、不是发起人 403；发起人也一律 409，内容不变。
async function immutable(): Promise<Response> {
  const denied = apiDenied(await requireOwner());
  if (denied) return denied;
  return reject(409, "payout-immutable");
}

export const PUT = immutable;
export const PATCH = immutable;
export const DELETE = immutable;
