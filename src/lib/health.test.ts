import { afterEach, describe, expect, it } from "vitest";
import { databaseProject, shallowHealth } from "./health";

// /api/health 报数据库项目编号（第四次审查 F28，plan 3.1）：写入型测试开跑前和仓库变量比对。
const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("databaseProject", () => {
  it("共享测试库：报网页连接主机名的第一段，去掉 -pooler；不含连接串的其余部分", async () => {
    Object.assign(process.env, { VERCEL_ENV: "preview", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgresql://test_web:pw@ep-fixture-pooler.invalid/neondb" });
    const h = await shallowHealth();
    expect(h.databaseProject).toBe("ep-fixture");
    expect(JSON.stringify(h)).not.toMatch(/pw|neondb|invalid|test_web/);
  });
  it("槽位模式按槽位连接取；没有槽位连接、连接串不合法时为 null；生产不报", () => {
    expect(databaseProject({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", PREVIEW_SCHEMA_MODE: "slots", PREVIEW_SLOT_DATABASE_URL: "postgres://u@ep-slot-1.example.tech/db", DATABASE_URL: "postgres://u@ep-shared-2.example.tech/db" })).toBe("ep-slot-1");
    expect(databaseProject({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", PREVIEW_SCHEMA_MODE: "slots" })).toBeNull();
    expect(databaseProject({ DATABASE_URL: "not a url" })).toBeNull();
    expect(databaseProject({ VERCEL_ENV: "production", DATABASE_URL: "postgres://u@ep-prod-9.example.tech/db" })).toBeNull();
  });
});
