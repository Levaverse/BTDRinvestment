import { readFileSync } from "node:fs";
import { join } from "node:path";
import { alwaysRunOf, segmentsOf, shouldSkip } from "./delivered-gate";
import { test } from "./fixtures";

// 交付开关（附录 B.4）：e2e/acceptance/delivered/<板块ID>.json。开关为 false 时跳过整份 spec；
// 地基的 spec 也在顶层调用（更严清单 S3），只有首页健康不受开关影响、始终运行（名单与理由见 ./delivered-gate.ts）。
// 分段板块（计划第 7 节：trading、follow、console）开关为 false 时，运行器命令行显式给了 --grep 就照跑选中的用例（第 9 轮审查 F1）。
export function isDelivered(moduleId: string): boolean {
  if (!/^[a-z][a-z0-9-]*$/.test(moduleId)) throw new Error("板块 ID 不合规：" + moduleId);
  const flag = JSON.parse(readFileSync(join(process.cwd(), "e2e/acceptance/delivered", `${moduleId}.json`), "utf8")) as { delivered?: unknown };
  return flag.delivered === true;
}

export function skipUnlessDelivered(moduleId: string): void {
  const delivered = isDelivered(moduleId);
  const reason = `${moduleId} 还没交付（e2e/acceptance/delivered/${moduleId}.json 为 false）`;
  // 分段板块（第 9 轮审查 F1）：开关打开时什么都不做；关着时登记回调式跳过。--grep 只在运行器进程的 process.argv 里，
  // worker 进程看不到，所以在用例里读 test.info().config.argv（Playwright 把运行器的 argv 带给 worker）。
  // 回调不用任何夹具，Playwright 把它当 beforeAll 级的修饰符、排在本 spec 的 beforeAll 之前跑：没给 --grep 时整份跳过，beforeAll 也不跑。
  // 判断与标题无关（选哪几条由 Playwright 按 --grep 过滤），同一份 spec 里结果一致。
  if (segmentsOf(moduleId)) {
    if (delivered) return;
    test.skip(() => shouldSkip(moduleId, false, test.info().title, test.info().config.argv), `${reason}；分段 PR 用 pnpm e2e --grep <这一段的编号> 跑本段（计划第 7 节）`);
    return;
  }
  // 没有例外的其余业务板块：和原来一样，在文件这一层整份跳过。
  if (!alwaysRunOf(moduleId)) {
    test.skip(!delivered, reason);
    return;
  }
  // 地基：开关打开时什么都不做；关着时逐条判断，名单里的（首页健康）照跑，其余跳过。
  if (delivered) return;

  test.beforeEach(() => {
    const info = test.info();
    info.skip(shouldSkip(moduleId, delivered, info.title), reason);
  });
}
