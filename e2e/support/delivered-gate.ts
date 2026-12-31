// 交付开关的判定（附录 B.4"板块开关"、更严清单 S3）：纯函数，不依赖 Playwright，单元测试直接测（e2e/support/delivered-gate.test.ts）。
//
// 附录 B.4 要求"首页健康始终运行"，更严清单 S3（初次地基）要求每份锁定 spec 顶层恰好调用一次 skipUnlessDelivered，地基的也不例外。
// 两条一起满足的办法：地基的 spec 照样在顶层调用 skipUnlessDelivered("foundation")、读 e2e/acceptance/delivered/foundation.json，
// 只把首页健康这一条列为不受开关影响。名单写死在这里（e2e/support/ 是受保护路径，业务板块改不了），只有地基能列、而且只列首页健康：
// 业务板块的 spec 没有这个例外，开关为 false 时照旧整份跳过；只有分段板块在显式 --grep 时照跑选中的用例（见下面的 SEGMENTS，第 9 轮审查 F1）。
// 为什么不放到别处：锁定 spec 只能是 e2e/acceptance/<板块ID>.spec.ts（required-tests.mjs 的 bad-location），
// e2e/features/foundation/ 只在地基自己的 PR 里跑（e2e 工作流只带 e2e/features/<本板块>），业务板块的 PR 就跑不到首页健康了。
export const ALWAYS_RUN: Readonly<Record<string, readonly string[]>> = Object.freeze({ foundation: Object.freeze(["foundation:home-health"]) });

/** 这个板块的始终运行名单；没有（含 constructor 之类原型上的名字，第 9 轮顺带补）返回 undefined。 */
export const alwaysRunOf = (moduleId: string): readonly string[] | undefined => (Object.hasOwn(ALWAYS_RUN, moduleId) ? ALWAYS_RUN[moduleId] : undefined);

// 第 9 轮审查 F1：计划第 7 节"分段做的板块（trading、follow、console），每段 PR 用 `pnpm e2e --grep <这一段的编号>` 跑这一段的锁定用例并贴出结果，
// 交付开关保持 false；最后一段的 PR 才把开关改为 true"。所以这三个板块开关关着时，运行器命令行上显式给了 --grep 就照跑选中的用例
// （选哪几条由 Playwright 按 --grep 过滤）；没给（CI 的全量 e2e、本机直接跑）照旧整份跳过。其余业务板块不分段，没有这个例外。
// 分段表照计划逐段抄写：4.5 trading 三段、4.6 follow 三段、console 节"分两段：一是原来的 13 条；二是跟投管理的 6 条"。
// 单元测试核对段数、条数，并核对三张表合起来正好是登记（required-tests.json）里这三个板块的全部编号。
const seg = (module: string, ...names: string[]): readonly string[] => Object.freeze(names.map((n) => `${module}:${n}`));
export type SegmentedModule = "trading" | "follow" | "console";
export const SEGMENTS: Readonly<Record<SegmentedModule, readonly (readonly string[])[]>> = Object.freeze({
  trading: Object.freeze([
    seg("trading", "buy", "cap", "guards", "stale-evidence", "partial", "shadow", "expiry", "paused"),
    seg("trading", "timeout-filled", "crash-restart", "duplicate-id", "unknown-halt", "permissions", "mismatch", "token-found", "two-failures", "restore"),
    seg("trading", "trial", "trial-partial", "trial-gate", "sell-confirmed", "sell-denied", "pool-allocation", "lock-wait", "redeem-sell", "redeem-guard", "follow-chain", "full-chain"),
  ]),
  follow: Object.freeze([
    seg("follow", "auth", "public-view", "apply", "approve", "approved-view", "switch-off", "mobile"),
    seg("follow", "receive-page", "claim", "claim-once", "moved-in", "lock"),
    seg("follow", "redeem-sign", "redeem-once", "redeem-cash", "passive", "settlement", "payout-sheet", "payout-verify"),
  ]),
  console: Object.freeze([
    seg("console", "auth", "status", "sell-confirm", "totp-late", "totp-replay", "totp-lock", "double-submit", "bound", "later-reject", "manual-sell", "pause", "resume", "mobile"),
    seg("console", "follower-approve", "assign-transfer", "moved-in", "end-follow", "payout-mark", "payout-readdress"),
  ]),
});

/** 分段板块的段表；不是分段板块（含 constructor 之类原型上的名字）返回 undefined。 */
export const segmentsOf = (moduleId: string): readonly (readonly string[])[] | undefined =>
  Object.hasOwn(SEGMENTS, moduleId) ? SEGMENTS[moduleId as SegmentedModule] : undefined;

/** 用例标题的编号（第一个空白之前的部分，与 check-delivered.ts 的取法一致）。 */
export const caseIdOf = (title: string): string => title.trim().split(/\s+/)[0] ?? "";

/**
 * 第 n 段（从 1 起）能直接给 `pnpm e2e --grep '<这个>'` 的正则：Playwright 拿它去匹配"项目名 文件名 标题"连成的一串，
 * 所以编号前后要是空白或两端，`trading:trial` 不会带上 `trading:trial-gate`。不是分段板块或段号越界就抛错。
 */
export function segmentGrep(moduleId: string, n: number): string {
  const segment = segmentsOf(moduleId)?.[n - 1];
  if (!segment || !Number.isInteger(n)) throw new Error(`没有这一段：${moduleId} 第 ${n} 段`);
  return `(?:^|\\s)(?:${segment.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:\\s|$)`;
}

/**
 * 运行器命令行（Playwright 的 `testInfo.config.argv`，即运行器进程的 process.argv）上有没有显式、非空的 --grep：
 * 认 `--grep <值>`、`--grep=<值>`、`-g <值>`、`-g<值>`；`--grep-invert` 不算；`--` 之后的不是 Playwright 的选项，不算。
 */
export function hasExplicitGrep(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") return false;
    if (arg === "--grep" || arg === "-g") {
      if ((argv[i + 1] ?? "") !== "" && argv[i + 1] !== "--") return true;
      continue;
    }
    if (arg.startsWith("--grep=") && arg.length > "--grep=".length) return true;
    if (/^-g[^-]/.test(arg)) return true;
  }
  return false;
}

/**
 * 这条用例是否该跳过：开关打开就不跳过；开关关着时，地基名单里的用例（首页健康）照跑，
 * 分段板块（计划第 7 节）在运行器命令行显式给了 --grep 时照跑，其余跳过。
 */
export function shouldSkip(moduleId: string, delivered: boolean, title: string, argv: readonly string[] = []): boolean {
  if (delivered) return false;
  if ((alwaysRunOf(moduleId) ?? []).includes(caseIdOf(title))) return false;
  if (segmentsOf(moduleId) && hasExplicitGrep(argv)) return false;
  return true;
}
