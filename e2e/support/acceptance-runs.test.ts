import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// E1b 返修（l2，G-g7-05，RK-034）：锁定用例里自己 new Run(...) 并登记的运行，登记成功后必须加入 run.children，
// 由公共夹具（./fixtures.ts 的 run）在用例结束时一起清理并读回 cleaned、各表为空；用例在显式清理前失败时也不留残留。
// 只是 new 出来、没有登记的（例如验证"没登记的编号被拒"的 ghost）不在此列。
const DIR = join(process.cwd(), "e2e/acceptance");

function unmanagedRuns(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*new Run\(/g)) {
    const name = m[1] as string;
    const rest = source.slice(m.index ?? 0);
    const registered = new RegExp(`await\\s+${name}\\.register\\(\\)`).exec(rest);
    if (!registered) continue;
    const pushed = new RegExp(`run\\.children\\.push\\(\\s*${name}\\s*\\)`).exec(rest);
    if (!pushed) out.push(name);
  }
  return out;
}

describe("锁定用例另开的运行都交给公共夹具清理", () => {
  it("没有加入 run.children 的已登记运行会被找出来", () => {
    expect(unmanagedRuns("const other = new Run(page, `${run.scope}-b`);\n  await other.register();\n  await run.scenario('x');")).toEqual(["other"]);
    expect(unmanagedRuns("const other = new Run(page, `${run.scope}-b`);\n  await other.register();\n  run.children.push(other);")).toEqual([]);
    expect(unmanagedRuns("expect((await new Run(page, `${run.scope}-ghost`).cleanup()).status()).toBe(400);")).toEqual([]);
  });
  it.each(readdirSync(DIR).filter((f) => f.endsWith(".spec.ts")).sort())("%s", (file) => {
    expect(unmanagedRuns(readFileSync(join(DIR, file), "utf8"))).toEqual([]);
  });
});
