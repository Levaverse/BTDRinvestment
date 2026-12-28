import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "./fixtures";

// 交付开关（附录 B.4）：e2e/acceptance/delivered/<板块ID>.json。开关为 false 时跳过整份 spec；首页健康（foundation）始终运行。
export function isDelivered(moduleId: string): boolean {
  if (!/^[a-z][a-z0-9-]*$/.test(moduleId)) throw new Error("板块 ID 不合规：" + moduleId);
  const flag = JSON.parse(readFileSync(join(process.cwd(), "e2e/acceptance/delivered", `${moduleId}.json`), "utf8")) as { delivered?: unknown };
  return flag.delivered === true;
}

export function skipUnlessDelivered(moduleId: string): void {
  test.skip(!isDelivered(moduleId), `${moduleId} 还没交付（e2e/acceptance/delivered/${moduleId}.json 为 false）`);
}
