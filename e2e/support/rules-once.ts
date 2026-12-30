/**
 * E1b 收尾核对（chk3 G3-b-02）：rules:once-a-day 第二轮的成功语义（接线说明"契约补充·E1b 第三轮返修"一节，`rules:once-a-day` 那一条）。
 * 第二轮 `rules.decide` 可以照常 `ok`，也可以查到当天已有决策后 `skipped`；`skipped` 要能核对"确因当天已有决策"：
 *   - `reason` 恰好是 `decision-exists:<YYYY-MM-DD>`（别的原因碰巧写了那一天不算）；
 *   - `details.decisionId` 是当天那一条决策的编号（当天恰好一条、由 `rules.decide` 写）；
 *   - 那条决策在第一轮登记之后、第二轮登记之前写入：`decisions.created_at` 与 `job_runs.created_at` 都是数据库的 `now()`，
 *     runner 先在单独的事务里登记应跑的任务（`src/lib/runner/run-cycle.ts#markExpected`），任务写的行一定晚于本轮登记。
 * 两轮都要由 runner 写（`foundation.run-cycle`）、有结束时刻；`failed`、`crashed`、`deferred` 等都不算通过。
 * 返回问题清单，空表示通过（锁定用例 `expect(…).toEqual([])`，失败时直接看到哪一条不满足）。
 */
type Row = Record<string, unknown>;

const time = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const t = new Date(v instanceof Date ? v.getTime() : String(v)).getTime();
  return Number.isNaN(t) ? null : t;
};
const day = (v: unknown) => String(v ?? "").slice(0, 10);

export function onceADayAgainProblems(input: { date: string; first: Row; again: Row; decisions: Row[] }): string[] {
  const { date, first, again } = input;
  const problems: string[] = [];
  if (again.produced_by !== "foundation.run-cycle") problems.push(`第二轮的任务记录不是 runner 写的：${String(again.produced_by)}`);
  if (!again.finished_at) problems.push("第二轮没有结束时刻");
  if (again.status === "ok") return problems;
  if (again.status !== "skipped") return [...problems, `第二轮状态是 ${String(again.status)}，只认 ok 或 skipped`];
  const expected = `decision-exists:${date}`;
  if (again.reason !== expected) problems.push(`第二轮 skipped 的原因要恰好是 ${expected}，实际是 ${String(again.reason)}`);
  const sameDay = input.decisions.filter((d) => day(d.decision_date) === date);
  if (sameDay.length !== 1) return [...problems, `${date} 要恰好一条决策，实际 ${sameDay.length} 条`];
  const d = sameDay[0]!;
  if (d.produced_by !== "rules.decide") problems.push(`${date} 的决策不是 rules.decide 写的：${String(d.produced_by)}`);
  const details = again.details && typeof again.details === "object" ? (again.details as Row) : {};
  if (details.decisionId !== d.id) problems.push(`第二轮 details.decisionId 要指向 ${date} 那一条决策（${String(d.id)}），实际是 ${String(details.decisionId)}`);
  const made = time(d.created_at);
  const firstAt = time(first.created_at);
  const againAt = time(again.created_at);
  if (made === null || firstAt === null || againAt === null) problems.push("决策或两轮任务记录的 created_at 读不出，核对不了决策写在第二轮之前");
  else if (!(firstAt <= made && made < againAt)) problems.push(`${date} 的决策要在第一轮登记之后、第二轮登记之前写入（第一轮 ${String(first.created_at)}，决策 ${String(d.created_at)}，第二轮 ${String(again.created_at)}）`);
  return problems;
}
