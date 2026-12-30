// 写入前预检的判断（e2e/support/global-setup.ts 调用）。纯函数，方便单测。
// 网页连接和场景真正写入用的后台连接都要核对：角色是测试角色、项目是登记的测试项目（第二次审查 F19）。
// 开了预览槽位（非 integration）时，槽位和代际要和 CI 从 preview-schema 状态里取出的预期值（EXPECTED_PREVIEW_SLOT、EXPECTED_PREVIEW_GENERATION）一致；
// CI 里开了槽位却没给预期值，同样中止。
// 地基返修（a5）：plan 3.1 要"每个适配器都是 Mock"，所以按完整名单核对，缺一个也中止（R3 F14）；
// 目标是远程部署（CI，或 BASE_URL 指向本机以外）时提交号必须给、必须相符；测试项目的预期主机任何时候都必须给（.env.example：缺了整轮中止）。
// 第五轮审查 F4：槽位模式（非 integration）下 sharedDatabaseVars 必须报、必须是 []，否则中止。
import { ADAPTERS } from "../../src/lib/adapters/mode";

export type Health = Record<string, unknown>;
export type Identity = { databaseRole?: string; databaseProject?: string | null; workerRole?: string; workerProject?: string | null };
export type PreflightEnv = Record<string, string | undefined>;

const WEB_ROLES = ["test_web", "preview_web"];
// 后台角色按 plan 第 6 节的角色表成对核对（地基返修收尾，a4 F13）：PR 预览只有 preview_web 一个登录，后台也用它；
// integration、manual-test、本机的后台只许 test_worker（网页 test_web 不能顶替后台，src/lib/db/admin.ts 也不再让这两个部署回落）。
// 其余组合（test_web 当后台、preview_worker、生产角色、网页和后台不成对）一律中止。
const WORKER_ROLES = ["test_worker", "preview_web"];
const ROLE_PAIRS: Record<string, string> = { preview_web: "preview_web", test_web: "test_worker" };
/** plan 3.1 列的全部适配器：/api/health 的 adapters 要逐个报 mock。 */
export const REQUIRED_ADAPTERS: readonly string[] = ADAPTERS;

const slotNumber = (v: unknown): number | null => {
  const m = /^(?:pr_slot_)?0*(\d+)$/.exec(String(v ?? ""));
  return m ? Number(m[1]) : null;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** 这一轮打的是不是远程部署：CI 里一律算；本机只有 BASE_URL 指向本机以外的主机才算（没设 BASE_URL 时 Playwright 自己起本机开发服务器）。 */
export function remoteTarget(env: PreflightEnv): boolean {
  if (env.CI) return true;
  if (!env.BASE_URL) return false;
  try {
    return !LOOPBACK.has(new URL(env.BASE_URL).hostname);
  } catch {
    return true;
  }
}

/** 仓库变量 EXPECTED_DATABASE_HOST 的项目编号：主机名第一段，去掉 -pooler（与 src/lib/db/core.ts#connectionProject 同一取法）。 */
const expectedProject = (env: PreflightEnv): string | undefined => env.EXPECTED_DATABASE_HOST?.split(".")[0]?.replace(/-pooler$/, "") || undefined;

export function healthProblems(health: Health, env: PreflightEnv): string[] {
  const out: string[] = [];
  // /api/health 报两条连接的项目编号（a1 F28、a4 F7）：给了 EXPECTED_DATABASE_HOST 就先在这里比一次，不只靠带调试令牌的身份接口。
  const expected = expectedProject(env);
  if (expected) {
    if (health.databaseProject !== expected) out.push("健康探针报的网页连接项目不是仓库变量登记的测试项目");
    if (health.workerProject !== expected) out.push("健康探针报的后台连接项目不是仓库变量登记的测试项目");
  }
  if (!["preview", "local"].includes(String(health.environment))) out.push(`环境是 ${String(health.environment)}`);
  if (env.DEPLOYMENT_SHA) {
    if (health.revision !== env.DEPLOYMENT_SHA) out.push("部署的提交号与 DEPLOYMENT_SHA 不一致");
  } else if (remoteTarget(env) || health.environment === "preview") out.push("目标是远程部署却没有 DEPLOYMENT_SHA，核对不了部署的提交号");
  const adapters = (health.adapters && typeof health.adapters === "object" ? health.adapters : {}) as Record<string, unknown>;
  const real = Object.entries(adapters).filter(([, mode]) => mode !== "mock").map(([name]) => name);
  const missing = REQUIRED_ADAPTERS.filter((name) => !(name in adapters));
  if (real.length) out.push(`有适配器不是 Mock：${real.join("、")}`);
  if (missing.length) out.push(`健康探针没报这些适配器，确认不了是 Mock：${missing.join("、")}`);
  if (health.auth !== "mock") out.push("登录适配器不是 mock");
  // E1b 第二轮 G2-g1-07（收尾）：服务端签不出 Mock 会话时，预检就中止，不等登记运行之后 S-02 才回 404（S-85 的 mockLogin，只报布尔值）。
  if (health.mockLogin !== true) out.push("服务端 Mock 登录不可用（MOCK_SESSION_SECRET 缺或不到 32 字符，或 AUTH_ADAPTER 不是 mock）");
  // 要不要核对槽位，以可信工作流给的预期为准：CI 给了预期槽位或代际，部署却自报不是槽位模式，同样中止（第三次审查 F8）。
  const expectsSlot = Boolean(env.EXPECTED_PREVIEW_SLOT || env.EXPECTED_PREVIEW_GENERATION) && env.INTEGRATION !== "true";
  if (expectsSlot && health.previewSchemaMode !== "slots") out.push(`CI 预期这次部署用预览槽位，部署却报告 ${String(health.previewSchemaMode ?? "没有")}`);
  else if (health.previewSchemaMode === "slots" && env.INTEGRATION !== "true") {
    // 第五轮审查 F4：附录 B.4 规定槽位模式的 PR 预览不带共享库凭据，健康探针的 sharedDatabaseVars 必须是 []；
    // 报了任何一个名称（DATABASE_URL、WORKER_DATABASE_URL），或者没报这一项（确认不了），写入型验收都中止。
    const shared = health.sharedDatabaseVars;
    if (!Array.isArray(shared)) out.push("槽位模式下健康探针没报 sharedDatabaseVars，确认不了 PR 预览没带共享库凭据");
    else if (shared.length) out.push(`槽位模式的 PR 预览带着共享库凭据：${shared.map(String).join("、")}（附录 B.4 要求 sharedDatabaseVars 为 []）`);
    if (!health.slot || !health.generation) out.push("槽位模式下没有槽位或代际");
    else if (env.EXPECTED_PREVIEW_SLOT || env.EXPECTED_PREVIEW_GENERATION) {
      if (slotNumber(health.slot) !== slotNumber(env.EXPECTED_PREVIEW_SLOT)) out.push("预览槽位与 preview-schema 状态登记的不一致");
      if (String(health.generation) !== String(env.EXPECTED_PREVIEW_GENERATION ?? "")) out.push("预览槽位的代际与 preview-schema 状态登记的不一致（槽位可能已经换给别的提交）");
    } else if (env.CI) out.push("CI 里开了槽位却没有 EXPECTED_PREVIEW_SLOT、EXPECTED_PREVIEW_GENERATION，核对不了槽位和代际");
  }
  return out;
}

export function identityProblems(identity: Identity, env: PreflightEnv): string[] {
  const out: string[] = [];
  if (!WEB_ROLES.includes(String(identity.databaseRole))) out.push(`网页连接的数据库角色是 ${String(identity.databaseRole)}`);
  if (!WORKER_ROLES.includes(String(identity.workerRole))) out.push(`后台连接的数据库角色是 ${String(identity.workerRole)}`);
  else if (WEB_ROLES.includes(String(identity.databaseRole)) && ROLE_PAIRS[String(identity.databaseRole)] !== identity.workerRole)
    out.push(`网页连接是 ${String(identity.databaseRole)}、后台连接是 ${String(identity.workerRole)}：plan 第 6 节的角色表里没有这种组合`);
  if (env.INTEGRATION === "true" && (identity.databaseRole !== "test_web" || identity.workerRole !== "test_worker"))
    out.push("integration 部署的两条连接必须是 test_web 和 test_worker");
  const expected = expectedProject(env);
  if (expected) {
    if (identity.databaseProject !== expected) out.push("网页连接的数据库不是仓库变量登记的测试项目");
    if (identity.workerProject !== expected) out.push("后台连接的数据库不是仓库变量登记的测试项目");
  } else out.push("没有 EXPECTED_DATABASE_HOST，核对不了测试项目（CI 取仓库变量，本机写进 .env.local）");
  return out;
}
