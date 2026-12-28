import { z } from "zod";
import { DecimalString, IsoTime, Scope } from "./common";

// OrderIntent、Fill：trading 提供，console、notify 使用。状态机见 plan 2.7。
export const OrderStatus = z.enum(["reserved", "sent", "accepted", "filled", "partial_canceled", "canceled", "rejected", "expired", "unknown"]);
export const TERMINAL = new Set(["filled", "partial_canceled", "canceled", "rejected", "expired"]);
export const OrderIntentSchema = z.object({
  scope: Scope,
  intentKey: z.string(),
  attempt: z.number().int().min(1),
  clientOrderId: z.string().regex(/^[a-zA-Z0-9-_]{32,36}$/),
  side: z.enum(["BUY", "SELL"]),
  purpose: z.enum(["buy", "sell", "trial-buy", "trial-sell", "redeem-sell"]),
  limitPrice: DecimalString,
  quantity: DecimalString,
  status: OrderStatus,
  fee: DecimalString.nullable(),
});
export const FillSchema = z.object({ scope: Scope, executionId: z.string().min(1), clientOrderId: z.string(), quantity: DecimalString, price: DecimalString, filledAt: IsoTime });
export type OrderIntent = z.infer<typeof OrderIntentSchema>;
export type Fill = z.infer<typeof FillSchema>;
