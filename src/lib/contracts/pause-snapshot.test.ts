import { describe, expect, it } from "vitest";
import { pauseSnapshot, pauseSnapshotOf } from "./pause-snapshot";

// 恢复指令的暂停快照（地基修订 5，console 审查 r1 F1）。
describe("pauseSnapshot", () => {
  const r4 = { level: "buy" as const, reason: "R4", at: "2027-01-05T15:00:00.000Z", flag: "R4", basis: "0000000000-27-000001" };
  const r2 = { level: "all" as const, reason: "R2", at: "2027-01-05T14:00:00.000Z", flag: "R2", basis: "0000000000-27-000002" };
  it("级别、任一条原因的任一项、多一条原因都会改变快照；同样的状态算出同样的值", () => {
    const base = pauseSnapshot({ pauseLevel: "buy", pauseReasons: [r4] });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(pauseSnapshot({ pauseLevel: "buy", pauseReasons: [{ ...r4 }] })).toBe(base);
    for (const changed of [
      { pauseLevel: "all" as const, pauseReasons: [r4] },
      { pauseLevel: "buy" as const, pauseReasons: [{ ...r4, basis: "0000000000-27-000003" }] },
      { pauseLevel: "buy" as const, pauseReasons: [{ ...r4, at: "2027-01-05T15:00:01.000Z" }] },
      { pauseLevel: "buy" as const, pauseReasons: [r4, r2] },
      { pauseLevel: "buy" as const, pauseReasons: [] },
    ]) expect(pauseSnapshot(changed), JSON.stringify(changed)).not.toBe(base);
  });
  it("只认 64 位小写十六进制；没写、别的写法都当作没写", () => {
    const v = pauseSnapshot({ pauseLevel: "none", pauseReasons: [] });
    expect(pauseSnapshotOf({ pauseSnapshot: v })).toBe(v);
    for (const payload of [{}, null, [], "x", { pauseSnapshot: v.toUpperCase() }, { pauseSnapshot: `v2:${v}` }, { pauseSnapshot: v.slice(1) }, { pauseSnapshot: 1 }])
      expect(pauseSnapshotOf(payload), JSON.stringify(payload)).toBeNull();
  });
});
