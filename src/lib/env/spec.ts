// 全部环境变量的唯一清单：.env.example 与它逐项对得上（spec.test.ts），启动时按它校验（validate.ts）。
// where：local = 本机 .env.local；preview = Vercel Preview；production = Vercel Production；runner = 生产 runner；github = GitHub Actions；e2e = Playwright 进程。
export type Where = "local" | "preview" | "production" | "runner" | "github" | "e2e";

export type EnvVar = {
  name: string;
  who: string;
  where: Where[];
  serverOnly: boolean;
  /** 缺了怎样 */
  missing: string;
  /** 只有生产 runner 才能有的变量：别的环境出现就拒绝启动。 */
  runnerOnly?: boolean;
  /**
   * runnerOnly 的例外：这些网页部署也可以有（不写进 .env.example 的注释；地基修订 8 返修 F1，发起人 2027-01-01 决定）。
   * production = Vercel Production；manual-test = VERCEL_GIT_COMMIT_REF 为 manual-test 的 Vercel Preview。其余预览与 CI 照旧拒绝启动。
   */
  alsoOnWeb?: ReadonlyArray<"production" | "manual-test">;
  /** 不得出现在本机与预览（真实资金、主网相关）。 */
  neverInTests?: boolean;
};

export const ENV_VARS: readonly EnvVar[] = [
  { name: "DATABASE_URL", who: "网页的数据库连接（test_web 或 prod_web，池化）", where: ["local", "preview", "production"], serverOnly: true, missing: "读写数据库的页面与接口报错；/api/health?deep=1 返回 db_unreachable" },
  { name: "WORKER_DATABASE_URL", who: "后台任务的数据库连接（test_worker 或 prod_worker，池化）", where: ["local", "preview", "runner"], serverOnly: true, missing: "本机回落到网页连接；槽位模式的 PR 预览用槽位连接；连共享测试库的预览（stage-0 启用槽位之前、integration、manual-test）报错；runner 拒绝启动" },
  { name: "WORKER_LOCK_DATABASE_URL", who: "runner 取会话级咨询锁的直连（不能是 -pooler 主机）", where: ["runner"], serverOnly: true, missing: "runner 拒绝启动", runnerOnly: true },
  { name: "PREVIEW_SLOT_DATABASE_URL", who: "开启预览槽位后 PR 预览的连接（preview_web，池化）", where: ["preview"], serverOnly: true, missing: "开启槽位时 PR 预览报错，不回落到共享测试库" },
  { name: "PREVIEW_SCHEMA_MODE", who: "预览槽位开关：slots 或不设（integration 照旧走共享库）", where: ["preview", "github"], serverOnly: true, missing: "按 shared 处理" },
  { name: "LOCAL_DATABASE_ROLE", who: "只给本机 PGlite 复验库：设 on 时网页事务切到 test_web、后台事务切到 test_worker", where: ["local"], serverOnly: true, missing: "不切角色；只在回环地址的库上生效" },
  { name: "TEST_POSTGRES_URL", who: "只给 CI 的权限测试：本机 PostgreSQL 服务容器的超级用户连接（只许 localhost）；设了就用它代替 PGlite 跑单元测试", where: ["github"], serverOnly: true, missing: "单元测试用 PGlite" },
  { name: "DEBUG_TOKEN", who: "调试接口 x-debug-token 与预览登录页的调试口令；仓库 secret 与 Vercel Preview 同名", where: ["local", "preview", "github", "e2e"], serverOnly: true, missing: "/debug 与 /api/debug/* 一律 404" },
  { name: "MOCK_SESSION_SECRET", who: "Mock 登录签名 Cookie 的密钥（至少 32 字符）", where: ["local", "preview"], serverOnly: true, missing: "Mock 登录不可用" },
  { name: "AUTH_ADAPTER", who: "登录适配器：mock 或 privy；预览默认 mock，manual-test 与生产设 privy", where: ["local", "preview", "production"], serverOnly: true, missing: "非生产按 mock；生产按 privy（生产里 Mock 登录永远 404）" },
  { name: "ADAPTER_MODE", who: "外部服务适配器：mock、sandbox 或 real；CI 与预览只用 mock", where: ["local", "preview", "runner"], serverOnly: true, missing: "按 mock" },
  { name: "HEALTH_DEEP_ENABLED", who: "只在 Vercel Preview 设 1，打开 /api/health?deep=1", where: ["preview"], serverOnly: true, missing: "深度检查返回 404" },
  { name: "NEXT_PUBLIC_PRIVY_APP_ID", who: "Privy 应用编号（浏览器可见，不是密钥；runner 批准跟投查用户、核验赎回签名也用它）", where: ["local", "preview", "production", "runner"], serverOnly: false, missing: "Privy 登录按钮不可用；runner 批准跟投查不到用户" },
  { name: "PRIVY_VERIFICATION_KEY", who: "核验 Privy 访问令牌的公钥（ES256，SPKI PEM）", where: ["local", "preview", "production", "runner"], serverOnly: true, missing: "Privy 登录一律拒绝" },
  { name: "OWNER_PRIVY_USER_ID", who: "发起人的 Privy 账号编号（did:privy:…）", where: ["local", "preview", "production", "runner"], serverOnly: true, missing: "没有人能以发起人身份进入（Privy 模式）" },
  { name: "PRIVY_APP_SECRET", who: "查用户与签名钱包（批准跟投时）", where: ["runner"], serverOnly: true, missing: "批准跟投的指令记失败并通知", runnerOnly: true, alsoOnWeb: ["production", "manual-test"] },
  { name: "FOLLOW_TEST_PRIVY_USER_ID", who: "跟投开关为 test 时唯一放行的测试账号（V-11）", where: ["runner"], serverOnly: true, missing: "开关不能设为 test", runnerOnly: true },
  { name: "CHAIN_RPC_URLS", who: "每条链一个 Alchemy 地址的 JSON 对象（链编号 → 地址）", where: ["runner"], serverOnly: true, missing: "公链核对返回不可用", runnerOnly: true },
  { name: "REAL_CHAIN_TOKEN", who: "最小真实链路端点 x-real-chain-token", where: ["local", "preview"], serverOnly: true, missing: "/api/debug/real-chain 返回 401" },
  { name: "REAL_CHAIN_ENABLED", who: "只给 manual-test 设 1", where: ["preview"], serverOnly: true, missing: "/api/debug/real-chain 返回 404" },
  { name: "PREVIEW_SCOPE_MARKER", who: "联调分支的无害标记，/debug 显示它的值", where: ["preview"], serverOnly: true, missing: "/debug 显示\"无\"" },
  { name: "SEC_CONTACT_EMAIL", who: "SEC 要求的身份声明邮箱（User-Agent）", where: ["preview", "runner"], serverOnly: true, missing: "真实 EDGAR 请求不发出" },
  { name: "TIINGO_TOKEN", who: "日线主源", where: ["preview", "runner"], serverOnly: true, missing: "真实 Tiingo 请求不发出，标无法判断" },
  { name: "ALPACA_KEY", who: "日线辅源与参考价", where: ["preview", "runner"], serverOnly: true, missing: "真实 Alpaca 请求不发出" },
  { name: "ALPACA_SECRET", who: "日线辅源与参考价", where: ["preview", "runner"], serverOnly: true, missing: "真实 Alpaca 请求不发出" },
  { name: "ANTHROPIC_API_KEY", who: "读条款的 Claude 一方", where: ["preview", "runner"], serverOnly: true, missing: "Claude 一方算没读成" },
  { name: "CODEX_LAUNCHER", who: "以 Codex 用户启动 codex exec 的固定命令（install.sh 装的包装脚本绝对路径）", where: ["runner"], serverOnly: true, missing: "Codex 一方算没读成", runnerOnly: true },
  { name: "MAIL_USER", who: "专用 Gmail 地址（发信与收信）", where: ["runner"], serverOnly: true, missing: "发信、收信都记明确失败", runnerOnly: true },
  { name: "MAIL_APP_PASSWORD", who: "Gmail 应用专用密码", where: ["runner"], serverOnly: true, missing: "发信、收信都记明确失败", runnerOnly: true },
  { name: "NOTIFY_TO", who: "发起人的收件邮箱", where: ["runner"], serverOnly: true, missing: "发信记明确失败", runnerOnly: true },
  { name: "HEARTBEAT_URL", who: "Healthchecks 心跳地址", where: ["runner"], serverOnly: true, missing: "不发心跳，由 Healthchecks 超时告警", runnerOnly: true },
  { name: "BINANCE_READ_KEY", who: "币安子账户只读密钥", where: ["runner"], serverOnly: true, missing: "交易所读取返回不可用，不下单", runnerOnly: true },
  { name: "BINANCE_READ_SECRET", who: "币安子账户只读密钥", where: ["runner"], serverOnly: true, missing: "交易所读取返回不可用，不下单", runnerOnly: true },
  { name: "BINANCE_TRADE_KEY", who: "币安子账户交易密钥（进 trial 前才建）", where: ["runner"], serverOnly: true, missing: "真实下单抛错", runnerOnly: true, neverInTests: true },
  { name: "BINANCE_TRADE_SECRET", who: "币安子账户交易密钥（进 trial 前才建）", where: ["runner"], serverOnly: true, missing: "真实下单抛错", runnerOnly: true, neverInTests: true },
  { name: "TOTP_SECRET", who: "核验动态码（live 范围）；e2e 范围用场景里的合成密钥", where: ["local", "preview", "runner"], serverOnly: true, missing: "live 指令核验一律失败" },
  { name: "BACKUP_PUBLIC_KEY", who: "加密每日备份的公钥（私钥由发起人保管）", where: ["runner"], serverOnly: true, missing: "backup.sh 拒绝运行", runnerOnly: true },
  { name: "ALLOW_MAINNET", who: "真实下单闸：只有 runner 设 true", where: ["runner"], serverOnly: true, missing: "真实下单抛错", runnerOnly: true, neverInTests: true },
  { name: "TRADING_MODE", who: "runner 配置里的模式，set-mode.sh 同时写库和这里；两者不一致不下单", where: ["runner"], serverOnly: true, missing: "按 watch", runnerOnly: true, neverInTests: true },
  { name: "POSITION_SOURCE", who: "股数来源：api 或 fills（V-2 定）", where: ["runner"], serverOnly: true, missing: "按 fills", runnerOnly: true },
  { name: "RUNNER_ENV", who: "生产 runner 的 systemd 单元设 production", where: ["runner"], serverOnly: true, missing: "按本机处理（调试入口可能打开）", runnerOnly: true },
  { name: "RUNNER_REVISION", who: "deploy.sh 写入的部署提交号", where: ["runner"], serverOnly: true, missing: "健康信息里提交号为空", runnerOnly: true },
  { name: "RATE_LIMIT_STATE_FILE", who: "限速冷却截止时间的状态文件（跨轮保留 429 的等待；systemd 单元写明 /var/lib/btdr-runner/rate-limits.json）", where: ["runner"], serverOnly: true, missing: "生产 runner（ADAPTER_MODE=real 且 RUNNER_ENV=production）用 /var/lib/btdr-runner/rate-limits.json；其余环境只放内存", runnerOnly: true },
  { name: "FOLLOW_ROLLBACK_FLOOR", who: "跟投回退下限的提交号（有人存过钱后 rollback.sh 不回退到它之前）", where: ["runner"], serverOnly: true, missing: "rollback.sh 不检查下限", runnerOnly: true },
  { name: "EXPECTED_DATABASE_HOST", who: "e2e 开跑前核对数据库是测试项目（仓库变量，测试库直连主机）", where: ["github", "e2e"], serverOnly: true, missing: "e2e 预检整轮中止" },
  { name: "VERCEL_AUTOMATION_BYPASS_SECRET", who: "e2e 访问受保护测试预览的放行头（附录 B.7）", where: ["github", "e2e"], serverOnly: true, missing: "受保护的预览返回 401" },
  { name: "BASE_URL", who: "Playwright 目标；不设就自动起本机开发服务器", where: ["e2e"], serverOnly: true, missing: "起本机开发服务器" },
  { name: "PORT", who: "本机开发服务器端口", where: ["local", "e2e"], serverOnly: true, missing: "按 3000" },
  { name: "E2E_RUN_ID", who: "写测试数据的唯一前缀", where: ["e2e"], serverOnly: true, missing: "Playwright 自己生成" },
];

export const ENV_NAMES = ENV_VARS.map((v) => v.name);

const WHERE_ZH: Record<Where, string> = { local: "本机", preview: "Vercel Preview", production: "Vercel Production", runner: "生产 runner", github: "GitHub Actions", e2e: "Playwright" };

/** .env.example 的全文由这里渲染；spec.test.ts 核对仓库里的文件与它一字不差。 */
export function renderEnvExample(): string {
  const lines = [
    "# 本项目全部环境变量（不填值）。真实值只放 .env.local、Vercel、GitHub 或 runner 的配置，不进仓库。",
    "# 每行注释：谁用；在哪些环境；是否只给服务端；缺了怎样。标 [runner-only] 的只许出现在生产 runner，",
    "# 标 [never-in-tests] 的出现在本机、预览或 CI 时启动校验直接拒绝。scripts/check-stage0.mjs 读这些标记。",
    "",
  ];
  for (const v of ENV_VARS) {
    const tags = [v.runnerOnly ? "[runner-only]" : "", v.neverInTests ? "[never-in-tests]" : ""].filter(Boolean).join(" ");
    lines.push(`# ${v.name}：${v.who}；环境：${v.where.map((w) => WHERE_ZH[w]).join("、")}；只给服务端：${v.serverOnly ? "是" : "否"}；缺了：${v.missing}${tags ? " " + tags : ""}`);
    lines.push(`${v.name}=`);
  }
  return lines.join("\n") + "\n";
}
