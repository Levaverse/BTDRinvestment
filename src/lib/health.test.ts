import { afterEach, describe, expect, it } from "vitest";
import { connectionProject } from "@/lib/db/core";
import { connectionProjects } from "@/lib/debug/run";
import { databaseProject, shallowHealth, workerProject } from "./health";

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

// 地基返修收尾：a1 F28（/api/health 报项目编号）与 a4 F7（按 pg 实际连接的主机取）统一成一个取法，并且也报后台连接的项目编号。
describe("项目编号的取法统一：按 pg 实际连接的主机", () => {
  it("查询参数里的 host= 覆盖网址里的主机名：报实际连接的那个项目，不报网址里写的", () => {
    const env = { VERCEL_ENV: "preview", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgresql://u:pw@ep-decoy.example.tech/db?host=ep-real-pooler.example.tech" };
    expect(connectionProject(env.DATABASE_URL)).toBe("ep-real");
    expect(databaseProject(env)).toBe("ep-real");
  });
  it("后台连接：integration、manual-test 报 WORKER_DATABASE_URL 的项目；缺了不回落网页连接，报 null；槽位模式的 PR 预览报槽位连接；生产不报", () => {
    const shared = { VERCEL_ENV: "preview", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgres://test_web:pw@ep-web-pooler.example.tech/db" };
    expect(workerProject({ ...shared, VERCEL_GIT_COMMIT_REF: "integration", WORKER_DATABASE_URL: "postgres://test_worker:pw@ep-worker-pooler.example.tech/db" })).toBe("ep-worker");
    expect(workerProject({ ...shared, VERCEL_GIT_COMMIT_REF: "manual-test" })).toBeNull();
    // 第 8 轮审查 F2：改正原来的期望（共享库模式的 feature-x 回落到网页连接 ep-web）——连共享测试库的预览缺后台连接时不回落，报 null，预检按"后台连接项目不符"中止。
    expect(workerProject({ ...shared, VERCEL_GIT_COMMIT_REF: "feature-x" })).toBeNull();
    expect(workerProject({ ...shared, VERCEL_GIT_COMMIT_REF: "stage-0" })).toBeNull();
    expect(workerProject({ ...shared, VERCEL_GIT_COMMIT_REF: "stage-0", WORKER_DATABASE_URL: "postgres://test_worker:pw@ep-web-pooler.example.tech/db" })).toBe("ep-web");
    expect(workerProject({ ...shared, PREVIEW_SCHEMA_MODE: "slots", VERCEL_GIT_COMMIT_REF: "feature-x", PREVIEW_SLOT_DATABASE_URL: "postgres://preview_web:pw@ep-slot-pooler.example.tech/db" })).toBe("ep-slot");
    expect(workerProject({ VERCEL_ENV: "production", WORKER_DATABASE_URL: "postgres://u@ep-prod-9.example.tech/db", DATABASE_URL: "postgres://u@ep-prod-9.example.tech/db" })).toBeNull();
  });
  it("和调试接口的身份读回（connectionProjects）给出同样的编号", () => {
    const env = { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "integration", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgres://u@ep-a-pooler.example.tech/db?host=ep-b.example.tech", WORKER_DATABASE_URL: "postgres://u@ep-c.example.tech/db" };
    expect(connectionProjects(env)).toEqual({ databaseProject: databaseProject(env), workerProject: workerProject(env) });
  });
  it("G2-g1-07 /api/health 报 Mock 登录是否就绪（mockLogin，只是布尔值）：签名密钥缺或不到 32 字符为 false，够长为 true，生产一律 false；不回密钥本身", async () => {
    const base = { VERCEL_ENV: "preview", PREVIEW_SCHEMA_MODE: "shared", AUTH_ADAPTER: "mock", DATABASE_URL: "postgresql://test_web:pw@ep-fixture-pooler.invalid/neondb" };
    delete process.env.MOCK_SESSION_SECRET;
    Object.assign(process.env, base);
    expect((await shallowHealth()).mockLogin).toBe(false);
    process.env.MOCK_SESSION_SECRET = "s".repeat(31);
    expect((await shallowHealth()).mockLogin).toBe(false);
    const secret = "fixture-mock-session-secret-".padEnd(40, "x");
    process.env.MOCK_SESSION_SECRET = secret;
    const h = await shallowHealth();
    expect(h.mockLogin).toBe(true);
    expect(h.auth).toBe("mock");
    expect(JSON.stringify(h)).not.toContain(secret);
    process.env.AUTH_ADAPTER = "privy";
    expect((await shallowHealth()).mockLogin).toBe(false);
    Object.assign(process.env, { VERCEL_ENV: "production", AUTH_ADAPTER: "mock" });
    expect((await shallowHealth()).mockLogin).toBe(false);
  });
  it("/api/health 带 workerProject，不带连接串的其余部分", async () => {
    Object.assign(process.env, { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "integration", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgresql://test_web:pw@ep-fixture-pooler.invalid/neondb", WORKER_DATABASE_URL: "postgresql://test_worker:pw2@ep-fixture-pooler.invalid/neondb" });
    const h = await shallowHealth();
    expect({ databaseProject: h.databaseProject, workerProject: h.workerProject }).toEqual({ databaseProject: "ep-fixture", workerProject: "ep-fixture" });
    expect(JSON.stringify(h)).not.toMatch(/pw|neondb|invalid|test_web|test_worker/);
  });
});
