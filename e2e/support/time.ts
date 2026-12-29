import { DateTime } from "luxon";

// 页面上的时刻怎么写（docs/wiring.md"场景约定"）：一律按美东时间，写成 YYYY-MM-DD HH:mm（24 小时制）。锁定用例按这个写法找。
export function easternMinute(instant: string | Date): string {
  const dt = typeof instant === "string" ? DateTime.fromISO(instant, { zone: "utc" }) : DateTime.fromJSDate(instant, { zone: "utc" });
  return dt.setZone("America/New_York").toFormat("yyyy-MM-dd HH:mm");
}
