import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ADAPTERS } from "../../src/lib/adapters/mode";
import { healthProblems, identityProblems, remoteTarget } from "./preflight";

// 第二次审查 F19：后台连接也要核对；槽位要和预期的代际比。
// 地基返修（a5）：健康探针的样例改为报全部适配器（原来只报 exchange，正好掩盖了 R3 F14 / a5 F3 的缺口），并带上与之相符的 DEPLOYMENT_SHA。
const SHA = "a".repeat(40);
const allMock = Object.fromEntries(ADAPTERS.map((name) => [name, "mock"]));
// E1b 第二轮 G2-g1-07（收尾）：健康探针报 mockLogin（src/lib/health.ts），通过的样例照实带上 true；期望值不变。
const health = { environment: "preview", revision: SHA, adapters: allMock, auth: "mock", mockLogin: true };
const ok = { databaseRole: "test_web", databaseProject: "ep-test-1", workerRole: "test_worker", workerProject: "ep-test-1" };
const env = { EXPECTED_DATABASE_HOST: "ep-test-1.example.neon.tech", CI: "true" };
const shaEnv = { DEPLOYMENT_SHA: SHA };
const without = (name: string) => Object.fromEntries(Object.entries(allMock).filter(([k]) => k !== name));

describe("写入前预检", () => {
  it("两条连接都是测试角色、测试项目：通过", () => {
    expect(identityProblems(ok, env)).toEqual([]);
    // 地基返修收尾（a4 F13）改正：原来这里认 test_web 当后台角色，plan 第 6 节的角色表里没有这种组合（integration、manual-test、本机的后台只许 test_worker），改为期望中止。
    expect(identityProblems({ ...ok, workerRole: "test_web", workerProject: "ep-test-1" }, env)).toEqual(["后台连接的数据库角色是 test_web"]);
    // PR 预览只有 preview_web 一个登录，后台也用它：通过。
    expect(identityProblems({ ...ok, databaseRole: "preview_web", workerRole: "preview_web" }, env)).toEqual([]);
  });
  it("后台连接是生产角色或连着别的项目：中止（旧实现只看网页连接）", () => {
    expect(identityProblems({ ...ok, workerRole: "prod_worker" }, env)).toEqual(["后台连接的数据库角色是 prod_worker"]);
    expect(identityProblems({ ...ok, workerProject: "ep-prod-9" }, env)).toEqual(["后台连接的数据库不是仓库变量登记的测试项目"]);
    expect(identityProblems({ databaseRole: "test_web", databaseProject: "ep-test-1" }, env)).toEqual(["后台连接的数据库角色是 undefined", "后台连接的数据库不是仓库变量登记的测试项目"]);
  });
  it("槽位模式：槽位或代际和预期不一致、CI 没给预期值都中止；一致才通过", () => {
    // 第五轮审查 F4 改正：样例补上健康探针在槽位模式下必报的 sharedDatabaseVars: []（src/lib/health.ts 一直报这一项）；期望值不变。
    const slots = { ...health, previewSchemaMode: "slots", slot: "pr_slot_03", generation: "7", sharedDatabaseVars: [] };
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

describe("后台角色按 plan 第 6 节的角色表成对核对（地基返修收尾，a4 F13）", () => {
  it("preview_worker、test_web 当后台、生产角色：中止", () => {
    for (const workerRole of ["preview_worker", "test_web", "prod_worker", "prod_web"])
      expect(identityProblems({ ...ok, workerRole }, env), workerRole).toEqual([`后台连接的数据库角色是 ${workerRole}`]);
  });
  it("网页和后台不成对：网页 preview_web 配 test_worker、网页 test_web 配 preview_web，都中止", () => {
    expect(identityProblems({ ...ok, databaseRole: "preview_web", workerRole: "test_worker" }, env)).toEqual(["网页连接是 preview_web、后台连接是 test_worker：plan 第 6 节的角色表里没有这种组合"]);
    expect(identityProblems({ ...ok, databaseRole: "test_web", workerRole: "preview_web" }, env)).toEqual(["网页连接是 test_web、后台连接是 preview_web：plan 第 6 节的角色表里没有这种组合"]);
  });
  it("integration 部署：两条连接必须是 test_web、test_worker", () => {
    expect(identityProblems(ok, { ...env, INTEGRATION: "true" })).toEqual([]);
    expect(identityProblems({ ...ok, databaseRole: "preview_web", workerRole: "preview_web" }, { ...env, INTEGRATION: "true" })).toEqual(["integration 部署的两条连接必须是 test_web 和 test_worker"]);
  });
});

describe("健康探针报的项目编号也和仓库变量比（a1 F28、a4 F7）", () => {
  const withProjects = { ...health, databaseProject: "ep-test-1", workerProject: "ep-test-1" };
  it("两条都是登记的测试项目：通过；EXPECTED_DATABASE_HOST 写成池化主机也一样", () => {
    expect(healthProblems(withProjects, { ...shaEnv, EXPECTED_DATABASE_HOST: "ep-test-1.example.neon.tech" })).toEqual([]);
    expect(healthProblems(withProjects, { ...shaEnv, EXPECTED_DATABASE_HOST: "ep-test-1-pooler.example.neon.tech" })).toEqual([]);
  });
  it("任一条不是、或者没报：中止", () => {
    const e = { ...shaEnv, EXPECTED_DATABASE_HOST: "ep-test-1.example.neon.tech" };
    expect(healthProblems({ ...withProjects, databaseProject: "ep-prod-9" }, e)).toEqual(["健康探针报的网页连接项目不是仓库变量登记的测试项目"]);
    expect(healthProblems({ ...withProjects, workerProject: null }, e)).toEqual(["健康探针报的后台连接项目不是仓库变量登记的测试项目"]);
    expect(healthProblems(health, e)).toEqual(["健康探针报的网页连接项目不是仓库变量登记的测试项目", "健康探针报的后台连接项目不是仓库变量登记的测试项目"]);
  });
});

describe("槽位模式的 PR 预览不带共享库凭据（附录 B.4，第五轮审查 F4）", () => {
  const slots = { ...health, previewSchemaMode: "slots", slot: "pr_slot_01", generation: "1", sharedDatabaseVars: [] };
  const ciEnv = { ...shaEnv, CI: "1", EXPECTED_PREVIEW_SLOT: "1", EXPECTED_PREVIEW_GENERATION: "1" };
  it("sharedDatabaseVars 为 []：通过", () => {
    expect(healthProblems(slots, ciEnv)).toEqual([]);
  });
  it("报了 DATABASE_URL 或 WORKER_DATABASE_URL：中止，并写出名称", () => {
    expect(healthProblems({ ...slots, sharedDatabaseVars: ["DATABASE_URL"] }, ciEnv)).toEqual([
      "槽位模式的 PR 预览带着共享库凭据：DATABASE_URL（附录 B.4 要求 sharedDatabaseVars 为 []）",
    ]);
    expect(healthProblems({ ...slots, sharedDatabaseVars: ["DATABASE_URL", "WORKER_DATABASE_URL"] }, ciEnv)).toHaveLength(1);
    expect(healthProblems({ ...slots, sharedDatabaseVars: ["WORKER_DATABASE_URL"] }, { ...shaEnv })).toHaveLength(1);
  });
  it("没报 sharedDatabaseVars 或不是数组：确认不了，中止", () => {
    const { sharedDatabaseVars: _omit, ...noVars } = slots;
    void _omit;
    expect(healthProblems(noVars, ciEnv)).toEqual(["槽位模式下健康探针没报 sharedDatabaseVars，确认不了 PR 预览没带共享库凭据"]);
    expect(healthProblems({ ...slots, sharedDatabaseVars: "DATABASE_URL" }, ciEnv)).toHaveLength(1);
  });
  it("integration 部署用共享测试库：带 DATABASE_URL 照旧放行", () => {
    expect(healthProblems({ ...slots, sharedDatabaseVars: ["DATABASE_URL", "WORKER_DATABASE_URL"] }, { ...shaEnv, CI: "1", INTEGRATION: "true" })).toEqual([]);
    expect(healthProblems({ ...health, previewSchemaMode: "shared", sharedDatabaseVars: ["DATABASE_URL"] }, shaEnv)).toEqual([]);
  });
});

// 第 8 轮审查 F2：交接报告第 3.1 节原来写 WORKER_DATABASE_URL"可不设，预览会回落到 DATABASE_URL"。
// 共享测试库的预览按这样配，后台连接就是 test_web，下面的预检按角色不符整轮中止；交接说明必须和预检、src/lib/db/admin.ts 一致。
describe("交接说明与预检一致：连共享测试库的预览必须设 WORKER_DATABASE_URL（第 8 轮审查 F2）", () => {
  it("F2 后台连接回落成 test_web 时预检中止（共享测试库的预览不能省略后台连接）", () => {
    expect(identityProblems({ ...ok, workerRole: "test_web" }, env)).toEqual(["后台连接的数据库角色是 test_web"]);
    expect(identityProblems({ ...ok, workerRole: "test_web" }, { ...env, CI: undefined })).toEqual(["后台连接的数据库角色是 test_web"]);
  });
  it("F2 交接报告把 WORKER_DATABASE_URL 写成必须设，不许省略", () => {
    const lines = readFileSync("docs/stage0-report.md", "utf8").split("\n").filter((l) => l.includes("`WORKER_DATABASE_URL`"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => /可不设|预览会回落/.test(l))).toEqual([]);
    expect(lines.some((l) => l.includes("必须设"))).toBe(true);
  });
});

describe("健康探针报服务端 Mock 登录是否就绪（E1b 第二轮 G2-g1-07，收尾）", () => {
  const reason = "服务端 Mock 登录不可用（MOCK_SESSION_SECRET 缺或不到 32 字符，或 AUTH_ADAPTER 不是 mock）";
  it("G2-g1-07 mockLogin 为 false：在登记运行之前中止，原因写明", () => {
    expect(healthProblems({ ...health, mockLogin: false }, shaEnv)).toEqual([reason]);
  });
  it("G2-g1-07 没报 mockLogin，或报的不是布尔 true（字符串也不算）：同样中止", () => {
    const { mockLogin: _omit, ...older } = health;
    void _omit;
    expect(healthProblems(older, shaEnv)).toEqual([reason]);
    expect(healthProblems({ ...health, mockLogin: "true" }, shaEnv)).toEqual([reason]);
  });
  it("G2-g1-07 S-85 的拒绝一格不再写\"要等 preflight.ts 追加\"", () => {
    const row = readFileSync("docs/wiring.md", "utf8").split("\n").find((l) => l.startsWith("| S-85 |")) ?? "";
    expect(row).toContain("`mockLogin` 不是 `true`");
    expect(row).not.toContain("要等 `e2e/support/preflight.ts` 追加");
  });
});
