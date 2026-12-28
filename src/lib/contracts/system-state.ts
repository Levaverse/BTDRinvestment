import { z } from "zod";
import { iso, IsoTime, Scope } from "./common";

// SystemState：地基提供，全部板块使用。改暂停和模式的唯一入口是 src/lib/state/system-state.ts。
export const Mode = z.enum(["watch", "shadow", "trial", "live"]);
export const PauseLevel = z.enum(["none", "buy", "all"]);
export const FollowSwitch = z.enum(["off", "test", "on"]);
export const PauseReason = z.object({ level: z.enum(["buy", "all"]), reason: z.string(), at: IsoTime, flag: z.string().nullable().default(null), basis: z.string().nullable().default(null) });
export const SystemStateSchema = z.object({
  scope: Scope,
  mode: Mode,
  pauseLevel: PauseLevel,
  pauseReasons: z.array(PauseReason),
  acknowledgedFlags: z.array(z.object({ flag: z.string(), basis: z.string(), at: IsoTime })),
  followSwitch: FollowSwitch,
  followEverOn: z.boolean(),
  updatedAt: IsoTime,
  updatedBy: z.string(),
});
export type SystemState = z.infer<typeof SystemStateSchema>;

export function toSystemState(scope: string, r: Record<string, unknown>): SystemState {
  return SystemStateSchema.parse({
    scope, mode: r.mode, pauseLevel: r.pause_level, pauseReasons: r.pause_reasons ?? [], acknowledgedFlags: r.acknowledged_flags ?? [], followSwitch: r.follow_switch,
    followEverOn: r.follow_ever_on === true, updatedAt: iso(r.updated_at), updatedBy: r.updated_by,
  });
}
