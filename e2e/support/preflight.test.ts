import { describe, expect, it } from "vitest";
import { healthProblems, identityProblems } from "./preflight";

// 第二次审查 F19：后台连接也要核对；槽位要和预期的代际比。
const health = { environment: "preview", revision: "a".repeat(40), adapters: { exchange: "mock" }, auth: "mock" };
const ok = { databaseRole: "test_web", databaseProject: "ep-test-1", workerRole: "test_worker", workerProject: "ep-test-1" };
const env = { EXPECTED_DATABASE_HOST: "ep-test-1.example.neon.tech", CI: "true" };

describe("写入前预检", () => {
  it("两条连接都是测试角色、测试项目：通过", () => {
    expect(identityProblems(ok, env)).toEqual([]);
    expect(identityProblems({ ...ok, workerRole: "test_web", workerProject: "ep-test-1" }, env)).toEqual([]);
  });
  it("后台连接是生产角色或连着别的项目：中止（旧实现只看网页连接）", () => {
    expect(identityProblems({ ...ok, workerRole: "prod_worker" }, env)).toEqual(["后台连接的数据库角色是 prod_worker"]);
    expect(identityProblems({ ...ok, workerProject: "ep-prod-9" }, env)).toEqual(["后台连接的数据库不是仓库变量登记的测试项目"]);
    expect(identityProblems({ databaseRole: "test_web", databaseProject: "ep-test-1" }, env)).toEqual(["后台连接的数据库角色是 undefined", "后台连接的数据库不是仓库变量登记的测试项目"]);
  });
  it("槽位模式：槽位或代际和预期不一致、CI 没给预期值都中止；一致才通过", () => {
    const slots = { ...health, previewSchemaMode: "slots", slot: "pr_slot_03", generation: "7" };
    expect(healthProblems(slots, { CI: "true", EXPECTED_PREVIEW_SLOT: "3", EXPECTED_PREVIEW_GENERATION: "7" })).toEqual([]);
    expect(healthProblems(slots, { CI: "true", EXPECTED_PREVIEW_SLOT: "3", EXPECTED_PREVIEW_GENERATION: "8" })).toHaveLength(1);
    expect(healthProblems(slots, { CI: "true", EXPECTED_PREVIEW_SLOT: "4", EXPECTED_PREVIEW_GENERATION: "7" })).toHaveLength(1);
    expect(healthProblems(slots, { CI: "true" })).toHaveLength(1);
    expect(healthProblems(slots, { CI: "true", INTEGRATION: "true" })).toEqual([]);
  });
  it("原有的检查照旧", () => {
    expect(healthProblems(health, {})).toEqual([]);
    expect(healthProblems({ ...health, adapters: { exchange: "real" } }, {})).toEqual(["有适配器不是 Mock：exchange"]);
    expect(healthProblems({ ...health, environment: "production" }, {})).toEqual(["环境是 production"]);
  });
});

describe("槽位核对以 CI 的预期为准（第三次审查 F8）", () => {
  it("CI 给了预期槽位和代际，部署却自报 shared：中止", () => {
    expect(healthProblems({ ...health, previewSchemaMode: "shared" }, { CI: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" }).length).toBeGreaterThan(0);
    expect(healthProblems(health, { CI: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" }).length).toBeGreaterThan(0);
  });
  it("integration 部署不进槽位：照旧不核对", () => {
    expect(healthProblems({ ...health, previewSchemaMode: "shared" }, { CI: "true", INTEGRATION: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" })).toEqual([]);
  });
});
