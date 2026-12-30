// E1b 第二轮返修（l2，G2-g3-06，RK-030，发起人照推荐批准追加）：console:manual-sell 的产物要绑定到本次提交、由核验任务写出。
// 原断言只看主动卖出建议的条数、档、股数和 confirmed，场景直接预置一条同样的建议、不跑核验也能过。
// 这里按 docs/wiring.md"契约补充·W-21"核对（写 confirmed 只许 source = manual、commandId 指向一条已核验的 manual-sell 指令，
// "console 写 manual-sell 指令时 payload 要有 tier、shares、priceFloor、confirmedPrice、expiresAt 五项，建议用同样的值建"）。
// 写成纯函数，返回问题清单；锁定用例断言它为空，单元测试（scenarios-e1b2-l2.test.ts）用预置建议、跳过核验的反例确认它会报错。
type Row = Record<string, unknown>;

export type ManualSellSnapshot = {
  /** 点"提交"、等到 W-36 成功响应之后，跑核验任务之前读回的两张表。 */
  before: { sell_proposals: Row[]; commands: Row[] };
  /** 跑完核验任务之后读回的两张表。 */
  after: { sell_proposals: Row[]; commands: Row[] };
};

const num = (v: unknown) => (v === null || v === undefined || v === "" ? Number.NaN : Number(v));
const instant = (v: unknown) => (typeof v === "string" || v instanceof Date ? new Date(v).getTime() : Number.NaN);

export function manualSellProblems({ before, after }: ManualSellSnapshot): string[] {
  const problems: string[] = [];
  const manualBefore = before.sell_proposals.filter((p) => p.source === "manual");
  if (manualBefore.length) problems.push(`核验任务之前已经有 ${manualBefore.length} 条主动卖出建议（应由核验任务写出）`);
  const manual = after.sell_proposals.filter((p) => p.source === "manual");
  if (manual.length !== 1) {
    problems.push(`核验之后主动卖出建议有 ${manual.length} 条，应为 1 条`);
    return problems;
  }
  const p = manual[0] as Row;
  if (p.produced_by !== "console.commands") problems.push(`主动卖出建议由 ${String(p.produced_by)} 写入，应为 console.commands`);
  if (p.status !== "confirmed") problems.push(`主动卖出建议的状态是 ${String(p.status)}，应为 confirmed`);
  const cmd = after.commands.find((c) => c.id === p.command_id);
  if (!p.command_id || !cmd) {
    problems.push("主动卖出建议没有指向本次运行里的一条指令（command_id）");
    return problems;
  }
  const submitted = before.commands.find((c) => c.id === cmd.id);
  if (!submitted) problems.push("建议绑定的指令不是这次提交写下的（核验之前读回里没有它）");
  else if (submitted.verify_status !== "pending" || submitted.produced_by !== "console.web") problems.push("建议绑定的指令在核验之前不是网页写下的待核验指令");
  if (cmd.kind !== "manual-sell") problems.push(`建议绑定的指令种类是 ${String(cmd.kind)}，应为 manual-sell`);
  if (cmd.verify_status !== "verified") problems.push(`建议绑定的指令核验状态是 ${String(cmd.verify_status)}，应为 verified`);
  const payload = (cmd.payload ?? {}) as Row;
  if (payload.tier !== p.tier) problems.push("建议的档与指令 payload.tier 不一致");
  if (!(num(payload.shares) === num(p.shares))) problems.push("建议的股数与指令 payload.shares 不一致");
  if (!(num(payload.priceFloor) > 0) || num(payload.priceFloor) !== num(p.price_floor)) problems.push("建议的价格下限与指令 payload.priceFloor 不一致或不是正数");
  if (!(num(payload.confirmedPrice) > 0) || num(payload.confirmedPrice) !== num(p.confirmed_price)) problems.push("建议的确认时价格与指令 payload.confirmedPrice 不一致或不是正数");
  if (Number.isNaN(instant(payload.expiresAt)) || instant(payload.expiresAt) !== instant(p.valid_until)) problems.push("建议的有效期与指令 payload.expiresAt 不一致");
  return problems;
}
