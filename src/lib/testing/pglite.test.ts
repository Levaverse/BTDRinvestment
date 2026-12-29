import { describe, expect, it } from "vitest";
import { localPostgresUrl, RESET_SQL } from "./pglite";

// 连 PostgreSQL 服务端跑权限测试（审查返修 R1-F18，plan 3.3）：会删 schema 和角色，只许本机。
describe("TEST_POSTGRES_URL", () => {
  it("只认本机回环地址", () => {
    expect(localPostgresUrl("postgres://postgres:postgres@localhost:5432/postgres")).toBe(true);
    expect(localPostgresUrl("postgresql://postgres@127.0.0.1:5432/postgres")).toBe(true);
    expect(localPostgresUrl("postgres://u:p@ep-x-pooler.example.neon.tech/neondb")).toBe(false);
    expect(localPostgresUrl("postgres://u:p@localhost.evil.example/db")).toBe(false);
    expect(localPostgresUrl("mysql://localhost/db")).toBe(false);
    expect(localPostgresUrl("not a url")).toBe(false);
  });
  it("a4-F6 按 pg 实际连的主机判断：查询参数 host= 指到别处的拒绝", () => {
    expect(localPostgresUrl("postgres://localhost/postgres?host=db.example.invalid")).toBe(false);
    expect(localPostgresUrl("postgres://127.0.0.1/postgres?host=ep-x.example.neon.tech")).toBe(false);
    expect(localPostgresUrl("postgres://localhost/postgres?host=/var/run/postgresql")).toBe(false);
    expect(localPostgresUrl("postgres://db.example.invalid/postgres?host=localhost")).toBe(true);
    expect(localPostgresUrl("postgres://u:p@[::1]:5432/postgres")).toBe(true);
  });
  it("重置只碰测试用的 schema 与角色", () => {
    expect(RESET_SQL).toMatch(/^drop schema if exists business_test, business_prod, business_test_backup, business_prod_backup cascade;/);
    expect(RESET_SQL).not.toMatch(/drop database|drop schema public/i);
  });
});
