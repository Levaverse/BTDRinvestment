import type { ModuleId } from "@/lib/runner/types";

// set-mode.sh、set-follow.sh 的门槛（plan 1.3）。纯函数：证据由 admin.ts 从数据库、部署的代码和发起人的核对记录收集，
// 这里只判断"够不够"；任何一条不满足就拒绝，返回全部没满足的理由。往下切（例如退回 watch、关闭跟投）不设门槛。
export const MODES = ["watch", "shadow", "trial", "live"] as const;
export type Mode = (typeof MODES)[number];
export const FOLLOW_SWITCHES = ["off", "test", "on"] as const;
export type FollowSwitch = (typeof FOLLOW_SWITCHES)[number];

/** 发起人在 runner 上记下的核对结果（/etc/btdr-runner/evidence.json，root 所有、600）：每项写通过日期，没写就是没通过。 */
export type Attestations = {
  "V-2"?: string;
  "replay-and-scenarios"?: string;
  "restore-drill"?: string;
  "heartbeat-drill"?: string;
  "V-11"?: string;
};

export type GateEvidence = {
  /** none：生产 runner 还没启动过（deploy.sh 首次启动前按"进入 watch"检查）。 */
  currentMode: Mode | "none";
  delivered: Partial<Record<ModuleId, boolean>>;
  /** 生产库的迁移账本里有已部署提交号的迁移。 */
  productionMigrated: boolean;
  /** 最近 2 小时里有一次成功的心跳任务。 */
  heartbeatGreen: boolean;
  /** 连续多少个 shadow 交易日没有数据异常（job_runs 没有失败、state_events 没有因数据异常停买）。 */
  cleanShadowDays: number;
  /** check-isolation.sh 刚刚通过。 */
  isolationPassed: boolean;
  tradeKeysPresent: boolean;
  /** docs/ops/authorizations.md 里编号为 P16-1 … P16-4、没有撤销的行。 */
  authorizations: { "P16-1": boolean; "P16-2": boolean; "P16-3": boolean; "P16-4": boolean };
  attestations: Attestations;
  trial: { status: string | null; ledgerMatches: boolean };
  /** runner.env 里登记了唯一的跟投测试账号（FOLLOW_TEST_PRIVY_USER_ID，格式是 Privy 账号编号）。 */
  followTestAccount?: boolean;
};

const WATCH_MODULES: ModuleId[] = ["prices", "disclosures", "facts", "rules", "notify", "console"];

export function modeGate(target: Mode, e: GateEvidence): string[] {
  const from = e.currentMode === "none" ? -1 : MODES.indexOf(e.currentMode);
  const to = MODES.indexOf(target);
  if (to <= from) return [];
  if (to > from + 1) return [`只能一级一级往上切：现在是 ${e.currentMode}，下一级是 ${MODES[from + 1] ?? "watch"}`];
  const unmet: string[] = [];
  if (target === "watch") {
    for (const m of WATCH_MODULES) if (!e.delivered[m]) unmet.push(`${m} 还没交付`);
    if (!e.productionMigrated) unmet.push("生产库迁移没有完成");
    if (!e.heartbeatGreen) unmet.push("心跳不是绿的");
  }
  if (target === "shadow") {
    if (!e.delivered.trading) unmet.push("trading 还没交付");
    if (!e.attestations["V-2"]) unmet.push("币安只读核对（V-2）没有通过记录");
  }
  if (target === "trial") {
    if (e.cleanShadowDays < 3) unmet.push(`连续没有数据异常的 shadow 交易日只有 ${e.cleanShadowDays} 天，要 3 天`);
    if (!e.attestations["replay-and-scenarios"]) unmet.push("历史回放和合成场景没有全过的记录");
    if (!e.attestations["restore-drill"]) unmet.push("备份恢复演练没有通过记录");
    if (!e.attestations["heartbeat-drill"]) unmet.push("断心跳演练没有通过记录");
    if (!e.isolationPassed) unmet.push("隔离检查没有通过");
    if (!e.tradeKeysPresent) unmet.push("交易密钥没有建好");
    if (!e.authorizations["P16-1"] || !e.authorizations["P16-2"]) unmet.push("授权清单里没有第 16 节第 1、2 行");
  }
  if (target === "live") {
    if (e.trial.status !== "passed") unmet.push("试单状态不是通过");
    if (!e.trial.ledgerMatches) unmet.push("账本与余额不一致");
    if (!e.isolationPassed) unmet.push("隔离检查没有通过");
  }
  return unmet;
}

/**
 * deploy.sh 每次部署、启动 runner 之前（plan 第 11 节第 5 步、1.3"进入 watch"）：六个板块已交付，这次部署的提交有生产迁移收据。
 * 不靠 --first-start 区分首次部署（第四次审查 F10）：每次都核对。心跳为绿要等启动之后看（admin.ts heartbeat-since）。
 */
export function deployGate(e: GateEvidence): string[] {
  const unmet: string[] = [];
  for (const m of WATCH_MODULES) if (!e.delivered[m]) unmet.push(`${m} 还没交付`);
  if (!e.productionMigrated) unmet.push("这次部署的提交没有生产迁移收据（evidence.json 的 migration 不是这个提交号）");
  return unmet;
}

export function followGate(target: FollowSwitch, e: GateEvidence): string[] {
  if (target === "off") return [];
  const unmet: string[] = [];
  if (e.currentMode !== "live") unmet.push(`模式是 ${e.currentMode}，不是 live`);
  if (!e.delivered.follow) unmet.push("follow 还没交付");
  if (target === "test") {
    if (!e.authorizations["P16-4"]) unmet.push("授权清单里没有第 16 节第 4 行（V-11）");
    // test 只对配置里登记的那一个测试账号开放（plan 1.3、Q6）；没登记就不能开（第二次审查 F10）。
    if (e.followTestAccount !== true) unmet.push("runner.env 里没有登记跟投测试账号（FOLLOW_TEST_PRIVY_USER_ID）");
    // V-11 只跑一次（plan 第 10 节、第 16 节第 4 行）：中断后续跑可以再开 test，已有通过记录就不再开（第四次审查 F6）。
    if (e.attestations["V-11"]) unmet.push("V-11 已有通过记录：只跑一次，不再打开 test");
    return unmet;
  }
  if (!e.attestations["V-11"]) unmet.push("跟投主网全链路（V-11）没有通过记录");
  if (!e.authorizations["P16-3"] || !e.authorizations["P16-4"]) unmet.push("授权清单里没有第 16 节第 3、4 行");
  return unmet;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (v: string): boolean => DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/**
 * 每一行的内容要对得上计划第 16 节那一行（第三次审查 F1）：编号写对了、内容却是别的授权（例如"测试库只读"）不算。
 * 授权对象是生产 runner；所需最小权限是交易密钥；资源范围是币安美股 BTDR、不是测试；上限写出金额。
 * 操作分别含"自动买入""试单""赎回""V-11"（或"全链路"）；试单和 V-11 的上限不超过 30。写法见运行手册第 3 节。
 */
const PLAN_ROWS: Record<"P16-1" | "P16-2" | "P16-3" | "P16-4", { operation: RegExp; maxLimit?: number; resource: RegExp }> = {
  "P16-1": { operation: /自动买入/, resource: /BTDR/ },
  "P16-2": { operation: /试单/, maxLimit: 30, resource: /BTDR/ },
  "P16-3": { operation: /赎回/, resource: /BTDR/ },
  "P16-4": { operation: /V-11|全链路/, maxLimit: 30, resource: /BTDR|跟投/ },
};
function matchesPlan(id: keyof typeof PLAN_ROWS, row: { operation: string; actor: string; resource: string; permission: string; limit: string }): boolean {
  const want = PLAN_ROWS[id];
  if (!want.operation.test(row.operation)) return false;
  if (!/runner/i.test(row.actor)) return false;
  if (!/交易密钥/.test(row.permission)) return false;
  if (!want.resource.test(row.resource) || /测试/.test(row.resource)) return false;
  // 上限一格里的每个数字都要看（第四次审查 F1）：「1 次，含费上限 300 USDC」的第一个数字是次数，不是金额。
  // 紧跟"次"的是次数，其余是金额；至少要写出一个大于 0 的金额。有金额上限的行（试单、V-11）要求格子里出现的数字
  // （次数也算）都不超过上限：分不清哪个是金额时按最大的算，宁可拒绝。
  const found = [...row.limit.replace(/,/g, "").matchAll(/(\d+(?:\.\d+)?)(\s*次)?/g)];
  const numbers = found.map((m) => Number(m[1]));
  const amounts = found.filter((m) => !m[2]).map((m) => Number(m[1]));
  if (!amounts.some((n) => n > 0)) return false;
  return want.maxLimit === undefined || Math.max(...numbers) <= want.maxLimit;
}

/**
 * 从授权清单里找编号为 P16-n 的有效行（授权清单"预授权"判断顺序第 3、4 步）：
 * 操作、授权对象、资源范围、所需最小权限、上限几格都写了；生效日期、到期日是合法日期；
 * 生效日期 ≤ 今天 < 到期日（到期日当天起算失效）；"撤销日期"一格为空。任一条不满足就当作没有这一行。
 * today 是美东日期（YYYY-MM-DD），由调用方传入，不在这里读时钟。
 */
export function activeAuthorizations(markdown: string, today: string): GateEvidence["authorizations"] {
  const found = { "P16-1": false, "P16-2": false, "P16-3": false, "P16-4": false };
  if (!validDay(today)) return found;
  for (const line of markdown.split(/\r?\n/)) {
    const cells = line.split("|").map((c) => c.trim());
    const id = cells[1] as keyof typeof found | undefined;
    if (!id || !(id in found)) continue;
    // 授权表的列：编号、操作、授权对象、资源范围、所需最小权限、上限、生效日期、到期日、撤销日期、写入人与日期。
    if (cells.length < 12) continue;
    const [operation = "", actor = "", resource = "", permission = "", limit = "", from = "", until = "", revoked = ""] = cells.slice(2, 10);
    if (![operation, actor, resource, permission, limit].every((c) => c !== "" && !/^\[.*\]$/.test(c))) continue;
    if (!validDay(from) || !validDay(until) || revoked !== "") continue;
    if (!(from <= today && today < until)) continue;
    if (matchesPlan(id, { operation, actor, resource, permission, limit })) found[id] = true;
  }
  return found;
}
