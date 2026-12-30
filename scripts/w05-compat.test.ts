import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { priceReadingsCompatSql } from "@/lib/testing/price-readings-compat";

// scripts/w05-compat.mjs（E1b G-g4-01）：只打印 SQL，不连数据库；和单元测试装的是同一份兼容表。纯 JS 模块，按路径动态导入。
type Script = { main(argv: string[]): { code: number; out: string }; SOURCE: string; DROP: string };
const SCRIPT = "./w05-compat.mjs";
const load = async () => (await import(/* @vite-ignore */ SCRIPT)) as Script;

describe("scripts/w05-compat.mjs", () => {
  it("G-g4-01 默认按 test 角色打印，包在一个事务里；内容与单元测试装的同一份", async () => {
    const { main } = await load();
    const r = main([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(priceReadingsCompatSql("test"));
    expect(r.out).toMatch(/^-- 只装进一次性测试库[^\n]*\nbegin;\n/);
    expect(r.out.trimEnd().endsWith("commit;")).toBe(true);
    expect(r.out).not.toContain(':"web_role"');
    expect(r.out).toContain("to test_web, test_worker");
  });
  it("G-g4-01 --scope preview 换成预览角色；prod 与其他写法拒绝", async () => {
    const { main } = await load();
    expect(main(["--scope", "preview"]).out).toContain("to preview_web, preview_worker");
    expect(main(["--scope", "prod"]).code).toBe(2);
    expect(main(["--apply"]).code).toBe(2);
  });
  it("G-g4-01 --drop 只打印删表；脚本里没有任何连库的代码", async () => {
    const { main, DROP } = await load();
    expect(main(["--drop"])).toEqual({ code: 0, out: DROP + "\n" });
    const text = readFileSync("scripts/w05-compat.mjs", "utf8");
    expect(text).not.toMatch(/from "pg"|import\("pg"\)|process\.env|child_process/);
  });
  it("兼容表不在 db/migrations 里（正式表由 prices 的迁移交付）", async () => {
    const { SOURCE } = await load();
    expect(SOURCE.startsWith("src/lib/testing/")).toBe(true);
    const migrations = readFileSync("db/migrations/20261228170000_foundation_schema.sql", "utf8");
    expect(migrations).not.toMatch(/create table price_readings/);
  });
});
