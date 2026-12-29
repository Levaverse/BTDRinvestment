// 交付开关的判定（附录 B.4"板块开关"、更严清单 S3）：纯函数，不依赖 Playwright，单元测试直接测（e2e/support/delivered-gate.test.ts）。
//
// 附录 B.4 要求"首页健康始终运行"，更严清单 S3（初次地基）要求每份锁定 spec 顶层恰好调用一次 skipUnlessDelivered，地基的也不例外。
// 两条一起满足的办法：地基的 spec 照样在顶层调用 skipUnlessDelivered("foundation")、读 e2e/acceptance/delivered/foundation.json，
// 只把首页健康这一条列为不受开关影响。名单写死在这里（e2e/support/ 是受保护路径，业务板块改不了），只有地基能列、而且只列首页健康：
// 业务板块的 spec 没有例外，开关为 false 时照旧整份跳过。
// 为什么不放到别处：锁定 spec 只能是 e2e/acceptance/<板块ID>.spec.ts（required-tests.mjs 的 bad-location），
// e2e/features/foundation/ 只在地基自己的 PR 里跑（e2e 工作流只带 e2e/features/<本板块>），业务板块的 PR 就跑不到首页健康了。
export const ALWAYS_RUN: Readonly<Record<string, readonly string[]>> = Object.freeze({ foundation: Object.freeze(["foundation:home-health"]) });

/** 用例标题的编号（第一个空白之前的部分，与 check-delivered.ts 的取法一致）。 */
export const caseIdOf = (title: string): string => title.trim().split(/\s+/)[0] ?? "";

/** 这条用例是否该跳过：开关打开就不跳过；开关关着时，只有地基名单里的用例（首页健康）照跑。 */
export function shouldSkip(moduleId: string, delivered: boolean, title: string): boolean {
  if (delivered) return false;
  return !(ALWAYS_RUN[moduleId] ?? []).includes(caseIdOf(title));
}
