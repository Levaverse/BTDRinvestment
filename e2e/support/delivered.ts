import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALWAYS_RUN, shouldSkip } from "./delivered-gate";
import { test } from "./fixtures";

// 交付开关（附录 B.4）：e2e/acceptance/delivered/<板块ID>.json。开关为 false 时跳过整份 spec；
// 地基的 spec 也在顶层调用（更严清单 S3），只有首页健康不受开关影响、始终运行（名单与理由见 ./delivered-gate.ts）。
export function isDelivered(moduleId: string): boolean {
  if (!/^[a-z][a-z0-9-]*$/.test(moduleId)) throw new Error("板块 ID 不合规：" + moduleId);
  const flag = JSON.parse(readFileSync(join(process.cwd(), "e2e/acceptance/delivered", `${moduleId}.json`), "utf8")) as { delivered?: unknown };
  return flag.delivered === true;
}

export function skipUnlessDelivered(moduleId: string): void {
  const delivered = isDelivered(moduleId);
  const reason = `${moduleId} 还没交付（e2e/acceptance/delivered/${moduleId}.json 为 false）`;
  // 没有例外的板块（全部业务板块）：和原来一样，在文件这一层整份跳过。
  if (!ALWAYS_RUN[moduleId]) {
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
