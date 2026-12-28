import type { Clock } from "@/lib/runner/types";

// 时钟适配器：生产用系统时钟；测试与场景用固定时钟（可前进），所以同一个 runCycle 能在任意时刻重放。
export const systemClock: Clock = { now: () => new Date() };

export function fixedClock(start: string | Date): Clock & { set(t: string | Date): void; advance(ms: number): void } {
  let t = new Date(start).getTime();
  if (Number.isNaN(t)) throw new Error("时钟时间不合法");
  return { now: () => new Date(t), set: (x) => (t = new Date(x).getTime()), advance: (ms) => (t += ms) };
}
