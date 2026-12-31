import { describe, expect, it } from "vitest";
import { workerConnectionUrl } from "./admin";
import { connectionHost, localRoleFor } from "./core";

// a4 审计 F13：plan 第 6 节规定 integration、manual-test 的后台任务用 test_worker；缺 WORKER_DATABASE_URL 时不能静默回落到网页连接。
const shared = { VERCEL_ENV: "preview", PREVIEW_SCHEMA_MODE: "shared", DATABASE_URL: "postgres://web@db.example.invalid/test" };

describe("workerConnectionUrl", () => {
  it("a4-F13 integration、manual-test 缺 WORKER_DATABASE_URL 时报错，不回落到网页连接", () => {
    for (const ref of ["integration", "manual-test"]) {
      expect(() => workerConnectionUrl({ ...shared, VERCEL_GIT_COMMIT_REF: ref })).toThrow(/WORKER_DATABASE_URL/);
      expect(() => workerConnectionUrl({ ...shared, PREVIEW_SCHEMA_MODE: "slots", VERCEL_GIT_COMMIT_REF: ref })).toThrow(/WORKER_DATABASE_URL/);
    }
  });
  it("a4-F13 integration、manual-test 设了就用后台连接", () => {
    const worker = "postgres://worker@db.example.invalid/test";
    expect(workerConnectionUrl({ ...shared, VERCEL_GIT_COMMIT_REF: "manual-test", WORKER_DATABASE_URL: worker })).toBe(worker);
    expect(workerConnectionUrl({ ...shared, PREVIEW_SCHEMA_MODE: "slots", VERCEL_GIT_COMMIT_REF: "integration", WORKER_DATABASE_URL: worker })).toBe(worker);
  });
  it("PR 预览只有 preview_web：槽位模式用槽位连接（不用后台连接）；生产必须设", () => {
    const slot = "postgres://preview_web@slot.example.invalid/test";
    expect(workerConnectionUrl({ ...shared, PREVIEW_SCHEMA_MODE: "slots", PREVIEW_SLOT_DATABASE_URL: slot, VERCEL_GIT_COMMIT_REF: "feature-x", WORKER_DATABASE_URL: "postgres://w@x.invalid/t" })).toBe(slot);
    expect(workerConnectionUrl({ ...shared, PREVIEW_SCHEMA_MODE: "slots", PREVIEW_SLOT_DATABASE_URL: slot, VERCEL_GIT_COMMIT_REF: "feature-x" })).toBe(slot);
    expect(() => workerConnectionUrl({ VERCEL_ENV: "production", DATABASE_URL: shared.DATABASE_URL })).toThrow(/WORKER_DATABASE_URL/);
  });
  // 第 8 轮审查 F2：改正原来的一条期望——原先断言"共享库模式的 feature-x 预览没设后台连接时回落到 DATABASE_URL"，
  // 那条连接是 test_web，与 plan 第 6 节的角色表（test_web 配 test_worker）不符，预检会因后台角色是 test_web 整轮中止。
  // 现在连共享测试库的预览（stage-0 启用槽位之前、PREVIEW_SCHEMA_MODE 不设或 shared）缺 WORKER_DATABASE_URL 一律报错，设了就用它。
  it("F2 连共享测试库的预览（stage-0 启用槽位之前）缺 WORKER_DATABASE_URL 时报错，不回落到 test_web", () => {
    const worker = "postgres://test_worker@db.example.invalid/test";
    for (const env of [
      { ...shared, VERCEL_GIT_COMMIT_REF: "stage-0" },
      { ...shared, VERCEL_GIT_COMMIT_REF: "feature-x" },
      { VERCEL_ENV: "preview", DATABASE_URL: shared.DATABASE_URL, VERCEL_GIT_COMMIT_REF: "stage-0" },
      { VERCEL_ENV: "preview", DATABASE_URL: shared.DATABASE_URL },
    ]) {
      expect(() => workerConnectionUrl(env), JSON.stringify(env)).toThrow(/WORKER_DATABASE_URL/);
      expect(workerConnectionUrl({ ...env, WORKER_DATABASE_URL: worker })).toBe(worker);
    }
  });
  it("F2 本机没设后台连接时照旧回落到网页连接（本机复验库靠 LOCAL_DATABASE_ROLE 切到 test_worker）", () => {
    expect(workerConnectionUrl({ DATABASE_URL: "postgres://localhost/db" })).toBe("postgres://localhost/db");
    expect(workerConnectionUrl({ VERCEL_ENV: "development", DATABASE_URL: "postgres://localhost/db" })).toBe("postgres://localhost/db");
  });
});

// a4 审计 F6、F7：主机按 pg 驱动的解析取，查询参数 host= 会覆盖网址里的主机名。
describe("connectionHost", () => {
  it("a4-F7 取 pg 实际连接的主机", () => {
    expect(connectionHost("postgres://expected.example.invalid/test?host=actual.example.invalid")).toBe("actual.example.invalid");
    expect(connectionHost("postgres://u@ep-a-pooler.example.tech/db")).toBe("ep-a-pooler.example.tech");
    expect(connectionHost("not a url")).toBeNull();
    expect(connectionHost(undefined)).toBeNull();
  });
  it("a4-F6 本机复验库的角色切换同样按实际主机判断", () => {
    const env = { LOCAL_DATABASE_ROLE: "on" };
    expect(localRoleFor("postgres://localhost/db", "web", env)).toBe("test_web");
    expect(localRoleFor("postgres://localhost/db?host=db.example.invalid", "worker", env)).toBeNull();
  });
});
