import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/lib/adapters/mode";
import { healthProblems, identityProblems, remoteTarget } from "./preflight";

// 第二次审查 F19：后台连接也要核对；槽位要和预期的代际比。
// 地基返修（a5）：健康探针的样例改为报全部适配器（原来只报 exchange，正好掩盖了 R3 F14 / a5 F3 的缺口），并带上与之相符的 DEPLOYMENT_SHA。
const SHA = "a".repeat(40);
const allMock = Object.fromEntries(ADAPTERS.map((name) => [name, "mock"]));
const health = { environment: "preview", revision: SHA, adapters: allMock, auth: "mock" };
const ok = { databaseRole: "test_web", databaseProject: "ep-test-1", workerRole: "test_worker", workerProject: "ep-test-1" };
const env = { EXPECTED_DATABASE_HOST: "ep-test-1.example.neon.tech", CI: "true" };
const shaEnv = { DEPLOYMENT_SHA: SHA };
const without = (name: string) => Object.fromEntries(Object.entries(allMock).filter(([k]) => k !== name));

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
    expect(healthProblems(slots, { ...shaEnv, CI: "true", EXPECTED_PREVIEW_SLOT: "3", EXPECTED_PREVIEW_GENERATION: "7" })).toEqual([]);
    expect(healthProblems(slots, { ...shaEnv, CI: "true", EXPECTED_PREVIEW_SLOT: "3", EXPECTED_PREVIEW_GENERATION: "8" })).toHaveLength(1);
    expect(healthProblems(slots, { ...shaEnv, CI: "true", EXPECTED_PREVIEW_SLOT: "4", EXPECTED_PREVIEW_GENERATION: "7" })).toHaveLength(1);
    expect(healthProblems(slots, { ...shaEnv, CI: "true" })).toHaveLength(1);
    expect(healthProblems(slots, { ...shaEnv, CI: "true", INTEGRATION: "true" })).toEqual([]);
  });
  it("原有的检查照旧", () => {
    expect(healthProblems(health, shaEnv)).toEqual([]);
    expect(healthProblems({ ...health, adapters: { ...allMock, exchange: "real" } }, shaEnv)).toEqual(["有适配器不是 Mock：exchange"]);
    expect(healthProblems({ ...health, environment: "production" }, shaEnv)).toEqual(["环境是 production"]);
  });
});

describe("槽位核对以 CI 的预期为准（第三次审查 F8）", () => {
  it("CI 给了预期槽位和代际，部署却自报 shared：中止", () => {
    expect(healthProblems({ ...health, previewSchemaMode: "shared" }, { ...shaEnv, CI: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" }).length).toBeGreaterThan(0);
    expect(healthProblems(health, { ...shaEnv, CI: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" }).length).toBeGreaterThan(0);
  });
  it("integration 部署不进槽位：照旧不核对", () => {
    expect(healthProblems({ ...health, previewSchemaMode: "shared" }, { ...shaEnv, CI: "true", INTEGRATION: "true", EXPECTED_PREVIEW_SLOT: "02", EXPECTED_PREVIEW_GENERATION: "4" })).toEqual([]);
  });
});

describe("每个适配器都是 Mock（R3 F14、a5 F3）", () => {
  it("只报了 exchange 一项：中止，并列出缺的适配器", () => {
    const problems = healthProblems({ ...health, adapters: { exchange: "mock" } }, { ...shaEnv, CI: "true" });
    expect(problems).toHaveLength(1);
    for (const name of ADAPTERS.filter((x) => x !== "exchange")) expect(problems[0]).toContain(name);
  });
  it("缺一个（privy）也中止；adapters 读不到或不是对象也中止", () => {
    expect(healthProblems({ ...health, adapters: without("privy") }, shaEnv)).toEqual(["健康探针没报这些适配器，确认不了是 Mock：privy"]);
    expect(healthProblems({ ...health, adapters: undefined }, shaEnv)).toHaveLength(1);
    expect(healthProblems({ ...health, adapters: "mock" }, shaEnv)).toHaveLength(1);
  });
  it("缺的和不是 Mock 的分别报出", () => {
    expect(healthProblems({ ...health, adapters: { ...without("chain"), edgar: "real" } }, shaEnv)).toEqual(["有适配器不是 Mock：edgar", "健康探针没报这些适配器，确认不了是 Mock：chain"]);
  });
});

describe("远程目标的提交号与测试项目不能缺项放行（a5 F4）", () => {
  it("本机指定远程 BASE_URL、没给 DEPLOYMENT_SHA：中止；给了但不相符也中止", () => {
    const remote = { BASE_URL: "https://preview.example.invalid" };
    expect(healthProblems({ ...health, revision: "other" }, remote)).toEqual(["目标是远程部署却没有 DEPLOYMENT_SHA，核对不了部署的提交号"]);
    expect(healthProblems({ ...health, revision: "other" }, { ...remote, DEPLOYMENT_SHA: SHA })).toEqual(["部署的提交号与 DEPLOYMENT_SHA 不一致"]);
    expect(healthProblems(health, { ...remote, DEPLOYMENT_SHA: SHA })).toEqual([]);
  });
  it("CI 里没给 DEPLOYMENT_SHA：中止；部署自报 preview 而没给 DEPLOYMENT_SHA：同样中止", () => {
    expect(healthProblems(health, { CI: "true" })).toEqual(["目标是远程部署却没有 DEPLOYMENT_SHA，核对不了部署的提交号"]);
    expect(healthProblems(health, {})).toEqual(["目标是远程部署却没有 DEPLOYMENT_SHA，核对不了部署的提交号"]);
  });
  it("Playwright 自起的本机开发服务器（没有 BASE_URL，或 BASE_URL 是本机回环）：没有提交号可比，不要求 DEPLOYMENT_SHA", () => {
    const local = { ...health, environment: "local", revision: null };
    expect(healthProblems(local, {})).toEqual([]);
    expect(healthProblems(local, { BASE_URL: "http://127.0.0.1:3000" })).toEqual([]);
    expect(remoteTarget({ BASE_URL: "http://localhost:4000" })).toBe(false);
    expect(remoteTarget({ BASE_URL: "https://x.vercel.app" })).toBe(true);
    expect(remoteTarget({ BASE_URL: "not a url" })).toBe(true);
    expect(remoteTarget({ CI: "true" })).toBe(true);
  });
  it("没有 EXPECTED_DATABASE_HOST：不论是不是 CI 都中止，不再只核对角色", () => {
    const why = "没有 EXPECTED_DATABASE_HOST，核对不了测试项目（CI 取仓库变量，本机写进 .env.local）";
    expect(identityProblems({ databaseRole: "test_web", workerRole: "test_worker" }, { BASE_URL: "https://preview.example.invalid" })).toEqual([why]);
    expect(identityProblems(ok, {})).toEqual([why]);
    expect(identityProblems(ok, { CI: "true" })).toEqual([why]);
  });
});
