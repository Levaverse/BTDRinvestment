# 板块 0（地基）交付报告

> 分支 `stage-0`，基于 `main`；工作流 `foundation-delivery`（手册 3.5.2），审查按 3.2b。档位 `docs/tier.md`：`tier: high`（高保障档）。
> 本文件给 E2 交接用：做了什么、和计划或附录 B 的偏差、你要在 GitHub / Vercel 上点哪里、E3 演练里哪些已自测、哪些待人工、还没验证的业务板块用例。
> 仓库以后公开：这里只写变量名和步骤，不写任何密钥、账号、邮箱、服务器地址和所在地区。

## 1. 做了什么

按计划 3.1 的五段依次做，每段先自检（`corepack pnpm verify`，第 ① 段另跑 `pnpm secrets`）再往下；12 个提交，约 370 个文件。

### ① 骨架、检查命令、依赖

- `package.json`：`packageManager` 固定 `pnpm@10.34.9`，`engines.node` 为 `>=24.13.0 <25`；脚本按附录 B.3（`typecheck`、`lint`、`test`、`acceptance`、`verify`、`e2e`、`secrets`）；依赖按计划 3.1 列出的包一次装全（不装 `openai`），各自固定到确切版本，`pnpm-lock.yaml` 已提交；`.gitattributes` 统一 LF。命令一律 `corepack pnpm …`。
- `tsconfig.json`（strict、`noUncheckedIndexedAccess`，`exclude` 含 `local`）、`eslint.config.mjs`（全局忽略含 `local/**`；`noInlineConfig`；禁 `any`、`@ts-ignore`；shadcn 规则；锁定 spec 用 Playwright 规则）、`vitest.config.ts`、`playwright.config.ts`（桌面 1440×900、手机 390×844；JSON 报告写 `test-results/results.json`）、`next.config.ts`（安全头与接口的 CSP；页面 CSP 在 `src/proxy.ts`）、`postcss.config.mjs`、`vercel.json`、`.secretlintrc.json`、`.secretlintignore`、`components.json`、`.gitignore` 补两行。
- `AGENTS.md`（Next 管理的规则区块 + 41 行运行规范）、`CLAUDE.md`（`@AGENTS.md`）、保底版 `DESIGN.md`、`src/app/globals.css` 语义变量、`src/components/ui/` 基础组件、`src/lib/ui/labels.ts` 的 `text()`。
- 环境变量登记 `src/lib/env/spec.ts`（`.env.example` 由它生成，单测核对两者一致）、`src/lib/env/validate.ts`、`src/instrumentation.ts`；`src/lib/runtime.ts`（只看 `VERCEL_ENV` / `RUNNER_ENV`）。
- `scripts/check-stage0.mjs`、`scripts/sync-env.mjs`、`scripts/d1-probe.mjs`（`schema`、`health`）。

### ② 数据库、权限、契约

- `db/migrations/20261228170000_foundation_schema.sql`：38 张表（计划第 3 节列出的表，含 CR-002 的跟投表）、索引、`showcase_view`（`security_invoker`）、全部开行级权限；策略同时看 `scope`（`live` 或 `e2e-%`）与 `current_user`，跟投表另按 `app.viewer` / `app.follower_id` 绑定身份；没有 `using (true)`。
- `db/seed.sql`（live 的 `system_state` 一行，`insert … on conflict do nothing`）、`src/lib/database.types.ts`（用模板的 `schema-types.mjs` 从复验库生成，与 `migrate-schema.mjs … committed` 的核对逐字节一致）。
- `src/lib/db/`：`core.ts`（事务、超时、只读重试）、`server.ts`（网页连接）、`admin.ts`（首行 `import "server-only"`，后台连接）、`slots.ts`（预览槽位）。
- `src/lib/auth/`：签名 Cookie、Mock 身份（发起人、跟投人 A/B、其他人）、Privy 令牌核验、`session.ts`（唯一绑定 `app.viewer` 的地方，`requireOwner/Follower/Visitor`、400 人上限）。
- 契约与读取函数 `src/lib/contracts/*.ts`（披露、读数、事实、决策、订单、持仓、卖出建议、指令、扫描回执、跟投锁定、赎回、付款单、展示、系统状态）；`src/lib/state/`（暂停只升不降、恢复要核验过的指令）、`src/lib/notify/outbox.ts`（事件键唯一）、`src/lib/ledger/holder-ledger.ts`（预留、结算、释放、转应付、付出，幂等）、`src/lib/money/`、`src/lib/calendar/`（NYSE 2026–2030）、`src/lib/policy/`（`rules.v1.json`、收款配置）、`src/lib/follow/`（EIP-712 赎回签名核验、Mock 签名钱包）。
- 单测用 PGlite（WASM 里的真 PostgreSQL）跑同一份迁移，含 12 条行级权限用例。

### ③ 适配器与 Mock

`src/lib/adapters/`：交易所、EDGAR、IR 收信、行情（Tiingo、Alpaca）、两家模型（Claude 接口、Codex 子进程）、发信、心跳、Privy、公链（Alchemy 的 `alchemy_getAssetTransfers` + 逐笔回执核对）、时钟。真实与 Mock 共用同一套解析；外呼统一经 `http.ts` 的出口守卫与限速；真实下单只有 `placeOrder` 一个出口，没有 `ALLOW_MAINNET=true` 且模式为 `trial`/`live` 时抛错。`variants.test.ts` 逐条覆盖 `docs/provider-variants.md` 的 93 行。

### ④ 调试入口、场景、锁定用例

- `src/app/api/debug/run/route.ts`（`POST` 登记/运行场景/Mock 会话，`GET` 读回，`DELETE` 清理；令牌不对或生产一律 404；只认登记过的 `e2e-` 范围）、`src/app/debug/`、`src/app/api/debug/real-chain/route.ts`、`scripts/real-chain-adapter.mjs`、`src/app/api/health/route.ts`。
- 场景机制 `src/lib/debug/`：`extends`、`variants`、按步骤的种子与 Mock、`crashAt` 中断点、`@ref` 稳定编号、`~clock±` 相对时间、`"now"` 实时钟。
- 地基样板任务 `src/features/foundation/`（18 条地基用例要的样板）；八个业务板块的 `src/features/<板块>/jobs.ts` 是空占位（`jobs: []`）。
- 锁定验收：`e2e/acceptance/<板块>.spec.ts` 九份共 134 条（地基 18，业务 116），`e2e/fixtures/scenarios/` 下 158 个场景（含变体共 281 种组合，已逐一灌进 PGlite 核对列名和约束），九个交付开关（只有 `foundation` 为 `true`）。
- `e2e/support/`：`required-tests.json`（134 条，`verified` 全部 `unverified`）、`labels.md` 与 `labels.ts`（`node .ai/bin/gen-labels.mjs` 生成）、`check-delivered.ts`（已交付板块的每条锁定用例两个视口都要有通过记录）、`global-setup.ts`（开跑前核对环境、提交号、数据库角色与主机、适配器全是 Mock）。
- `docs/wiring.md`：环境与数据库角色、跨板块接线 34 行、服务端契约 80 行（每行有服务端实现和一条 `foundation:` 证明用例）、夹具凭据（只有 `DEBUG_TOKEN`）、任务名、事实键、读条款的输出格式、场景约定。

### ⑤ runner 脚本与手册

- `scripts/runner/`：`install.sh`、`deploy.sh`（只收 `main` 上的 40 位提交号，先跑隔离检查，以 `watch` 启动）、`rollback.sh`（跟投回退下限）、`set-mode.sh`、`set-follow.sh`、`set-pause.sh`、`check-isolation.sh`、`backup.sh`、`restore.sh`（默认只恢复到隔离库）、`binance-readonly-check.mjs`（V-2）、`run-as-runner.sh`、`codex-exec.sh` / `codex-inner.sh`（以 Codex 用户运行固定命令）、`lib.sh`、`systemd/` 四个单元。
- `src/runner/`：`main.ts`（一轮：取会话级咨询锁、按 `due()` 跑任务）、`admin.ts`（模式、跟投开关、暂停、状态）、`gates.ts`（1.3 的门槛，纯函数，`gates.test.ts` 逐条反例）、`binance-readonly.ts`。
- `docs/ops/runner-runbook.md`：安装、日常、升级、回退、备份恢复、换密钥、发布记录表。
- `stage0/github/workflows/e2e.yml`：模板 `e2e.yml` 的副本，地基在上面改了四处（第 11 轮审查 F1 按当前文件重写了这一条：之前的版本改了 `deploy` 作业，装进 `.github/` 后模板的可信形状用例会红，现在 `deploy` 作业与模板逐字相同）：① `deploy` 与 `browser` 之间新加一个只读作业 `slot`（权限 `contents: read`、`statuses: read`、`actions: read`，没有密钥；三步都带 `vars.PREVIEW_SCHEMA_MODE == 'slots' && needs.deploy.outputs.integration != 'true'`，开关没设时都不运行），用内联脚本 `SLOT_CHECK` 一轮只取一次状态列表，用 `preview-evidence.mjs` 的 `slotExitCode` 核验后从同一条 `preview-schema` 状态取出槽位与代际写进作业输出 `slot`、`generation`（提交上没有 `preview-schema` 状态就是没等槽位，输出留空）；② `browser` 的 `needs` 由 `deploy` 改为 `[deploy, slot]`，权限不变；③ 跑 Playwright 那一步的 `env` 加 `DEBUG_TOKEN`、`EXPECTED_DATABASE_HOST`、`EXPECTED_PREVIEW_SLOT`（`needs.slot.outputs.slot`）、`EXPECTED_PREVIEW_GENERATION`（`needs.slot.outputs.generation`）四行；④ 上传报告之前新加一步脱敏（删跟踪和 zip，口令换成 `[redacted]`，内嵌报告带口令就不传 `index.html`，出错整份不传），这一步带 `id: redact`，出错时删掉两个报告目录后以退出码 1 失败（删不掉也失败）；模板原有的上传那一步条件由 `always()` 改为 `always() && steps.redact.outcome == 'success'`，绑定记录那一步与模板相同仍是 `always()`（见 3.1 第 1 条）。`.github/` 下没有别的新增或改动。

## 2. 偏差与决定

都是可撤回的小决定；配置语法与附录冲突的按工具官方文档做。

| # | 偏差或决定 | 原因 | 怎么撤回 |
|---|---|---|---|
| 1 | 五段依次做、每段先自检，审查在全部做完后一次进行；计划 3.1 写的是"每段单独交审查" | 本次任务的明确要求（工作流 `foundation-delivery` 只在最后一步审查） | 以后的地基修订按计划逐段送审 |
| 2 | ESLint 用 9.39.5，不用 10 | `eslint-config-next` 带的 `eslint-plugin-react` 的对等依赖还不接受 ESLint 10，装上后 lint 报错；暂用 9.x 的最新版 | 插件支持后升级，flat config 不用改 |
| 3 | 计划 3.1 写"`secretlint` 及其 recommend 预设"，没有单独装预设包 | 预设包已标弃用、规则并进 secretlint 本体；`.secretlintrc.json` 照官方写法引用预设 | — |
| 4 | `.secretlintrc.json` 对 BasicAuth 规则放行一个固定的合成地址 | 模板自带的 `.github/scripts/test/helpers/preview-samples.mjs` 里有一个形如账号密码的合成 URL，会误报；用规则的 `allows` 精确放行这一个字面量 | 模板换掉样例后删掉这一项 |
| 5 | TypeScript 用 6.0.3 | 计划没定版本，取当时的最新稳定版 | — |
| 6 | `next-env.d.ts`、`*.tsbuildinfo` 进 `.gitignore` | 前者引用 `.next/` 里生成的类型，提交后在干净检出上 typecheck 会失败 | — |
| 7 | `next.config.ts` 设 `experimental.agentUpgrade: false` | 不让 `next dev` 往受保护的 `AGENTS.md` 里加升级提醒；Next 的文档规则区块照常保留并已提交 | 删掉这一行 |
| 8 | CSP 的 `style-src` 仍带 `'unsafe-inline'`；`script-src` 已改为按请求 nonce（`src/proxy.ts` 每个页面请求生成，`'self' 'nonce-…' 'strict-dynamic'`，开发模式另加 `'unsafe-eval'`），接口的响应头是不带 nonce 的严格策略（脚本只认 `'self'`）（分块通查返修收尾，a2 F24） | Next App Router 的内联样式；页面因此全部动态渲染（根布局调 `connection()`） | 样式也改 nonce 要等 Next 与 Privy 的样式注入都支持后再定 |
| 9 | 数据库单测和本机 e2e 用 PGlite，不用 CI 里的 PostgreSQL 服务容器 | `verify` 在 CI 和新工作树里都能直接跑，不依赖外部服务；跑的是同一份迁移与 `local-roles.sql`。本机 e2e 用 `LOCAL_DATABASE_ROLE=on`（只认回环地址）把网页与后台事务切到 `test_web`、`test_worker` | 预览上的 e2e 仍连 Neon 测试库，不受影响 |
| 10 | 接线表从计划第 6 节搬来时做了四处机械整理：去掉编号和"消费者用例"里的变更单批注；列表格不加反引号（`parseWiring` 会把反引号算进名字）；W-01 的"入口"只写 `/api/debug/run`（契约矩阵一格只认一个入口）；**`console:auth` 补进 W-01 的消费者用例**（计划 4.6 只写了 W-13，但这条用例要经调试接口登录和读回，不补契约矩阵报缺口） | 让 `required-tests.mjs check` 与 `contract-matrix.mjs` 能读、且 `gaps=0` | 计划第 6 节把 `console:auth` 加进 W-01 后就和这里一致 |
| 11 | 场景格式比计划多了几样：`variants`、`extends`、`@ref`、`~clock±`、`"now"`、`$data:`、步骤级 Mock；Mock 的 `match` 对 GET 比查询串；变体名允许大写 | 锁定用例要在一个场景里覆盖几个变体、中断点和多日步骤；`trading` 要按 `clientOrderId` 分辨同一步里的两张单 | 只是夹具能力，不改业务契约 |
| 12 | e2e 范围用单独的收款配置 `src/lib/policy/receive-addresses.e2e.json`（合成地址、Base 与 Arbitrum 开放）；生产配置 `receive-addresses.v1.json` 是零地址、全部关闭 | 跟投用例要有开放的链；生产地址要等 V-10 逐条验过再由你填 | 你填生产配置时不动 e2e 那份 |
| 13 | 内置交易日历从 2026 到 2030（W-14 写"两年样例"） | 授权到期日是 2030-01-01，`trading:expiry`、`follow:passive` 要用到那几天 | — |
| 14 | 赎回签名用 viem 在我们自己的代码里核验 EIP-712，不依赖 Privy SDK | 服务端核验不需要 Privy 的密钥，单测能覆盖改任一字段都被拒 | — |
| 15 | 后台连接只有本机没设 `WORKER_DATABASE_URL` 时回落到网页连接（本机复验库靠 `LOCAL_DATABASE_ROLE` 切到 `test_worker`）；槽位模式的 PR 预览用槽位连接（只有 `preview_web` 一个登录）；连共享测试库的预览（`stage-0` 启用槽位之前、`integration`、`manual-test`）与生产 runner 必须设，缺了报错（第 8 轮审查 F2 改正，原为"本机和预览都回落"） | 计划 3.1 连接表与第 6 节角色表：共享测试库的 `test_web` 配 `test_worker` | — |
| 16 | `scripts/real-chain-adapter.mjs` 要显式加 `--allow-secret DEBUG_TOKEN` 才读这个令牌 | 附录 B.2 的密钥白名单：命令行上看得出它会用哪个密钥 | — |
| 17 | `price_readings` 按计划由 `prices` 自己的迁移建；地基只在 `src/lib/contracts/price-reading.ts` 写明列；表没建时预置它的场景报"场景要预置的表不存在" | 计划 3.1 的明确写法 | `rules`、`follow`、`trading` 的 `dependsOn` 都已经（直接或间接）含 `prices`，排程上不会先跑 |
| 18 | 1.3 的门槛里只能由你确认的项（V-2、回放与合成场景、恢复演练、断心跳演练、V-11、生产迁移收据）读 runner 上的 `/etc/btdr-runner/evidence.json`；授权读部署版本里 `docs/ops/authorizations.md` 中编号为 `P16-1`…`P16-4`、撤销日期为空的行 | 这些条件没有机器能读的来源 | 改 `src/runner/gates.ts` 与运行手册第 3 节 |
| 19 | `set-mode.sh` 不替你打开 `ALLOW_MAINNET`；切回 `watch`、`shadow` 时把它设回 `false` | 真实下单闸由你单独、显式地打开 | — |
| 20 | Codex 隔离：runner 只能经一条 sudo 规则以 Codex 用户运行固定的内层脚本；因此 runner 的 systemd 单元不能设 `NoNewPrivileges=yes`（其余加固照设）；`/proc` 以 `hidepid=invisible` 挂载 | 计划 1.6 "具体做法由地基定" | 换成套接字激活的独立服务后可以再收紧 |
| 21 | 备份是只含数据的 `pg_dump`（`--enable-row-security`，后台角色只导得出 live 行），用 age 公钥加密；恢复先清空备份里出现的表再在一个事务里灌回（表没有外键和触发器） | 表结构由迁移重建；生产库的覆盖要你临时给库主连接并输入库名确认 | — |
| 22 | `src/lib/auth/session.ts` 的 `next/headers`、`next/navigation` 改成按需加载，`pageGuard` 变成 `async` | 生产 runner 也要用这里的 `bindViewer`，它不在 Next 里运行 | — |
| 23 | 地基为各板块定了几条场景约定（`docs/wiring.md`"场景约定"一节）：中断点名字、`trading` 的唯一键（买入用档名，试单用 `trial-buy`/`trial-sell`）、`watch`/`shadow` 记在 `job_runs.details.wouldPlace`、被拦下写 `job_runs.reason`、网页写入的 `produced_by` 为 `<板块>.web`、`console`/`follow` 的页面与接口路径、事实键词表、两家模型的输出格式 | 锁定用例要有可核对的口径 | 改约定要连同锁定用例一起走锁定测试勘误 |
| 24 | 计划列的接线夹具里，有四个只是占位场景：`llm-sample.json`、`calendar.json`、`full-chain.json`（继承 `trading-full-chain`）、`exchange-sample-trading.json` | 接线表"最小合成输入"一列要能指到文件；真正被用例跑的是各自的锁定场景 | — |

## 3. 需要你在 GitHub / Vercel 上点哪里

按 E2 的顺序。凡是"随机值"都在本机生成（例如 `openssl rand -base64 48`），不要贴进对话或提交。

### 3.1 合并前（E2 动作 2～5）

1. **核对 `.github/` 里的两份工作流**（E2 动作 3 已做：`5055bec` 把暂存的两份移进 `.github/workflows/`、删掉了 `stage0/` 目录，现在没有副本可移；最终审查 r14 F6 按当前位置改写本条）：本机检出 `stage-0`，合进 `main` 的最新更新后，逐个对照：`git diff origin/main -- .github/workflows/e2e.yml`（应当只有地基加的几处：新加的 `slot` 作业（第一步 `need` 先定要不要槽位，r14 F1）、`browser` 的 `needs` 与 `if`、Playwright 那一步的四行 `env`、上传前的脱敏步骤与上传那一步的条件——见本条末尾"脱敏失败时的形状"；`deploy` 作业一个字不改）；`git diff origin/main -- .github/workflows/ci.yml`（`verify` 作业挂一个 `postgres:17` 服务容器，`verify` 之后多一步在容器里点名跑只在 PostgreSQL 上跑的用例文件，带 `TEST_POSTGRES_URL`，没有密钥）。`EXPECTED_PREVIEW_SLOT`、`EXPECTED_PREVIEW_GENERATION` 只在 `PREVIEW_SCHEMA_MODE=slots` 且目标是 `integration` 的 PR 预览时有值。`.github/scripts/test/` 下的可信用例**不用改**：在本机跑一次 `node --test .github/scripts/test/workflow-shape-cases.mjs .github/scripts/test/required-tests-cases.mjs`，应当全过。
   **脱敏失败时的形状（第六轮审查 F3，在 `.github/workflows/e2e.yml` 里）**：`browser` 作业里脱敏那一步是 `- id: redact` 加 `if: ${{ always() }}`（e2e 红了也照样脱敏）；脚本出错时打印 `::error::report redaction failed (…)`，逐个删除 `playwright-report/`、`test-results/`（不再 `ignore_errors=True`，删不掉的打印 `::error::could not remove …` 和 `::error::unredacted report directories remain: …`），然后 `sys.exit(1)`，这一步失败、整个作业失败；之后的 `actions/upload-artifact@v4`（`playwright-<提交号>`）那一步条件是 `if: ${{ always() && steps.redact.outcome == 'success' }}`，所以脱敏失败或清理失败时不上传任何报告；"绑定记录"（写 `e2e-binding.json`）那一步与模板相同仍是 `if: ${{ always() }}`（可信用例 RT-38 要它测试失败时也写记录），它只写提交号、运行编号和报告文件的哈希，不上传——脱敏失败时报告目录已删，记录里没有文件也不会被传出去（第 11 轮审查 F1 改正：第六轮把它也挂在 redact 条件上，装进 `.github/` 后 RT-38 会红）。脱敏正常时与原来一样，e2e 红了也上传。模板的可信用例全过（见上）。本机证明：`src/lib/testing/stage0-workflows.test.ts` 的"脱敏失败或清理失败时作业失败、不上传（第六轮审查 F3）"四条。
2. **GitHub → 仓库 → Settings → Secrets and variables → Actions**：
   - **Secrets** 页签 → New repository secret：`DEBUG_TOKEN`，值为一个至少 32 字符的随机值（和下面 Vercel Preview 对全部预览生效的 `DEBUG_TOKEN` 同一个值；`manual-test` 另设一个不同的值，见第 4 步，第 11 轮审查 F3）。`VERCEL_AUTOMATION_BYPASS_SECRET` 按模板已有就不用动。
   - **Variables** 页签 → New repository variable：`EXPECTED_DATABASE_HOST`（Neon 测试项目的**直连**主机名，不含 `-pooler`）、`EXPECTED_DATABASE_NAME`（默认 `neondb`）。`MAINTAINER_GITHUB_LOGIN`、`TEST_VERCEL_DEPLOYMENT_ENV`、`TEST_VERCEL_PROJECT_ID`、`TEST_VERCEL_ACTOR_ID`、`TEST_VERCEL_PROJECT_SLUG`、`TEST_VERCEL_PREVIEW_SUFFIX` 按 D1 已配就不用动。
   - 首次测试地基前再加 `REVIEWED_MIGRATION_SHA`：值为你独立核对过的地基 PR 当前头的 40 位提交号（见第 4 步）。
3. **GitHub → Settings → Environments → `db-admin`**（只允许 `main`，不设必需审批人）：确认有 secret `TEST_MIGRATOR_DATABASE_URL`（`test_migrator` 的直连串）。
4. **Vercel → 测试项目 → Settings → Environment Variables**，环境选 **Preview**（对全部预览分支生效，只给服务端，不加 `NEXT_PUBLIC_` 的除外）：
   - `DATABASE_URL`：`test_web` 的**池化**连接串。
   - `WORKER_DATABASE_URL`：`test_worker` 的池化连接串，**必须设**（第 8 轮审查 F2 改正：原来写成可以省略、省略时回落到网页连接，与计划第 6 节不符）。共享测试库的网页角色是 `test_web`，计划第 6 节规定与它成对的后台角色是 `test_worker`；没设时 `stage-0` 预览（启用槽位之前，连共享测试库）的后台任务报错、`/api/health` 的 `workerProject` 为 `null`，写入型验收的预检整轮中止，不会回落到 `test_web`。
   - 启用槽位时（计划 3.1、第 9 节，附录 B.6）：把 `DATABASE_URL`、`WORKER_DATABASE_URL` 改成只给 `integration`、`manual-test` 的分支级变量并轮换旧密码；`manual-test` 另设分支级 `PREVIEW_SCHEMA_MODE=shared`（其余预览照仓库变量走 `slots`，只用自己的槽位）。
   - `DEBUG_TOKEN`：同第 2 步的值（对全部预览生效；`manual-test` 在下面用分支级变量覆盖成另一个值）。
   - `MOCK_SESSION_SECRET`：另一个至少 32 字符的随机值。
   - `AUTH_ADAPTER=mock`、`ADAPTER_MODE=mock`、`HEALTH_DEEP_ENABLED=1`。
   - 可选：`TOTP_SECRET`（测试用的 base32 值，只影响 live 范围的预览演示；e2e 用场景里的合成值）、`NEXT_PUBLIC_PRIVY_APP_ID`、`PRIVY_VERIFICATION_KEY`、`OWNER_PRIVY_USER_ID`（只有要在预览上试 Privy 登录时才设）。
   - **只给 `manual-test` 分支**（分支级变量，先按附录 B.7 "先验隔离，再放真值"）：`PREVIEW_SCOPE_MARKER=manual-test-only`；同时把 `DEBUG_TOKEN` 覆盖为**另一个**至少 32 字符的随机值（联调专用，不要与第 2 步的仓库 secret 同值；只放在你的密码管理器和本机主副本的 `.env.local`，real-chain 脚本经 `--allow-secret DEBUG_TOKEN` 从那里读，不进 GitHub。第 11 轮审查 F3：仓库 secret 会交给每次 e2e 里跑 PR 代码的 `browser` 作业，计划第 15 节第 8 条放它进仓库级的前提是"只能触发和清理 `e2e-` 合成数据"；联调分支开了真实 EDGAR 之后，同一个值就能从 PR 代码触发真实外呼，所以联调分支的触发入口要一个 CI 拿不到的值。e2e 不对 `manual-test` 跑，覆盖后自动验收不受影响）；验过隔离后再加 `REAL_CHAIN_TOKEN`、`REAL_CHAIN_ENABLED=1`，并把这个分支覆盖为 `ADAPTER_MODE=sandbox`（EDGAR 走真实；不覆盖就继承上面的 `mock`，real-chain 的 external 一项会因"EDGAR 不是真实"判失败）、`SEC_CONTACT_EMAIL`（SEC 要求的联系邮箱，没有就不发 EDGAR 请求）、`AUTH_ADAPTER=privy`、`NEXT_PUBLIC_PRIVY_APP_ID`、`PRIVY_VERIFICATION_KEY`、`OWNER_PRIVY_USER_ID`（Privy 测试应用；发起人用 Privy 登录后 `/debug` 只读显示真实链路记录）。（第一轮审查返修 R1-F8、R1-F9）
   - **Production** 环境先不设数据库变量（生产分支按 B.6 暂设为不存在的分支，G2 再接）；G2 时再加 `DATABASE_URL`（`prod_web`）、`AUTH_ADAPTER=privy`、`NEXT_PUBLIC_PRIVY_APP_ID`、`PRIVY_VERIFICATION_KEY`、`OWNER_PRIVY_USER_ID`。
   - 改完点 Deployments → 地基 PR 的预览 → Redeploy，让新变量生效。
5. **建测试库的表**（E2 动作 5，附录 B.5）：GitHub → Actions → `migrate`（`migrate.yml`）→ Run workflow，分支选 `main`；`mode` 选 `bootstrap-test`；`ref` 填第 2 步的那个 40 位提交号；`pull_request` 填地基 PR 编号。成功后：
   - 打开 `https://<地基预览>/api/health?deep=1`（带放行头），应为 `"status":"ok"`（深度健康探针只返回状态，不报角色）。数据库角色用 S-81 身份探针核对（`docs/wiring.md` S-81）：`curl -H "x-debug-token: $DEBUG_TOKEN" https://<地基预览>/api/debug/run?op=identity`（带放行头，口令从密码管理器取，不贴进对话），应返回 200，`databaseRole` 为 `test_web`、`workerRole` 为 `test_worker`（启用槽位后的槽位预览是 `preview_web`、`preview_web` 一对），`databaseProject`、`workerProject` 都是登记的测试项目（与 `EXPECTED_DATABASE_HOST` 的第一段一致）；e2e 的开跑前核对（`e2e/support/preflight.ts#identityProblems`）每次运行也照这一组判。
   - `/debug` 按 E2 动作 7 三步判：带放行头、没登录 → 404；在 `/login?run=<任意 e2e- 编号>` 填调试口令后能打开。
   - 重新运行这个提交的 e2e（Actions → `test preview e2e` → 对应运行 → Re-run），地基 18 条用例两个视口都应通过；业务板块的 spec 因交付开关为 `false` 跳过。
6. **提交号一变，前面的绿灯全部作废**：迁移文件或类型有改动时，按第 5 步用新的提交号再跑一次 `bootstrap-test`（`REVIEWED_MIGRATION_SHA` 同步改）。

### 3.2 合并与切出 `integration`（E2 动作 9）

7. 本机 `gh pr merge <地基 PR> --merge --match-head-commit <提交号>`（merge commit），然后按手册切出并推送 `integration`。高保障档：地基与之后的发布都由你合并进 `main`。
8. Vercel → Settings → Git：确认 `integration` 有预览部署；生产分支保持暂不存在的分支名，直到 G2。

### 3.3 E3 的规则集（附录 B.6，高保障档）

9. **GitHub → Settings → General**：开 Allow auto-merge、squash 和 merge commit；**不要开** Automatically delete head branches。
10. **Settings → Rules → Rulesets → New branch ruleset**：
    - `main-lock`（目标 `main`）：Restrict updates、Restrict deletions、Block force pushes；Require a pull request（审批数 0）；Require status checks：`verify`、`guard`、`e2e`、Vercel、`independent-review`；关闭 "Require branches to be up to date"；允许的合并方式只留 merge commit；Bypass list **只有你**（高保障档机器账号不在任何越过名单里）。
    - `integration`（目标 `integration`）：Restrict deletions、Block force pushes、Require a pull request（0 审批）、只允许 squash；必过检查 `verify`、`guard`、`e2e`、Vercel、`independent-review`；关闭 up-to-date；Bypass list 只有你。
    - `production-lock`（目标分支名 `production`）：Restrict creations、updates、deletions，Bypass list 只有你；G2 把生产分支切回 `main` 后可以删。
    - `manual-test` 分支同样建一条只许你创建、更新、删除的规则集（B.7）。
11. 建好后照 E3 动作 1 读回：`gh api repos/{owner}/{repo}/rules/branches/main` 与 `…/integration` 都含 `pull_request`、`non_fast_forward`、`deletion`。

### 3.4 runner 服务器

12. 按 `docs/ops/runner-runbook.md` 第 2 节安装；`runner.env` 的变量清单在第 6 节。V-2 用 `scripts/runner/binance-readonly-check.mjs`。

### 3.5 你要新设的 secret 与变量汇总

| 名字 | 放在哪 | 说明 |
|---|---|---|
| `DEBUG_TOKEN` | GitHub 仓库 secret；Vercel Preview（全部预览）；`manual-test` 分支级覆盖 | 仓库 secret 与全部预览同一个随机值，是 e2e 的夹具凭据（`docs/wiring.md` 服务端契约）；`manual-test` 另一个值，只在你的密码管理器和本机主副本 `.env.local`（第 11 轮审查 F3） |
| `EXPECTED_DATABASE_HOST` | GitHub 仓库变量 | e2e 开跑前核对数据库是测试项目；`migrate.yml` 也用 |
| `EXPECTED_DATABASE_NAME` | GitHub 仓库变量 | `migrate.yml` 用 |
| `REVIEWED_MIGRATION_SHA` | GitHub 仓库变量 | 首次 `bootstrap-test` 前 |
| `MOCK_SESSION_SECRET` | Vercel Preview | Mock 登录签名 |
| `AUTH_ADAPTER`、`ADAPTER_MODE`、`HEALTH_DEEP_ENABLED` | Vercel Preview | `mock`、`mock`、`1` |
| `DATABASE_URL`、`WORKER_DATABASE_URL` | Vercel Preview | 测试库池化连接 |
| `PREVIEW_SCOPE_MARKER`、`REAL_CHAIN_TOKEN`、`REAL_CHAIN_ENABLED` | Vercel Preview，只给 `manual-test` | E3 最小真实链路 |
| `runner.env` 的全部变量 | runner 服务器 | 运行手册第 6 节；`FOLLOW_ROLLBACK_FLOOR` 是新增的 |

## 4. E3 演练：哪些已自测、哪些待人工

"已自测"只指在本机或这个工作树里跑过；GitHub 规则集、真实部署和真实服务上的行为都没有测，见右列。

| 项目 | 状态 | 证据或待做 |
|---|---|---|
| `verify`（typecheck、lint、test、acceptance） | 已自测 | 第 6 节 |
| 密钥扫描 | 已自测 | `corepack pnpm secrets` 退出码 0 |
| 迁移的本地复验 | 已自测 | PGlite 套接字库上 `psql -f .github/scripts/local-roles.sql` → `node .github/scripts/migrate-schema.mjs local <releases.json> <输出> committed` 退出码 0；`local-permissions.sql` 通过（跨 schema 读、CREATE 都被拒）；生成的类型与 `src/lib/database.types.ts` 一致；40 张表（38 张业务表 + 2 张账本表） |
| 行级权限（含"网页角色写不了 live 账本"等） | 已自测 | `src/lib/db/rls.test.ts` 12 条；e2e `foundation:web-role-limits` |
| 地基锁定用例 18 条 × 两个视口 | 已自测（本机开发服务器 + PGlite） | 36 条里 35 条一次通过；`foundation:login-owner` 桌面视口第一次失败、单独重跑两个视口都通过（之前也见过开发服务器首次编译时的 `ERR_ABORTED`；预览上没有首次编译，CI 另有 1 次重试）。**预览上的 e2e 待你跑**（3.1 第 5 步） |
| 验收登记与 spec 对得上 | 已自测 | `REQUIRED-TESTS ok cases=134 unverified=134`；`SPEC-LINT files=20 findings=0`；`LABELS ok rows=89` |
| 契约矩阵（E2 8c） | 已自测（用工作树里的脚本） | `CONTRACT-MATRIX cases=134 accesses=430 gaps=0 todo=0 unresolved=0`；E2 要你用 `main` 的可信副本再跑一次 |
| 场景文件 | 已自测 | 158 个场景、281 种场景与变体组合全部能加载，种子逐行灌进 PGlite 不违反列名和约束（`price_readings` 用契约写明的列临时建表核对） |
| `.github/scripts` 自带测试（E2 动作 8） | 见第 6 节 | `node --test ".github/scripts/test/*.mjs"` |
| runner 门槛与脚本 | 已自测（部分） | `gates.test.ts` 11 条（每条门槛单独拒绝）；脚本 `bash -n` 全过；`admin.ts` 在本机库上跑过 `status`、被拒的 `set-mode shadow` 与 `set-follow on`（列出原因）、`set-pause buy`。**`install.sh`、`deploy.sh`、`check-isolation.sh`、`backup.sh`、`restore.sh` 没在真机上跑过**，要你在 runner 服务器上第一次运行时看着 |
| 3.2b 审查（地基图的 `review` 节点） | **卡住** | `main` 上 `review-run.mjs` 的可信自检把注释里的 `./x` 当成依赖，退出码 20；要你在 `main` 上合一行补丁，见第 8 节 |
| 规则集与越过名单、直推被拒（E3 动作 1） | 待人工 | 3.3 节；高保障档必做 |
| 带迁移的试点走完全程、集成头核对（动作 2） | 待人工 | 需要真实 PR、预览、`integration-schema` |
| 最小真实链路（动作 3） | 待人工 | 在你本机主副本的仓库根运行 `node .ai/bin/real-chain.mjs --sha <受测提交> --pilot-pr <试点 PR> --allow-secret DEBUG_TOKEN`（第 9 轮审查 F2 补上 `--allow-secret DEBUG_TOKEN`：适配器声明要用 `DEBUG_TOKEN`，它不在运行器默认允许列表里，不点名就在发业务请求前以 `PRECHECK adapter-secret-not-allowed:DEBUG_TOKEN` 退出码 2 拒绝，第 2 节第 16 条）。运行前：同一仓库根的 `.env.local` 里有 `REAL_CHAIN_TOKEN`（与 `manual-test` 上的同值）和 `DEBUG_TOKEN`（与 `manual-test` 分支级覆盖的那个值相同，不是仓库 secret 那个，第 11 轮审查 F3）；`manual-test` 已快进到受测提交并部署成功（第 3.1 节第 4 步的分支级变量都在）；`gh` 已登录；预览开了保护层的，只在这个终端里临时 `export VERCEL_AUTOMATION_BYPASS_SECRET`。运行后：按 `docs/acceptance-script.md`"真实读取披露"一节，先在 `/debug` 人工读回，再按摘要行 `run=` 的运行编号清理成功（范围 `e2e-<运行编号>`）与故意失败（范围 `e2e-<运行编号>-f`）两组记录，读回两个范围都是 `cleaned` 且各表为空、`/api/debug/real-chain?op=lookup` 两次都是 `found:false`（第 11 轮审查 F4，plan"最小真实链路"）。端点 `src/app/api/debug/real-chain/route.ts` 和适配器 `scripts/real-chain-adapter.mjs` 已交付，本机没有对真实服务跑过 |
| 改弱守卫被拦（C5） | 待人工 | 需要 GitHub 上的 `guard` |
| 演练 C1～C4 | 待人工（高保障档必做） | C2 "测试库没开 RLS 时体检失败"本机只跑过正例（`assertTables` 通过）；C4 "新工作树可直接 verify"：本机对报告提交新建一个干净的 git 工作树，`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 两步都退出码 0（213 个单测）；GitHub 上的演练待人工 |
| 失败落盘与草稿保留、地基修订与勘误预演 | 待人工 | 3.5.5 第二组 |
| 备份恢复演练、断心跳演练（进 `trial` 的前提） | 待人工 | runner 上线后做，结果写进 `evidence.json` |

## 5. 还没验证的业务板块用例（`verified` 为 `unverified`）

地基的 18 条按要求也是 `unverified`（由 E2 动作 8b 核对）。业务板块 116 条全部是 `unverified`；高保障档按 E1c 用参考实现验证后，由那一步改成 `reference`。

- **prices**（6）：`prices:readings`、`prices:source-mismatch`、`prices:indicators`、`prices:signals`、`prices:split`、`prices:missing`
- **disclosures**（7）：`disclosures:dedupe`、`disclosures:ir-missing`、`disclosures:unread-pause`、`disclosures:resume`、`disclosures:scan-receipt`、`disclosures:blocked-page`、`disclosures:incomplete`
- **facts**（9）：`facts:extract`、`facts:quote-missing`、`facts:models-disagree`、`facts:injection`、`facts:bad-output`、`facts:rate`、`facts:sum-check`、`facts:escalate`、`facts:budget`
- **rules**（18）：`rules:scout-buy`、`rules:confirm-buy`、`rules:upgrade-buy`、`rules:scout-each-missing`、`rules:confirm-each-missing`、`rules:upgrade-each-missing`、`rules:red-flags`、`rules:red-flag-ack`、`rules:once-a-day`、`rules:current-no-buy`、`rules:scout-second`、`rules:window`、`rules:tier-gap`、`rules:chase-cap`、`rules:sell-scout`、`rules:sell-others`、`rules:expiry`、`rules:replay`
- **trading**（28）：`trading:buy`、`trading:timeout-filled`、`trading:crash-restart`、`trading:duplicate-id`、`trading:unknown-halt`、`trading:partial`、`trading:cap`、`trading:guards`、`trading:stale-evidence`、`trading:paused`、`trading:permissions`、`trading:mismatch`、`trading:token-found`、`trading:two-failures`、`trading:shadow`、`trading:trial`、`trading:trial-partial`、`trading:trial-gate`、`trading:sell-confirmed`、`trading:pool-allocation`、`trading:redeem-sell`、`trading:lock-wait`、`trading:follow-chain`、`trading:redeem-guard`、`trading:sell-denied`、`trading:expiry`、`trading:restore`、`trading:full-chain`
- **console**（19）：`console:auth`、`console:status`、`console:sell-confirm`、`console:totp-late`、`console:totp-replay`、`console:totp-lock`、`console:double-submit`、`console:bound`、`console:later-reject`、`console:manual-sell`、`console:pause`、`console:resume`、`console:follower-approve`、`console:assign-transfer`、`console:moved-in`、`console:end-follow`、`console:payout-mark`、`console:payout-readdress`、`console:mobile`
- **notify**（10）：`notify:once`、`notify:fallback`、`notify:reminders`、`notify:quiet-month`、`notify:merge-day`、`notify:monthly-shares`、`notify:heartbeat`、`notify:heartbeat-body`、`notify:waiting-owner`、`notify:daily-budget`
- **follow**（19）：`follow:auth`、`follow:public-view`、`follow:apply`、`follow:approve`、`follow:approved-view`、`follow:switch-off`、`follow:mobile`、`follow:receive-page`、`follow:claim`、`follow:claim-once`、`follow:lock`、`follow:moved-in`、`follow:redeem-sign`、`follow:redeem-once`、`follow:redeem-cash`、`follow:passive`、`follow:settlement`、`follow:payout-sheet`、`follow:payout-verify`

这些用例没有参考实现，所以只核对过"写得出、场景灌得进、lint 与登记对得上"，没有核对"正确的实现能让它们通过"。E1c 最容易暴露的是场景里的预期数字（例如 `trading:partial` 第二天买 7 股、`trading:cap` 的 31/32/16 股）和场景约定（第 2 节第 23 条）是否被实现方读成同一个意思；发现锁定用例有误按 `spec_suspect` 走勘误。

## 6. 本地验证证据

在 `stage-0` 的工作树里（Node 24.22.3，`corepack pnpm`）：

- `corepack pnpm verify`：`Test Files 17 passed`、`Tests 213 passed`；`LABELS ok rows=89`；`REQUIRED-TESTS ok cases=134 unverified=134`；`SPEC-LINT files=20 findings=0`。
- `corepack pnpm secrets`：退出码 0。
- `node .ai/bin/contract-matrix.mjs`：`gaps=0 todo=0 unresolved=0`。
- `node scripts/check-stage0.mjs`：本报告写好后 `problems=0`（写之前只缺本文件）。
- 迁移复验：见第 4 节。
- 本机 e2e：`corepack pnpm exec playwright test e2e/acceptance/foundation.spec.ts`，35/36 通过、失败的那一条单独重跑 2/2 通过。
- `node --test ".github/scripts/test/*.mjs"`（E2 动作 8，3778 条，在这台开发服务器上不带 `GH_TOKEN` 运行）：干净的 `main` 检出失败 8 条，`stage-0` 头失败 9 条，**8 条完全相同**，都和这台机器的环境有关，地基没有改过相关文件（`stage-0` 没有改 `.github/`、`.ai/`、`docs/workflow-manual.md`）。原因：本项目没有 `.ai/variants/`；测试夹具路径里有任务编号形状的十六进制串；模板自己的 PATH 前置助手测试（`runScript … pathPrepend`）在这台机器上就不过。多出的 1 条是 `pool.sh prepare 本体`：它用 PATH 前置一个假 `corepack`，在这台机器上前置没生效，于是真的 `corepack pnpm install` 按地基的锁文件装回了 Playwright，"没有 Playwright 时失败"这一步就失败不了；`main` 上没有地基的锁文件，所以没装出东西。会话环境里带着 `GH_TOKEN` 时还会多 3 条（测试要求子进程里没有令牌）。**请你在 E2 动作 8 用自己的终端（不带 `GH_TOKEN`）再跑一次**；这 9 条在你那边仍然失败的话，先在干净的 `main` 上对照。

## 7. 卡点与需要你决定的事

- **硬卡点：3.2b 审查跑不起来（`main` 上的审查脚本有缺陷），见第 8 节。** 修好之前没有审查回执，草稿 PR 不开，E2 的门走不了。
- 下面几件按计划要你在后面的门里做或确认：
  - 3.1 节的变量和 `bootstrap-test`；之后预览上的地基 e2e。
  - 授权清单抄写时用 `P16-1`…`P16-4` 作编号（第 2 节第 18 条），否则 `set-mode.sh trial` 与 `set-follow.sh` 会一直拒绝。
  - `install.sh` 要你给 `CODEX_VERSION`（D1 冒烟验过的版本），脚本不替你选。
  - 计划第 6 节可以把 `console:auth` 补进 W-01（第 2 节第 10 条），让计划与接线表一致。

## 8. 卡住：3.2b 审查的可信入口自检失败（模式 blocked）

### 8.1 错误

工作流 `foundation-delivery` 的 `review` 节点（`node .ai/bin/review-run.mjs review --local-commit --author anthropic`）在审查开始之前就退出，退出码 20：

```
review-run: trusted-missing .ai/bin/x 不在固定的 main 提交上，无法确认审查脚本可信
```

当时固定的 `origin/main` 是 `a2f09db`（#16），被审的是 `stage-0` 头 `58274d4`。没有调用审查者，没有生成回执，也没有往外发任何东西。

### 8.2 原因（已复现）

- `review-run.mjs` 运行前做可信自检（`trustGate`）：从 `main` 上的 `.ai/bin/review-run.mjs` 出发，用 `localImports()` 的正则数出全部本地依赖（`dependencyClosure()`），每个都要在 `main` 上找得到。
- `main` 上 `.ai/bin/review-run.mjs` 第 236 行是 `localImports()` 上面的**注释**，里面举例写了 `import "./x"`、`from "./x"`、`import("./x")`。正则不区分注释和代码，于是把 `./x` 当成依赖，解析成 `.ai/bin/x`，`main` 上没有这个文件，自检就停在 `trusted-missing`。
- 用 `main` 上的文本直接调 `localImports()`，结果是 `./trusted-export.mjs`、三个 `.github/scripts/` 文件和 **`./x`**；其余依赖（`review-record.mjs`、`tier.mjs`、`change-classes.mjs`、`migration-sql.mjs`、`path-pattern.mjs`、`batch-state.mjs`）在 `main` 上都在，别的地方没有同样的问题。
- 这行注释从 `c104f34`（安装模板）起就在，不是地基改出来的：`stage-0` 没有改 `.ai/` 和 `.github/`（`git diff origin/main HEAD -- .ai/ .github/` 为空）。模板自带的测试里没有用真实的 `review-run.mjs` 文本跑 `dependencyClosure()`，所以没测出来。
- 自检读的是 **`main` 上的**文本，所以在 `stage-0` 上改什么都不起作用；`.ai/` 又是受保护路径（`.github/protected-paths.txt`），地基分支也不能改。`review`、`prepare-manual`、`submit-manual`、`repro`、`arbitrate` 都先过这道自检，手册 3.2b 写的"手动审查"那条路同样被挡。

### 8.3 试过的办法

1. 重新 `git fetch origin main`，`origin/main` 仍是 `a2f09db`，原样重跑 `review` 节点命令：同样的错误，退出码 20。
2. 查 `review-run.mjs` 的入口：所有子命令都先过 `trustGate`，没有不经自检的审查路径。
3. 在 Git 忽略的 `local/` 里把 `main` 上的文件拷出来，只改第 236 行注释（不写带引号的路径），用改过的文本跑 `dependencyClosure()`：能走完，依赖是 8 个文件（`.ai/bin/batch-state.mjs`、`.ai/bin/review-run.mjs`、`.ai/bin/trusted-export.mjs`、`.github/scripts/change-classes.mjs`、`migration-sql.mjs`、`path-pattern.mjs`、`review-record.mjs`、`tier.mjs`），全部在 `main` 上。临时文件跑完已删掉。
4. **没做的**：没有设 `REVIEW_RUN_TRUSTED` / `TRUSTED_MAIN_SHA` 跳过自检，没有在 `stage-0` 上改 `.ai/`，没有换别的审查脚本。这三样都等于绕过守卫（AGENTS.md 第 1、7 条）。

### 8.4 最小补丁（要你合进 `main`）

只改一行注释，不改行为：

```diff
--- a/.ai/bin/review-run.mjs
+++ b/.ai/bin/review-run.mjs
@@ -233,7 +233,7 @@
   return exportTrustedCopy({ git: (args) => io.git(args), base: trustedBase(io), mainSha, randomHex: (length) => io.randomHex(length) });
 }
 
-// 文本里的本地 import（相对路径）：import … from "./x"、export … from "./x"、import "./x"、import("./x")。
+// 文本里的本地 import（相对路径）：import … from 加相对路径、export … from 加相对路径、import 加相对路径、import() 加相对路径（这行注释不写带引号的路径，免得被下面的正则当成依赖）。
 export function localImports(text) {
```

更稳的做法（可选，也是模板层面的修订）：`localImports()` 先去掉 `//` 和 `/* */` 注释再匹配，并加一条测试，用仓库里真实的 `.ai/bin/review-run.mjs` 跑 `dependencyClosure()`。建议把这个缺陷报回模板上游，别的项目装了同一版模板也会卡在这里。

### 8.5 下一步（E2 交接）

1. **你**在 `main` 上合进 8.4 的补丁（`.ai/` 是受保护路径，高保障档由你合并），记下新的 `main` 提交号。
2. 回到这个任务，原样重跑工作流的 `review` 节点（`node .ai/bin/review-run.mjs review --local-commit --author anthropic`）。它会重新 fetch、固定新的 `main`，生成 `<git 公共目录>/review-trusted/<新提交号>/` 可信副本，再按 3.2b 审 `stage-0` 的头。
3. 审查通过以后，工作流照常开草稿 PR，用 `submit-local` 交回执，然后按第 3 节走 E2、E3 两道门。审查要求修改的话，算进"最多修 2 轮"的次数。
4. 如果 `stage-0` 需要你在 `main` 更新之后合一次 `main`：只有 `node .ai/bin/overlap.mjs <头提交号>` 报 `sync-needed` 时才合；只改一行 `.ai/` 注释，一般不需要合。

## 第一轮审查返修

> 来源：两次 3.2b 审查（Codex gpt-6.3-astra、high），回执被审查脚本拒收，没走到自动返修，由这次会话人工返修。"R1"是第一次（22 条），"R2"是第二次（20 条），编号是各自 REVIEW-FINDINGS 里的 `id`。两次说同一处问题的合成一条。两次审查都跑完了，说明第 8 节那个可信自检卡点已经不挡路，第 7、8 节只作历史记录保留。
> 做法：每条先用审查给的 repro，或者自己写的用例在旧代码上确认问题存在（把相关文件换回 `75aa149` 的版本跑新用例，看它失败），再修；修完新用例通过。所有提交都是在 `75aa149` 之上追加的，没有改写已有提交。

### 逐条结论

| 来源 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交 |
|---|---|---|---|---|
| R1-F1（交付开关与 required-tests diff 冲突） | 按要求不改 | — | — | — |
| R1-F2、R2-F1 授权不看生效日与到期日 | 已修。还要求操作、授权对象、资源范围、所需最小权限、上限几格都写了，且不是 `[…]` 模板占位；按美东日期判断，生效日期 ≤ 今天 < 到期日（到期日当天起失效） | `src/runner/gates.ts`、`src/runner/admin.ts` | `gates.test.ts`："授权清单 > 未到生效日、已到或过了到期日、日期不合法、缺内容、仍是模板占位的行都不算"（新）；"只认编号 P16-n 且撤销日期为空的行"改为传入日期 | `80f0410` |
| R1-F10、R2-F2 `delivered()` 把整个对象和 `true` 比较 | 已修。只认 `{"delivered": true}`，未登记的板块名、坏 JSON 都按没交付；逻辑移到无副作用的 `src/runner/evidence.ts` 以便单测 | `src/runner/evidence.ts`（新）、`src/runner/admin.ts` | `evidence.test.ts`："交付开关"两条 | `80f0410` |
| R1-F11、R2-F3 停机日也算正常 shadow 交易日 | 已修。每个交易日要有 `prices.daily`、`rules.decide`、`trading.reconcile` 各至少一次 ok，并且没有失败、中断、漏跑（应跑却停在 pending）和自动暂停 | 同上 | `evidence.test.ts`："连续正常的 shadow 交易日"四条（停机三天记 0 天，旧实现记 3 天） | `80f0410` |
| R1-F3 `lockedPrincipal` 把 ended 当 frozen，缺份额的快照也放行 | 已修。`ended` 返回 `lock-ended`（不可下单）；快照要有发起人一行，分子等于本金，分母等于总本金，本金合计等于总本金，持有人不重复，发起人本金一格和发起人那一行一致 | `src/lib/contracts/follow.ts` | `contracts.test.ts`："锁定本金…"追加 ended 和六种坏快照；`fixture-allocations.test.ts`："场景里的已冻结快照"（锁定场景里写了总本金的快照都可读） | `cb745c1` |
| R1-F4 `holderAllocation` 有成交没分摊时返回空，也不核对金额和手续费 | 已修。订单带快照版本却没有分摊、快照版本和订单不一致、股数合计不等于成交（卖出记负）、金额合计不等于股数 × 价、订单各笔成交的分摊手续费合计不等于订单手续费（各笔都分摊完以后才核对），都会抛错；只用发起人本金（没有快照版本）的订单返回空 | 同上 | `contracts.test.ts`："分摊合计和成交对不上时抛错"重写并加了四种情况（原来插的成交没有订单，现在补上订单） | `cb745c1` |
| R2-F13 `readPositions` 遇到赎回卖出就抛错 | 已修。`purpose = redeem-sell` 按当时各档股数的比例，用最大余数法摊到各档；夹具同时改正（见下面的夹具改动 ③） | `src/lib/contracts/position.ts`、`e2e/fixtures/scenarios/follow-passive.json` | `contracts.test.ts`："赎回卖出按各档股数比例摊；follow-passive 已清仓变体的整仓卖出能读回 0 股" | `cb745c1` |
| R2-F14 分摊手续费不守恒 | 已修，而且问题比审查说的广：普查全部场景后，`allocation-pool`、`follow-passive`、`follow-redeem-cash`、`redemption-verified`、`follow-view` 五个场景的买入分摊手续费都是 0；`trading-*` 场景是对的 | 五个夹具、`e2e/acceptance/follow.spec.ts` | `fixture-allocations.test.ts`（新，按场景加变体逐个核对股数、手续费、金额是否符合最大余数法；在旧夹具上 8 个组合失败）；`follow:redeem-cash` 的期望改正 | `cb745c1` |
| R2-F15 `follow-view` 的 33 股与 1800 的快照不符 | 已修。成交从 99 股改成 119 股，按 1000/500/300 用最大余数法分，正好是 A 33、B 20、发起人 66，所以锁定用例断言的 33 股、99.00 不用动 | `e2e/fixtures/scenarios/follow-view.json` | 同上 | `cb745c1` |
| R1-F5 `judgePayout` 又除了一次一百万 | 已修。`transfer.value` 统一用适配器的格式（6 位小数的 USDC，如 `619.000000`），不是这个格式的一律判"金额不符" | `src/lib/adapters/chain/parse.ts`、`src/lib/adapters/variants.test.ts` | `variants.test.ts` CH-06：样例的原始整数先像适配器那样换成金额再核对，另加原始整数、`"619"` 两条反例 | `e1de92b` |
| R2-F11 区块时间不合法时仍可能判为已付 | 已修。任一方时间读不出就判"金额不符" | 同上 | CH-06 加了两条时间不合法的反例 | `e1de92b` |
| R1-F6、R2-F10 翻到 50 页还有 `pageKey` 也返回成功 | **部分修**。翻到上限还有下一页时返回"不可用"，不再认领。`fromBlock` 仍从 `0x0` 开始，原因：把认领窗口换算成区块号，要么按每条链的出块时间估（估错就漏），要么用 `eth_getBlockByNumber` 二分查找（每轮几十个请求，锁定场景的 Mock 也要跟着改）。从 `0x0` 查不会漏，查不完时判不可用已经挡住了错误认领。要不要加区块窗口由你决定（见下面"需要你决定"） | `src/lib/adapters/chain/index.ts` | `chain/chain.test.ts`（新）："usdcTransfersTo 翻页"三条 | `e1de92b` |
| R1-F7、R2-F12 扫描时间在未来也算有效 | 已修。返回 `scan-future`（不可用） | `src/lib/contracts/scan-receipt.ts` | `contracts.test.ts`："只返回已核验、没执行、没过期的指令；扫描记录过期或不完整时不可用"追加两条 | `e1de92b` |
| R1-F12、R2-F4 发布目录是 root 独占的 700 | 已修。`lib.sh` 新增 `release_perms`（目录 755、文件 644、原来可执行的保持可执行，谁都不能写），`deploy.sh` 在 chown 之后调用 | `scripts/runner/lib.sh`、`scripts/runner/deploy.sh` | `scripts/runner/runner-scripts.test.ts`（新）："deploy.sh 的发布目录权限"两条 | `18a778d` |
| R1-F13 Codex 子进程在只读挂载里建不了工作目录 | 已修。`ReadWritePaths` 加上 `/var/lib/btdr-codex`；这个目录归 btdr-codex、权限 700，runner 用户仍然进不去 | `scripts/runner/systemd/btdr-runner.service` | `runner-scripts.test.ts`："systemd 单元" | `18a778d` |
| R1-F14、R2-F5 隔离恢复只比主机名 | 已修。不再比主机名，改成两边都读一个标记：目标库必须是 `btdr.restore_target = 'isolated'`，正式库要读得到、而且不带这个标记，任一边读不到就拒绝。正式库的标记在 runner 的环境里读，连接串不经过 root 的 shell。运行手册第 5 节加了设标记的一步 | `scripts/runner/restore.sh`、`scripts/runner/lib.sh`、`docs/ops/runner-runbook.md` | `runner-scripts.test.ts`："restore.sh 的隔离库判断"两条 | `18a778d` |
| R1-F15 runner 没登记 Privy 应用编号 | 已修。`NEXT_PUBLIC_PRIVY_APP_ID` 的环境加上 runner（它不是密钥），`.env.example` 重新生成，运行手册第 6 节列出 | `src/lib/env/spec.ts`、`.env.example`、`docs/ops/runner-runbook.md` | `runner-scripts.test.ts`："runner.env 的变量清单"（spec 里给 runner 的变量，手册第 6 节都要列出） | `18a778d` |
| R1-F8、R2-F6 Mock 的 EDGAR 也能通过真实往返 | 已修。样板在 `details.edgar` 里写明是 `real` 还是 `mock`；`externalRoundtrip` 跑完以后按范围读回，必须是 `real`，而且这次运行写了一条带披露编号的记录。第 3.1 节第 4 步补了 `manual-test` 要覆盖的变量：`ADAPTER_MODE=sandbox`、`SEC_CONTACT_EMAIL`、Privy 那几项 | `scripts/real-chain-adapter.mjs`、`src/features/foundation/samples.ts`、本文件第 3.1 节 | `scripts/real-chain-adapter.test.ts`（新）："externalRoundtrip"三条；`samples.test.ts`（新）："edgarSample" | `d411904` |
| R1-F9 用 Privy 登录的发起人在 `/debug` 看不到记录 | 已修。访问判断移到 `src/lib/debug/access.ts`：`manual-test`（预览环境、`REAL_CHAIN_ENABLED=1`）上用 Privy 登录的发起人，可以只读查看各 `e2e-` 范围的真实链路记录，不能跑场景。列表里也显示状态和简短原因，对应验收脚本"失败的那条写着'失败'和简短原因"。`isOwner` 改为导出 | `src/app/debug/page.tsx`、`src/lib/debug/access.ts`（新）、`src/lib/auth/session.ts` | `src/lib/debug/access.test.ts`（新）三条 | `d411904` |
| R2-F7 `readBack` 依赖 Mock 登录 | 已修。本项目 callback、upload 都不适用，real-chain 脚本根本不会调用 `readBack`（只有 persistence 一项会用）。它现在和 `sendCallback`、`upload` 一样直接抛"不适用"；`/debug` 上的读回由你按 `docs/acceptance-script.md`"真实读取披露"一步，用 Privy 登录后人工核对 | `scripts/real-chain-adapter.mjs` | `real-chain-adapter.test.ts`："readBack" | `d411904` |
| R2-F8 `edgarFailure` 请求意外成功也算合格的失败证据 | 已修。意外成功时不写记录（这个编号以前的记录也删掉），任务记失败 | `src/features/foundation/samples.ts` | `samples.test.ts`："edgarFailure"两条 | `d411904` |
| R2-F9 lookup 的 count 用的是上游清单长度 | 已修。样板只写一条记录，`record_count` 为 1；lookup 的 `count` 改成按这个运行编号、这一类数出来的记录条数 | `samples.ts`、`src/app/api/debug/real-chain/route.ts` | `samples.test.ts`："上游有两条，这次只写一条记录…" | `d411904` |
| R1-F16 浏览器外呼护栏只监听，不阻止 | 已修。`context.route` 和 `routeWebSocket` 在请求发出前就中止（`blockedbyclient`），命中的主机记进本轮共用的标记文件；之后每个用例开始前读这个标记，有记录就直接失败，等于整轮中止。`global-setup` 开跑前清掉上一轮的标记 | `e2e/support/egress.ts`（新）、`e2e/support/fixtures.ts`、`e2e/support/global-setup.ts` | `e2e/support/egress.test.ts`（新）三条 | `c023af3` |
| R1-F17、R2-F19 W-19 的证明用例没有调用 `expectedVersusActual` | 已修。新增样板任务 `foundation.jobs-sample`，`jobs-missed` 场景跑它；`foundation:run-scenario` 追加断言：停在 pending 的 `prices.daily` 和完全没有记录的 `rules.decide` 都判为漏跑，这一轮不健康，pending 那一行仍留在表里 | `src/features/foundation/{samples,jobs}.ts`、`e2e/fixtures/scenarios/jobs-missed.json`、`e2e/acceptance/foundation.spec.ts` | `foundation:run-scenario`（追加）；`samples.test.ts`："jobsSample" | `bcfea47` |
| R1-F19 账本并发样板没有断言恰好一个成功 | 已修 | `e2e/acceptance/foundation.spec.ts` | `foundation:holder-ledger` 追加 `raceWinners` 为 1 | `bcfea47` |
| R2-F16 `follow:settlement` 先 toFixed(2) 再比，619.005 也能过 | 已修。另按 6 位小数的原始单位比付款金额和发起人所得；亏损和舍入两个变体还核对发起人账本余额不变（零头没有归发起人）。原来的断言都保留 | `e2e/acceptance/follow.spec.ts` | `follow:settlement` | `bcfea47` |
| R2-F17 `follow:payout-verify` 缺链不对的情况，复用交易编号只断言"不是已付" | 已修。夹具加了 `@wrong-chain`（付款单在 Base，转账在 Arbitrum，Base 上回执为空）；断言它是"金额不符"。复用的交易编号要求：付款单还在、没记上这个交易编号、那条付款凭证指令 `exec_status = failed` 且有原因。`docs/wiring.md` 场景约定补了"指令被拒"一条 | `e2e/fixtures/scenarios/follow-payout-verify.json`、`e2e/acceptance/follow.spec.ts`、`docs/wiring.md` | `follow:payout-verify`（标题补"链不对"） | `bcfea47` |
| R2-F18 `notify:heartbeat-body` 不看状态页，也不确认心跳失败 | **部分修**。已经追加：心跳任务记为 `failed`，心跳端点确实被请求过。没做的是状态页那一半：状态页（`/`）归 `console`，而 `notify` 在 `docs/modules.json` 里不依赖 `console`，所以在 notify 的用例里打开状态页会被契约矩阵报跨板块缺口；按"console 交付了才看页面"写条件断言，又会被 lint 的 `no-conditional-expect` 拦下。见下面"需要你决定" | `e2e/acceptance/notify.spec.ts` | `notify:heartbeat-body`（追加两条） | `bcfea47` |
| R1-F18 权限测试没在 CI 的 PostgreSQL 容器里跑 | 已修（CI 那一步待你移进 `.github/`）。`createTestDb` 设了 `TEST_POSTGRES_URL` 就连真正的 PostgreSQL 服务端：只许 localhost，每次先清掉测试用的 schema 和角色再重建；没设时照旧用 PGlite。暂存的 `stage0/github/workflows/ci.yml` 给 `verify` 作业挂了 `postgres:17` 服务容器，`verify` 之后用 `--no-file-parallelism` 跑 `rls.test.ts`。本机没有 PostgreSQL 服务端，也没有 Docker 守护进程，所以用 `pglite-socket`（走 PostgreSQL 线协议）代替服务端，把 `pg` 客户端这条路径跑通了：`rls.test.ts` 加 `contracts.test.ts` 共 42 条通过，连错端口会失败，指向非本机地址会被拒。**真正的 `postgres:17` 容器还没跑过**，第一次要在 CI 上看结果 | `src/lib/testing/pglite.ts`、`src/lib/env/spec.ts`、`.env.example`、`stage0/github/workflows/ci.yml`（新）、本文件第 3.1 节第 1 步 | `src/lib/testing/pglite.test.ts`（新）两条 | `c6e8481` |
| R2-F20 `rls.test.ts` 把总表数写死为 38 | 已修。改成地基迁移建的 38 张表必须都在，其余各板块以后追加的表逐张按同样的规则核对（有 `scope`、`produced_by`，唯一键含 `scope`） | `src/lib/db/rls.test.ts`、`src/lib/testing/pglite.ts`（`extraMigrations`） | "板块追加迁移之后"两条：追加一张合规的表照样通过（旧实现会红，已用临时迁移在旧测试上复现），唯一键不含 `scope` 的照样拦下 | `c6e8481` |

suggest 项（R1-F20、R1-F21、R1-F22）这次没做。

### 锁定验收、夹具、场景的改动与理由（只追加或改正）

1. `follow.spec.ts` 的 `follow:redeem-cash`：期望 399.35 **改正**为 399.18。理由：500.00 − 33 × 3.05 − A 分摊的手续费 0.17 = 399.18（plan 2.9"舍入"的例子：0.50 按 1/3、2/3 分，A 得 0.17）。原来的 399.35 没有扣手续费，和计划的守恒要求相矛盾。
2. 五个夹具的买入分摊手续费由 0 改正为最大余数法的结果（1000/500：A 0.17，发起人 0.33；1000/500/300：发起人 0.28，A 0.14，B 0.08）；持有人账本的可用余额相应扣掉手续费（A 399.35→399.18，发起人 798.70→798.37，follow-view 里 A 为 399.21、B 为 238.92）。
3. `follow-passive` 的 `cleared` 变体：卖单原来是 `redeem-a`、`purpose = sell`、99 股，却只给 A 分了 −33 股。改正为整仓确认卖出（`scout-1-sell`，99 股，手续费 0.50），A −33、发起人 −66 各自分摊。理由：如果这一笔是 A 的赎回卖出，A 就已经有一条处理中的赎回，计划规定被动赎回这时要直接跳过，用例要求的"生成一条被动赎回"就不可能成立；只有整仓卖光、A 名下变成 0 股，才是"已清仓"。
4. `follow-view`：成交由 99 股改为 119 股，让 1800 的快照下 A 正好分到 33 股，用例断言的 33 股和 99.00 不用动。
5. `follow-payout-verify`：追加 `@wrong-chain` 付款单、对应的付款凭证指令，以及 Base 的空回执和 Arbitrum（42161）的 Mock。已有的行一行没改。
6. `jobs-missed`：原来是 W-19 的占位（步骤里没有任务）。现在补上 `data`（要看的轮次、应跑的任务），步骤跑 `foundation.jobs-sample`；原来预置的那一行没动。
7. `follow:settlement`、`follow:payout-verify`、`notify:heartbeat-body`、`foundation:run-scenario`、`foundation:holder-ledger`：只追加断言，原有断言一条没删、期望值一个没放松；`follow:payout-verify` 的标题按计划 4.8 补上"链不对"。
8. `e2e/support/fixtures.ts`、`global-setup.ts`：外呼护栏从"事后断言"改为"发出前中止 + 整轮中止"，比原来严。

另外加了两项常驻核对，以后改夹具都要过：`src/lib/debug/scenario-seeds.test.ts`（全部 282 个场景加变体的组合都要能灌进真实表结构，约 23 秒）和 `src/lib/debug/fixture-allocations.test.ts`。

### 验证

- `corepack pnpm verify`：`Test Files 27 passed`、`Tests 550 passed`；`LABELS ok rows=89`；`REQUIRED-TESTS ok cases=134 unverified=134`；`SPEC-LINT files=22 findings=0`。`node .ai/bin/contract-matrix.mjs`：`gaps=0`。`corepack pnpm secrets`、`node scripts/check-stage0.mjs`（`problems=0`）都通过。
- 本机 e2e（开发服务器加 PGlite 套接字库，`LOCAL_DATABASE_ROLE=on`，测试值只放在进程环境里，没有写进文件）：`foundation.spec.ts` 两个视口共 36 条，第一遍 34 条通过；没过的 2 条是桌面视口最先跑的 `login-owner`、`debug-guard`，都卡在开发服务器第一次编译页面时超时（第 4 节记过同样的现象），单独重跑两个视口 4/4 通过。预览上的 e2e 仍然要你跑。
- 业务板块的 spec 因为交付开关是 `false` 都跳过了，改过的 follow、notify 用例只核对了能写出来、场景灌得进、lint 和登记对得上，没有实现可以跑（第 5 节）。

### 需要你决定（`need_decision`）

1. **R2-F18 状态页那一半**。可选：
   - (a) 在接线表加一行（提供者 `console`、消费者 `notify`、入口 `/`），并把 `console` 加进 `notify` 的 `dependsOn`。这会改板块顺序，是计划层面的改动。
   - (b) **推荐**：放到 `console:status`，场景预置一条 `level = status` 的心跳失败通知，断言"异常"里显示"送达失败"（`status.deliveryFailed`）。板块顺序不变，但要在计划 4.6 的 `console:status` 里写明这一条，并把 W-04 加进它的跨板块条件。
   - 不做的话：`notify:heartbeat-body` 现在只证明数据那一层。
2. **R1-F6/R2-F10 区块窗口**。推荐维持现状（从 `0x0` 查、查不完判不可用）：不会漏，也不会错认。要按计划 3.1 的字面意思加区块范围，需要先定换算办法（按出块时间估，还是二分查找），并改锁定场景的 Mock。
3. **R1-F18**：请按第 3.1 节第 1 步把 `stage0/github/workflows/ci.yml` 移进 `.github/`；第一次在 CI 上跑真正的 `postgres:17` 时请看一眼"权限测试（PostgreSQL 服务容器）"这一步。

### 第二次审查（返修后）

> 来源：`local/review/stage-0/latest.md`（被审提交 `93118c1`，Codex，strict，结论 changes）。19 条必修全部经过仲裁、维持原判，编号沿用回执里的 F1～F19。每条照旧先在旧代码上确认（新用例在旧版本的文件上失败），再修。
> 分支：这一轮开工时 `stage-0` 比 `origin/stage-0` 多 9 个本地提交（上一节的返修，没推送），落后 0 个。`git switch -C stage-0 origin/stage-0` 会把这 9 个提交丢掉，所以这一步没执行，直接在已有提交上往后追加，没有改写任何提交。

| 来源 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交 |
|---|---|---|---|---|
| F1 权限核对只用只读密钥 | 已修。`permissions(which)` 默认核对实际下单用的交易密钥（plan 2.6 第 11 项）；V-2 只读核对明确传 `"read"` | `src/lib/adapters/exchange/index.ts`、`src/runner/binance-readonly.ts` | `src/lib/adapters/exchange/exchange.test.ts`（新）："密钥权限核对" | `99e6898` |
| F2 释放、结算不核对这张单自己的预留 | 已修。必须有这个关联单号的预留、还没释放或结算过、金额相等；同一种变动重复来按幂等返回；判断前先锁住持有人那一行。原来那条单测释放了一张没预留过的单还返回成功，改为期望拒绝 | `src/lib/ledger/holder-ledger.ts` | `holder-ledger.test.ts`："释放、结算只认这张单自己的预留…"（新）；"预留后中断再跑…"里那一行改为期望 `no-reservation` | `99e6898` |
| F3 test_worker 能删 live 的动态码 | 已修，用**新增迁移**修：`db/migrations/20261229070000_foundation_secrets_delete.sql` 加一条限制性策略（live 行只有 `prod_worker` 能删）。不改已有迁移；模板的追加迁移只许加法、不许 `drop policy`，所以用限制性策略和原来的放行策略同时生效 | 新迁移、`src/lib/db/rls.test.ts` | `rls.test.ts`："test_worker 对 e2e- 行有完整权限…"追加三条；"地基之后追加的迁移"（新迁移要过模板的 `safeMigration` 白名单） | `b6a452f` |
| F4 充值设置丢了提现费 | 已修。`NetworkConfig.withdrawFee`，只认十进制字符串 | `src/lib/adapters/exchange/parse.ts` | `exchange.test.ts`："充值与提现设置"两条（用 `follow-settlement` 场景的 Mock） | `99e6898` |
| F5 Privy 查用户不核对返回的账号编号 | 已修。返回的不是查的那个账号，就判 `wrong-user`，不批准 | `src/lib/adapters/privy/index.ts` | `src/lib/adapters/privy/privy.test.ts`（新）两条 | `6a05d52` |
| F6 转账候选缺字段被悄悄跳过 | 已修。任何一条候选缺交易编号、区块、金额、合约或区块时间，整页读不出，整次判"不可用" | `src/lib/adapters/chain/parse.ts` | `chain/chain.test.ts`："转账候选缺字段" | `12ce8f2` |
| F7 不返回整个窗口是否已最终确认 | 已修。返回值改成 `{ transfers, windowFinalized, fromBlock, toBlock }`。`windowFinalized` 要同时满足：最新块的时间不早于窗口结束、最终确认块不小于 `toBlock`、窗口里的候选都已最终确认。接线表 W-24 一行同步改了 | `chain/index.ts`、`docs/wiring.md`、`src/features/foundation/samples.ts`（`details.windows`） | `chain.test.ts`："整个窗口是否最终确认"；`foundation:chain-adapter` 追加 `windows` 断言 | `12ce8f2` |
| F8 从创世块查到最新块 | 已修（按仲裁照计划 3.1 实现）。先按区块时间把窗口换成块号：`fromBlock` 取时间不早于窗口开始的第一个块，`toBlock` 取时间不晚于窗口结束的最后一个块（窗口没结束就取最新块）。查找办法是插值，每两步夹一步二分保证收敛，结果按块号缓存；最多探 64 次，超过判"不可用"。在 3000 万个块里找两个边界，探的次数少于 20（二分要约 50 次）。为什么选插值：Base 出块均匀，几步就到；Arbitrum 一秒几个块、几个块同一个时间，二分保底照样收敛。窗口还没开始、或整个早于第一个块时不查转账。锁定场景的 Mock 怎么跟着改，见下面"夹具改动"①② | `chain/index.ts`、`src/lib/adapters/transport.ts`（Mock 区块时间线）、`docs/wiring.md`（场景约定"Mock 公链的区块时间"） | `chain.test.ts`："按区块范围查"三条（含 Arbitrum 式的块）、"Mock 公链的区块时间线"；原来的翻页三条改用新的假链；`foundation:chain-adapter` 追加"不再从 0x0 查起" | `12ce8f2` |
| F9 有效期不是字符串就当不限期 | 已修。没写有效期才算不限期；写了就必须是读得出、而且没过期的时间 | `src/lib/contracts/command.ts` | `contracts.test.ts`："只返回已核验、没执行、没过期的指令…"追加数字、空值、读不出三种 | `f901c55` |
| F10 跟投 test 开关不核对测试账号 | 已修。门槛证据加 `followTestAccount`（`FOLLOW_TEST_PRIVY_USER_ID` 是合规的 Privy 账号编号）；`test` 缺它就拒绝；`on` 不要求 | `src/runner/gates.ts`、`src/runner/admin.ts` | `gates.test.ts`："test 要登记了唯一的测试账号…"（新） | `f901c55` |
| F11 两张凭证提交时间相同，处理顺序随编号变 | 已修。`@reused-proof` 的提交和核验时间各往后挪 5 分钟，正常凭证一定先处理 | `e2e/fixtures/scenarios/follow-payout-verify.json` | `fixture-allocations.test.ts`："follow-payout-verify 的处理顺序"（新，在旧夹具上失败） | `b1dd175` |
| F12 预计时间不看半日市 | 已修。常规时段的开收盘取共享日历的 `open`、`close` | `e2e/support/follow.ts` | `e2e/support/follow.test.ts`（新）两条 | `b1dd175` |
| F13 `notify:heartbeat-body` 没看状态页 | **等发起人决定**（按这一轮的说明不改）。计划 4.7 要求"在状态页可见"，但状态页归 `console`，`notify` 在 `docs/modules.json` 里不依赖 `console`；两边矛盾，要改计划才能解，可选办法见上一节"需要你决定"第 1 条 | — | — | — |
| F14 交易验收只按 `trading.` 前缀认来源 | 已修。取行仍取全部 `trading` 任务写的行，这是故意的：等式断言不能放过别的任务多写的行。另外每一处都点名预期的任务，要求每一行都出自这些任务：买入是 `trading.buy`；按同一编号查单、补记成交是 `trading.buy` 或 `trading.recover`；对账、代币、公司行动是 `trading.reconcile`；试单是 `trading.trial`；确认卖出是 `trading.sell`；赎回卖出是 `trading.redeem-sell`。"什么都没写"的断言照旧看全部 trading 行，那样更严。帮手函数的签名要求每次调用都写明任务，漏写的 typecheck 过不去。审查的 repro 是一条 grep，现在的写法不再命中那一行字面量，但"仍按模块前缀取行"这一点是有意保留的，不是绕过 | `e2e/acceptance/trading.spec.ts` | 32 处调用都补了任务名；原断言一条没删、没放松。`trading` 还没交付，这份 spec 现在跳过，没跑过 | `b1dd175` |
| F15 读取契约说"别的范围靠行级权限读不到" | 已修。接线表 S-05 起 38 行如实改成：同为 `e2e-` 的别的运行靠查询条件 `scope = 运行编号` 不返回（测试角色看得到全部 `e2e-` 行）；生产角色读不到 `e2e-` 行、测试角色读不到生产 schema，这两条才是数据库权限。计划第 6 节同样的措辞要你改 | `docs/wiring.md`、`src/lib/db/rls.test.ts` | `rls.test.ts`："运行范围之间靠查询条件隔开，不是行级权限…"（新） | `8c9b754` |
| F16 记不下结果仍报成功 | 已修。写回失败时，这一轮报告里该任务记 `failed`、原因 `result-not-recorded`，生产入口以非零退出；库里仍是 pending（心跳按漏跑处理） | `src/lib/runner/run-cycle.ts` | `src/lib/runner/run-cycle.test.ts`（新）："runCycle 记不下结果"两条 | `f901c55` |
| F17 推迟、跳过都算本轮健康 | **部分修**。推迟（deferred）不再算做完，全部推迟也不健康，没有应跑的任务也不健康。跳过（skipped）仍算做完，理由：plan 1.4 写明"没有待处理项就跳过"（例如链上核对），这是查过、没有要做的事，属于"本轮该做的都做完了"；把它也算失败，平常日子心跳就永远发不出去。如果你认为跳过也不该算，改 `src/lib/runner/job-runs.ts#cycleHealthy` 一行即可 | `src/lib/runner/job-runs.ts` | `run-cycle.test.ts`："cycleHealthy"两条 | `f901c55` |
| F18 行情翻到 20 页上限仍返回成功 | 已修。还有下一页时第二源判 `pages-unfinished`（无法判断） | `src/lib/adapters/market/index.ts` | `src/lib/adapters/market/market.test.ts`（新）两条 | `b1dd175` |
| F19 预检只看网页连接，槽位不比代际 | 已修（CI 那一步待你移进 `.github/`）。`/api/debug/run?op=identity` 另返回后台连接的角色和项目；预检要求两条连接都是测试角色、都连着登记的测试项目。槽位模式（非 integration）下，槽位和代际要等于 `EXPECTED_PREVIEW_SLOT`、`EXPECTED_PREVIEW_GENERATION`，CI 里开了槽位却没给这两个值就中止。暂存的 `stage0/github/workflows/e2e.yml` 从 `preview-schema` 状态说明（`slot=… gen=…`）里取出这两个值传进来（取值的正则已在 bash 里核过）。判断逻辑拆到 `e2e/support/preflight.ts` 以便单测 | `src/lib/debug/run.ts`、`e2e/support/global-setup.ts`、`e2e/support/preflight.ts`（新）、`stage0/github/workflows/e2e.yml`、本文件第 3.1 节第 1 步 | `e2e/support/preflight.test.ts`（新）四条 | `1113db0` |

### 这一轮对锁定夹具、场景、用例的改动与理由（只追加或改正）

1. `foundation-mocks.json`：链 10、84532 各补一个最终确认块（`rpc eth_getBlockByNumber`）。原因：适配器现在先查区块时间，不补的话这两条链会在查块时就报"没写这个请求"，而锁定断言要的"超时""服务商报错"本该出在转账查询那一步。
2. `foundation-mocks.json`：链 8453 转账接口的第二页加上 `match: "pageKey":"page-2"`，只回给带这个 pageKey 的请求。原因：原来按请求次数轮换，第三次查询只能拿到第二页，不像真实服务商；改了以后每次查询都从第一页翻起。原断言（第一次请求没有 pageKey、第二次带 `page-2`）不变。
3. `chain-sample.json`：追加一条查询 `closed-window`（14:40 到 15:05，已结束、块都已确认）；原来五条不动。
4. `foundation:chain-adapter`：追加三条断言（转账查询都不从 `0x0` 起，已结束窗口找到 d101，各窗口的 `windowFinalized`）。
5. Mock 公链的区块时间线（`src/lib/adapters/transport.ts`）：场景只写了最终确认块时，Mock 把它当最新块、时间就是场景时钟，往前每块 15 分钟。锁定场景里转账的块号原本就只用来比"是否最终确认"（例如 `follow-claim` 里同一个 `0x10` 出现在不同时间），和时间对不上，所以没有改那些块号，只让窗口换得出区块范围。没有用"30 天均分"，是因为块太稀，短窗口里会一个块都没有，转账就查丢了。业务场景的转账、回执和最终确认块一个都没改。
6. `follow-payout-verify.json`：只把 `@reused-proof` 的提交与核验时间各往后挪 5 分钟（F11）。
7. `trading.spec.ts`：只给取行加上来源核对（F14），原断言不变。
8. `e2e/support/follow.ts`、`global-setup.ts`：判断更严（半日市、后台连接、槽位代际），没有放松任何检查。

### 验证

- `corepack pnpm verify`：`Test Files 33 passed`、`Tests 578 passed`；`LABELS ok rows=89`；`REQUIRED-TESTS ok cases=134 unverified=134`；`SPEC-LINT files=25 findings=0`。`node .ai/bin/contract-matrix.mjs`：`gaps=0`。
- 本机 e2e（开发服务器加 PGlite 套接字库，同上一节）：`foundation.spec.ts` 两个视口共 36 条，35 条一次通过；桌面的 `login-owner` 卡在开发服务器第一次编译时超时，和前两次一样，单独重跑两个视口 2/2 通过。`foundation:chain-adapter` 新加的断言、新的写入前预检（后台连接是 `test_worker`）都在这次运行里过了。
- 没验证的：暂存的 `ci.yml`、`e2e.yml` 改动要在 GitHub 上第一次跑才看得到；`trading`、`follow`、`notify` 的 spec 因为没交付都跳过了。

### 需要你决定（这一轮新增或更新）

1. **F13**：同上一节第 1 条，等你决定改计划（推荐方案见那里）。
2. **F17 的跳过算不算做完**：现在按 plan 1.4 算做完。你要更严，就改 `cycleHealthy` 一行。
3. **F15**：计划第 6 节服务端契约里的"别的范围的行读不到（行级权限）"要按接线表改成实际的机制。
4. 上一节"需要你决定"第 2 条（区块窗口）这一轮已经按仲裁实现，不再需要你决定。

### 第三次审查（第二次返修后）

> 来源：`local/review/stage-0/latest.md`（被审提交 `58930e0`，Codex，strict，结论 changes）。18 条必修全部经过仲裁、维持原判，编号沿用回执里的 F1～F18。照旧每条先确认（新用例在旧版本文件上失败），再修。按地基图，这是本次交付的最后一次返修。
> 分支：开工时协调者已经把 `origin/main` 合进 `stage-0`（合并提交 `4ed429e`，没撤销），带进了审查脚本的修复、CR-008 和并回后的 `docs/plan.md`。`stage-0` 仍比 `origin/stage-0` 多 22 个没推送的本地提交，所以照旧没有 `switch -C`，直接往后追加。

| 来源 | 结论 | 改了哪些文件 | 新增或改动的用例 | 提交 |
|---|---|---|---|---|
| F1 授权行只看格式，不看内容 | 已修。每一行还要对得上计划第 16 节：授权对象 `runner`、所需最小权限"交易密钥"、资源范围是 BTDR 而且不含"测试"、上限写出金额；操作分别含"自动买入""试单"（上限 ≤ 30）"赎回""V-11/全链路"（上限 ≤ 30）。写法写进了运行手册第 3 节 | `src/runner/gates.ts`、`docs/ops/runner-runbook.md` | `gates.test.ts`："编号对、内容却不是计划第 16 节那一行的不算"（新）；日期那条的行模板改成"自动买入" | `b695c6c` |
| F2 充值记录缺字段也计入 | 已修。缺充值编号、交易编号、币种或网络判待核实；不是 USDC 判待核实 | `src/lib/adapters/exchange/parse.ts` | `exchange.test.ts`："充值记录"两条 | `b695c6c` |
| F3 同额候选回执为 null 被跳过 | 已修。取不到回执（null 或不是对象）整次判"不可用"；回执在、只是核对不过，照旧跳过 | `src/lib/adapters/chain/index.ts` | `chain.test.ts`："取不到回执、分页游标形状不对"三条 | `f82c481` |
| F4 非字符串 pageKey 当成最后一页 | 已修。pageKey 只能没有、为空或是字符串，别的形状整页读不出 | `src/lib/adapters/chain/parse.ts` | 同上 | `f82c481` |
| F5 卖出不减成本 | 已修。普通卖出和赎回卖出都按平均成本同比例减剩余成本 | `src/lib/contracts/position.ts` | `contracts.test.ts`："卖出按平均成本减剩余成本；买入条件只收这一档自己的"（新） | `3ccee45` |
| F6 买入条件不分档 | 已修。只收这一档的条件；先锋仓两笔（scout-1、scout-2）都看 scout 档 | 同上 | 同上 | `3ccee45` |
| F7 公司行动分页只有 nextTime 也当读完 | 已修。只有一半分页信息、或 rows 不是数组，判"读不全"（malformed） | `src/lib/adapters/exchange/parse.ts`、`index.ts` | `exchange.test.ts`："公司行动分页"两条 | `b695c6c` |
| F8 部署自报 shared 就跳过槽位核对 | 已修。以 CI 的预期为准：给了预期槽位或代际（非 integration），部署却不是槽位模式，就中止 | `e2e/support/preflight.ts` | `preflight.test.ts`："槽位核对以 CI 的预期为准"两条 | `1fab8f9` |
| F9 预检的网页项目编号不按实际连接取 | 已修。`connectionProjects()` 直接用 `chooseWebConnection()` 和 `workerConnectionUrl()`，integration 不进槽位；`workerConnectionUrl` 改成可以传入环境 | `src/lib/debug/run.ts`、`src/lib/db/admin.ts` | `src/lib/debug/identity.test.ts`（新）三条。旧实现没有这个函数，按旧写法 integration 会报槽位项目，审查给的 repro 就是这个情况 | `1fab8f9` |
| F10 写回影响 0 行仍报成功 | 已修。`finish` 改不到那一行就当作没记下，任务记 `failed`、原因 `result-not-recorded` | `src/lib/runner/run-cycle.ts` | `run-cycle.test.ts`："写回没报错、但一行都没改到：同样记失败"（新） | `612d546` |
| F11 400 人上限有并发漏洞 | 已修。拆出 `admitAccountTx`：先按范围取事务级咨询锁（`pg_advisory_xact_lock`），再计数和新增，同一范围的登记串行进行。PGlite 只有一个会话，并发本身测不出来，单测只核对"先取锁再计数"和上限照常生效；串行靠的是 PostgreSQL 咨询锁的语义 | `src/lib/auth/session.ts` | `src/lib/auth/admit.test.ts`（新）两条 | `612d546` |
| F12 倒挂报价仍返回成功 | 已修。买价高于卖价判 `crossed`；买卖价相等照常 | `src/lib/adapters/market/parse.ts` | `market.test.ts`："参考报价"两条 | `5c5b7a7` |
| F13 无外呼样板没走邮件和心跳 | 已修。`noEgress` 发三封邮件（Mock 依次给出已发出、明确失败、结果不明），心跳 ok、fail 各发一次（"OK" 算送到，"OK (not found)" 不算）。样板抛错记进 `details.errors`，不算 ran，任务记失败。`no-egress` 场景追加 mailer、heartbeat 两个 Mock | `src/features/foundation/samples.ts`、`e2e/fixtures/scenarios/no-egress.json`、`e2e/acceptance/foundation.spec.ts` | `foundation:no-egress` 追加四条断言；`samples.test.ts`："noEgress"（新） | `7559a81` |
| F14 心跳失败在状态页可见没有证明 | 已修，按 CR-008（发起人 2026-12-29 批准）：`console:status` 的场景按 W-04 的形状预置一条心跳送达失败的状态级通知，用例追加"异常里显示送达失败"（`status.deliveryFailed`），标题照新计划补上这一句；`notify:heartbeat-body` 标题照新计划改成"…记为心跳失败，并写入一条状态级通知"，不打开状态页（原来就没有页面断言），保留"记为失败""心跳端点被请求过""一条状态级通知"。`required-tests.json` 给 `console:status` 加 W-04（intent 仍是 plan）；接线表 W-04 的消费者用例加 `console:status`。用例数仍是 134 | `e2e/acceptance/console.spec.ts`、`notify.spec.ts`、`e2e/fixtures/scenarios/console-status.json`、`e2e/support/required-tests.json`、`docs/wiring.md` | `console:status`（追加）、`notify:heartbeat-body`（改标题和注释） | `777389b` |
| F15 `follow:moved-in` 空数组也能过 | 已修。三个拒绝变体先断言确实写了待核实记录（长度 > 0），再看状态 | `e2e/acceptance/follow.spec.ts` | `follow:moved-in`（追加） | `5f84925` |
| F16 `console:sell-confirm` 不看有效期 | 已修。读回这条建议的 `valid_until`，断言页面按美东时间 `YYYY-MM-DD HH:mm` 显示出来。这个写法原来没有约定，地基在接线表"场景约定"里定了，帮手函数是 `e2e/support/time.ts` | `e2e/acceptance/console.spec.ts`、`e2e/support/time.ts`（新）、`docs/wiring.md` | `console:sell-confirm`（追加）；`e2e/support/time.test.ts`（新） | `5f84925` |
| F17 每日上限场景没有赎回 | 已修。追加一件赎回通知 `redeem-a`（排在 pause-a 和 payout-a 之间）；白天应发 23 封改正为 24 封，"照发"的列表加上 `redeem-a`；标题里的"25 件"改正为"26 件"。原因：第 20 封之后要四类例外各一件，用例原来还断言了两件其余类（other-a、other-b），20 + 4 + 2 = 26，25 件放不下又不删断言。计划 4.7 写的"25 件"要你同步 | `e2e/fixtures/scenarios/notify-daily-budget.json`、`e2e/acceptance/notify.spec.ts` | `notify:daily-budget`；`fixture-allocations.test.ts`："notify-daily-budget 的四类例外"（新，在旧夹具上失败） | `5f84925` |
| F18 分服务请求数没有按轮记下 | 已修。`runCycle` 按轮算出各服务的实际请求数和被挡下的次数，写进报告，生产入口打印到日志；`live` 范围另落库一行（任务名 `foundation.request-counts`，expected 为假，心跳和漏跑判断都不看它）。e2e 范围不落库，因为锁定用例 `foundation:cleanup` 按行数断言，而且 e2e 全是 Mock，真实请求数恒为 0 | `src/lib/runner/run-cycle.ts`、`src/lib/adapters/http.ts`（`egressCountsSince`）、`src/runner/main.ts` | `run-cycle.test.ts`："每轮记下各服务的请求数"两条（新） | `4720deb` |

suggest 项这一轮没做。

### 这一轮对锁定夹具、场景、用例的改动与理由（只追加或改正）

1. `console-status.json`：追加一条 `notifications`（level `status`、template `heartbeat-failed`、status `pending`），照 CR-008。
2. `console.spec.ts`：`console:status` 追加一条断言并补标题（CR-008）；`console:sell-confirm` 追加有效期显示的断言（F16）。
3. `notify.spec.ts`：`notify:heartbeat-body` 只改标题和注释（CR-008），断言没变；`notify:daily-budget` 23 改正为 24、例外列表加一件、标题 25 改正为 26（F17）。
4. `notify-daily-budget.json`：追加 `redeem-a`，生成时间 `~clock-2190s`，在 pause-a 和 payout-a 之间，所有通知的生成时间互不相同。
5. `no-egress.json`：追加 mailer、heartbeat 两个 Mock（F13）。
6. `foundation.spec.ts`：`foundation:no-egress` 追加四条断言（F13）。
7. `follow.spec.ts`：`follow:moved-in` 追加"确实写了记录"（F15）。
8. `required-tests.json`：`console:status` 的 contracts 加 `W-04`（CR-008）；用例数不变。

### 验证

- `corepack pnpm verify`：`Test Files 36 passed`、`Tests 602 passed`；`LABELS ok rows=89`；`REQUIRED-TESTS ok cases=134 unverified=134`；`SPEC-LINT files=27 findings=0`。`node .ai/bin/contract-matrix.mjs`：`gaps=0`。`corepack pnpm secrets`、`node scripts/check-stage0.mjs` 都通过。
- 本机 e2e：`foundation.spec.ts` 两个视口共 36 条，35 条一次通过（含改过的 `foundation:no-egress`，以及新的预检后台身份核对）；桌面的 `login-owner` 仍是开发服务器第一次编译时超时，单独重跑两个视口 2/2 通过。
- 没验证的：`console`、`notify`、`follow` 的 spec 因为没交付都跳过了，这一轮改的锁定断言只核对了"写得出、场景灌得进、lint 和登记对得上"；暂存的工作流改动要在 GitHub 上跑。

### 需要你决定

1. 计划 4.7 `notify:daily-budget` 的"25 件"要改成"26 件"（F17，理由见上表）。
2. 接线表"场景约定"新定了页面时刻的写法（美东时间 `YYYY-MM-DD HH:mm`，F16）；`console` 实现时照这个写，你要别的写法就改约定和 `e2e/support/time.ts`。
3. 上一节的第 2、3 条（F17 的跳过算不算做完；计划第 6 节 S-05 起的措辞）仍然有效。

## 9. 第四次审查（第三次返修后）：升级到人工（模式 needs-human）

### 9.1 发生了什么

- 工作流 `foundation-delivery` 的 `review` 节点审了 `stage-0` 头 `ab60378`（相对 `main` 的 `c29629f`，398 个文件），用的是更严清单（strict），审查者 Codex，结论 **changes**：15 条必修、7 条建议（建议全部为 deferred）。
- `review-run.mjs` 的 `escalates()`：更严清单已经在两个不同的被审提交上给过 changes，于是退出码 12，图走 `review_escalate → prepare_human`，模式记为 `needs-human`。这一轮**没有**跑 `repro_check` 和仲裁，也没有进 `fix`。
- 和 AGENTS.md 第 5 节的熔断一致：这次交付已经修过三轮（"第一轮审查返修"、"第二次审查"、"第三次审查"三个小节），按 3.1c 的 B 类规则"修两轮仍不过才找你"，现在要你决定。
- 原文在 `local/review/stage-0/latest.md` 和 `local/review/stage-0/r3/`（`receipt.json`、`result.md`），都在 Git 忽略的 `local/` 里，没有发到外面。

### 9.2 观察

1. **15 条必修的 repro 在 `ab60378` 上都能复现。** 我在这台机器上逐条只读地跑了一遍：11 条用 `node` 的断言失败（F1–F9、F11、F14）；用 `rg` 的四条（F10、F12、F13、F15）改用同样的正则 `grep` 核对，都命中审查说的那一行（F13 是 `deploy.sh` 里没有回退下限的核对，`rollback.sh` 里有）。这只证明"代码确实是这样"，**还没有逐条对照计划核实是不是违反计划**，下一轮修之前要先做。
2. **按性质分组：**

   | 组 | 条目 | 说明 |
   |---|---|---|
   | 地基代码 | F1（授权上限只取第一个数）、F2（中间价提前舍入到分，2.99/3.00 算出 3.06）、F3（回执缺日志被当成核对不过而跳过）、F10（Privy 登录固定用 `live` 范围）、F11（`shortReason` 会带出短动态码）、F14（写入前体检不核对完整的适配器名单） | 都在 `stage-0` 可写范围内，改动小，可以照"先写在旧代码上失败的用例再修"处理 |
   | runner 运维脚本 | F12（`systemctl stop … \|\| true` 吞掉停机失败）、F13（`deploy.sh` 不核对跟投回退下限） | 门槛是 G2-prod；改动小 |
   | 报告 | F15（3.1 节第 4 步把 Privy 测试变量写成所有 Preview 分支可选） | 只改文档 |
   | trading 的锁定验收和场景 | F4（`byTrading` 先要求全部订单出自赎回任务，会拒掉正确的买单）、F5（第二天没有 30 分钟内的扫描回执）、F6（到期场景的报价已经 330/630 秒）、F7（试单门只给了 scout-1）、F8（`trading-pool` 没有确认卖出那一步）、F9（全链路在运行中直接预置指令、赎回和一次性编号） | 都在 `e2e/acceptance/`、`e2e/fixtures/`，只能"只追加或改正"。不修的话，`trading` 板块的正确实现会被这些锁定用例拒掉，到时只能按 `spec_suspect` 搁置 |

3. **F4 是返修引出来的。** 它来自第二次审查 F14 的修法（`b1dd175`，给取行加上来源核对）。其余 14 条都落在前几轮没审到的地方（trading 场景、runner 脚本、Privy 登录范围），不是旧问题没修好。
4. **收敛得慢。** 每轮的必修数：E1 两次 22、20（含建议），工作流第 1～3 轮 19、18、15。审查一次看 398 个文件，每轮抽到的地方不同。照这个趋势，再修一轮也可能还是 changes。
5. **这台服务器的非交互 shell 里没有 `rg`**（`bash -c` 里退出 127；交互 shell 里的 `rg` 不是系统命令）。审查的 repro 写成 `! rg …` 的，没有 `rg` 时会**假通过**。下一轮跑 `repro_check` 之前要先装 ripgrep，否则 F10、F12、F15 会被误判成"复现不了"。
6. **这次返修在驾驶舱外运行，`gh` 读不到本项目的令牌。** 只读的 `gh pr view 17` 返回 HTTP 401（没打印令牌）。（协调者更正，2026-12-29）原因不是机器账号的令牌过期：本项目的机器账号令牌只经驾驶舱服务的 systemd drop-in 注入（D-exit"服务的 GitHub 令牌换成了机器账号的"），这次返修因驾驶舱不能在已有 `origin/stage-0` 上开工作流，改在服务器上直接运行，`gh` 落到了 `agent` 默认的另一个账号上，那份令牌已失效、也不属于本项目。不要在服务器上重新 `gh auth login`（那是几个项目共用的环境）。推送和更新 PR #17 改由协调者在发起人本机用发起人的 GitHub 登录做。
7. **分支状态：** 本地 `stage-0` = `ab60378`，比 `origin/stage-0`（`75aa149`）多 33 个提交，全部没推送，落后 0 个；已经包含 `origin/main` 的 `c29629f`。工作树里只有这一节的改动，没有改写任何提交。

### 9.3 要你决定的事

**要不要越过熔断，再修一轮。**

- **(a) 推荐：批准再修一轮，只修 r3 的 15 条必修。** 理由：15 条都能复现，大多是小改动；trading 那六条是锁定用例，现在不修，`trading` 板块开工时一定会卡住（锁定用例只有地基或勘误 PR 能改），代价更大。做法：
  1. 先装 ripgrep（9.2 第 5 条）；`gh` 的 401 见 9.2 第 6 条的更正，不用续令牌。
  2. 每条先对照计划节号核实（2.1、2.6、4.5、第 6 节、第 9 节、第 11 节、第 16 节），不是问题的写明理由，不硬改；是问题的先写在旧代码上失败的用例，再修。
  3. trading 锁定文件只追加或改正，逐条写进报告；F4 要恢复成"先按业务对象分开，再严格核对各自来源"，F14 的严格程度不放松。
  4. 修完重跑 `verify` 和 `review`。**再给 changes 就不自动修了**，改为你逐条判：接受为审查遗留（`suggest` 台账），或者留到 `trading` 开工前作锁定测试勘误（B 类 `locked-test-erratum`）。
- **(b) 部分批准：** 现在只修地基代码、脚本和报告（F1–F3、F10–F15），trading 的 F4–F9 记为审查遗留，等 `trading` 开工前单独开勘误 PR。好处是这一轮改动小、重审更快；坏处是 F4–F9 迟早要改，而且合进 `main` 之前审查多半还会因为它们给 changes。
- **(c) 不批准（暂缓）：** `stage-0` 保持在本地这个状态，不推送、不合并。

### 9.4 不批准时批次怎么继续

- 地基不合进 `main`，计划里的业务板块都依赖地基，**第一批一个都不能提交**；`ledger.sh` 不用续做。
- 不依赖地基合并、现在就可以做的：前几节"需要你决定"里还开着的几条（计划 4.7 的"25 件"改"26 件"；计划第 6 节 S-05 起的措辞；F17 的跳过算不算做完）；装 ripgrep；第 6 节说的"在你自己的终端（不带 `GH_TOKEN`）跑 `.github/scripts/test`"；想好 `install.sh` 要用的 `CODEX_VERSION`。
- 第 3 节里依赖地基代码的步骤（`bootstrap-test`、把 `stage0/github/workflows/` 移进 `.github/`、预览上的地基 e2e）要等地基合进 `main` 以后再做。

### 9.5 E2 交接（你决定以后）

1. 在服务器上装 ripgrep（`gh` 不用重新登录，见 9.2 第 6 条的更正）。
2. 选 (a) 或 (b)：把决定和范围写进 `docs/decisions/foundation.md`（或者在任务说明里写明），然后用同一个任务名续做 `foundation-delivery`。这条人工单就是授权依据，没写的范围不算批准。续做的会话照旧：`git fetch origin`，因为本地比 `origin/stage-0` 多 33 个提交，**不执行** `git switch -C stage-0 origin/stage-0`，直接在 `ab60378` 之后（加上本节这次提交）往后追加。
3. 修完、`corepack pnpm verify` 全绿、审查 approve 以后，图照常推送、复用草稿 PR #17、`submit-local` 交回执，然后按第 3 节走 E2、E3。高保障档，地基由你合进 `main`。
4. 选 (c)：什么都不用做。9.4 的可做项可以先做；以后改主意，从第 2 步开始。

## 人工单

- 类别：B（地基交付：更严清单审查修了三轮仍是 changes，审查脚本升级，退出 12）
- 待决定事项：要不要越过熔断，让 `stage-0` 再修一轮，修第 3 轮审查（被审提交 `ab60378`）的 15 条必修；还是只修其中的地基代码，或者暂缓
- 推荐：(a) 批准再修一轮，范围只限这 15 条，每条先对照计划核实；trading 锁定文件只追加或改正；再给 changes 就不自动修，改由你逐条判（见 9.3）
- 证据：`local/review/stage-0/latest.md`、`local/review/stage-0/r3/receipt.json`（strict，changes，退出 12）；15 条 repro 在 `ab60378` 上都能复现（9.2 第 1 条，`rg` 那四条用 `grep` 核对）；本地 `stage-0` 比 `origin/stage-0` 多 33 个提交，由协调者推送（`gh` 的 401 见 9.2 第 6 条的更正）
- 最迟决定时间：没有外部截止时间；建议 2026-12-31（UTC）前决定，因为不决定的话第一批一个板块都不能提交
- 暂缓时继续项：前几节还开着的计划措辞决定（4.7 的 26 件、第 6 节 S-05、F17 的跳过）；装 ripgrep；在自己的终端跑 `.github/scripts/test`；准备 `CODEX_VERSION`（见 9.4）
- 恢复条件：ripgrep 已装；决定和范围写进 `docs/decisions/foundation.md` 或任务说明；然后用同一个任务名续做 `foundation-delivery`（见 9.5）
- 撤销办法：这次修复只在 `stage-0` 上追加提交，在你合进 `main` 之前都不生效；不想要哪一处，在 `stage-0` 上 `git revert` 那几个提交（不改写历史），或者放弃这轮修复，回到 `ab60378` 加本节这次提交的状态再决定

## 分块通查与七线返修

### 这一轮怎么做的

1. **通查（只读）**：Codex 把地基（被审提交 `8c7fce9`）分成七块各查一遍，结果在服务器的 `audit/a1-result.md`–`a7-result.md`，不在仓库里。七块合计 184 条必修。
2. **七线返修**：七个 Claude 会话各修一块，都从 `cd23918` 开出 `stage0-fix/a1`–`a7`，只许改自己那块。第三次审查（`r3`）里还开着、落在各块的必修并进同一份清单去重。七条分支已按顺序合进 `stage-0`（`454115f`–`5feeec3`）。逐条结论在 `docs/stage0-fixes/a1.md`–`a7.md`。
3. **收尾（本轮）**：从 `5feeec3` 起只追加提交。
   - 逐份处理各报告的"需要别的线配合"和标了"部分修"的条目。几条线提到同一处的统一成一种做法（例如限速跨轮统一用状态文件，`trading:trial-gate` 不动锁定用例、场景补变体，跟投截止补一个决策事务里调用的契约）。
   - 修掉七线合并后出现的问题，跑完整的 `verify` 到全绿。
   - 逐条明细、每条的理由和提交号都在 `docs/stage0-fixes/closeout.md`，这里不重复。

### 七块各修了多少

| 块 | 范围 | 必修 | 七线各自修完 | 收尾后还开着 |
|---|---|---|---|---|
| a1 | runner、部署与定时任务 | 30 | 29 已修，1 需要配合（F25） | 0 |
| a2 | 各家服务的适配器 | 30 | 28 已修，2 部分修（F22、F24） | 0 |
| a3 | 钱、持仓与跟投的计算 | 21 | 20 已修，1 需要决定（F19） | 1（F19） |
| a4 | 数据库权限、登录与页面 | 17 | 12 已修，5 部分修 | 2（F5 主键要不要含 scope；F8 真实链路令牌门槛要改模板） |
| a5 | 测试支撑与锁定用例 | 30 | 17 已修，9 部分修，4 需要配合 | 4（F1、F11；F20 的暂停显示名；F27 的最坏预留算法） |
| a6 | 交易和跟投的测试场景 | 30 | 22 已修，4 部分修，4 需要配合 | 3（F6 同 a5 F11；F23；F25） |
| a7 | 其余板块的测试场景 | 26 | 15 已修，9 部分修，1 需要配合，1 不是问题（F24） | 0（F23 顺带发现的 `notify:fallback` 期望列在下面） |

"还开着"的都在下面"需要你决定"里。

### 收尾处理了哪些"需要别的线配合"

- **适配器与页面**：
  - 页面 CSP 改为按请求 nonce（新增 `src/proxy.ts`，a2 F24）。
  - 公链回执不分 Mock 与真实一律严格核对，场景回执补齐字段（a2 F26）。
  - Mock 公链能写高于最终确认块的链头（a6 F24）。
  - 充值文档样例补地址（a2 F6）。
  - EDGAR 正文按 `Content-Length` 核对长度（W-16）。
- **runner 与环境**：
  - 限速冷却跨轮统一用状态文件，runner 单元显式设路径（a1 F25 = a2 F8）。
  - 运行手册按 a1、a2 的改动更新。
  - 恢复指令的 `pauseSeenAt` 写进指令契约，只认页面上真列过的暂停时刻（a1 #3）。
  - `/api/health` 报网页和后台的项目编号（a1 F28、a4 F7 统一一种取法）。
  - 写入前预检按 plan 第 6 节成对核对数据库角色（a4 F13）。
  - `/api/debug/real-chain` 的查询绑定范围（a4 F14）。
  - `.env.example` 两处说明。
- **地基样板**：
  - 样板真的调用接线承诺的入口：W-16、W-21、W-22、W-25、W-32、W-34（a5 F7）。
  - 表读写补"不合契约就拒绝"的一半（a5 F8）。
  - `foundation.spec.ts` 相应追加核对。
- **交易与跟投**：
  - `trial-gate`、`pool-allocation` 的用例和场景统一（a5 F14、F15 与 a6 F4、F5）。
  - `trading:cap` 追加最低下单金额的核对（a6 F9）。
  - 跟投截止在决策事务里做，新增 `closeLockOnFirstMet`（a5 F24、a6 F20）。
  - 场景步骤能真的切换模式（a6 F30）。
- **其余板块的锁定验收**：按 a7 的 13 条要求，以及 a5 的 F27、F28、F29 追加或改正核对。邮件读回带事件键（`MailMessage.events`）。
- **文档**：
  - 接线表新增"契约补充"一节，记 W-09、W-10、W-15、W-21、W-24、W-25、W-29、W-33 的接口变化、样板的证明位置和跟投截止；"场景约定"补中断点、逐档容器、邮件事件键、链头。
  - 决策文件登记七线和收尾的小决定，以及它们取代的前几轮决定。
- **七线合并后出现的问题**：
  - typecheck 1 处。
  - a2 的测试复核跟不上 a1 改的暂停读法，7 条下单用例红。
  - 限速间隔按放行时刻算，第一下慢时两次发出相隔不到间隔。
  - a1 的用例里假连接串让密钥扫描红。
  - 都已修，见 `closeout.md`。

锁定验收、夹具、场景这一轮只追加或改正，没有删断言、没有放松期望值。改正的几处都写了理由，例如 `console:status` 按新场景精确计数，`facts:budget` 并发改为先灌种子再同时跑。

### 验证

- `corepack pnpm install --frozen-lockfile && corepack pnpm verify`：全绿。`Test Files 62 passed`、`Tests 1133 passed`；`LABELS ok rows=89`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=31 findings=0`。
- `node .ai/bin/contract-matrix.mjs`：`gaps=0 todo=0 unresolved=0`。`corepack pnpm secrets` 通过，`node scripts/check-stage0.mjs`：`problems=0`，`corepack pnpm build` 通过。
- 没做的：
  - 没起开发服务器，没跑 e2e。业务板块的 spec 按交付开关跳过，这一轮追加的锁定断言要等各板块交付后由 CI 实跑。Privy 登录页在 `'strict-dynamic'` 下能否正常加载，要等预览上的 e2e 确认。
  - 没按 3.2b 重跑审查。
  - 没有推送，没用 GitHub 写命令。推送和更新 PR #17 照 9.2 第 6 条的更正，由协调者在你本机做。

### 需要你决定

1. **规则版本要能区分 V-13 前后（a3 F19）。**
   - 冲突：plan 4.4 CR-007 要求从决策的规则版本查得出当时有没有 V-13 记录；锁定的 `rules:once-a-day` 一带（`e2e/acceptance/rules.spec.ts:18`）要求带 V-13 的决策仍写 `"rules.v1"`。
   - 推荐 (a)：不动锁定用例，`src/lib/policy/rules.ts` 加派生的 `revision`（无 V-13 为 `rules.v1`，有为 `rules.v1+v13-<编号>`），`rules` 写决策时把它记进 `results` 的附加字段，`activeDecision` 比对修订号。
   - 理由：两头的要求都满足，不用改锁定测试。另一条路是 (b) 直接改版本号并改锁定用例，要你批准。
2. **地基表的主键要不要含 scope（a4 F5）。**
   - 推荐：先不做。
   - 理由：实际会撞的路已经堵上（场景种子的 `id` 只许 `"@名字"`，按范围推导），`rls.test.ts` 也拦住了以后的表拿业务编号作主键。要真改，只能改第一份迁移（规范禁止）或走附录 B.5 的破坏性迁移，代价大于收益。
3. **证明门禁的时点（a5 F1，`.ai/` 与手册）。**
   - 问题：现在的 `.ai/bin/required-tests.mjs#runProofs` 要求业务板块提供的 14 条证明在地基交付时就通过，而业务开关按 B.4 必须关着，初次地基过不了 8b。
   - 推荐：8b 只要求提供者是 `foundation` 的证明和全部 `foundation:` 用例；业务板块提供的证明在该板块交付时由 `check-delivered` 核对。
   - 理由：符合 plan 第 6 节"证明按提供者归属"。这是改护栏，要你在 `main` 上改。
4. **`trading:follow-chain` 经真实入口提交（a5 F11 = a6 F6）。**
   - 问题：plan 4.5 要求"只预置起点"，现在场景在中途预置了指令、动态码、赎回和一次性编号。场景机制只能跑任务，改成经页面和接口提交要连锁定用例一起重写，而跟投登记、"已转入子账户"、赎回签名的接口形状要等 `console`、`follow` 定下来。
   - 推荐：`console`、`follow` 交付后、`trading` 开工前，开一个锁定测试勘误，按它们的真实路由重写这条用例，同时删掉场景里的中途预置。`trading` 依赖这两个板块，那时路由都在。
5. **`follow:moved-in` 的 `used` 变体（a6 F23）。**
   - 问题：锁定用例要求为一条已入账的充值记录再写一行 `pending_review`，和 `follow_deposits` 的 `unique (scope, binance_deposit_id)` 冲突。
   - 推荐：改正锁定用例，`used` 变体改为核对登记 `@claim-a` 变为 `pending_review`、原有的 `dep_0101` 入账行不变、没有入账流水、有一条通知；不改迁移。
   - 理由：同一笔币安充值只该有一行，唯一键是对的。要改锁定用例，所以由你定。
6. **`follow:claim` 的"常规时段"和 `follow-*` 的公链时间线（a6 F25，a7 #14 后半）。**
   - 问题：场景时钟必须是 `now`（登记时间取数据库时间），结果因此取决于 CI 什么时候跑。合成时间线里转账块号和时间对不上，Mock 也不按范围回应。
   - 推荐：一起改。`e2e-` 范围里登记时间取场景时钟，`follow-claim` 改成固定的常规时段时钟（例如 2027-02-03T15:00:00Z），锁定用例用固定时刻算 `expectedEta`，公链按固定时钟写明各块时间和转账所在块。
   - 理由：只改一头两头都会坏；要动锁定用例和登记时间的来源。
7. **`trading-cap` 的 `unsettled` 变体验什么（a6）。**
   - 问题：只有发起人的钱、期初正好是上限时，"未到账的卖出款不能用"永远不会是最紧的那条；而且这个变体账实本身不符（账本 1000、交易所 350），正确实现会停下而不是买 16 股。
   - 推荐：保留锁定的 16 股，把变体改成发起人入金低于上限（例如入金 350，买 300，卖出所得 300 未到账）。
   - 理由：账实一致，且只有这条规则能把股数压到 16（算上未到账的会买 112 股）。计划没写"入金低于授权上限"算不算正常状态，要你确认。另一条路是改用待核实的跟投款。
8. **暂停级别的显示名（a5 F20 的一部分）。** 计划第 14 节的名称表没有"无、停买、全停"的显示名，锁定用例只能用名称表里的文字。
   - 推荐：在名称表补这三个名字（例如"正常""停买""全停"），重新生成 `e2e/support/labels.md` 后，在 `console:status` 追加"运行模式那一块显示停买"。
9. **`notify:fallback` 的状态一行（a7 #13）。**
   - 问题：a7 把事件时刻写死以后，按 plan 4.7，e1、e2、e3 在 s2 都用满了 2 次，锁定的"`failed` 恰好是 e1、e3、e4"按哪种读法都过不了正确实现。
   - 推荐：改正为 `failed` 只有 e4、`given_up` 是 e1、e2、e3，并在接线表写明"同一事件用满 2 次记 `given_up`"。
   - 理由：计划写"同一事件最多 2 次，之后只留在状态页"，表结构里本来就有 `given_up`。按投递尝试逐轮核对的部分已经追加，这一行没动。
10. **取数的最坏预留怎么算（a5 F27）。**
    - 问题：plan 4.3 只写"按最坏费用预留"。`facts:budget` 并发分支的"真的发出过调用"取决于剩下的 0.60 美元够不够一次最坏预留。
    - 推荐：在接线表定下 Claude 单次最坏费用的算法，例如（提示词 token 上限 + `max_tokens`）× 标价，再把场景剩余额度设在一次到两次之间，让两份并发里恰好一份能发。
11. **备份用哪条连接（a1 #5）。**
    - 问题：备份照旧用 `WORKER_LOCK_DATABASE_URL`，和 plan 第 9 节"只用来取锁"的字面不一致。恢复已改为在提示下输入，不再用它。
    - 推荐：给 runner 另配一条只读的直连串，只给 `backup.sh` 用。
    - 理由：守住"取锁那条只用来取锁"，备份只需要读。这是新密钥，要你配。
12. **需要地基变更（受保护路径，你在 E2 时改）：**
    - (a) 把 `stage0/github/workflows/e2e.yml` 移进 `.github/` 时，`.github/scripts/test/workflow-shape-cases.mjs` 里"e2e.yml 的新步骤"几条要跟着更新（a4 #6）。（第 11 轮审查 F1 起作废：暂存工作流已改成不动 `deploy` 作业，可信用例原样全过，不用改护栏。）
    - (b) 场景里的真实适配器改成凭真实链路令牌放行要改 `.ai/bin/real-chain.mjs`（a4 F8）。推荐不改，保持现在"只限 EDGAR、只限两个样板、只限开了真实链路的 sandbox 预览"的收窄。
13. **前几节还开着的：** "第一轮审查返修"下各小节的"需要你决定"里，第 6 节 S-05 起的措辞、F17 的跳过算不算做完仍等你定。计划 4.7 的"25 件"改"26 件"已由 CR-009 并进计划（`docs/plan.md` 第 674 行），不再需要决定。

## 发起人决定后的返修

发起人 2026-12-29 对上一节"需要你决定"的 13 条和第四轮审查（`local/review/stage-0/r4/receipt.json`）的 7 条必修回复"全部照推荐"。这一轮从合进 `origin/main`（带进 CR-010）的 `abc4ed4` 起只追加提交，没有改写已有提交，也没有撤销那个合并。每件都是先确认问题还在、再改、再补用例。锁定验收、夹具、场景只追加或改正，没有删断言、没有放松期望值，改正的地方都在旁边写了理由。小决定和撤回办法记在 `docs/decisions/foundation.md`"发起人决定后的返修"。

### 照推荐改了的（A 组）

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| 1 | 规则版本区分 V-13 前后（第 1 条，a3 F19） | 不动锁定用例。`ruleRevision` 派生修订号：无 V-13 为 `rules.v1`，有为 `rules.v1+v13-<披露编号>`；`loadRules()` 带 `revision`。`rules` 写决策时在 `results` 每一条写附加字段 `ruleRevision`，`decisions.rule_version` 照旧是 `rules.v1`。`activeDecision` 第四个参数改为修订号，按它比对；没写修订号的旧行按 `rule_version` 算；各条不一致、只写一部分、和版本对不上的读时抛错。`Decision` 多了 `ruleRevision`；接线表"契约补充·W-08"写明 | `src/lib/policy/rules.ts`、`src/lib/contracts/decision.ts`、`src/lib/contracts/samples.ts`、`docs/wiring.md` | `policy.test.ts`"修订号从 V-13 记录派生……"；`contracts.test.ts`"有效决策按规则修订号比对……" | `2fa11cd` |
| 2 | 地基表主键不含 scope（第 2 条，a4 F5） | 维持现状，不改 | — | — | 记在决策文件（`0c34d23`） |
| 3 | `follow:moved-in` 的 `used` 变体（第 5 条，a6 F23） | 改正锁定用例：`used` 从三变体循环里拿出来单独核对。登记 `@claim-a` 变为 `pending_review`；`dep_0101` 只有原来那一行（别人的登记、`fixture` 写的、100.000000、`credited`）；没有入账流水；`follow.commands` 写了恰好一条通知。不改迁移。理由：`follow_deposits` 的 `unique (scope, binance_deposit_id)` 不许为同一笔充值再写一行，原断言"本任务写的充值记录非空且都是待核实"对正确实现不可能成立；改正后"待核实"落在登记上，通知数从"大于 0"收紧为"恰好 1" | `e2e/acceptance/follow.spec.ts`、`src/lib/debug/scenarios-a6-follow.test.ts` | `follow:moved-in`；前提单测"锁定用例核对 @claim-a 变为 pending_review……" | `0c34d23` |
| 4 | `follow:claim` 的常规时段与 `follow-*` 的公链时间线（第 6 条，a6 F25、a7 #14 后半） | `e2e-` 范围的登记时间取场景时钟：`src/lib/debug/run.ts` 每次跑场景把时钟记进 `e2e_runs.refs` 的 `"~clock"`，`src/lib/contracts/follow.ts#claimRegisteredAt` 读出，`follow` 的登记接口写 `coalesce(它, now())`；`live` 仍由数据库 `now()` 写。不加列、不改迁移。`follow-claim` 时钟改为 2027-02-03T15:00:00Z（周三美东 10:00）。锁定用例改用 `expectedEta(30, CLAIM_AT)`，并追加核对登记时间等于这一刻。Mock 公链加"固定时间线"（`"mock timeline"` 键）：块 n 的时间 = 创世 + n × 15 分钟，不随步骤时钟漂移；按请求的块范围回应转账；转账时间必须等于所在块的时间。`follow-claim` 各块与转账：0x2b 14:30（窗口前）、0x2d、0x2e（同额两笔、非原生）、0x2f（别的地址）、0x30 15:45（正确的那笔）、0x32 16:15（窗口后）。各步时钟按"最终确认要追上窗口结束（16:00）+ 约 30 分钟"往后挪，明细见决策文件。`follow-claim-once`、`follow-payout-verify` 同样改成固定时间线。没写这个键的场景行为不变 | `src/lib/adapters/transport.ts`、`src/lib/contracts/follow.ts`、`src/lib/debug/run.ts`、`e2e/acceptance/follow.spec.ts`、`e2e/fixtures/scenarios/follow-claim.json`、`follow-claim-once.json`、`follow-payout-verify.json`、`docs/wiring.md` | `follow:claim`；`transport.test.ts`"Mock 公链：固定时间线"四条；`run.test.ts`"e2e- 范围的跟投登记时间取场景时钟"；`scenarios-a6-follow.test.ts`"follow-claim：固定时钟上的公链时间线"六条 | `d46db2b` |
| 5 | `trading:cap` 的 `unsettled` 变体（第 7 条、审查 F6） | 保留锁定的 16 股。变体改为发起人只入金 350（CR-010：少于授权上限属正常），时钟 2027-01-08T16:00:00Z。确认仓这一轮 01-07 已买 98 股，花 300.00（成交 3.05，手续费 1.10）；01-08 15:10Z 主动卖出，所得 300.00（成交 3.07，手续费 0.86），当天未到账。账本 350.00 = 交易所可用 50.00 + 未到账 300.00，账实一致。本笔剩余 100、授权剩余 700、可用现金 50：只有现金这一条最紧，买 16 股；把未到账的也算进去会买 32 股。这一单是确认仓的第 2 次 | `e2e/fixtures/scenarios/trading-cap.json`、`src/lib/debug/scenarios-a6-trading-gates.test.ts` | `trading:cap`（不动）；前提单测"trading-cap#unsettled：发起人只入金 350……"；F8 那条的尝试号改为 2 | `3a27cb9` |
| 6 | 暂停级别的显示名（第 8 条，CR-010） | 冻结副本按计划第 14 节补 `status.pauseNone`"正常"、`status.pauseBuy`"停买"、`status.pauseAll`"全停"，用 `node .ai/bin/gen-labels.mjs` 重新生成 `labels.ts`（92 行；计划与冻结副本的差异提示消失，默认模式重跑结果逐字相同）。`console:status` 追加两处：停买的场景里，运行模式那一块显示停买、不显示正常和全停；没有暂停的 `console-base` 里显示正常。登记 `console:status` 本来就引用 W-03（读暂停），`required-tests check` 通过，内容不用改。接线表"状态页的块"写明按 `pause_level` 选名称 | `e2e/support/labels.md`、`e2e/support/labels.ts`、`e2e/acceptance/console.spec.ts`、`docs/wiring.md` | `console:status` | `e8ae439` |
| 7 | `notify:fallback` 的状态一行（第 9 条，a7 #13） | 改正锁定用例：`failed` 只有 e4，`given_up` 是 e1、e2、e3。理由：事件时刻写死后，e1–e3 在 s2 都用满了 2 次，原来的"`failed` 恰好是 e1、e3、e4"按哪种读法都过不了正确实现。接线表"场景约定"新增"送达状态"：同一事件用满 2 次记 `given_up`（按投递次数算；计划"结果不明的不算"说的是跨事件的连续失败计数） | `e2e/acceptance/notify.spec.ts`、`docs/wiring.md` | `notify:fallback` | `dbc6e7e` |
| 8 | 取数的最坏预留（第 10 条，a5 F27） | 接线表"契约补充·W-17 的最坏预留"定下算法：单次最坏费用 =（提示词 token 上限 20000 × 输入标价 + `max_tokens` 2000 × 输出标价），按每百万 token 输入 5、输出 25 美元算是 0.15 美元。提示词按 UTF-8 字节数加 1000 估上界，超过上限 `extract` 不发出，返回 `prompt-too-long`；`claudeCostUsd` 按用量结算。`facts-budget-concurrent` 的预置花费 9.40 改为 9.84：剩 0.16，在一次到两次最坏预留之间；先发的那份结算后（0.0275）剩 0.1325，也不够第二次，所以并发跑、先后跑都恰好一份能发。**标价常量没有核对过**，见下面"需要你决定" | `src/lib/adapters/llm/parse.ts`、`src/lib/adapters/llm/index.ts`、`e2e/fixtures/scenarios/facts-budget-concurrent.json`、`docs/wiring.md` | `llm.test.ts`"Claude 单次调用的最坏费用"四条（含场景前提按常量重算）；`facts:budget` 不动 | `028a7fc` |
| 9 | 三份初始迁移（审查 F1） | `migrate.yml` 从没运行过，三份迁移没在任何库上应用过。后两份并进 `20261228170000_foundation_schema.sql`，删掉。动态码删除直接写进原来的后台删除策略（与"放行 + 限制"两条同时满足等价）；`payouts_tx_once` 换成范围更大的 `payouts_tx_applied_once`；38 条范围不变策略放在文件末尾。列没变，类型文件不用改。核对：审查的 F1 repro 通过；`collectBatches` 对新头只得到第 0 批一份 `20261228170000_foundation_schema.sql`（`bootstrap: true`）；E2 预演的 `migrationProblem(bootstrap)` 在新树上返回 null（合并前的树返回该文件名，即不通过）；按生产角色以引导方式应用成功 | `db/migrations/`、`src/lib/db/rls.test.ts` | `rls.test.ts`"只有一份引导迁移"两条（取代"地基之后追加的迁移"） | `842b533` |
| 10 | 生产角色的表级删除授权（审查 F7） | 照计划第 18 节第 8 条维持现状：生产角色的限制写进行级权限的角色判断，授权语句不去掉，因为迁移对各环境是同一份。不改迁移。行级权限的证明：接线表 S-04；`src/lib/db/rls.test.ts` 用 `prod_web`、`prod_worker` 实跑（`prod_web` 什么都删不了，`prod_worker` 只能删 `command_secrets`，两者碰不到 `e2e-` 行）。审查的 F7 repro 仍会报两者有表级 DELETE，这是计划允许的 | — | 既有 `rls.test.ts` 用例 | 记在决策文件（`842b533`） |

### 已定、延后（B 组，只记下来，见决策文件）

11. `trading:follow-chain` 经真实入口（第 4 条、审查 F5）：等 `console`、`follow` 交付后、`trading` 开工前，开一次锁定测试勘误。按它们的真实路由重写这条用例，同时删掉场景里的中途预置。
12. 备份用的只读连接（第 11 条）：给 runner 另配一条只读直连串，只给 `backup.sh` 用。这是新密钥，上线前由你配置；地基现在不改。
13. 移进 `.github/` 时的配套（第 12 条、审查 F3）：E2 时你把 `stage0/github/workflows/e2e.yml` 移进 `.github/`，同时更新 `.github/scripts/test/workflow-shape-cases.mjs` 里 e2e.yml 新步骤的断言。（第 11 轮审查 F1 起作废：不用再改这几条断言。）`.ai/bin/real-chain.mjs` 不改，保持现在的收窄。
14. 证明门禁时点（第 3 条、审查 F2）：已由 `main` 上的护栏改动处理（协调者在改 `.ai/bin/required-tests.mjs`）。地基合并只核对提供者是 `foundation` 的接线证明、服务端契约表与 `foundation:` 用例；这里不改。
15. E1b 契约缺口清单（审查 F4）：E1b 是下一步，由另一家模型只读审计后交给地基返修；这里不做。

提交：`09f0a61`（决策文件）。

### 前几节还开着的，改为已定（C 组）

- 计划第 6 节 S-05 起的措辞：**已定，不改计划**（CR-009 第 4 条）。核对后计划原文没有"靠行级权限"的说法，接线表已按实际机制写。
- F17 的跳过算不算做完：**已定，跳过算做完**（CR-009 第 2 条，维持计划 1.4）。

"第一轮审查返修"以下各小节、第 9 节、"分块通查与七线返修 / 需要你决定"里列的这些事项，以本节为准。

### 这一轮对锁定验收、夹具、场景的改动与理由（只追加或改正）

- `e2e/acceptance/follow.spec.ts`：
  - `follow:moved-in` 的 `used` 改正，理由见上表第 3 件。
  - `follow:claim` 改用固定时刻算预计时间，并追加登记时间的核对，理由见第 4 件。
- `e2e/acceptance/console.spec.ts`：`console:status` 追加两处暂停级别的核对。
- `e2e/acceptance/notify.spec.ts`：`notify:fallback` 改正状态一行，并追加 `given_up` 的核对。
- 场景：
  - `follow-claim`、`follow-claim-once`、`follow-payout-verify` 改成固定时间线。转账的块号和时间按真实节奏对齐；`follow-claim` 各步的时钟往后挪到最终确认追上窗口结束之后。
  - `trading-cap#unsettled` 换成一份自洽的历史。
  - `facts-budget-concurrent` 的预置花费改为 9.84。
- 名称表冻结副本：照计划补三行。
- `node .ai/bin/required-tests.mjs diff abc4ed4 HEAD`：`weakening=0`，改过的三份 spec 合计 `expect=318->330`。

### 验证

- `corepack pnpm install --frozen-lockfile && corepack pnpm verify`（在 `09f0a61` 上）：全绿。`Test Files 62 passed`、`Tests 1151 passed`；`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=31 findings=0`。
- `corepack pnpm secrets`：退出码 0。`node scripts/check-stage0.mjs`：`problems=0`。`node .ai/bin/contract-matrix.mjs`：`gaps=0 todo=0 unresolved=0`。`corepack pnpm build`：通过。
- 审查的 F1 repro 通过；E2 预演迁移预检与发布链第 0 批的核对见上表第 9 件。
- 没做的：
  - 没起开发服务器，没跑 e2e。业务板块的 spec 照旧按交付开关跳过，这一轮改的锁定断言要等各板块交付后由 CI 实跑。
  - 没按 3.2b 重跑审查。
  - 没有推送，没用 GitHub 写命令，没做生产操作或真实外呼。

### 需要你决定

1. **Claude 的标价常量（第 8 件）没有核对过。** `src/lib/adapters/llm/parse.ts` 的 `CLAUDE_PRICE_USD_PER_MTOK`（输入 5、输出 25 美元每百万 token）是这次定算法时填的假设，没有对照控制台价目表。请在 D1/F2 核对 `claude-opus-5-6` 的标价。不一样就改这个常量，`llm.test.ts` 会按新常量重算 `facts-budget-concurrent` 的前提；前提不成立时，把场景的预置花费改到"剩余额度在一次到两次最坏预留之间，且减去一次实际费用后小于一次最坏预留"。算法本身是照推荐定的，不用再决定。

## 第五轮审查返修

第五轮审查（`local/review/stage-0/r5/receipt.json`，被审提交 `956da41`）还剩 4 条必修（F1–F4），这一轮全部修掉；另按 R3-F17 改正了报告前部对暂存 e2e 工作流的描述。从协调者合进 `origin/main` 的 `f20d756` 起只追加提交，没有改写已有提交，也没有撤销那个合并。每条都是先跑审查给的复现命令确认问题还在、再改、再补用例；锁定验收、夹具、场景只改正或追加，没有删断言、没有放松期望值，改正处在文件里写了理由。小决定和撤回办法记在 `docs/decisions/foundation.md`"第五轮审查返修"。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | `follow:payout-verify` 把错链、错地址、早于付款单的凭证断言为 `mismatch`，与接线契约和迁移不一致 | 已修。照 W-29 与迁移里的 `payouts_tx_applied_once`：核对没通过的凭证不核销、付款单回到 `pending`，`mismatch` 只留给少付。实现里真有同一个问题：`src/lib/adapters/chain/parse.ts#judgePayout` 对地址不对、早于付款单、金额或时间读不出都返回 `mismatch`，改为返回 `rejected`，并能核对链和币种（两边都给时必须相同，只给一边算对不上）。`src/lib/contracts/payout.ts` 核对过：状态枚举含 `pending`，`openPayouts` 会返回回到 `pending` 的付款单，与契约一致，不用改。锁定用例改正为 `@wrong-address`、`@wrong-chain`、`@before-sheet` 都是 `pending`、没记上各自的交易编号，并追加"`mismatch` 只有 `@short`"；场景 `follow-payout-verify` 只是输入，没有写状态，不用改。审查的复现命令现在通过。**与计划原文有出入**：计划 4.8 这条写的是"收款地址或链不对、时间早于付款单生成，变'金额不符'"，计划 2.9 只说"少付：显示'金额不符'"。这次照你的指示和接线契约改；要你补一张变更单把计划 4.8 改过来（`docs/plan.md`、`docs/changes.md` 本线不能改）。 | `src/lib/adapters/chain/parse.ts`、`src/lib/adapters/variants.test.ts`、`e2e/acceptance/follow.spec.ts`、`docs/wiring.md`（W-29 补一句） | `follow:payout-verify`（锁定，改正）；`variants.test.ts` 的 `CH-06`（错地址、错链、错币种、早于付款单、读不出都是 `rejected`，少付仍是 `mismatch`） | `5799d35` |
| F2 | `trading:follow-chain` 在场景中途直接预置跟投登记、"已转入子账户"指令与动态码、赎回与一次性编号，验不到业务入口（你 2026-12-29 改定：现在就改） | 已修。① 接线表照现有格式追加三行：W-35 `POST /api/follow/claims`（提供者 `follow`，证明 `follow:claim`）、W-36 `POST /api/commands`（提供者 `console`，"已转入子账户"与动态码同一个事务写 `commands`、`command_secrets`，证明 `console:moved-in`）、W-37 `POST /api/follow/redemptions`（提供者 `follow`，赎回与一次性编号同一个事务写 `redemptions`、`redeem_nonces`，证明 `follow:redeem-sign`）；"契约补充·W-35 到 W-37"写明身份、请求与返回的 JSON、各种拒绝的状态码与原因、写哪几张表；"占位实现"按现有规矩写"无：上游交付后放行"。② 照跟投页占位页的做法（plan 3.1）在提供者的可写路径里放三条返回 501 `not-implemented` 的占位路由，由 `follow`、`console` 以后实现。③ 提交时刻：登记照旧取场景时钟（`claimRegisteredAt`）；指令和赎回新加 `src/lib/contracts/web-clock.ts#webSubmittedAt`：固定时钟的场景取最近跑完那一步的时钟（`run.ts` 每步写 `e2e_runs.refs` 的 `"~step-clock"`），时钟写 `"now"` 的场景不写（并清掉旧值），照旧由数据库 `now()` 写，所以 `console`、`follow` 现有锁定用例的动态码仍按真实时间核验。④ 场景 `trading-follow-chain` 删掉起点里的跟投登记和 `moved-in`、`redeem` 两步的预置，加两步不跑任务的 `start`（16:00）、`redeem-open`（2027-03-01 15:00:30）；锁定用例逐步跑场景，中间以跟投人、发起人身份经三个入口提交（动态码按 `claim` 步的 16:30 算，签名时间早于提交 30 秒），原有断言全部保留，追加"这些行由 `follow.web`、`console.web` 写，没有 `fixture` 行"。⑤ 登记 `required-tests.json` 里这条用例的 `contracts` 加上 W-35、W-36、W-37，与接线表的"消费者用例"互指。⑥ 决策文件里"延后到 `trading` 开工前勘误"那一条改为"已在地基完成"。契约矩阵把这三处访问对到 `follow`、`console` 并经 W-35、W-36、W-37 放行。审查的复现命令现在通过。 | `docs/wiring.md`、`e2e/support/required-tests.json`、`src/app/api/follow/claims/route.ts`、`src/app/api/commands/route.ts`、`src/app/api/follow/redemptions/route.ts`（新，占位）、`src/lib/contracts/web-clock.ts`（新）、`src/lib/debug/run.ts`、`src/lib/debug/scenario.ts`、`src/lib/debug/run.test.ts`、`e2e/fixtures/scenarios/trading-follow-chain.json`、`e2e/acceptance/trading.spec.ts`、`src/lib/debug/scenarios-a6-trading-ledger.test.ts`、`docs/decisions/foundation.md` | `trading:follow-chain`（锁定，改正）；`run.test.ts`"e2e- 范围的网页提交时刻取固定时钟场景最近一步的时钟"；`scenarios-a6-trading-ledger.test.ts`"trading-follow-chain 只预置起点和外部 Mock"三条 | `297e052`、`50ecb34`、`e7a7c98`、`5d36109` |
| F3 | `follow-claim` 的固定时间线给的是登记前 30、后 45、后 75 分钟，没覆盖计划 4.8 与 CR-005 锁定的登记前 25、后 50、后 120 分钟 | 已修。15 分钟一块时这三个时刻相差 75、145 分钟，落不到同一条时间线上，所以 Mock 公链的固定时间线加可选的 `blockMinutes`（1 到 60 的整数，没写仍是 15 分钟），`follow-claim` 用 5 分钟一块（创世 06:40Z，0x64 = 15:00 = 登记时刻）：登记前 25 分钟的 e101 在 0x5f、登记后 50 分钟的 e1ff 在 0x6e、登记后 2 小时的 e102 在 0x7c；认领窗口 14:40–16:00 = 0x60–0x70。做判断的步骤（`final`、`none` 各步、`two` 的 `after-window`）挪到 17:35 以后，这时 e102 已出块、已最终确认，只能靠窗口排除。期望照计划：只有登记后 50 分钟那笔算，锁定用例的期望不变。审查的复现命令按固定的 15 分钟一块换算，所以对新时间线仍会失败（它算出 `[925,1045,1090,1150,1360]`）；同一条命令改为读 `blockMinutes`（没写按 15）后得到 `[-25,15,30,50,120]`，通过。 | `src/lib/adapters/transport.ts`、`src/lib/adapters/transport.test.ts`、`e2e/fixtures/scenarios/follow-claim.json`、`src/lib/debug/scenarios-a6-follow.test.ts`、`docs/wiring.md`、`docs/decisions/foundation.md` | `scenarios-a6-follow.test.ts`"第五轮审查 F3：窗口覆盖计划 4.8 与 CR-005 锁定的三个时刻"（新），`seen`、`final`、各块时间三条按新块号改正；`transport.test.ts`"写了 blockMinutes 时……"（新） | `d8f9f69` |
| F4 | 槽位模式的 PR 预览，健康探针报 `DATABASE_URL` 已设置时写入型验收仍然放行 | 已修。槽位模式（非 `integration`）下，`sharedDatabaseVars` 报了任何名称、或者没报这一项，`e2e/support/preflight.ts#healthProblems` 都中止（附录 B.4）；`integration` 照旧放行。原有槽位样例补上探针必报的 `sharedDatabaseVars: []`，期望值不变。审查的复现命令现在通过。 | `e2e/support/preflight.ts`、`e2e/support/preflight.test.ts` | `preflight.test.ts`"槽位模式的 PR 预览不带共享库凭据（附录 B.4，第五轮审查 F4）"四条（新） | `fcdcf15` |
| R3-F17 | 报告前部说暂存 e2e 工作流"只增加两项变量" | 已改正。按当前 `stage0/github/workflows/e2e.yml` 与模板的 `diff` 写明四处：`deploy` 作业的两项输出、`id: slot` 与内联的 `SLOT_CHECK` 等待循环、Playwright 那一步的四行 `env`、上传报告前的脱敏步骤；第 85 行 E2 动作 3 的核对说明同样改正。 | `docs/stage0-report.md` | — | 本节所在提交 |

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck、lint、62 个测试文件 1161 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=31 findings=0`）；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`；`corepack pnpm secrets` 没有发现。F1、F2、F4 的审查复现命令通过；F3 见上表。

**需要你做的**
1. 给计划 4.8 `follow:payout-verify` 补一张变更单：把"收款地址或链不对、时间早于付款单生成，变'金额不符'"改成与接线表 W-29 一致的"不核销、付款单回到待付"（F1）。
2. 上一节 B 组第 11 条（`trading:follow-chain` 延后）已由 F2 在地基完成，不再等 `trading` 开工前勘误。
3. `follow`、`console` 交付时按 W-35 到 W-37 实现三个入口（替换占位路由），指令和赎回的提交时刻用 `webSubmittedAt`。

## 第六轮审查返修

第六轮审查（`local/review/stage-0/r6/receipt.json`，被审提交 `b1c09fc`，结论 `human`）还剩 3 条必修（F1–F3），这一轮全部修掉。F1 是审查请你定的那一条，协调者按"计划为准"定了：照计划 4.8 改回去。从 `b1c09fc` 起只往后追加提交，没有改写已有提交。每条都先跑审查给的复现命令确认问题还在（三条都复现了），再改，再补用例；锁定验收、夹具、场景只改正或追加，没有删断言、没有放松期望值，改正的地方在文件里写了理由。小决定和撤回办法记在 `docs/decisions/foundation.md`"第六轮审查返修"；上一节 F1 的两条旧决定在原处标了作废。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | `follow:payout-verify`：错链、错地址、早于付款单的凭证，第五轮照 W-29 改成"不核销、回到待付"，跟计划 4.8 原文相反 | 已修，以计划 4.8 为准。这三种情况付款单记"金额不符"（`mismatch`），不生成补付单，交易编号不算核销；只有少付按差额生成补付单。① 迁移（引导迁移，按"只有一份引导迁移"的决定改在原文件里，它还没在任何库上应用过）：`payouts` 加 `mismatch_reason`（`short`、`wrong-address`、`wrong-chain`、`wrong-token`、`before-sheet`、`unreadable`）和两条检查——`mismatch` 必须带原因、其余状态为 null；原因不是 `short` 时 `tx_hash` 必须为 null，所以不核销的凭证不占 `payouts_tx_applied_once`（索引本身不变，只改正了注释）。② `src/lib/database.types.ts` 补了这一列，跟可信生成脚本 `schema-types.mjs` 在内存库上的输出逐字节一致。③ `src/lib/contracts/payout.ts`：`Payout` 加 `mismatchReason`，契约里也校验这两条。④ `src/lib/adapters/chain/parse.ts`：`judgePayout` 改回只返回 `paid`、`mismatch`、`overpaid`（去掉第五轮的 `rejected`），新增 `judgePayoutDetail`，给出 `reason`、`applies`（算不算核销）、`topup`（少付的差额）。⑤ 接线表"契约补充·W-29"重写，开头写明"这一条以计划 4.8 为准"，第五轮那句作废。⑥ 锁定用例改正：标题改回计划原文"地址不对、链不对或早于付款单：金额不符"；三张都断言 `mismatch` 和各自的原因；原有的"没记上各自的交易编号"保留；"`mismatch` 只有 `@short`"改正为这四张；追加：`@short` 的原因是 `short` 且记上了 f002，补付单只有一张、属于 `@short`。场景 `follow-payout-verify` 只是输入，不用改；夹具 `console-payouts` 预置的少付付款单补上 `mismatch_reason: "short"`（新检查要求这一列），期望不变。审查的复现命令现在通过。 | `db/migrations/20261228170000_foundation_schema.sql`、`src/lib/database.types.ts`、`src/lib/contracts/payout.ts`、`src/lib/contracts/samples.ts`、`src/lib/adapters/chain/parse.ts`、`src/lib/adapters/variants.test.ts`、`src/lib/db/rls.test.ts`、`src/lib/contracts/contracts.test.ts`、`e2e/fixtures/scenarios/console-payouts.json`、`e2e/acceptance/follow.spec.ts`、`docs/wiring.md`、`docs/decisions/foundation.md` | `follow:payout-verify`（锁定，改正并追加）；`variants.test.ts` 的 `CH-06`（改正：早于付款单、错地址、错链、错币种、读不出都是 `mismatch`，追加原因、`applies`、`topup` 和审查复现那一例）；`rls.test.ts`"a4-F4 …没核销的凭证不占用"（少付行补 `short`，断言不变）和"第六轮审查 F1：收款地址或链不对、早于付款单也记金额不符…"（新）；`contracts.test.ts`"第六轮审查 F1：金额不符的付款单读回时带原因…"（新） | `0440f3f`、`cb8f7ff` |
| F2 | W-21 `createProposal` 只查指令已核验，已执行的主动卖出指令还能再生成一条已确认的建议 | 已修，照计划 2.6 第 4 项"确认已核验、没用过"和 2.7 第 1 步。写 `confirmed` 时，指令还要没执行过（`exec_status = 'pending'`；`done`、`failed`、`skipped` 都算用过），也不能已被别的建议引用过；两个请求同时用同一条指令时，引导迁移里新加的唯一索引 `sell_proposals_command_once`（`scope`、`command_id`）挡下后一个，`createProposal` 把这个冲突也报成 `not-confirmed`。拒绝码沿用 `not-confirmed`，说明改为"没有经动态码核验、还没用过的卖出指令"。接线表"契约补充·W-21"补了这一句。审查的复现命令现在通过。 | `src/lib/contracts/sell-proposal.ts`、`db/migrations/20261228170000_foundation_schema.sql`、`src/lib/contracts/contracts.test.ts`、`docs/wiring.md` | `contracts.test.ts`"第六轮审查 F2：一条卖出指令只能确认一次…"（新：已执行、失败、跳过都拒绝且不写入；没执行的第一次能确认，第二次被拒；直接写第二行撞索引；模拟并发时后写的报 `not-confirmed`）；原有"地基返修 a3 F17"一条不变，照样通过 | `24a5704` |
| F3 | `stage0/github/workflows/e2e.yml`：脱敏出错时忽略删除失败，上传步骤照样无条件运行 | 已修。脱敏那一步加 `id: redact`；出错时逐个删 `playwright-report/`、`test-results/`，不再 `ignore_errors=True`，删不掉的写明哪个目录还在；删完不管成不成都以退出码 1 失败，整个作业失败。绑定记录和上传两步的条件由 `always()` 改为 `always() && steps.redact.outcome == 'success'`，脱敏失败或清理失败时都不运行。形状说明写进第 3.1 节第 1 条（"脱敏失败时的形状"），第 2 节"`stage0/github/workflows/e2e.yml`"那一条也补了一句；E2 时随工作流一起移进 `.github/`。模板的 `workflow-shape-cases.mjs` 只读模拟过：改前改后失败的都是原来"e2e.yml 的新步骤"那三条，没有多出新的失败。审查的复现命令现在通过。 | `stage0/github/workflows/e2e.yml`、`src/lib/testing/stage0-workflows.test.ts`、`docs/stage0-report.md` | `stage0-workflows.test.ts`"脱敏失败或清理失败时作业失败、不上传（第六轮审查 F3）"四条（新：形状；脱敏出错时两个目录都删掉且退出码非 0；删不掉时退出码非 0 并写明残留目录；脱敏正常时退出码 0）；原有 a4-F9 三条不变 | `9683003` |

本节、决策文件和接线表 W-21 那句的措辞修正，在本节所在的提交里。审查里的建议项（R1-F20 到 R5-F5）照旧延后，这一轮没动。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck、lint、62 个测试文件 1168 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=31 findings=0`）；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`；`corepack pnpm secrets` 没有发现；F1、F2、F3 的审查复现命令都通过。

**需要你做的**
1. 上一节"需要你做的"第 1 条（给计划 4.8 补变更单）不用做了：这一轮已按计划 4.8 改回，计划和接线表现在一致。
2. 迁移和类型这一轮改了（F1 加列和检查，F2 加索引）：按第 3.1 节第 6 条，用新的头提交号重跑 `bootstrap-test`，`REVIEWED_MIGRATION_SHA` 同步改。
3. E2 移入工作流时照第 3.1 节第 1 条的"脱敏失败时的形状"核对（F3）。
4. `follow` 交付时按"契约补充·W-29"写 `mismatch_reason`，可用 `judgePayoutDetail`；`console` 交付时，建好已确认的主动卖出建议之后，W-21 已保证同一条指令不能再用一次。

## 第七轮审查返修

第七轮审查（`local/review/stage-0/r7/receipt.json`，被审提交 `d6a86b2`，结论 `changes`）还剩 4 条必修（F1–F4），这一轮全部修掉。从 `d6a86b2` 起只往后追加提交，没有改写已有提交。每条都先跑审查给的复现命令确认问题还在（四条都复现了；F3 的复现用的 `rg` 本机没装，用等价的 `grep -Eq` 跑），再改，再补用例；锁定验收、夹具、场景只改正或追加，没有删断言、没有放松期望值，改正的地方在文件里写了理由。这一轮按要求"举一反三"：每条修完，把同一个函数的全部前置条件、同一类入口逐条对照计划核了一遍，顺带补的列在每条下面。小决定和撤回办法记在 `docs/decisions/foundation.md`"第七轮审查返修"；第六轮 F2 里"有效期不在这里查"那一句在原处标了作废。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | W-21 `createProposal` 用已过期、档位和股数都不符的指令也能生成已确认建议 | 已修。把计划 2.5、2.6、2.7、4.6 里生成"已确认建议"的条件全部列出、逐条补齐（接线表"契约补充·W-21"①～⑦）：① 指令种类只认 `manual-sell`（`sell` 只对它确认的那一条建议有效，console:bound）；② 已核验；③ 没用过（没执行、没被别的建议引用，唯一索引挡并发，第六轮已有）；④ 没过期：`payload.expiresAt` 读得出且不早于 `now`，建议的 `validUntil` 不晚于它；⑤ 授权内容一致：`payload.tier`、`shares`、`priceFloor`、`confirmedPrice` 与建议相同（数值比较），价格下限和确认时价格都必须有且为正——①～⑤ 不满足报 `not-confirmed`；⑥ 股数加上同一档已确认、没过期的股数不超过持仓，否则 `exceeds-position`；⑦ 模式是 `live`、实际生效的暂停（含没处理的暂停指令，没有状态行按全停）不是全停，否则新码 `blocked`（停买不拦）。加第三个参数 `now`（默认当前时间），样板任务传场景时钟。审查的复现命令现在通过。 | `src/lib/contracts/sell-proposal.ts`、`src/features/foundation/samples.ts`、`src/lib/contracts/contracts.test.ts`、`docs/wiring.md`、`docs/decisions/foundation.md` | `contracts.test.ts`"第七轮审查 F1：已确认的建议逐条对照计划…"（新：审查复现；指令过期、缺有效期、有效期不是真实日历日、建议有效期晚于指令；档位、股数、价格下限、确认时价格各自不同或缺；`sell` 种类；`shadow`、`trial`、`watch`、全停、没处理的暂停指令、没有状态行都是 `blocked`；停买时能确认；加上已确认的 30 股再确认 3 股超过持仓、2 股正好；有效期已过的规则建议 `expired`；规则建议带指令或确认时价格、主动卖出写 open 都拒绝；每次拒绝都没写入）；"地基返修 a3 F17"与"第六轮审查 F2"两条改正输入（指令补齐五项 payload、建状态行、显式传时钟），断言不变，另追加确认时价格写进 `confirmed_price`；"持仓从成交算…"一条把超过持仓的那一例由主动卖出 open 改为规则建议，并由"被拒"加严为拒绝码 `exceeds-position`（主动卖出不再写 open，原来那例会先被拒为 `not-confirmed`） | `ea1a537` |
| F2 | `judgePayoutDetail` 付款单和转账都缺链编号与 USDC 合约时仍判已付且核销 | 已修，照计划 2.9 Q8。先查齐全再比对：付款单或转账缺收款地址、链编号、USDC 合约、金额、时间里任何一项（或写法读不出：空串、null、不是地址、链编号不是正整数、应付金额不是正的十进制数），都记 `unreadable`——"金额不符"、不核销、不生成补付单，不判已付、多付、少付。原来"两边都没有算相同""只一边有算 `wrong-chain`/`wrong-token`"都改为 `unreadable`；`PayoutSide` 的 `chainId`、`usdc` 由可选改为必填。计划没有"核实不了"这一种显示，沿用第六轮定的 `mismatch` + `unreadable`，不加状态、不改迁移。审查的复现命令现在通过。 | `src/lib/adapters/chain/parse.ts`、`src/lib/adapters/variants.test.ts`、`docs/wiring.md`、`docs/decisions/foundation.md` | `variants.test.ts` 的 `CH-06`：样例按付款单的链补上 `chainId`、`usdc`（两边相同，原有期望不变）；"付款单有链和合约、转账没有"原来断言 `wrong-chain`，改正为 `unreadable`（缺就是核实不了）；追加审查复现、付款单逐项缺五项（已付、少付各一遍）、转账逐项缺五项（已付、多付各一遍）、十一种"在但读不出" | `6d1dde9` |
| F3 | `console:totp-late` 对过期码只断言"没核验通过"，待核验或没落库也能过 | 已修，照计划 4.6。追加：过期码的指令落库且只有一条（种类、来源对）；核验状态是 `failed` 或 `expired` 之一（计划只写"无效"，两个都认）、写明原因、没有核验时间；`totp_uses` 只有有效那条；它的码已删；那条建议仍是 `open`；页面上有效那条显示"已核验"，过期那条不再显示"已提交，等待核验"、也不显示"已核验"。原有断言都保留。审查的复现命令现在通过。名称表没有"核验没通过"的名称，页面给不出明确的拒绝文字，见下面"需要你做的"第 1 条。 | `e2e/acceptance/console.spec.ts`、`docs/decisions/foundation.md` | `console:totp-late`（锁定，追加） | `9cdfd59` |
| F4 | 地基锁定 spec 没有顶层的 `skipUnlessDelivered` | 已修，照更严清单 S3 的初次地基例外。`foundation.spec.ts` 顶层调用一次 `skipUnlessDelivered("foundation")`，读 `e2e/acceptance/delivered/foundation.json`。首页健康照附录 B.4 始终运行：例外名单写死在新文件 `e2e/support/delivered-gate.ts`（受保护路径，只有 `foundation: ["foundation:home-health"]`，冻结），地基开关关着时其余地基用例在 `beforeEach` 里跳过、首页健康照跑；业务板块照旧在文件这一层整份跳过，借不到这个例外。不另开一份首页健康 spec 的理由（写在那个文件里）：锁定 spec 只能是 `e2e/acceptance/<板块ID>.spec.ts`；`e2e/features/foundation/` 只在地基自己的 PR 里跑，业务板块的 PR 就跑不到首页健康了。审查的复现命令（`git grep … HEAD`）现在通过。 | `e2e/acceptance/foundation.spec.ts`、`e2e/support/delivered.ts`、`e2e/support/delivered-gate.ts`、`e2e/support/delivered-gate.test.ts`、`docs/decisions/foundation.md` | `delivered-gate.test.ts` 五条（新：开关打开哪条都不跳过；地基开关关着时首页健康照跑、其余跳过、编号多一截的不算；业务板块没有例外、借不到地基的例外；名单只有这一条且冻结；编号取法） | `5dc93d8` |

**举一反三，这次顺带补的**
1. F1 同一个函数：除审查点到的过期、档位、股数外，还补了价格下限与确认时价格的绑定（console:bound"绑定股数、价格下限和有效期"、2.6 卖出价格检查、2.7 第 8 项），`confirmedPrice` 写进已有的 `sell_proposals.confirmed_price`（原来已确认的建议这一列总是空的，`trading` 做不了"低于确认时价格 98% 作废"）；建议有效期不晚于指令有效期；只认 `manual-sell`；同档已确认的股数占持仓；模式与暂停；规则只写 open、主动卖出不写 open、open 不带指令和确认时价格；任何来源有效期已过都不写（`expired`）。同一份契约里别的写入函数：`sell-proposal.ts` 只有 `createProposal` 一个写入函数（`openProposal` 只读，已按过期、已用、作废、拒绝返回"已失效"）；同类"消费一条已核验指令"的入口 `src/lib/state/system-state.ts#transition`（恢复）已查种类、已核验、没执行、晚于最新暂停，没有缺口。
2. F2 同一组解析函数（`src/lib/adapters/chain/parse.ts`）：`checkReceipt` 候选那条日志缺合约地址、`topics` 或 `data` 原来判"对不上"、悄悄跳过这一笔，改为"读不清"、整次不可用（`chain.test.ts` 新增一条，七种缺法，另一条序号的日志缺字段不影响）。其余已核对、一致：`hexToNumber`、`hexToUsdc`、`parseChainId`、`uniqueIdLogIndex` 缺就返回 null；`parseTransfersPage` 缺交易编号、区块、金额、精度、合约、区块时间整页读不出；页里的 `to` 允许缺，因为收款地址由回执核对（`checkReceipt` 看日志的 topics），不靠页里的 `to`；旧接口 `receiptConfirms` 缺任何字段只返回 false，不会给出肯定结论（只有测试用它）。
3. F3 同一组锁定用例（`console` 的动态码用例）：`console:totp-lock` 原来只断言"没有核验通过""有一条锁定"，追加六条都落库、前四条错码 `failed`、第五条 `failed` 或 `locked`、锁定后的正确码那条是 `locked`、提交时锁还没到期、没占周期、码都已删；`console:double-submit` 原来只断言"核验通过的只有一条"，追加其余指令都是 `failed`（不停在待核验）、只占一个周期且指向核验通过的那条、码已删。其余核过不用改：`totp-replay` 已有 `failed` 加原因、占用记录、码已删；`sell-confirm`、`resume`、跟投管理各条都是"核验后显示已核验"的正面证据；`payout-mark`"历史里的交易编号再提交被拒"有正面对照（换一个编号就能提交、最后正好一条）。
4. F4 同一类：九份锁定 spec 顶层都恰好一次 `skipUnlessDelivered`、板块 ID 与文件名一致；`e2e/acceptance/delivered/` 里八个业务板块都是 `{"delivered": false}`，地基是 `true`。

本节、决策文件和接线表"契约补充·W-21""契约补充·W-29"的改动，在本节所在的提交里。审查里的建议项（F5、F6、R1-F20 到 R5-F5）照旧延后，这一轮没动。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck、lint、63 个测试文件 1175 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=33 findings=0`）；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`；`corepack pnpm secrets` 没有发现；F1–F4 的审查复现命令都通过。改过的锁定用例（`console:totp-late`、`totp-lock`、`double-submit`，以及 `foundation.spec.ts` 的开关）没在本机跑过，等 CI 的 e2e 在桌面、手机两个视口跑。

**需要你做的**
1. 要不要给"动态码没通过"一个页面名称（F3，需要地基变更）：计划第 14 节名称表没有这样的名称，所以 `console:totp-late` 在页面上只能断言"不再显示等待核验、也不显示已核验"。建议加一行 `sell.rejected` | 卖出确认页 | text | 动态码无效，请重新输入，再生成冻结副本，锁定用例追加一句显示它。`docs/plan.md` 本线不能改，先搁置；不加的话现在的断言照样成立。
2. `console` 交付时照"契约补充·W-21"写 `manual-sell` 指令的 `payload`：`tier`、`shares`、`priceFloor`、`confirmedPrice`、`expiresAt` 五项，建议用同样的值、调用时传任务时钟；`follow` 调 `judgePayoutDetail` 时两边都要填 `to`、`chainId`、`usdc`。
3. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。

## 第 8 轮审查返修（自动）

第 8 轮审查（`local/review/stage-0/r8/receipt.json`，被审提交 `37e7dc7`，结论 `changes`）有 4 条必修（F1–F4），这一轮全部修掉。本轮由服务器上的循环自动发起，协调者不在场。从 `37e7dc7` 起只往后追加提交，没有改写已有提交。每条都先跑审查给的复现命令（四条在 `37e7dc7` 上都失败，问题确实存在），再改，再补修好后通过的用例；修完四条复现命令都通过。以计划为准：F2 按计划 3.1 连接表和第 6 节角色表改正了交接说明和实现。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | E2 动作 3 把 `stage0/github/workflows/e2e.yml` 移走之后，`stage0-workflows.test.ts` 加载时还去读暂存路径，交接后 `pnpm verify` 变红 | 已修。先看暂存文件在不在：在就读它（E2 之前 `.github/` 里是模板原样，没有地基加的步骤），不在就读移过去的 `.github/workflows/e2e.yml`。本机按 E2 动作 3 实际演练过一次：把两份暂存工作流复制进 `.github/workflows/`、删掉 `stage0/`，这份单测 12 条全过，之后原样还原。 | `src/lib/testing/stage0-workflows.test.ts` | "E2 动作 3 之后照样能跑（第 8 轮审查 F1）"三条：`F1 暂存文件还在时读暂存的那一份`、`F1 移走 stage0/ 之后读 .github/workflows/e2e.yml，内容就是地基加的那一份`、`F1 本文件不再在模块加载时写死暂存路径去读` | `9778eca` |
| F2 | 第 3.1 节说 `WORKER_DATABASE_URL` 可以不设；共享测试库的地基预览于是回落到 `test_web`，写入型验收的预检因后台角色不符整轮中止 | 已修，以计划为准。计划 3.1 连接表写明 `stage-0`（启用槽位之前）连共享测试库，第 6 节角色表规定共享测试库的 `test_web` 配 `test_worker`。① 交接说明第 3.1 节第 4 步改为**必须设**，并写明没设时会怎样；② 实现：`workerConnectionUrl` 在没进槽位的预览（`PREVIEW_SCHEMA_MODE` 不设或 `shared`）缺这个变量就报错，不再回落到 `test_web`（原来只有 `integration`、`manual-test` 报错）；本机照旧回落（复验库靠 `LOCAL_DATABASE_ROLE` 切到 `test_worker`），槽位模式的 PR 预览照旧用槽位连接；③ 报告第 2 节第 15 条、`src/lib/env/spec.ts` 与 `.env.example` 的"缺了怎样"同步。改正了两条原先期望回落的单测（`admin.test.ts` 一条、`health.test.ts` 一条），用例里写了改正的理由；没有放松任何期望。 | `src/lib/db/admin.ts`、`src/lib/db/admin.test.ts`、`src/lib/health.test.ts`、`src/lib/env/spec.ts`、`.env.example`、`e2e/support/preflight.test.ts`、`docs/stage0-report.md` | `F2 连共享测试库的预览（stage-0 启用槽位之前）缺 WORKER_DATABASE_URL 时报错，不回落到 test_web`、`F2 本机没设后台连接时照旧回落到网页连接…`、`后台连接：…槽位模式的 PR 预览报槽位连接；生产不报`（改正）、`F2 后台连接回落成 test_web 时预检中止…`、`F2 交接报告把 WORKER_DATABASE_URL 写成必须设，不许省略` | `5acc8a8`、`b1d24d4`（守卫用例改名） |
| F3 | `disclosures:ir-missing` 只看场景结束时有一条提醒：24 小时内就提醒了已补披露的邮件、却漏掉真正超时的那封，也能通过 | 已修，照计划 4.2"IR 邮件有而 EDGAR 24 小时内没有，产生一条提醒"。场景 `disclosures-ir-first` 本来就分两步，没改。用例改为逐步跑：`early`（邮件 `<ir-0002>` 到了 10 小时，EDGAR 还没有）之后必须**没有**提醒；`main` 之后只有一条，`params.messageId` 是真正超时的 `<ir-0001>`（到达 25 小时，EDGAR 仍没有），不是 24 小时内已补上 6-K 的 `<ir-0002>`；再跑一次 `main` 不重复。认是哪一封需要约定，接线表"场景约定"新增一条"漏读提醒"：`params.messageId` 记那封邮件的 `Message-ID` 原样。 | `e2e/acceptance/disclosures.spec.ts`、`docs/wiring.md` | `disclosures:ir-missing`（追加断言） | `c16cb81` |
| F4 | `trading:sell-confirmed` 只核对发单限价和卖后股数，没有核对计划 4.5 要求的成交价不低于下限 | 已修，照计划 4.5"成交价不低于价格下限"。追加：挂在这张卖单上的成交（`fills.order_intent_id` 等于这条卖出意向，由 `trading.sell` 或 `trading.recover` 写入）只有交易所回的 `exec-sell` 一笔，32 股，价格就是实际成交价 2.98，不低于确认的下限 2.94；再跑的 `again` 一步不多记一笔。 | `e2e/acceptance/trading.spec.ts` | `trading:sell-confirmed`（追加断言） | `004d284` |

**举一反三，这次顺带补的**
1. F1 同一类（E2 交接之后还在读 `stage0/` 的地方）：全仓库搜了引用 `stage0/` 的代码和配置，只剩 `eslint.config.mjs` 的忽略项 `stage0/**`，目录删掉后它不起作用，不会出错；`.github/scripts/test/workflow-shape-cases.mjs` 在工作流移进去之后要同步核对，这一条照旧是维护者的 E2 动作（审查建议项 R5-F5，`.github/` 不归本轮改）。
2. F2 同一份交接清单（第 3.1 节 Vercel Preview 的变量）逐项和预检（`e2e/support/preflight.ts`）、计划第 9 节对照：`DATABASE_URL`、`DEBUG_TOKEN`、`MOCK_SESSION_SECRET`、`AUTH_ADAPTER=mock`、`ADAPTER_MODE=mock`、`HEALTH_DEEP_ENABLED=1` 和仓库变量 `EXPECTED_DATABASE_HOST` 都一致，没有别的"可以不设"却会让预检中止的变量。顺带补上计划 3.1、第 9 节要求、而清单里原来没写的一步：启用槽位时把 `DATABASE_URL`、`WORKER_DATABASE_URL` 改成只给 `integration`、`manual-test` 的分支级变量并轮换旧密码，`manual-test` 另设分支级 `PREVIEW_SCHEMA_MODE=shared`（也就是审查建议项 R7-F5）。
3. F2 同一个函数的调用方：`/api/health` 的 `workerProject`（`src/lib/health.ts`）和调试接口的身份读回（`src/lib/debug/run.ts#connectionProjects`、`#databaseIdentity`）都经 `workerConnectionUrl` 取连接，报错时前者报 `null`、后者让读回失败，预检都会中止，不会先写一半；`health.test.ts` 补了 `stage-0` 与槽位模式两种情况。
4. F3 同一类锁定用例（时间窗口之前不该发生的事只看了最终结果）：`follow:moved-in` 的到账提醒原来只看跑完后有一条，场景 `follow-move-in-reminder` 追加 `early` 一步（时钟 −3h：到账 22 小时、登记 23 小时，两种读法都不满 24 小时），用例逐步核对 `early` 之后没有提醒、`first` 之后一条、`again` 之后仍是一条（提交 `457ec8c`）。`disclosures` 的其余六条（`unread-pause`、`resume`、`incomplete` 等）已经是逐步核对，不用补。
5. F4 同一类锁定用例（执行确认过的卖出）：`trading:sell-denied` 能卖的两种（恰好 98%、上涨）原来只数发单次数，追加：账上只有 `exec-sell` 一笔、32 股、成交价分别为 2.98、3.19，都不低于下限 2.94；`trading:expiry` 到期后照常执行的确认卖出，成交价同样不低于 2.94（提交 `004d284`）。`trading:paused` 的确认卖出核对的是暂停闸门，场景的成交与 `sell-confirmed` 相同，没有另加。

本节和决策文件"第 8 轮审查返修"一节，在本节所在的提交里。决策文件里第二次审查返修那条"写入前预检的后台角色也接受网页角色"标为作废。审查里其余建议项（R1-F20 到 R7-F6，R7-F5 已顺带补上）照旧延后，这一轮没动。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck、lint、63 个测试文件 1182 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=33 findings=0`）；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`。改了的锁定用例这一轮没有在浏览器里跑（全量 e2e 只由 CI 跑）。

**需要你决定**

无。

**需要你做的**
1. Vercel 测试项目的 Preview 环境要有 `WORKER_DATABASE_URL`（`test_worker` 的池化连接串）（F2）。之前照原来的说明没设这个变量的，补上再重新部署 `stage-0`：本轮之后，没有它的共享库预览后台任务会报错，`/api/health` 的 `workerProject` 为 `null`，写入型验收在预检就中止。这个变量本来就在清单里，不是新变量。
2. 启用槽位时照第 3.1 节第 4 步新补的那一条，把两条共享库凭据收窄到 `integration`、`manual-test`，并给 `manual-test` 设 `PREVIEW_SCHEMA_MODE=shared`。
3. E2 动作 3 照旧：两份工作流 `mv` 进 `.github/workflows/`、删掉 `stage0/` 之后，`pnpm verify` 不会再因这份单测变红（F1）。
4. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。
5. `disclosures` 交付时按"场景约定·漏读提醒"在 `params.messageId` 写邮件的 `Message-ID`（F3）。

## 第 9 轮审查返修（自动）

第 9 轮审查（`local/review/stage-0/r9/receipt.json`，被审提交 `fbb2690`，结论 `changes`）有 2 条必修（F1、F2），这一轮都修了。本轮由服务器上的循环自动发起，协调者不在场。从 `fbb2690` 起只往后追加提交，没有改写已有提交。两条都先在 `fbb2690` 上跑了审查给的复现命令，都失败，问题确实存在。然后补了在旧代码上失败的用例，再改，改完用例和两条复现命令都通过。以计划为准：F1 按计划第 7 节和 4.5、4.6、console 节的分段表，改了门禁实现和接线表。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | 计划第 7 节要求 `trading`、`follow`、`console` 的每段 PR 保持交付开关为 `false`，用 `pnpm e2e --grep <这一段的编号>` 跑本段锁定用例。原来开关为 `false` 时整份 spec 跳过，连显式选中的 `console:bound` 也跳过，分段 PR 贴不出结果 | 已修。① 三个分段板块的开关为 `false` 时，`skipUnlessDelivered` 改为登记回调式 `test.skip`。它在用例里读 Playwright 公开的 `test.info().config.argv`，也就是运行器进程的 `process.argv`（`--grep` 只在那里，worker 进程的 argv 里没有）。有显式、非空的 `--grep`、`--grep=`、`-g` 或 `-g<值>` 就照跑被选中的用例；`--grep-invert`、空值、`--` 之后的都不算。回调不用夹具，Playwright 把它排在本 spec 的 `beforeAll` 之前。没给 `--grep` 时照旧整份跳过（CI 全量 e2e 不变）。② `delivered-gate.ts` 照计划抄了分段表 `SEGMENTS`（trading 8/9/11、follow 7/5/7、console 13/6）。`segmentGrep(<板块>, <段号>)` 给出按编号整段匹配的本段正则，`trading:trial` 不会带上 `trading:trial-gate`。③ 其余五个业务板块不分段，加 `--grep` 也整份跳过；地基的首页健康例外不变。④ 接线表"契约补充"加了一条"分段板块跑本段锁定用例"。本机用 `playwright test --list --grep <本段正则>` 核对八段：列出的条数都等于计划条数 × 两个视口（16、18、22、14、10、14、26、12）。没在浏览器里真跑 | `e2e/support/delivered.ts`、`e2e/support/delivered-gate.ts`、`e2e/support/delivered-gate.test.ts`、`docs/wiring.md` | `delivered-gate.test.ts` 新增 9 条：`F1 console、follow、trading 用 --grep 选中本段编号时不跳过`、`F1 没有 --grep（CI 的全量 e2e、本机直接跑）时照旧整份跳过`、`F1 只有 --grep-invert、空的 --grep、或 -- 之后的 --grep 不算显式选中`、`F1 例外只给计划第 7 节点名的三个分段板块…`、`F1 分段表照计划 4.5、4.6、console 节逐段抄写…`、`F1 分段表覆盖登记里这三个板块的每一条锁定用例…`、`F1 segmentGrep 给出能直接贴进 --grep 的本段正则…`、`F1 开关关着时登记一个回调式跳过…`、`F1 不分段的业务板块照旧在加载时整份跳过（布尔条件）` | `04625ee` |
| F2 | 第 4 节给的 E3 动作 3 命令没有 `--allow-secret DEBUG_TOKEN`。适配器声明要用 `DEBUG_TOKEN`，运行器默认只放行 `CALLBACK_SIGNING_SECRET`，照原命令运行会在发业务请求前以 `PRECHECK adapter-secret-not-allowed:DEBUG_TOKEN` 退出码 2 被拒 | 已修。那一行改成 `node .ai/bin/real-chain.mjs --sha <受测提交> --pilot-pr <试点 PR> --allow-secret DEBUG_TOKEN`。同一行写明运行器的其余前提：在主副本仓库根运行；`.env.local` 里有 `REAL_CHAIN_TOKEN`（与 `manual-test` 同值）和 `DEBUG_TOKEN`（与 Preview 同值）；`manual-test` 已快进到受测提交并部署成功；`gh` 已登录；保护层放行密钥只在这个终端临时 `export`。没改 `.ai/bin/real-chain.mjs`（模板受保护；"由运行者点名"是它的设计） | `docs/stage0-report.md`、`scripts/real-chain-adapter.test.ts` | `real-chain-adapter.test.ts` 新增"交接文档里的 E3 动作 3 命令（第 9 轮审查 F2）"4 条：`F2 适配器声明了不在运行器默认允许列表里的密钥…`、`F2 交接报告第 4 节"最小真实链路（动作 3）"一行的命令为每个要点名的密钥带了 --allow-secret`、`F2 地基写的文档里凡给出这条命令的都带齐 --allow-secret，参数只用运行器认的四个选项`、`F2 报告那一行写明运行器从 .env.local 读的值…` | `b33c93d`、`401c16b`（用例改为按路径常量导入运行器，修 typecheck） |

**顺带补的**
1. F1，同一个函数的前置条件：`skipUnlessDelivered` 查板块名单原来用 `ALWAYS_RUN[moduleId]`。板块 ID 的格式 `^[a-z][a-z0-9-]*$` 放得进 `constructor`，这样会把原型上的函数当成名单（新用例直接撞出 `includes is not a function`）。改为 `Object.hasOwn` 查表（`alwaysRunOf`、`segmentsOf`），补了断言（提交 `04625ee`）。
2. F1，同一组锁定 spec：九份锁定 spec 都没有 `beforeAll`，不会出现"跳过之前先跑了准备步骤"。`check-delivered.ts` 只核对开关为 `true` 的板块，分段期间不受影响，最后一段把开关改为 `true` 后照旧按两个视口核对全部编号。e2e 工作流（`stage0/github/workflows/e2e.yml`）不带 `--grep`，CI 全量照旧跳过这三份。
3. F2，同一类交接命令：第 1 到 8 节里交给你运行的其余命令（`migrate-schema.mjs local <releases.json> <输出> committed`、`preview-evidence.mjs slot`、`overlap.mjs <头提交号>`、`check-stage0.mjs`、`contract-matrix.mjs`）逐个对照了脚本的参数解析，都对得上。
4. F2，同一个函数（运行器 `precheck`）的前置条件：计划的"最小真实链路"一节在工作树和 `origin/main` 上都能被 `parsePlanSection` 解析（external 做、服务 SEC EDGAR；failure 做；callback、upload、topology 不适用）。适配器导出了运行器要的五个函数和 `secrets`。凭据、联调部署、`gh` 这几项写进了那一行。
5. 没改的：模板手册 `docs/workflow-manual.md` E3 动作 3 的通用命令没带 `--allow-secret`。它是各项目通用的写法，附录 B.2 的运行器一行已写明"别的用 `--allow-secret <名>`"；本项目的具体命令以本报告第 4 节为准。

本节和决策文件"第 9 轮审查返修"一节都在本节所在的提交里。审查里的建议项（R1-F20 到 R7-F6）照旧延后，这一轮没动。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿：typecheck、lint、63 个测试文件 1195 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=33 findings=0`。
- `corepack pnpm secrets` 退出码 0。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`。
- 锁定 spec 本身这一轮没改。

**需要你决定**

无。

**需要你做的**
1. E3 动作 3 照第 4 节那一行的完整命令运行（带 `--allow-secret DEBUG_TOKEN`），先在主副本的 `.env.local` 里备好 `REAL_CHAIN_TOKEN` 和 `DEBUG_TOKEN`（F2）。
2. 派发 `trading`、`follow`、`console` 时，分段 PR 用 `corepack pnpm e2e --grep '<本段正则>'` 跑本段，正则用 `segmentGrep` 取或照接线表那一条自己写；开关保持 `false`，最后一段才改为 `true`（F1）。
3. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。

## 第 10 轮审查返修（自动）

第 10 轮审查（`local/review/stage-0/r10/receipt.json`，被审提交 `ea903eb`，结论 `changes`）有 2 条必修：F1、F2，这一轮都修了。其余 13 条是建议项（F3、R1-F20 到 R7-F6），回执里都标为延后，这一轮没动。本轮由服务器上的循环自动发起，协调者不在场。从 `ea903eb` 起只往后追加提交，没有改写已有提交。

两条都先在 `ea903eb` 上跑了回执给的复现命令，都失败，问题确实存在。接着补了在旧代码上失败的用例：F1 的守卫在旧锁定 spec 上报出 2 条，F2 的 8 条新用例在旧实现上全失败。改完后用例和两条复现命令都通过。

以计划为准：F1 按 plan 4.6"占用这个周期（唯一约束）""前后各容许一个 30 秒周期"改正锁定用例的取码，不放宽防重放；F2 按计划"最小真实链路"的 failure"请求一个不存在的文件编号"收紧证据。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | `console:follower-approve` 的批准和撤销各用一次 `code()`，两次提交落在同一个 30 秒周期时码相同。plan 4.6 规定核验时占用这个周期，迁移里 `totp_uses` 是 `unique (scope, period)`，照计划实现的核验会拒掉撤销那条，而用例要求两条都已核验 | 已修。① 新增 `totpSequence()`：每次只发这条用例还没用过、并且比用过的都晚的周期的码，候选只有现在和下一个周期，两个都用过时等到下一个周期开始。都在提交时刻前后一个周期以内。② 锁定用例的批准、撤销两次改从同一个序列取码，断言和期望值都没动（改正处写了理由）。③ 接线表"场景约定"加"用例里的动态码"一条：`console` 照 plan 4.6 实现即可，不要为这两条放宽防重放 | `e2e/support/totp.ts`、`e2e/support/totp.test.ts`、`e2e/acceptance/console.spec.ts`、`docs/wiring.md` | `totp.test.ts` 新增 6 条：`回执里的时刻（2027-01-05 15:00:10Z）连取两个码：周期不同、递增，按提交时刻都能核验通过…`、`跨过周期边界取码：第二个取新周期的码，不往回取…`、`现在和下一个周期都用过了：等到下一个周期开始再取…`、`守卫本身认得出旧写法…`、`每条用例最多直接调用一次 code()；要提交几条核验通过的指令时改用 totpSequence`、`follower-approve（批准、撤销）和 payout-mark（提交付款凭证、人工结清）两条指令的码都从同一个序列取` | `370d4b9`、`03534b1` |
| F2 | `edgarFailure` 只排除了"请求竟然成功"，其他失败一律当成文件不存在的证据：超时、403 拦截、429、5xx、拦截页都记任务 ok 并写失败记录，E3 没收到上游的不存在答复也能拿到有效的失败证据 | 已修。只认适配器的 `http-404`，也就是上游答复没有这个文件。其余原因都记任务失败：`reason` 为 `not-a-missing-file-response`，`details.observed` 记适配器给的简短原因，`details.recorded` 为 `none`，不写失败记录。这个编号的旧记录改在请求之前删，请求抛错时也不会留下旧证据 | `src/features/foundation/samples.ts`、`src/features/foundation/samples.test.ts` | `samples.test.ts`：`请求没得到文件不存在的答复（%s）：任务记失败，不写失败记录，这个编号以前的记录也删掉`，参数为 timeout、http-403、http-429、http-500、http-503、blocked-page、empty-body、length-mismatch 共 8 条；`请求本身抛错（网络错误、没配联系邮箱）：这个编号以前的失败记录在请求前已删掉，不留旧证据…`；原来的"请求竟然成功""请求失败：记失败和简短原因"（http-404）两条照旧通过 | `91285f6` |

**顺带补的**
1. F1，同一组锁定用例：逐条核了全部锁定 spec 里一条用例取多个码的情况。`console:payout-mark` 的"提交付款凭证"和"人工结清"两条都要核验通过，原来也各用一次 `code()`，同一周期时后一条会被拒，已一起改为从序列取码（提交 `03534b1`）。历史交易编号那一次由页面直接拒绝、不落指令，照旧用 `code()`。下面几条核过没问题，没改：`console:totp-replay` 是故意重用同一个码；`console:totp-late` 的 `code(-120)` 是故意过期的码，不占周期；`console:totp-lock` 的错码和锁后被拒的码都不占周期；`console:double-submit` 只有一个码；`trading:follow-chain` 按场景时钟只取一次码。守卫用例覆盖全部 `e2e/acceptance/*.spec.ts`，以后再有一条用例取两次现在的码就会失败。
2. F1，同一个函数的前置条件：序列发出的周期严格递增，按 RFC 6238"不接受不晚于上次的周期"实现的核验也能通过。用例时限 60 秒，两次取码永远不用等。
3. F2，同一份契约（E3 用的 real-chain 适配器）：`scripts/real-chain-adapter.mjs#triggerFailure` 原来只核失败记录的原因非空。现在交出编号前还要核任务记下的 `details.reason` 和失败记录的 `reason` 都是 `http-404`，不对就抛错。用例新增 `任务记下的原因或失败记录的原因不是 http-404（超时、403、5xx、拦截页）：抛错，不交出编号`，桩里补了 `details.reason`（提交 `09a4790`）。
4. F2，同一组读回：`src/lib/debug/real-chain.test.ts` 的夹具把失败原因写成 `not-found`，这不是样板会写出的值，夹具和对应断言改为 `http-404`（改正，不放松）。人工验收脚本"真实读取披露"的预期写明失败原因应是 `http-404`，是别的原因时这一步不算通过（提交 `09a4790`）。
5. F2，核过没改的：`edgarSample`（external）只有在清单读到、并且有最新一份时才记 ok；适配器的 `externalRoundtrip` 还要求 EDGAR 是真实的、披露编号合格式，没有同类缺口。`realChainLookup` 不核原因，因为样板已经不会写出不合格的失败记录了。

本节和决策文件"第 10 轮审查返修"一节都在本节所在的提交里。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿：typecheck、lint、64 个测试文件 1211 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=34 findings=0`。
- `corepack pnpm secrets` 退出码 0。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`。
- 锁定 spec 这一轮只改了 `e2e/acceptance/console.spec.ts` 的两条用例，`follower-approve` 和 `payout-mark` 的取码方式，断言和期望值不变。

**需要你决定**

无。

**需要你做的**
1. E3 动作 3 跑 failure 一项时，SEC 对不存在的编号应答 404。答的是别的状态时，real-chain 脚本会报"failure 样板没有得到文件不存在的答复"，这一步不算通过；`/debug` 上看不到那条失败记录，任务记录的 `details.observed` 写着实际原因（F2）。
2. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。

## 第 11 轮审查返修（自动）

第 11 轮审查（`local/review/stage-0/r11/receipt.json`，被审提交 `6051e53`，结论 `changes`）有 4 条必修：F1 到 F4，这一轮都修了。其余 13 条是建议项（F5、R1-F20 到 R10-F3），回执里都标为延后，这一轮没有专门处理。其中 R5-F5 和 F1 是同一件事，R7-F6、R10-F3 和 F4 是同一件事，随必修项一起修掉了；R3-F17 说的第 1 节"暂存 e2e 工作流"那一条，也按当前文件重写了。本轮由服务器上的循环自动发起，协调者不在场。

四条都先在 `6051e53` 上跑了回执给的复现命令，都失败，问题确实存在。接着补了在旧代码上失败的用例：F1 的 6 条、F2 的 2 条场景单测、F3 和 F4 的 5 条文档用例，换回旧文件跑都失败。改完后这些用例和四条复现命令都通过。

以计划为准：F1 不改可信断言（那是改护栏），把暂存工作流改成符合它；F2 按 plan 2.7 第 6 项"停在预留且交易所查不到的，等 10 分钟再查一次，仍查不到才作废"改正锁定用例；F3 按计划第 15 节第 8 条"它只能触发和清理 `e2e-` 合成数据"收紧交接；F4 按计划"最小真实链路"的"两者的记录都按运行编号清理"补上清理步骤。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | 照 E2 动作 3 把暂存的 `e2e.yml` 装进 `.github/` 后，可信形状用例"e2e.yml 的新步骤"三条失败：槽位那一步被换成内联脚本，deploy 作业多了两项输出 | 已修。`deploy` 作业改回与模板逐字相同。取槽位和代际改由新加的只读作业 `slot` 做：同一份状态列表用 `slotExitCode` 核验后，从同一条状态取值；提交上没有 `preview-schema` 状态就留空。`browser` 改为 `needs: [deploy, slot]`，权限不变。报告第 1 节、第 3.1 节第 1 步改写，"E2 时改可信断言"的交接（第 12(a) 条、第 13 条、决策文件、`docs/stage0-fixes/a4.md` 第 6 条）都注明作废 | `stage0/github/workflows/e2e.yml`、`src/lib/testing/stage0-workflows.test.ts`、本文件、`docs/decisions/foundation.md`、`docs/stage0-fixes/a4.md` | `stage0-workflows.test.ts`："F1 .github/scripts/test/workflow-shape-cases.mjs 对暂存的工作流全过"、"F1 …required-tests-cases.mjs（RT-38）对暂存的工作流全过"、"F1 …failure-comment-cases.mjs 对暂存的工作流全过"、"F1 替换确实生效：…形状用例就红"、"F1 deploy 作业与 .github/ 里模板的 deploy 作业逐字相同；browser 作业的权限仍只有 contents: read"、"F1 提交上没有 preview-schema 状态…成功，不写预期值"、"F1 槽位正在重建…退出码 3 再等；已被回收…退出码 2"、"F1 取值的作业：…" | `c4422d0` |
| F2 | `trading:crash-restart` 的 after-intent 写的是 `restartMustNot: []`，允许重启第一次查不到就立即发单，漏验 plan 2.7 第 6 项的"等 10 分钟再查一次" | 已修（改正锁定用例，不删断言、不放松期望值）。重启那一步不许发单（`restartMustNot: [PLACE]`）；场景加一步 `wait`（+9m，离第一次查不到、离写意向都不满 10 分钟），这一步也不许发单；满 10 分钟的 `settle` 一步要先按第 1 号的编号再查一次，然后才下单，下的是第 2 号；第 1 号到了终态、不是成交、没有成交行，第 2 号成交。`restart`、`wait` 两步的报价、扫描、决策都放行，只剩"还没等满 10 分钟"这一道门 | `e2e/acceptance/trading.spec.ts`、`e2e/fixtures/scenarios/trading-crash-restart.json`、`src/lib/debug/scenarios-a6-trading-gates.test.ts` | 锁定用例 `trading:crash-restart`（新增 after-intent 断言，交付前跳过）；`scenarios-a6-trading-gates.test.ts`："第 11 轮 F2 trading-crash-restart：after-intent 的步骤是 crash、restart、wait、settle；…"、"第 11 轮 F2 举一反三 …其余三个变体的 restart 一步…" | `965c1e5` |
| F3 | 交接让 `manual-test` 继承自动验收的 `DEBUG_TOKEN`。那里真实 EDGAR 样板的触发入口只认这个值，而仓库 secret 会交给每次 e2e 里跑 PR 代码的 `browser` 作业 | 已修（交接文档）。第 3.1 节第 4 步里 `manual-test` 那一条加上：用分支级变量把 `DEBUG_TOKEN` 覆盖成另一个值，不与仓库 secret 同值，不进 GitHub。第 2 步、第 3.5 节汇总表、E3 动作 3 一行（`.env.local` 里放的是这个值）、`docs/wiring.md` 夹具凭据一段同步改。代码不用改：e2e 不对 `manual-test` 跑；适配器也不能改用 `REAL_CHAIN_TOKEN`，运行器禁止 | 本文件、`docs/wiring.md` | `scripts/real-chain-adapter.test.ts`："F3 第 3.1 节第 4 步：…manual-test 那一条另设不同的值"、"F3 第 2 步、变量汇总表、E3 动作 3 一行都写明…"、"F3 接线表的夹具凭据一段写明 manual-test 的覆盖" | `fa1ea17` |
| F4 | EDGAR 实链路的人工验收停在刷新读回，没有按运行编号清理成功和故意失败两组记录、核对清理结果的步骤 | 已修。`docs/acceptance-script.md`"真实读取披露"补上：取摘要行 `run=` 的运行编号，对 `e2e-<运行编号>`、`e2e-<运行编号>-f` 各做一次 `DELETE /api/debug/run`；用 `GET` 读回，应为 `cleaned`、各表为空；用 `/api/debug/real-chain?op=lookup` 查两次，应为 `found:false`；最后刷新 `/debug`，两条都应消失。凭据用 `read -rs` 读入，做完 `unset`。E3 动作 3 一行同步 | `docs/acceptance-script.md`、本文件 | `scripts/real-chain-adapter.test.ts`："F4 验收脚本：两个范围、清理接口、读回…"、"F4 范围的写法与适配器推出的范围一致…"、"F4 交接报告 E3 动作 3 一行写明运行后清理两组记录并核对" | `fa1ea17` |

**顺带补的**
1. F1，同一组可信用例：`.github/scripts/test/` 里直接读 `e2e.yml`、`ci.yml` 的用例，逐组换成暂存文件跑了一遍。除了回执说的三条，`required-tests-cases.mjs` 的 RT-38 也会红：它要求绑定记录那一步在测试失败时也写记录，条件是 `always()`。第 6 轮把这一步也挂在了脱敏条件上，现在改回模板的 `always()`。上传那一步仍只在脱敏成功时运行，记录只有哈希、不上传，"可能没脱敏的报告不被上传"这一点不变。对应的第六轮 F3 用例按这个改正，原来要求绑定记录带脱敏条件，现在要求脱敏之后只写 `always()` 的只有这一步、它不用任何 action。`failure-comment-cases.mjs`、`rename-cases.mjs`、`main-sync-cases.mjs` 换进去也全过。
2. F1，核过、不归本板块：`.github/scripts/test/database-url-cases.mjs` 的"db-advisors.yml：只读体检"一条，不换任何文件也失败。它找的是 `#@cloud`、`#@local` 标记，安装后的 `db-advisors.yml` 里没有。这一条和 `main` 上的 `.github/` 一致，地基没碰过。E2 动作 8 如果要跑整套可信用例会看到它，请按模板的安装说明处理。
3. F2，同一组锁定用例：另外三个变体（after-accepted、during-cancel、after-partial-fill）的"重启不再发单"，原来 restart 一步的报价都过期了，断言可能只是被过期报价挡住。现在每个 restart 一步都补了一份新鲜报价，场景单测核过扫描、决策也都放行。after-intent 的 `settle` 一步报价、扫描本来就新鲜（第 a6 轮 F12）。
4. F2，同一条计划：plan 2.7 第 5 项（`不明`、10 分钟内查不清就全停）由 `trading:unknown-halt` 覆盖，`five-min` 一步要求不全停，`eleven-min` 一步要求全停并通知，没有同类缺口。
5. F3，同一类入口：`manual-test` 上会真实外呼的只有 `REAL_EDGAR_SCENARIOS` 里的两个样板，都经 `/api/debug/run`，都由 `DEBUG_TOKEN` 把门，改一处交接就都覆盖了。`/api/debug/real-chain` 本来就只认 `REAL_CHAIN_TOKEN`，这个令牌只给 `manual-test`。
6. F4，同一份验收脚本：其余各节在"开始前"第 4 步统一要求"每条做完，点清理本次数据"。只有这一节在 `manual-test` 上用 Privy 登录、`/debug` 是只读的，所以单独写了清理办法。

本节和决策文件"第 11 轮审查返修"一节都在本节所在的提交里。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿：typecheck、lint（`--max-warnings 0`）、64 个测试文件 1227 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=34 findings=0`。
- `corepack pnpm secrets` 退出码 0。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`。
- 回执 F1 的复现命令改完后 63 条全过，F2、F3、F4 的复现命令改完后退出码 0。
- 锁定 spec 这一轮只改了 `e2e/acceptance/trading.spec.ts` 的 `trading:crash-restart`：after-intent 的 `restartMustNot` 由 `[]` 改为 `[PLACE]`，并追加 after-intent 的等待与复查断言，原有断言和期望值都没变。

**需要你决定**

1. **`manual-test` 的联调专用 `DEBUG_TOKEN`（新密钥值，F3）**。推荐照第 3.1 节第 4 步做：生成一个新的、至少 32 字符的随机值，只设成 `manual-test` 的分支级变量，存进你的密码管理器和本机主副本的 `.env.local`，不进 GitHub。理由：不用新变量名，不用改代码，也不碰 `.ai/` 的运行器；CI 拿到的仓库 secret 在 `manual-test` 上只会得到 404，从 PR 代码触发不了真实 EDGAR，正好守住计划第 15 节第 8 条的前提。另一个办法是新加一个只给真实样板用的变量名，那要改 `src/lib/debug/run.ts` 和适配器的 `secrets` 声明，多一个要管的密钥，不推荐。你不同意的话，删掉第 4 步里那一句就回到原来的做法。

**需要你做的**
1. E2 动作 3 照第 3.1 节第 1 步，`diff` 应当只有那里列的四处，`deploy` 作业一个字不改。`.github/scripts/test/` 下的可信断言不用改。装进去后本机跑 `node --test .github/scripts/test/workflow-shape-cases.mjs .github/scripts/test/required-tests-cases.mjs` 应当全过。
2. E3 动作 3 之前按上面第 1 条设好 `manual-test` 的 `DEBUG_TOKEN`；跑完按 `docs/acceptance-script.md`"真实读取披露"清理两组记录并核对。
3. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。

## 第 12 轮审查返修

第 12 轮审查（`local/review/stage-0/r12/receipt.json`，被审提交 `ca8e5c0`，结论 `changes`）有 3 条必修：F1、F2、F3，这一轮都修了。其余 13 条是建议项（R1-F20 到 R11-F5），回执里都标为延后，这一轮没有专门处理。本轮由服务器上的循环自动发起，协调者不在场。

三条都先在 `ca8e5c0` 上跑了回执给的复现命令，都失败，问题确实存在。接着补了在旧代码上失败的用例：F1 的 4 条（公链 3 条、行情 1 条）、F2 的 5 条（其中一条按 crashed、deferred、skipped、failed 各跑一次，新状态里只有 crashed 那一次在旧代码上失败；其余三种旧代码本来就判对，留作回归）、F3 的 2 条场景单测。F3 的两条是把旧场景文件换回来跑的，都失败。改完后这些用例和三条复现命令都通过。

以计划为准：F1 按 plan 2.9 Q8，"转账时间晚于付款单生成时间"是核对依据之一，日子不存在的时间读不出，按 `unreadable` 处理，不核销。F2 按 plan 1.3 进 `live` 的"账本与余额一致"，最近一次对账没成功或还没完成，都不算一致。F3 按 plan 2.7 第 6 项"停在预留且交易所查不到的，等 10 分钟再查一次"，10 分钟从第一次查不到算起，不从写预留算起。

| # | 事项 | 结论 | 改动文件 | 用例 | 提交 |
|---|---|---|---|---|---|
| F1 | 付款核对用 `new Date()` 读时间，`2027-02-29T15:00:00Z` 被换成 3 月 1 日，晚于付款单，于是判"已付"并核销 | 已修。`src/lib/contracts/common.ts` 新导出 `isoInstant`，原来是 `command.ts` 私有的，搬出来共用：时间必须是带时区的完整 ISO 时刻，日期也必须真实存在，否则返回 null。`judgePayoutDetail` 的齐全检查和"早于付款单"比较都改用它。这类时间判 `unreadable`，判"金额不符"，不核销、不出补付单。真实的闰日（2028-02-29）、带毫秒、带时区偏移都照常读 | `src/lib/contracts/common.ts`、`src/lib/contracts/command.ts`、`src/lib/adapters/chain/parse.ts`、`src/lib/adapters/chain/index.ts`、`src/lib/adapters/market/parse.ts`、`src/lib/adapters/chain/chain.test.ts`、`src/lib/adapters/market/market.test.ts` | `chain.test.ts`"时间写法必须是真实的日历日（第 12 轮审查 F1）"组："付款核对：转账时间是 2027-02-29（2027 年不是闰年）——读不出，不核销，不判已付"、"转账候选的区块时间是不存在的日历日：整页读不出，不当作另一天的候选"、"认领窗口的开始、结束是不存在的日历日：不查，不可用"；`market.test.ts`"报价时间必须是真实的日历日（第 12 轮审查 F1 举一反三）"组："不存在的日历日读不出；真实的闰日照常读"；原有 `variants.test.ts` CH-06 照常全过 | `dfda762` |
| F2 | 进 `live` 的对账证据只查有完成时间的对账记录。最近一次对账还在跑、或中断后停在 `pending` 时，旧的那次成功照样放行 | 已修。`trialEvidence` 把"最近一次对账"按最后一次状态变化的时间排序：完成了的用完成时间，没完成的用登记时间；时间相同时先算没成功的那条。最近那次是 `pending`、`crashed`、`deferred`、`skipped`、`failed` 都判不一致。最近那次成功、完成时间又晚于试单通过，才算一致 | `src/runner/evidence.ts`、`src/runner/evidence.test.ts` | `evidence.test.ts`"进 live 的试单证据"组："最近一次对账还停在 pending（没有完成时间）：不相符（审查 F2 的复现）"、"最近一次对账是 crashed／deferred／skipped／failed：不相符；之后又有一次成功：相符"、"完成时间相同的一次成功和一次没成功：按没成功算"、"举一反三：成功的对账之后，runner 停机漏掉了一次该跑对账的时刻（foundation.cycle 的漏跑行）：不相符"、"举一反三：心跳在 since 之后成功过、但之后最近一次心跳任务失败或中断：不算绿；还在跑（pending）的那一轮不算失败" | `e85143b` |
| F3 | `trading:crash-restart` 的 after-intent 只有一步等待 `wait`（+9 分钟），离写预留、离第一次查不到都不满 10 分钟。从写预留起算 10 分钟就换号的实现，在这一步本来也不会下单，所以这个锁定用例照样通过 | 已修（改正锁定用例，不删断言、不放松期望值）。原来的 +9 分钟一步改名 `wait-early`，内容和断言都不变。新加一步 `wait`（+12 分钟）：离写预留已满 10 分钟，离第一次查不到（restart，+5 分钟）只有 7 分钟。这一步配了新鲜报价（离这一步 30 秒），扫描、决策也放行，所以挡住下单的只剩"还没等满 10 分钟"。锁定 spec 要求 `wait-early`、`wait` 两步都不下单。`settle`（+16 分钟）离第一次查不到已满 10 分钟，原有断言不变：先按第 1 号再查一次，再下第 2 号 | `e2e/fixtures/scenarios/trading-crash-restart.json`、`e2e/acceptance/trading.spec.ts`、`src/lib/debug/scenarios-a6-trading-gates.test.ts` | 锁定用例 `trading:crash-restart`（追加 `wait-early` 不发单的断言，`wait` 的断言说明改写，交付前跳过）；`scenarios-a6-trading-gates.test.ts`："第 11 轮 F2、第 12 轮 F3 trading-crash-restart：after-intent 的步骤是 crash、restart、wait-early、wait、settle；…"、"第 12 轮审查 F3 trading-crash-restart：wait 一步把\"离写预留\"和\"离第一次查不到\"分开——前者满 10 分钟、后者不满" | `26bd66a` |

**顺带补的**
1. F1，同一组公链解析：`parseTransfersPage` 读候选的区块时间（`metadata.blockTimestamp`）也改用 `isoInstant`。日子不存在的时间算写法不对，整页读不出（"不可用"）；原来这样的候选会被当成另一天的。
2. F1，同一份契约 `usdcTransfersTo`：认领窗口的开始和结束原来也用 `new Date()` 读，现在改用 `isoInstant`。读不出就不查，返回"不可用"，不会把窗口挪到另一天去查。窗口内候选的时间比较也改用同一个函数，读不出就整次不可用；原来遇到读不出的时间，两个比较都不成立，这一笔会被留在窗口里。
3. F1，同类的外部时间解析：行情报价时间 `parseNanoTime` 原来只核对写法，`2027-02-29`、`24:00` 也会被换成另一天。现在改用 `isoInstant`，这两种都读不出，报价判不可用。
4. F1，原有实现并入共用：`command.ts` 里卖出确认的有效期和 `pauseSeenAt` 原来用一份私有的 `isoInstant`，现在改用 `common.ts` 里那份，行为不变，原有用例照常全过。
5. F1，核过、没改：`transport.ts#secondsOf`（Mock 时间线，只读场景文件）、`inbox` 的收信时间（IMAP 库给的是 Date 对象，不是字符串）、`http.ts` 的 `Retry-After`（HTTP 日期，不是 ISO 时刻），都不是这一类入口。
6. F2，同一组门槛证据：对账成功之后，如果 runner 停机或上一轮没跑完，漏掉了该跑对账的时刻（`missed.ts` 记成 `foundation.cycle` 的 pending 行，`details.due` 里有 `trading.reconcile`），也判不一致。漏跑超过 7 天时只记一行汇总（带 `truncatedBefore`），也按漏过对账算。这一步只在对账记录本身已经判一致之后才查。
7. F2，同一组门槛证据：`heartbeatSince`（进 `watch` 的"心跳为绿"，以及 `deploy.sh` 等心跳变绿）原来只要 since 之后成功过一次就算绿。现在还要求最近那次成功之后没有 `failed` 或 `crashed` 的心跳任务。`pending` 不算失败，因为每轮开始时到点的任务先登记成 pending，`deploy.sh` 轮询时正好会碰上还在跑的那一轮。
8. F2，核过、没改：`cleanShadowDays` 本来就把 `failed`、`crashed` 和漏跑（`pending` 且 `expected`）的那一天算作有异常，没有同类缺口。
9. F3，同一组锁定用例：`trading:unknown-halt`（plan 2.7 第 5 项，10 分钟内查不清就全停）。标成"不明"、写意向、发单都在 `buy` 那一步，起算点只有一个，`five-min`、`eleven-min` 两步分得清。`trading:trial-partial`（3 天）如果从试单开始那天算，只会卖两次，断言 `[5, 3, 3]` 能抓住，也分得清。这两条都没有同类缺口。

本节和决策文件"第 12 轮审查返修"一节都在本节所在的提交里。

**跑过的检查**（本机，不启动开发服务器，不跑 e2e）：
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿：typecheck、lint（`--max-warnings 0`）、64 个测试文件 1240 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=34 findings=0`。本机 PATH 里没有 `pnpm`，`verify` 脚本里裸写的 `pnpm` 找不到。这次用 `corepack enable --install-directory local/bin pnpm` 把垫片装进 Git 忽略的 `local/bin`，只给这条命令加进 PATH，没有改共用环境。
- 改动中途只跑 `src/lib/adapters` 时，`http.test.ts`"并发的请求也按最小间隔一个一个发出"按墙钟计时，并行负载下失败过一次。单独跑和整套 `verify` 都通过，这一轮没有碰那部分代码。
- `corepack pnpm secrets` 退出码 0。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=488 gaps=0 todo=0 unresolved=0`。
- 回执 F1、F2、F3 的复现命令改完后都通过（退出码 0）。
- 锁定 spec 这一轮只改了 `e2e/acceptance/trading.spec.ts` 的 `trading:crash-restart`：追加一条 `wait-early` 不发单的断言，改写 `wait` 那条断言的说明文字，原有断言和期望值都没变。

**需要你决定**

无。

**需要你做的**
1. 没有新的外部动作。`trading` 板块实现 plan 2.7 第 6 项时要注意：10 分钟从第一次查不到算起；锁定用例在 +12 分钟那一步（写预留已满 10 分钟）也不许换号下单。
2. 这一轮没改迁移和类型文件，第 3.1 节第 6 条的 `bootstrap-test` 不用为这一轮重跑。

## E1b 契约缺口审计与返修

### 审计怎么做的

- 手册 E1b：另一模型家族只读审计"消费者只改自己的可写路径、只用已列接线，这条锁定用例能不能通过"。审计用 Codex CLI 0.180.0（gpt-6.2-sol，推理强度 high，只读沙箱），按板块分 7 路并行（g1 trading、g2 follow、g3 console、g4 rules、g5 notify 与 disclosures、g6 facts 与 prices、g7 服务端契约与 review-risks）；作者家族 anthropic，审计家族 openai；被审提交 `f0fc172e77841ff193b1c8459291dd3107fd74a7`，状态"完成"。
- 结果 58 条：[可直接地基修补] 49 条，[需要你决定] 9 条（G-g1-04、G-g2-04、G-g2-07、G-g3-03、G-g3-04、G-g4-01、G-g4-11、G-g5-06、G-g7-05）。各路条数：g1 8、g2 9、g3 6、g4 12、g5 7、g6 10、g7 6。原文和逐条结论提交在 `docs/contract-gaps.md`。
- E1c 第 3 步的参考实现（`trading`、`console`，从 `f0fc172` 切出的候选树，只改本板块可写路径）另报了缺口与疑似用例错误：trading 8 条缺口、2 条 spec-suspect，console 5 条缺口、2 条 spec-suspect。和 E1b 重复的注在对应条目后面（"E1c 也发现"），新的 7 条编为 G-e1c-01 到 G-e1c-07。

### 返修怎么做的

- 三条线并行，各在自己的工作树和分支上只追加提交，然后依次合进 `stage-0`（`d66b072`、`3bcabfc`、`00312b9`）：
  - **l1 共享契约与适配器**（27 条）：W-06 带正文的读取、W-07 面向规则的事实读取（全部状态、发布时间截止）、W-20 扫描之后的新披露、W-21 作废并重问、W-11 提醒候选、W-08 按任意结论读决策与按月读、状态级异常通知、收件人解析、免码指令、确认报价、跟投人投影、本金与撤销门槛、候选转账、分成过账、按交易编号读链上回执、可提现判定、子账户充值目的地。报告 `docs/stage0-fixes/e1b-l1.md`。
  - **l2 夹具、场景与锁定用例**（14 条）：卖出分摊符号的最小勘误、跟投全链路的正文、展示页过期买入决策、批准与撤销专用场景、rules 夹具（V-13、单位、CR-007 读数、恢复指令、只触发 R3、回放对照）、notify 夹具（产生时间、心跳那一轮、超期提醒按 4.7）、第二个运行交给公共夹具清理。报告 `docs/stage0-fixes/e1b-l2.md`。
  - **l3 调试入口、服务端契约与行情前提**（17 条）：S-81 到 S-84（身份预检、按范围读回、live 计数、`/debug` 页动作）、9 条用例补 GET 登记、读回的 `date` 列、往返样板回滚、W-05 开跑前提与一次性库兼容表、W-05 到 W-11 占位演练、未交付任务先拒绝、E1c 第三种反例场景。报告 `docs/stage0-fixes/e1b-l3.md`。
  - G-g3-04 分在 l1（读取导出）与 l2（场景与用例）两边；G-g2-02 没分给任何一条线，由收尾处理。
- **收尾**（本节所在的这一组提交，`453e347` 起）：
  1. 合并后 `verify` 不绿：4 处类型错误（`latestScanCovering` 的联合类型收窄、`w05-compat.test.ts` 动态导入、合成场景缺 `clock`、账本合计的类型断言）和 2 处 lint 警告（`console.spec.ts` 的 `toHaveLength`，断言强度不变）。`453e347`。
  2. 三份报告"需要别的线配合"与标了"部分补"的条目：

     | 来源 | 要做的 | 怎么处理 | 提交 |
     |---|---|---|---|
     | l1 | 新出口登成接线行，`required-tests.json` 补 `contracts` | 统一做法：挂在所属 W 行，消费者、消费者用例两格追加，登记同一提交互指（不开新行，理由见决策文件） | `42baed5` |
     | l1 | 三个场景的 `networkList` 写 `withdrawEnable`，`follow-payout-sheet` 加"余额够但不能提现"的反例（G-g2-07） | 已补；`follow:payout-sheet` 追加一步和一行断言 | `c34752f` |
     | l1 | `console-sell` 预置确认报价（G-g3-03） | 已补：`job_runs.details.confirmQuote` 3.00，价格下限 2.94 | `c34752f` |
     | l1 | `console-followers` 让 B 从未登记（G-g3-04 场景那一半） | l2 已用 `console-follower-approve` 做了（追加从未登记的 C，B 留作对照） | `88b2123` |
     | l2 | 读"已计入本金、是否登记过"的导出 | l1 的 `followerFunding` 就是它 | `e0045cd` |
     | l2 | W-36 追加撤销批准被拒 409 | 契约补充追加一条（原因 `follower-has-claims`，按 `revocable` 判） | `42baed5` |
     | l2 | 任务名表 `rules.decide` 写明执行已核验的恢复指令 | 已补 | `42baed5` |
     | l3 | W-14 登记 `rules:red-flags`、`rules:red-flag-ack`（G-g4-05） | 已补 | `42baed5` |
     | l3 | W-16、W-20 登记 `trading:follow-chain`（G-g1-05） | 已补 | `42baed5` |
     | 收尾自查 | W-20 漏了会走到扫描检查的 `trading:permissions` | 已补 | `d87412b` |
     | l3 | 本报告记 E1c 第三种反例、决策文件记 l3 的小决定 | 反例的实跑记录还没有（见"还开着的事项"）；小决定已记 | 本节 |
     | l1、l3 | `prices` 的迁移、各业务板块改用新出口、上游任务 | 不是地基能补的，列在"还开着的事项" | — |

  3. E1c 参考实现发现的缺口：参考实现暂时直接读写的几张表，地基补上读写函数并登记使用方用例（`04a8e17`、`42baed5`）：
     - G-e1c-01 卖出建议记已用、作废，带确认价读取：`confirmedProposal`、`markProposalUsed`、`voidProposal`（W-11）；
     - G-e1c-02 指令执行结果回写：`markCommandExecuted`（W-10）；
     - G-e1c-03 按关联单号读持有人预留：`reservationsFor`（W-33）；
     - G-e1c-04、G-e1c-05 使用方用例没列全：W-26 追加 3 条，W-04 追加 13 条，W-22 追加 23 条；
     - G-e1c-06 任务失败与中断记录：`jobIssues`（W-19，`console:status`）；
     - G-e1c-07 `console.commands` 执行稍后、拒绝、同意卖出直接改建议：`answerProposal`（W-11；`gaps.md` 没列，核对参考实现代码时发现）。
     - 和 E1b 重复的：按任意结论读最近决策、通知送达状态（G-g3-01）、跟投人本金（G-g3-04）、候选转账（G-g3-05）、扫描后的新披露（G-g1-02）、W-21 的 trading 使用方（G-g1-03）、两条链路用例的上游任务（G-g1-05、G-g1-07）。spec-suspect 4 条分别按 G-g1-04、G-g3-03、G-g3-04 的答复处理，没有另改锁定文件。
  4. G-g2-02：地基一侧缺的是开跑前提；任务名一节追加 `follow:lock` 一条（`close` 步依赖真实的 `rules.decide`，交付前回 400）。`39a60a7`。
  5. `docs/contract-gaps.md`、本节和决策文件。

### [需要你决定] 的答复

发起人对 9 条的答复（三份任务卡相同；E1b 第 4 步默认按推荐，G-g5-06 的推荐会推翻计划 4.7，按计划处理）：

| 条目 | 答复 | 怎么落地 |
|---|---|---|
| G-g1-04 | 照推荐，最小改正两处锁定断言，按负股数核对卖出分摊 | 计划没规定符号，接线写负数；l2 改正两处断言，另加成交数量为正等断言 |
| G-g2-04 | 照推荐，链上认领用发起人钱包地址，子账户入账用按链配置、经 V-10 确认的充值目的地 | `src/lib/policy/deposit.ts`；live 在 V-10 确认前不核对入账 |
| G-g2-07 | 照推荐，交割与可提现双条件，Mock 分别覆盖 | `withdrawReadiness`；场景两个条件各一步 |
| G-g3-03 | 照推荐，runner 保存带采集时刻的确认报价，网页只读，合成报价按范围隔离 | `latestConfirmQuote`；`console-sell` 的合成报价 |
| G-g3-04 | 照推荐，沿用 2.9 的撤销门槛，从未登记的人可撤销，保留对照 | `followerFunding`；`console-follower-approve`；W-36 的 409 |
| G-g4-01 | 照推荐，一次性测试库装 W-05 兼容表，不进 `db/migrations` | `scripts/w05-compat.mjs` 只打印 SQL |
| G-g4-11 | 照推荐，追加第二轮成功、任务记录来源、触发日随输入改变 | `rules-replay-late-trend` 与追加断言 |
| G-g5-06 | 不照推荐，保留 4.7：夜里超过 48 小时照常投递，下一轮重试 | 最终状态改为 `given_up`，场景本来符合 4.7 |
| G-g7-05 | 照推荐，第二个运行加入现有夹具的清理清单 | `run.children.push(other)` 与静态核对 |

### 验证

- 收尾每组改动先写用例、在补之前的代码或夹具上跑（`e1c-gaps.test.ts` 7 条、`scenarios-e1b-wrap.test.ts` 3 条、`wiring-e1b-wrap.test.ts` 14 条，补之前全部失败），补后通过。
- 完整检查的结果写在下面"跑过的检查"。

**跑过的检查**（本机，在收尾最后一个代码提交 `d87412b` 加上本节文档的树上；不启动开发服务器，不跑 e2e，不连数据库）：`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck、lint `--max-warnings 0`、82 个测试文件 1474 条、`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=35 findings=0`）；`corepack pnpm secrets` 没有发现；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=499 gaps=0 todo=0 unresolved=0`。这一轮改过的锁定用例（`follow:payout-sheet` 的追加断言，以及三条线各自的改动）没在浏览器里跑，等 CI 的 e2e 在桌面、手机两个视口跑。

### 还开着的事项

1. **E1b 再审一轮**：手册 E1b 第 5 步，返修改了 `docs/wiring.md` 的接线契约或锁定用例的，要对新的头再审一轮。这一轮改了契约（契约补充、接线表的消费者用例）和锁定用例（`trading.spec.ts`、`follow.spec.ts`、`console.spec.ts`、`rules.spec.ts`、`notify.spec.ts`、`foundation.spec.ts`），所以要再审，见下面"需要你决定"第 1 条。
2. **E1c 实跑**：第 6 步要等 E2 动作 1 到 5 做完（测试库里有地基的表）。到时：① 候选树先合入新的 `stage-0`，参考实现改用这一轮的出口（`confirmedProposal`、`markProposalUsed`、`answerProposal`、`markCommandExecuted`、`reservationsFor`、`jobIssues`、`latestScanCovering`、`voidAndReask`、`latestDecision`、`statusIssues`、`followerFunding`、`claimCandidates`、`latestConfirmQuote`），不再直接读写这些表；② 测试库没有 `price_readings` 时，先在**一次性**库里执行 `node scripts/w05-compat.mjs` 打印的 SQL；③ 把第三种反例"任务没跑、结果已预置"记在这里（G-g7-06）：提交号、用例 `rules:scout-buy`、绑定断言 `decisionOn` 的 `expect(d.produced_by).toBe("rules.decide")`、两个视口、正例通过、反例在这条断言上失败；变异补丁照 `src/lib/testing/e1c-preseeded.test.ts` 的 `e1c-preseeded` 场景。
3. **`prices` 的迁移**（`prices` 交付时）：`price_readings`、`price_bars` 按 W-05 说明的权限口径建（同时看 `scope` 与 `current_user`，测试角色对 `e2e-` 行可读写可删，按 `(scope, trading_day)` 唯一），之后 `prices:readings` 用它自己的迁移跑双视口验收（G-g2-01、G-g6-10、G-g1-05、G-g1-07）。
4. **两条链路用例的上游**：`trading:full-chain`、`trading:follow-chain`、`follow:lock` 要 `disclosures`、`facts`、`prices`、`rules`、`notify`、`follow`、`console` 的真实任务和 W-35 到 W-37 三个路由，按计划第 7 节由各板块先交付（G-g1-05、G-g1-07、G-g2-02）；地基一侧已写明开跑前提，未交付时清楚地回 400。
5. **各业务板块改用新出口**：l1 报告"需要别的线配合"的 trading、facts、rules、console、notify、follow 几行，加上 E1c 这 7 条，都写在 `docs/wiring.md`"契约补充"，消费者用例已登在对应 W 行。
6. **V-10**：在真实账户上确认 `usdcFree` 是否就是"已交割"、`withdrawEnable` 是否就是"能提现"，再把真实的子账户充值目的地填进 `src/lib/policy/deposit-destinations.v1.json` 并把 `v10Confirmed` 改为 `true`。在那之前 live 不核对"已转入子账户"的入账（按待核实）。属于你的真实账户操作，见下面第 2 条。
7. **可选**：给 `holder_ledger_moves.kind` 加 `profit_share` 种类（只追加的迁移），让分成流水更好认；不加不影响正确性。
8. **CI 上要留意**：`console:manual-sell` 的合成确认报价按灌种那一刻算 120 秒新鲜度。CI 上从灌种到打开页面要是超过 120 秒，提交按钮会是灰的；出现时按决策文件的缓解办法处理，不放宽 120 秒。

### 需要你决定

1. **要不要对新的头再跑一轮 E1b 审计**（手册 E1b 第 5 步写的是"回到第 1 步对新的头再审"，由你发起，要用另一家族的命令行）。推荐：要。在这一轮推送之后的 `stage-0` 头上，用同样的 7 路提示词再审，重点看这一轮新加和改过的东西：契约补充里 E1b 与 E1c 的出口、接线表追加的消费者用例、六份锁定 spec 的改动。`docs/contract-gaps.md`"返修记录"留第 2 轮的被审提交号。这一步要用另一家族的额度，所以由你决定。
2. **V-10 两个取值口径和真实充值目的地**（真实账户的只读核对，再加一条地基配置的改动）。推荐：在 D1 或 F2 用只读的接口密钥读一次 `capital/config/getall` 和资金账户余额，核对上面两个字段的含义；把核对结果和目的地地址交给地基返修写进 `deposit-destinations.v1.json`。在那之前保持现状：live 不核对入账。

### 第二轮

**审计**：手册 E1b 第 5 步，对返修后的头再审一轮。同样用 Codex CLI 0.180.0（gpt-6.2-sol，推理强度 high，只读沙箱），7 路并行（g2、g6 因服务商限流 429 重跑一次），提示词在 P-E1b-gap 原文上加了第二轮说明（核对第一轮"已补"是否补好，重点看新加和改过的）；被审提交 `dab7e93b8a011fc1a4fca4636384a4d614139e0f`，状态"完成"。结果 45 条：[可直接地基修补] 31 条，[需要你决定] 14 条（G2-g1-01、G2-g2-01、G2-g3-05、G2-g3-06、G2-g4-03 到 G2-g4-08、G2-g5-04、G2-g6-04、G2-g6-05、G2-g6-06）。各路条数：g1 7、g2 6、g3 6、g4 8、g5 5、g6 6、g7 7。原文和逐条结论在 `docs/contract-gaps.md`"第二轮（被审 dab7e93）"。

**E1c 验证了哪些板块**：按计划第 0 节，E1c 用参考实现验证 `rules` 和 `trading`；按 CR-002，E1c 还要验证 `follow` 的审批、赎回和付款核对。这三个板块的参考实现都已做出：`rules`（分支 `ref/rules`，提交 `d3e5a67`）、`trading`（分支 `ref/trading`，从 `f0fc172` 切出）、`follow`（分支 `ref/follow`，提交 `9ad2576`，从 `dab7e93` 切出）。候选树都在本机 `local/ref/<板块>/`，没推送、没合并，只改了本板块的可写路径。`console` 的参考实现是早先按 ref-verify 的建议做的，留作额外的证据，不算进高保障档要求的范围。这一轮把四份 `gaps.md`、`spec-suspect.md` 都核对了一遍（`trading/`、`console/` 下都没有 `foundation-asks.md`）：和 E1b 第二轮重复的，在对应条目后注"E1c 也发现"；新的 8 条编为 G-e1c-08 到 G-e1c-15，写在"E1c 参考实现发现的缺口"一节。

**返修**：
- 三条线并行，只追加提交，然后依次合进 `stage-0`（`a562761`、`6e847e0`、`99cd932`）：
  - l1 共享契约与适配器：11 条，见 `docs/stage0-fixes/e1b2-l1.md`。
  - l2 夹具、场景与锁定用例：17 条，见 `e1b2-l2.md`。
  - l3 调试入口、服务端契约与 E1c、E2 设施：12 条，见 `e1b2-l3.md`。
  - G2-g2-03 分在 l1、l2 两边。
- 没分给线的 6 条由收尾做：G2-g1-02、G2-g4-02、G2-g5-05、G2-g2-06、G2-g1-05、G2-g1-06。
- **收尾**（`bc2b7f5` 起）：
  1. 合并后的基线：`verify` 的 typecheck、lint、test（90 个文件、1593 条）都过；acceptance 报 16 条 `contract-mismatch`，是 l1 在接线表追加了 W-03、W-33 的消费者用例，验收登记没跟上。
  2. 三份报告"需要别的线配合"和标了"部分补"的条目，统一一种做法处理：

     | 来源 | 要做的 | 怎么处理 | 提交 |
     |---|---|---|---|
     | l1 | `required-tests.json` 补 W-03（2 条）、W-33（14 条） | 已补，16 条 mismatch 清零 | `c567be6` |
     | l1、l2 | G2-g2-03 夹具里的提现费快照与账本断言（l2 原想给 `payouts` 加列） | 统一用 l1 的结算记录，不加列、不写迁移。场景值新增 `~ref:` 写法，用来写关联单号。锁定用例追加 620.00、619.99、620.00 的过账断言，并核对已付出与应付余额 | `f63701b` |
     | l1 | 两条连接的并发证明（G2-g3-03、G2-g7-06） | `src/lib/db/run-gate-concurrency.test.ts`，在 CI 的真实 PostgreSQL 上跑，本机跳过 | `c567be6` |
     | l1 | W-35 到 W-37 的实现、各板块改用新出口 | 业务板块交付时照契约补充实现，不是返修项 | — |
     | l2 | W-02 登记普通卖出确认的 7 条（G2-g3-01） | 已补 | `c567be6` |
     | l2 | W-25 登记 `follow:approve`（G2-g2-05） | 已补 | `c567be6` |
     | l2 | G2-g6-04：原子预留、预留前的同步点、两事务并发证明 | 地基一侧：契约补充写明原子预留的口径，以及 `facts` 交付时要带的并发单测与对照。原子预留和按 `data.accessions` 取披露归 `facts`。不加跨请求的同步点（理由见决策文件） | `c567be6` |
     | l2 | G2-g6-06：`price_bars` 的列 | 地基在契约里写明最少列，`prices:split` 追加两步的 `price_bars` 断言；表仍由 `prices` 的迁移建 | `6828b83` |
     | l3 | 预检核对 `mockLogin`（G2-g1-07） | 已补，三条单测 | `a92aaa7` |
     | l3 | 134 条用例都登记 `GET /api/health`（G2-g6-03、G2-g5-01） | 已补。契约矩阵要求地基路由由某一行 W 的入口提供，所以新开 W-38，116 条业务用例引用 | `c567be6` |
     | l3 | `contracts.test.ts` 的缺表对照（G2-g6-01） | 改到只装地基迁移的库 | `bc2b7f5` |
     | l3 | RK-004 检查入口（G2-g7-02） | 已补 | `c567be6` |
     | l3 | `rules` 参考实现候选树与第三种反例的双视口记录（G2-g7-03） | 候选树已有（`ref/rules` `d3e5a67`），记在上面"E1c 验证了哪些板块"；双视口实跑等 E2，见"还开着的事项" | — |
     | l3 | `notify-fallback` 的 `restart` 步标记（G2-g5-03） | 已补；证明边界记进决策文件 | `8556bfb` |
     | l3 | W-05 `--drop` 的说明（G2-g7-07） | 已补 | `c567be6` |

  3. 没分给线的条目：
     - G2-g1-02：W-08、W-10、W-11 登记 `trading:pool-allocation`，契约补充写明"同一事务"。
     - G2-g4-02：W-14 登记两条卖出用例，契约补充写明周收盘与 R4 窗口怎么组合 W-05 和 W-14。
     - G2-g5-05：W-08、W-09 互补登记；占位演练追加月报与提醒种子（`ba0efe7`）。
     - G2-g2-06：W-35 到 W-37 与板块自有用例双向登记，契约补充写明 W-30 网页签名怎么选钱包。
     - 举一反三：按"场景预置或任务读写的上游表 → W 行"把 134 条登记普查了一遍（`scenarios-e1b2-wrap.test.ts`）。补登的有 W-03 的 32 条、W-06 与 W-07 的 `trading:follow-chain`、W-10 的 `follow:lock`、W-11 的 `console:manual-sell`。不需要登记的 29 条逐条写了理由。
     - G2-g1-05、G2-g1-06：地基一侧的开跑前提与拒绝路径都已登记；其余等上游板块按计划第 7 节交付。
  4. E1c 第二轮的缺口与硬编码：
     - `rules` 报的 `run.test.ts` 写死"`rules.decide` 未交付"已改用合成任务名。同类写法一起改了：`evidence.test.ts` 写死 `prices` 未交付、`delivered-gate.test.ts` 读真实交付文件、`contracts.test.ts` 假定没有行情表（`bc2b7f5`，G-e1c-11）。
     - `follow`、`console` 直接读的三处补了只读出口（`3595cd9`，G-e1c-08 到 G-e1c-10）。
     - W-03 后台读状态补登（G-e1c-12）。
     - `rules:expiry` 场景补 R1 前提（`85b09ce`，G-e1c-13）。
     - `console` 变异 M-18 补断言（`f518a6c`，G-e1c-14）。
     - 确认报价的写入方改定（G-e1c-15）。
  5. `docs/contract-gaps.md` 第二轮一节与返修记录、本节，以及决策文件里的"E1b 第二轮返修与收尾"。

**[需要你决定] 的答复**：发起人对 14 条一律照推荐（推翻已有答案：否），三条线和收尾按推荐落地；逐条见 `docs/contract-gaps.md`。

**这一轮对锁定验收、夹具、场景的改动与理由**（都只追加或改正，没删断言、没放宽期望值）：
- `follow:payout-verify` 追加账本断言，`follow-payout-verify` 追加 8 条结算记录（G2-g2-03）。
- `rules:expiry` 追加"没有红线"的断言，`rules-expiry-ready` 追加两条事实（G-e1c-13）。
- `console:assign-transfer` 追加一次"填码后仍是灰的"（G-e1c-14）。
- `prices:split` 追加 `price_bars` 的断言（G2-g6-06）。
- `notify-fallback` 的 `restart` 步加标记（G2-g5-03）。
- 三条线各自的改动见各自报告。

**验证**：每组改动都带了用例，例如 `run.test.ts` 的合成任务名、`delivered-gate.test.ts` 开关为 true 的一条、`scenarios-e1b2-wrap.test.ts` 的登记普查与各条静态核对、`contracts/e1b2-wrap.test.ts` 的三个新出口、`preflight.test.ts` 的 `mockLogin`。

**跑过的检查**：本机，在收尾最后一个代码提交 `a92aaa7` 的树上加本节文档；不启动开发服务器，不跑 e2e，不连数据库。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿：
  - typecheck；
  - lint `--max-warnings 0`；
  - 93 个测试文件，1617 条通过、1 条跳过（`run-gate-concurrency.test.ts` 的两连接一组，本机没有 `TEST_POSTGRES_URL`）；
  - `LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=39 findings=0`。
- 第一次全量跑出 1 条失败：`totp.test.ts` 要求每条用例最多一次 `code()`，M-18 追加的那次填码改用 `wrongCode()` 后通过。
- `corepack pnpm secrets` 没有发现。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=633 gaps=0 todo=0 unresolved=0`。

**还开着的事项**：
1. **E1c 实跑**（同第一轮"还开着的事项"第 2 条），要等 E2 动作 1 到 5 做完：
   - 第三种反例"任务没跑、结果已预置"的双视口记录（G2-g7-03）：在 `rules` 候选树上做 `rules:scout-buy` 的变异，记下提交号、两个视口的结果、失败在 `decisionOn` 的 `produced_by` 断言。
   - 三棵候选树先跟上新的 `stage-0`，改用这一轮的出口（`redemptionSellState`、`holderBoughtAfterLock`、`proposalByCommand`、`readSystemState`），不再直接读这些表。
2. **`facts` 交付时**（G2-g6-04）：
   - 按 `data.accessions` 取披露。
   - 按契约补充的口径做原子预留。
   - 带上两连接并发单测和去掉锁的对照。
3. **`prices` 交付时**（G2-g6-06）：`price_bars` 至少有契约里那几列；如果列名不同，就同步改契约补充那一条和 `prices:split` 的断言。
4. **notify 交付时**（G2-g5-03）：在它自己的单测里用 `runStepsWithRestart` 证明 `restart` 步没有成功心跳。
5. **两条链路用例的上游**（G2-g1-05、G2-g1-06）：照旧按计划第 7 节等各板块交付。
6. 第一轮"还开着的事项"里没在这一轮关掉的（V-10、可选的 `profit_share` 种类、CI 上的 120 秒）照旧。
7. 这一轮改过的锁定用例没在浏览器里跑，等 CI 的 e2e 在桌面、手机两个视口跑。

**需要你决定**：
1. **确认报价的有效期和 runner 的轮次对不上**（G-e1c-15 的另一半，影响生产上的主动卖出）。
   - 现状：常规时段 runner 5 分钟一轮，网页只认 120 秒内的报价（l1 的小决定，依据 plan 2.6 第 8 项"报价不超过 2 分钟"）。所以一轮里大约后 3 分钟，主动卖出提交不了。
   - 推荐：保留 120 秒，不改计划的轮次；在契约里让 `trading` 每轮写报价，页面上写明"报价超过 2 分钟，请稍后再试"。理由：卖出前 `trading.sell` 还会再判 98%，但 120 秒是计划写的报价新鲜度，放宽要你决定。
   - 另一种办法：有效期改为 360 秒（一轮加 1 分钟余量），只改 `CONFIRM_QUOTE_MAX_AGE_SECONDS` 一个常量。它会放宽计划 2.6 第 8 项对网页确认价的口径，所以不自行改。
   - 已答复：发起人 2026-12-30 照推荐（保留 120 秒、不改轮次，推翻已有答案：否）；已落地：`12db977`（契约补充"地基返修（答复落地）·确认报价的有效期"，常量与代码不变；页面提示文案归 `console`，建议的 CR 见本节末"答复落地"）。
2. **退款付款单、补付单的提现费由谁承担**（l1 的 need_decision；计划 2.8、2.9 没写）。
   - 推荐：退款单由发起人承担（款没投出去，不该扣跟投人）；补付单不再收第二次（同一笔赎回只扣一次，已含在原付款单的快照里）。
   - 定之前，`follow` 不对这两种单自行假设，`payOutForPayout` 照传入的快照记。
   - 已答复：发起人 2026-12-30 照推荐（退款单由发起人承担，补付单不再收第二次，推翻已有答案：否）；已落地：`12db977`（新导出 `payOutForPayoutSheet`、`PAYOUT_FEE_BEARER`，已有导出签名不变；`holder-ledger-fee.test.ts` 证明三种单的过账结果）。
3. **要不要对新的头再跑第三轮 E1b 审计**（手册 E1b 第 5 步）。这一轮又改了契约补充、接线表与验收登记、五份锁定 spec。
   - 推荐：要，用同样的 7 路提示词。重点看 W-38、契约补充"E1b 第二轮返修（收尾）"、普查例外表和这一轮追加的断言。
   - 这一步要用另一家族的额度，所以由你决定。

**收尾补修（限速间隔）**：收尾时的完整 verify 有 1 条红：`http.test.ts` F7 里 EDGAR 第 2、3 个请求只隔 436 毫秒，要求不少于 490。原因在实现：发送时刻记在调 fetch 之前，负载下两者之间卡一下，下一个请求离真正发出就不满间隔。现在改为 fetch 调用返回之后才记时刻、放下一个；新增的假时钟用例让发出前卡 80 毫秒，旧实现只隔 420 毫秒，新实现满 500 毫秒。
F7 两条和 `llm.test.ts` 的 Codex 到时用例改走假时钟，最小间隔从 490 收紧到 500 毫秒，其余断言不放松。`run-gate-concurrency.test.ts` 里 500 毫秒的等待只用来证明"还没完成"：负载下只会更难完成，不会误报红，所以没改（本机也跑不了，要 `TEST_POSTGRES_URL`）。小决定见 `docs/decisions/foundation.md` 的"E1b 第二轮返修与收尾"。

### 第三轮

- **审计**：Codex CLI 0.180.0（gpt-6.2-sol，推理强度 high，只读沙箱），3 路（a 契约与适配器、b 夹具场景用例、c 调试与测试设施），只复核第二轮改动 `dab7e93..09ba67e`；被审提交 `09ba67e6541fb68317b4d6eccab463a7defdc97e`。17 条（a 9、b 4、c 4），[需要你决定] 的 G3-a-01、G3-b-02、G3-b-04 发起人照推荐答复，推翻已有答案：否。原文与逐条结论见 `docs/contract-gaps.md`"第三轮（被审 09ba67e，只复核第二轮改动）"。
- **返修**（只追加提交）：`2ecbc2f` 代码出口与测试设施（按链核销 `payOutForPayoutOnChain`、通知时刻的日历校验、S-82 的 `price_bars` 读回配额、W-05 兼容表的一次性库登记、地基策略比较只限地基表）；`27356af` 场景、锁定用例改正与登记（`follow-chain` 的 `settle`、`rerun` 先跑 `trading.reconcile`，6 行 W 的两边互指，W-30 入口名与拆合股两步的勘误，`notify:fallback` 重启证明的交付门禁）；`686ef0e` 任务名一节补 `trading.reconcile`。
- **对锁定验收、夹具、场景的改动**（只追加或改正）：`trading-follow-chain` 两步加任务；`rules:once-a-day` 第二轮允许带当天日期原因的 `skipped`、`console:assign-transfer` 兼容选中候选后才启用的动态码框——这两处是按推荐改正卡得过死、会拒绝正确实现的断言，来源、唯一性、"未选不能提交"都保留；第二轮两处钉住原文的核对跟着改正。
- **不是缺口的两半**：G3-a-06 的三条 `routes`（字面请求由契约矩阵直接识别，`extra` 只给辅助函数发的请求）；G3-c-02 的"部署上换进程"（Vercel 函数起不了新进程，改为 `notify` 交付时强制带 `runStepsWithRestart` 单测）。
- **验证**：本机在 `686ef0e` 加本节文档的树上跑 `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿（typecheck；lint `--max-warnings 0`；96 个测试文件，1641 条通过、1 条跳过，跳过的是 `run-gate-concurrency.test.ts`，本机没有 `TEST_POSTGRES_URL`；`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=40 findings=0`），`corepack pnpm secrets` 没有发现；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=633 gaps=0 todo=0 unresolved=0`。第一次完整 verify 红 1 条（`job-names.test.ts`：任务名一节漏了 `trading.reconcile`），`686ef0e` 修好；没有第二次红。改过的锁定用例没在浏览器里跑，等 CI 的 e2e 在桌面、手机两个视口跑。
- **还开着的**：G3-a-01 的双视口实跑等 `trading`、`follow` 交付（同 G2-g1-05）；`follow.payouts` 改用 `payOutForPayoutOnChain`、`rules.decide` 第二轮 `skipped` 的原因写法、`notify` 的重启单测，都由各板块交付时照契约补充做。E1b 到此结束：之后的测试强度类问题交 E1c 的刻意写错实现检验，其余交合并前的最终审查。

### 答复落地（2026-12-30）

- **答复**：发起人 2026-12-30 对上面"E1b 第二轮返修 / 需要你决定"第 1、2 条照推荐（推翻已有答案：否；计划不改）。第 3 条（再审一轮）已由"第三轮"一节做过，不在这里。
- **落地**（只追加提交，已有提交没有改写）：`12db977`。
  1. 确认报价：`CONFIRM_QUOTE_MAX_AGE_SECONDS` 仍 120 秒，runner 轮次不变，代码不动。契约补充（`docs/wiring.md`"地基返修（答复落地）·确认报价的有效期"）写明：`trading` 每轮经现有出口 `job_runs.details.confirmQuote` 写一条带采集时刻的报价；网页在点确认那一刻按服务端时间再判一次，超过 120 秒不收（不写指令、不写确认）；页面提示"报价超过 2 分钟，请稍后再试"这一类意思。
  2. 提现费：新导出 `src/lib/ledger/holder-ledger.ts#payOutForPayoutSheet` 与口径表 `PAYOUT_FEE_BEARER`。种类从 `payouts` 读：赎回单取结算快照，由跟投人承担；退款单、补付单跟投人一侧按 0，这次提现的实际提现费从发起人可用转进已付出（plan 2.8 CR-002"已付出含提现费"）。两边同一个保存点，任一边被拒整笔不写。`payOutForPayout`、`payOutForPayoutOnChain` 签名、行为不变。
  3. 记录：答复、四条小决定和撤回办法在 `docs/decisions/foundation.md`"地基返修（答复落地）"。其中第三条"补付那次的实际提现费也记在发起人名下"是地基补的：答复只说了跟投人不再收第二次。要改就照撤回办法做。
- **建议的 CR（归 `console`，地基没做）**：在 `e2e/support/labels.md` 加一项，例如 `sell.quote-stale | 卖出确认页 | text | 报价超过 2 分钟，请稍后再试`。再在 `console:manual-sell` 追加一条用例：把合成报价的采集时刻预置成 121 秒前，断言确认按钮是灰的、这句提示可见、没有写 `manual-sell` 指令。这两样都改的是名称表和锁定用例，所以写成 CR，由你定；地基这次没改 `docs/plan.md` 和锁定用例。
- **对锁定验收、夹具、场景的改动**：没有。`follow:payout-verify` 里赎回单的过账（620.00、619.99、620.00）走新出口结果相同，用例照旧。
- **验证**：本机在 `12db977` 加本节文档的树上跑：
  - 改动相关的单测：`holder-ledger-fee.test.ts`（新，5 条）、`e1b3.test.ts` 都通过。
  - `corepack pnpm verify` 全绿，没有出现红：typecheck；lint `--max-warnings 0`；97 个测试文件，1646 条通过、1 条跳过（`run-gate-concurrency.test.ts`，本机没有 `TEST_POSTGRES_URL`）；`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=40 findings=0`。
  - `corepack pnpm secrets` 没有发现。
  - `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=633 gaps=0 todo=0 unresolved=0`。
  - 没有推送，没有用 GitHub 写命令。

## E1c 实跑与审查预跑的返修

返修草稿 PR #17（分支 `stage-0`），只往上追加提交，已有提交没有改写。开工先合进 `origin/main`（`35f1ecc`，没有冲突；main 这次带来的是 `.ai/bin/required-tests.mjs`、`.github/scripts/test/required-tests-cases.mjs`、`docs/workflow-manual.md` 三个文件，8b 证据绑定按 `@` 之前比较的那次修正）。小决定与撤回办法在 `docs/decisions/foundation.md`"E1c 实跑与审查预跑的返修"。

### A. E1c 第 6 步实跑：调试入口降往返（`f3a6f64`）

- **起因**：E1c 第 6 步在一次性测试库上实跑 rules 参考实现，18 条里 11 条过、7 条超时（`rules:scout-each-missing`、`confirm-each-missing`、`upgrade-each-missing`、`red-flags`、`red-flag-ack`、`scout-second`、`replay`）。分诊（主副本 `local/ref/rules/foundation-asks.md`）认定是地基问题：调试入口与数据库的往返太多，多子运行的用例撞上 `playwright.config.ts` 的 60 秒时限。
- **改动**：
  - `src/lib/debug/seed.ts`：列信息按请求缓存、一次查回（`loadColumns`）；新增 `insertRows`、`insertSeed`，一张表一条多行 VALUES，没给的列写 `DEFAULT`；核对与报错的先后与逐行写入相同。`insertRow` 签名不变，改为调 `insertRows`。
  - `src/lib/debug/run.ts`：`scopedCatalog` 一条查询拿回带 `scope` 的表与列，`readBack` 共用；`readBack(scope, { table })` 可只读一张表，返回形状不变；`cleanupRun` 先单独提交 `cleaning`，再在一个事务里删完每张表、记进度、标 `cleaned`，`failAfter` 续清演练照旧；`runScenario` 的场景种子与步骤种子走 `insertSeed`，共用一份列缓存。
  - `src/app/api/debug/run/route.ts`：GET 多收 `table`；`e2e/support/run.ts`：`rows()`、`job()`、`jobIn()` 只读那一张表，`read()`、`cleanupAll` 仍整读。
  - `docs/wiring.md` S-03、S-82 两行补写上面两点。
- **往返次数**（新用例 `src/lib/debug/roundtrips.test.ts`"一次子运行（follow-view，78 行种子、9 张表）"）：一次子运行照多子运行锁定用例的做法，依次是登记、跑场景、按表读 3 次、整读 1 次、清理、清理后整读。在只装地基引导迁移的库上（带 `scope` 的表 T = 40）实测，每个事务按 begin、`statement_timeout`、commit 另算 3 次往返：

  | | 查询 | 事务 | 往返 |
  |---|---|---|---|
  | 改前（`249ec61` 的 `run.ts`、`seed.ts`，同一段子运行） | 721 | 50 | 871 |
  | 改后 | 160 | 12 | 196（约为改前的 22%） |

  用例断言每个子运行的往返不超过 `4T + 60`，并且低于 871 的 30%。改前的数字是这样得到的：把 `249ec61` 的两个文件临时换回来跑同一条用例，跑完已恢复，没有提交。
- **行为不变的用例**（同一文件）：批量写入与逐行写入读回逐列相同；各行给的列不同时取默认值；报错的先后（自带 `scope`、没有的列、数据库拒绝先于后面的列名错、不存在的表、不合格的表名 400 `bad-table`）；按表读回与整读的同一张表相同，非 `scope` 基表、`e2e_runs`、注入样式的表名都返回空；清理两个事务完成，`failAfter=2` 后留在 `cleaning`、续清后为空、进度记全。原有的 `run.test.ts`、`route.test.ts`、`identity.test.ts`、场景单测（`scenario-seeds`、`scenarios-*`、`samples.test.ts`、`e1c-preseeded`、`placeholder-drill`）、`e2e/support/*.test.ts` 都过（43 个文件，896 条通过、2 条跳过）。
- **`test.setTimeout`**：没有加，锁定用例一条没动。估算依据：分诊里桌面端 7 个子运行约 60 秒，反推每次往返约 9 到 10 毫秒；最重的 `rules:upgrade-each-missing`（10 个子运行）改后约 2200 次往返，约 20 到 25 秒，离 60 秒有一倍以上余量。如果 F1 的 CI 上仍有哪条超时，再在那条锁定用例里只追加 `test.setTimeout`（见决策文件）。
- **没在本机实测的**：远程测试库上的实际秒数。本机只有 PGlite，数字来自查询计数。

### B. 合并前全量审查预跑（3.2b r13，Codex，被审 `249ec61`）的 3 条必修

1. **P1 `src/lib/ledger/holder-ledger.ts`：重复核销扣了发起人余额**（`6967c31`）
   - 结论：属实。`payOutForPayoutSheet` 跟投人一侧回 duplicate 之后，仍按这次传入的提现费给发起人补记 `payout-fee`。首次按 0 过账时发起人一侧没有写，所以重试带上非零提现费就会扣他的可用，接口却回 duplicate。按计划 2.8、2.9 与 `docs/contract-gaps.md` 里"退款单提现费由发起人承担"的答复，重复核销必须保持账本不变。
   - 修法：跟投人一侧回 duplicate 就两边都不写，回第一次记下的 `posted`、`ownerFee`（取流水）。举一反三：跟投人一侧这次才写、发起人一侧却已有这组提现费流水时，整笔拒绝 `payout-mismatch`。同一类入口也查了：`shareProfit` 只记一边会抛错；`creditSaleProceeds` 两笔结果不一致会拒绝；`settleRedemptionLedger` 重跑回第一次的结算记录；`payOutForPayoutOnChain` 只有一边。这几处不需要改。
   - 用例（`src/lib/ledger/holder-ledger-fee.test.ts`）：`r13-F1 重复核销保持账本不变…`（退款单、补付单首次按 0、重试 1、0.50、0；首次 1.00、重试换提现费或少付）；`r13-F1 审查给的复现…`；`r13-F1 举一反三：发起人一侧已有这组的提现费流水…`。前两条在修之前的代码上先跑过，确实失败。
2. **P2 `.github/workflows/ci.yml`：双连接并发测试在 CI 里被跳过**（`0f8a6cb`）
   - 结论：属实。只有权限测试那一步设了 `TEST_POSTGRES_URL`，`src/lib/db/run-gate-concurrency.test.ts`（G2-g3-03、G2-g7-06，网页写入与清理双连接并发）在 verify 里一直被跳过。
   - 修法：那一步改名为"权限测试与双连接并发测试（PostgreSQL 服务容器）"，命令里一并点名这个文件（仍是 `--no-file-parallelism`）。
   - 用例：`run-gate-concurrency.test.ts` 的 `r13-F2 CI 在设了 TEST_POSTGRES_URL 的步骤里点名跑每个只在 PostgreSQL 上跑的测试文件`（举一反三，扫所有"没有它就跳过"的测试文件）。在旧的 `ci.yml` 上先跑过，确实失败；审查给的复现在新文件上通过。
   - 没在本机实测的：本机没有 PostgreSQL 服务端（也没有 docker），并发用例本身要到 CI 才实跑。A 部分改了清理的事务划分，但锁的顺序没变：先单独提交 `cleaning`，要等持 `for share` 的写事务提交。所以这条用例的三条断言照样成立，这一点是读代码推的。
3. **P2 `.github/workflows/e2e.yml`：免领槽位的 stage-0 预览仍跑 slot 查询**（`b7e0614`）
   - 结论：属实。slot 作业只看开关和"不是 integration"，stage-0 预览（目标 main，`requiresSlot` 为假）照样查状态，查询失败会让 browser 不跑、E2 的验收证据变红（违反 S2）。
   - 修法：slot 作业三步都加上"`github.event.deployment.ref` 不是 `stage-0` / `refs/heads/stage-0`"。deploy 作业没动，与 main 上的模板逐字相同（按 deploy 作业切出来比对过）。`node --test .github/scripts/test/workflow-shape-cases.mjs` 63 条通过、0 条失败。判断依据：deploy 只认头分支就是部署分支的 PR，`stage-0` 只有目标 main 一类；万一判断错了，开跑前核对会中止。审查给的复现要求 deploy 多导出 `slot`，与"deploy 逐字相同"冲突，所以按它的用意改，没有照字面（那条复现脚本在新文件上仍不通过）。browser 作业里没有别的槽位查询。
   - 用例（`src/lib/testing/stage0-workflows.test.ts`）：`r13-F3 槽位模式下 stage-0 预览免领槽位…`、`r13-F3 要领槽位的 PR 预览照旧查…`、`r13-F3 stage-0 只有目标是 main 的一类…`。这几条按 `if` 条件实算每一步跑不跑；第一条在旧文件上先跑过，确实失败。原有的"F1 取值的作业"一条按新条件更新。

### 对锁定验收、夹具、场景的改动

没有。`e2e/acceptance/**`、`playwright.config.ts`、场景 JSON 都没改；`e2e/support/run.ts` 只改了 `rows()` 的读法，返回值不变。

### 验证

本机在 `b7e0614` 加本节文档、`docs/wiring.md` 与决策文件的树上跑：
- 平时只跑和改动有关的单测（`corepack pnpm vitest run <文件…> --maxWorkers=1`），每一处都写在上面。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿，只跑了一次，没有出现红：
  - typecheck 通过；lint `--max-warnings 0` 通过；
  - 101 个测试文件，1676 条通过、3 条跳过。跳过的 3 条是：`run-gate-concurrency.test.ts` 的并发组（本机没有 `TEST_POSTGRES_URL`，CI 那一步实跑）；`stage0-workflows.test.ts` 的"deploy 作业与暂存模板逐字相同"（暂存目录已在 E2 移走，这一轮按 deploy 作业切出来与 `origin/main` 手工比对过）；`notify-restart.test.ts` 的已交付组（notify 还没交付）。
  - acceptance：`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134`、`SPEC-LINT files=43 findings=0`。
- `node --test .github/scripts/test/workflow-shape-cases.mjs`：63 条通过、0 条失败。
- `corepack pnpm secrets` 没有发现。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=633 gaps=0 todo=0 unresolved=0`。
- 没有推送，没有用 GitHub 写命令；`package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`.ai/`、`playwright.config.ts` 都没改。

### 还开着的

- 远程测试库上多子运行锁定用例的实际耗时：要等 F1 的 CI（或下一次 E1c 实跑）给出秒数。仍超时就按决策文件在那条锁定用例里只追加 `test.setTimeout`。
- r13 F2 的并发用例：第一次在 CI 的服务容器上实跑，要看这一轮 PR 的 verify 作业结果。
- 分诊里顺带提的工具问题（`.ai/bin/ref-verify.mjs` 超时不带 `detail`）在 `.ai/` 里，这一轮不改。要改就作为地基变更另提。

## 审查欠账与这一轮的返修

返修草稿 PR #17（分支 `stage-0`），只往上追加提交，已有提交没有改写。开工先 `git fetch origin && git merge --no-edit origin/main`：`origin/main`（`842265d`）已在 `stage-0` 里，`Already up to date`，没有冲突。

**新规则（发起人 2026-12-30 定）**：只有 P1、跟钱权限密钥有关的、会误导后面板块或让已交付板块退步的、更严清单下任何一条不满足的，才挡住合并；其余 P2、P3 记成欠账，最迟 F2 之前关闭。
- 注意：`main`（`842265d`）上的 `.ai/prompts/review-output.md` 里还没有这条规则。规则文字在没合并的分支 `origin/e2/review-debt-rule`（`45af09f`，改 `.ai/prompts/review-output.md`、`module-review.md`、`docs/workflow-manual.md`）。这一轮按发起人在会话里定的规则做，没有合那个分支（`.ai/` 不归这一轮改）。那个分支合进 `main` 之前，3.2b 审查拿到的仍是旧的回执格式，下面 B 里的 6 条可能仍被提成必修。

### A. 按新规则升为挡住合并的两条

1. **R2-F19（钱）公链适配器的金额比较**（`245f302`、`123ac8a`）
   - 结论：审查点名的 `usdcTransfersTo` 在被审提交 `249ec61` 里已经按六位小数规范化（`c6476e94`，用例"500、500.00、500.000000 是同一个金额"）；审查给的复现在当前代码上通过。举一反三查到同一适配器里另外三处还按字符串比较，或者收了非规范的输入：
     - `src/lib/adapters/chain/parse.ts#checkReceipt`、`#receiptConfirms`：调用方给的金额按字符串全等比，`"500.00"` 对不上链上的 `500.000000`；
     - `#judgePayoutDetail`（W-24、W-29 的付款核对）：应付金额收超过六位小数的写法，`500.0000001` 会被判少付，生成一张 USDC 付不出去的补付单。
   - 修法：新增 `usdcAmount`（`^\d+(\.\d{1,6})?$`，规范成六位小数，否则 null），`usdcTransfersTo` 改用它（行为不变）；`checkReceipt` 规范化后再比，非规范写法判 `unverifiable`；`receiptConfirms` 同样规范化，非规范判 `false`；`judgePayoutDetail` 的应付金额超过六位小数判 `unreadable`（不核销、不生成补付单）。W-29 的 `openPayouts`、`payoutHistory` 只读回金额，不做比较；全仓 `grep` 没有别的金额字符串全等比较。
   - 用例（`src/lib/adapters/chain/chain.test.ts`"金额写法（审查建议 R2-F19）"）：`回执核对：500、500.00、500.000000 都对得上；超过六位小数或写法不对判读不清`、`付款核对：应付金额超过六位小数判 unreadable，不按少付生成付不出去的补付单`。两条在修之前的代码上都失败（`expected 'mismatch' to be 'match'`；补付单那条判了 `short`）。
2. **R1-F20（权限/准入）400 人上限的名额分配**（`caa85dd`）
   - 结论：部分属实。`admitAccountTx` 在被审提交里已经先取按范围的事务级咨询锁（`612d546d`，第三次审查 F11），在默认的 read committed 下，计数和新增是串行的。缺口有两处：一是锁只在 read committed 下管用，调用方事务如果是 repeatable read 或 serializable，计数用的是事务开头的快照，等到锁之后也看不到先拿锁的事务已提交的新增，会凭旧的 399 放进第 401 个；二是一直没有两连接的并发证明。
   - 修法：取锁之后核对 `current_setting('transaction_isolation')`，不是 read committed 就抛 `AdmissionIsolationError`、不登记（宁可这次登录失败，也不超上限）。计数和新增合成一条带条件的插入（`insert … select … where (select count(*) …) < 400 … returning 1`）。
   - 用例：`src/lib/auth/admit.test.ts` 的 `R1-F20 调用方事务不是 read committed（计数用事务开头的旧快照，咨询锁挡不住超额）：抛错、不登记`（PGlite；修之前在当前代码上失败：`promise resolved "true" instead of rejecting`）。新文件 `src/lib/auth/admit-concurrency.test.ts`，两连接，沿用 `TEST_POSTGRES_URL` 的写法：`399 个账号时两个新账号同时到：先拿到名额的提交之前另一个在等，提交后它被拒，总数正好 400`；`调用方是 repeatable read、快照早于对方提交：不凭旧快照的 399 获准第 401 个，抛错、不登记`。`.github/workflows/ci.yml` 的服务容器那一步点名跑这个文件（r13-F2 的守卫要求点名每个只在 PostgreSQL 上跑的文件）。`src/app/login/actions.test.ts` 的假库按新语句回答。
   - 没在本机实测的：本机没有 PostgreSQL 服务端，也没有 docker，两连接用例要到 CI 才实跑。第二条在旧代码上的失败（总数 401）是按 PostgreSQL 的快照规则推出来的，没在本机跑过。

### D. 锁定用例加强：`follow:redeem-sign`（`a1bc99c`）

E1c follow 实跑提出（主副本 `local/ref/follow/foundation-asks.md` 第一条，反例 M-08）。原来发过期签名时，已经有一条处理中的赎回；过期校验放宽的实现也只会因"已在处理"得到 409，抓不到"过期申请被收下"。现在在页面确认第一条赎回之前，先 POST 一个签名时间早 6 分钟的申请，断言 400、带原因，`redemptions`、`redeem_nonces` 都没有新行。只追加，原有断言和期望一条没动。`required-tests.json` 不用改（路由、表都已登记），契约矩阵 `accesses` 从 633 变成 634，gaps=0。follow 还没交付，这条在浏览器里要等 follow 交付时由 CI 在两个视口跑。

### B. 转成欠账的 6 条

都登记在 `docs/review-risks.md`。来源写"3.2b 审查 r13（被审 249ec61）的 <编号>"，处理办法是"F1 开跑时的地基欠账 PR 修"，最迟关闭写"F2 之前"：

| 编号 | 审查编号 | 内容 | 状态 |
|---|---|---|---|
| RK-037 | r13-F3 | 槽位模式下免领槽位的 stage-0 预览仍运行 slot 查询 | 已修待核对（`b7e0614`，下次审查确认后关闭） |
| RK-038 | R1-F21 | 备份用后台角色导出整库，导出与恢复范围要在隔离演练里按正式角色验证 | 未关闭 |
| RK-039 | R1-F23 | 限速等待和每轮请求计数只在进程内，跨轮不能延续，按计划 3.1 补跨轮验证 | 未关闭 |
| RK-040 | R1-F22 | 交接报告的身份核对入口写法，以及第一批 disclosures、console、notify 实际调用的共享接口清单 | 已修待核对（最终审查 r14 F5、F6，见下面 E） |
| RK-041 | R11-F5 | 第一批各一条最小用例（W-16、W-13、W-04）的实跑证据，console 审批后队列与凭证中断恢复的实跑记录（第一批合并前补齐） | 已修待核对（最终审查 r14 F5，`8af8998`，实跑证据见推送后 CI 的 verify 作业） |
| RK-042 | R3-F17 | 交接报告前部关于暂存 e2e 工作流的旧说法（P3） | 未关闭 |

已被后来的返修解决的 6 条，不登记：
- R3-F16：已由 `df2cd29` 解决（收录 `docs/contract-gaps.md`，逐条写结论与返修记录；之后的第二、三轮返修记录也在同一个文件里）。
- R4-F8：已由 `5412522` 解决（main 上 E2 动作 8b：地基的证明门禁只核对地基提供的证明，134 条板块用例是 `unverified` 不再挡门一）；E1c 参考实现的实跑记录见上面"E1c 实跑与审查预跑的返修"一节和"E1b 契约缺口审计与返修"一节。门一要的双视口报告照流程由 CI 在地基 PR 最后的提交上给出。
- R5-F5：已由 `5055bec` 解决（E2 动作 3 把暂存工作流移进 `.github/`、删掉 `stage0/` 副本；`node --test .github/scripts/test/workflow-shape-cases.mjs` 对着实际的 `.github/workflows/e2e.yml` 跑，见下面"验证"）。
- R7-F5：已由 `5acc8a8` 解决（交接第 3.1 节写明：启用槽位时 `DATABASE_URL`、`WORKER_DATABASE_URL` 收窄成只给 `integration`、`manual-test` 的分支级变量，`manual-test` 另设分支级 `PREVIEW_SCHEMA_MODE=shared`）。
- R7-F6：已由 `fa1ea17` 解决（`docs/acceptance-script.md`"真实读取披露"补上读回后按运行编号清理成功、故意失败两组记录，并核对清理结果）。
- R10-F3：已由 `fa1ea17` 解决（交接报告 E3 动作 3 一行补上人工读回后按运行编号清理两组样板记录，读回 `cleaned`、各表为空、`lookup` 两次 `found:false`）。

**F1 开跑时开地基欠账 PR，与第一批并行，第二批开始前合进去。**

### 验证

本机在 `a1bc99c` 加本节文档、`docs/review-risks.md` 与决策文件的树上跑：
- 平时只跑和改动有关的单测（`corepack pnpm vitest run <文件…> --maxWorkers=1`）：`src/lib/adapters/chain/`、`src/lib/adapters/variants.test.ts`、`src/lib/auth/`、`src/app/login`、`src/app/api/auth`、`src/app/api/debug/run`、`e2e/support/scenarios-e1b2-wrap.test.ts`。
- `corepack pnpm install --frozen-lockfile && corepack pnpm verify` 全绿，只跑了一次，没有出现红：
  - typecheck 通过；lint `--max-warnings 0` 通过；
  - 102 个测试文件（101 个通过、1 个整份跳过），1679 条通过、5 条跳过。跳过的是：`admit-concurrency.test.ts` 的 2 条、`run-gate-concurrency.test.ts` 的并发组（本机没有 `TEST_POSTGRES_URL`，CI 服务容器那一步实跑）；`stage0-workflows.test.ts` 的"deploy 作业与暂存模板逐字相同"；`notify-restart.test.ts` 的已交付组；
  - acceptance：`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=134`、`SPEC-LINT files=43 findings=0`。
- `node --test .github/scripts/test/workflow-shape-cases.mjs`：63 条通过、0 条失败。
- `corepack pnpm secrets` 没有发现。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=634 gaps=0 todo=0 unresolved=0`。
- 没有推送，没有用 GitHub 写命令；`package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`docs/tier.md`、`docs/ops/authorizations.md`、`.ai/`、`playwright.config.ts` 都没改。`.github/workflows/ci.yml` 只在服务容器那一步的命令里多点名一个测试文件。
- 改过的锁定用例 `follow:redeem-sign` 没在浏览器里跑（全量 e2e 只由 CI 跑，follow 还没交付）。

### 还开着的

- R1-F20 的两连接用例第一次在 CI 的服务容器上实跑，要看这一轮 PR 的 verify 结果。
- 新审查规则还没进 `main`（在 `origin/e2/review-debt-rule`）。合进去之前，下一次 3.2b 审查可能仍把 B 里的 6 条提成必修。

### E. 合并前最终审查第 14 轮（被审 `2bb60f4`，结论 human）的返修

回执在主副本 `local/review/stage-0/r14/receipt.json`（同目录 `result.md`）。按 `main` 上的新审查规则修 F1、F2、F4、F5、F6；F3（E1c 三个补丁的另一家族复核）由编排另行处理，这一轮没动。每条先确认在当前代码上失败（跑回执里的复现命令，或先写用例），再修；锁定验收只追加。

| 条目 | 改了什么 | 用例 | 提交 |
|---|---|---|---|
| F1（CI） | `.github/workflows/e2e.yml` 的 `slot` 作业加第一步 `need`：部署记录写分支名时只看名字（`stage-0` 免领、别的分支只可能是目标 `integration` 的 PR，要领），不联网；写的是提交号时照 deploy 认 PR 的同一套筛选读一次这个提交的 PR，恰好一条才定，按 `requiresSlot`（目标是 `integration` 才要）写 `required`。后三步（checkout、setup-node、查状态）的条件改成 `… && steps.need.outputs.required == 'true'`，定下不要就不查状态；`slot` 作业多一项输出 `required` 和 `pull-requests: read`。`browser` 加 `if: ${{ !cancelled() && needs.deploy.result == 'success' && (needs.slot.result == 'success' \|\| needs.slot.outputs.required != 'true') }}`：只有定下要槽位之后又失败时不跑，slot 作业在定之前失败也照跑，由开跑前核对把关。`deploy` 作业一个字没改。 | 回执的复现命令：改前 `AssertionError: true !== false`，改后通过。`src/lib/testing/stage0-workflows.test.ts` 的 `r14-F1` 六条（以提交号作为 ref 的 stage-0 → main 预览 `required=false`、只读一次 PR、不查状态；分支名两种；别的分支名；目标 integration 与 `deploymentOutputs` 的 `slot` 一致；读不到或认不出时失败、不写 `required`；browser 条件的九种组合），改前在旧工作流上 9 条失败，改后全过；`r13-F3` 两条和"取值的作业"一条按四步改写。`node --test .github/scripts/test/workflow-shape-cases.mjs` 63 条全过，RT-38、`failure-comment-cases.mjs`、`preview-evidence-cases.mjs` 全过 | `c7a8703` |
| F2（锁定用例） | `e2e/acceptance/follow.spec.ts` 的 `follow:approved-view` 末尾追加一条：`main` 里要有 `500 / 1800` 形式的份额（夹具 `follow-view` 当前快照里 A 的分子 `500.000000`、分母 `1800.000000`，计划 4.8"看到……份额"、2.9"份额按本金原值存，分子分母都存"；小数位、全角斜杠、千分位不限）。原有断言一条没动。 | 回执的复现命令：改前 `Missing expected rejection`，改后通过。acceptance：`SPEC-LINT files=43 findings=0` | `fd87e06` |
| F4（锁定用例证据） | 不改代码。`rules:scout-buy` 已有这条断言：`e2e/acceptance/rules.spec.ts` 第 18 行 `expect(d.produced_by).toBe("rules.decide");`，在 `decisionOn`（第 14 行）里，`rules:scout-buy` 第 38 行 `decisionOn(withV13, "2027-01-05")` 调它。场景预置的行一律由灌种写成 `produced_by = fixture`（`src/lib/debug/seed.ts#insertRows`，场景自己写 `produced_by` 会被拒），所以任务没有产出、结果由场景预置时，第 16 行"当天正好一条决策"通过，第 18 行失败，报：`expect(received).toBe(expected) // Object.is equality`、`Expected: "rules.decide"`、`Received: "fixture"`（本机用 `@playwright/test` 的 `expect` 核对过这段文字）。E1c 的反例 M-10 照 `src/lib/testing/e1c-preseeded.test.ts` 的变异写法（`rules.decide` 照常登记、跳过决策逻辑，`rules-scout@with-v13` 的预置里多一条买入决策），由编排去做。 | `src/lib/testing/e1c-preseeded.test.ts` 7 条全过（含"变异：……decisionOn 的 produced_by 断言失败"） | 本节文档提交 |
| F5（更严清单，RK-040、RK-041） | 新增 `src/lib/testing/first-batch-shared.test.ts`，照 `admit-concurrency.test.ts` 的写法只在设了 `TEST_POSTGRES_URL` 时跑；`.github/workflows/ci.yml` 服务容器那一步点名跑它。测试身份：范围 `e2e-first-batch`，网页 `test_web`、后台 `test_worker`；无权角色：`prod_web`、`prod_worker`（进不了 `business_test`），以及网页角色写 `live`（行级权限只放行 `e2e-`）。只用 W 行的共享接口和 runner 锁，没有发现缺接口。 | 用例名见下表。已有的守卫 `src/lib/db/run-gate-concurrency.test.ts` 的 `r13-F2`（每份只在 PostgreSQL 上跑的用例文件都要在 `ci.yml` 那一步点名）把新文件算进去：只加文件、不改 `ci.yml` 时它失败在 `first-batch-shared.test.ts`。**实跑证据见推送后 CI 的 verify 作业**（服务容器那一步）。本机没有 PostgreSQL 服务端：单连接部分在 PGlite 上临时去掉跳过跑过一遍（4 条过，文件已还原），两条连接与会话级咨询锁的部分只在 CI 实跑 | `8af8998` |
| F6（建议，P3） | 交接第 3.1 节第 1 步改成核对 `.github/workflows/` 里的两份工作流（`stage0/` 副本已由 `5055bec` 删掉，没有可移的）；第 5 步的角色核对改用 S-81 身份探针 `GET /api/debug/run?op=identity`（带 `x-debug-token`），读 `databaseRole`、`workerRole`、`databaseProject`、`workerProject`；深度健康探针只看 `"status":"ok"`。只改文档。 | — | 本节文档提交 |

F5 的用例（文件 `src/lib/testing/first-batch-shared.test.ts`，`describe`"第一批按测试身份调用共享接口（只在 TEST_POSTGRES_URL 的 PostgreSQL 上跑）"）：

| 板块 | 共享接口 | 用例名 | 输入 | 持久化与读回 | 拒绝结果 |
|---|---|---|---|---|---|
| disclosures | W-16 `src/lib/adapters/edgar/index.ts`（`createAdapters` 的 Mock EDGAR，夹具 `edgar-sample` 继承 `foundation-mocks`） | `W-16 disclosures 读披露：测试身份经 Mock EDGAR 读到清单与正文，写进 e2e- 范围再以网页角色读回；拦截页算读取失败；无权角色被拒` | 提交清单两条 6-K（`…-27-000004`、`…-27-000003`），正文读得到 `000004` | 后台角色写 `disclosures` 两次只留两行，网页角色读回同样两行 | 拦截页 `{ok:false, reason:"blocked-page"}`；网页角色写 `live` 被行级权限拒；`prod_web`、`prod_worker` `permission denied` |
| console | W-13 `src/lib/auth/session.ts#requireOwner`（`requireFollower`、`findFollower`） | `W-13 console 身份检查：Mock 登录的发起人过 requireOwner、读回身份与范围；跟投人、其他人 403，没登录 401；行级权限下没绑定身份读不到跟投人；无权角色被拒` | Mock 登录的签名 Cookie（发起人、跟投人 A、其他人、没登录） | 发起人读回 `userId`、`scope`、`via:"mock"`；跟投人读回预置的跟投人编号 | 跟投人、其他人 403，没登录 401；网页角色不绑定身份读不到跟投人；`prod_web` `permission denied` |
| notify | W-04 `src/lib/notify/outbox.ts#enqueue` | `W-04 notify 发件箱去重：同一事件键写两次（含两条连接同时写）只留一条，读回原样；网页角色写 live 与生产角色被拒` | 同一事件键写两次（第二次参数不同）；另一个键两条连接同时写 | 第一次 `created:true`、之后 `created:false`；同时写时后到的等先到的提交；读回两行、参数是第一次的 | 网页角色写 `live` 被行级权限拒；`prod_worker` `permission denied` |
| console | W-36 `CommandSubmission`、W-10 `verifiedCommands`、`markCommandExecuted`，W-04 `enqueue`，`src/lib/runner/lock.ts#acquireRunnerLock` | `console 同一条合成指令：审批 → 核验入队 → runner 锁失效且执行中断 → 新 runner 取锁后凭同一核验继续，只执行一次` | 发起人提交一条要动态码的 `approve-follower`（网页角色同一事务写指令和动态码） | runner A 取锁、核验（`verified_at` 固定、删动态码）后入队；A 执行到一半事务中断（副作用不留），A 的锁连接被断开（`held()` 为假）；runner B 取锁后队列里还是同一条、同一次核验，执行一次（`applied:true`），通知只有一条 | A 在时第二个 runner 取不到锁；B 没提交时另一条连接上的重复执行在等，之后 `not-pending`；重跑一轮队列为空、再回写 `not-pending` |

**对 E1c 登记的影响**：`.ai/bin/required-tests.mjs` 规定 `at` 之后地基除文档和登记外有改动，`reference` 就算过期。F1、F2、F5 都改了代码，所以 62 条 `reference` 在新的头上都是 `stale=yes`（`status --ref 2bb60f4` 为 `stale=0`，`--ref HEAD` 为 `stale=62`）；`pnpm verify` 跑的是 `check`，不受影响。要重跑 E1c 第 6 步再更新 `verified`。另外，follow 参考实现（主副本 `local/ref/follow/tree/src/features/follow/web.ts#investView`）把份额写成百分数 `27.77%`，过不了 F2 追加的断言；重跑前参考实现要改成写分子和分母（例如 `500.00 / 1800.00`）。由编排处理。

**验证**：平时只跑和改动有关的测试文件（`stage0-workflows.test.ts`、`e1c-preseeded.test.ts`、`run-gate-concurrency.test.ts`、`first-batch-shared.test.ts`）。`corepack pnpm install --frozen-lockfile && corepack pnpm verify` 第一次红了一条：`run-gate-concurrency.test.ts` 的 `r13-F2` 把我新加的重复守卫 `r14-F5`（`stage0-workflows.test.ts`）当成门控文件；删掉重复的那条（`2834a5f`）后再跑一次全绿：typecheck、lint `--max-warnings 0` 通过；103 个测试文件（101 个通过、2 个整份跳过：`admit-concurrency.test.ts`、`first-batch-shared.test.ts`，本机没有 `TEST_POSTGRES_URL`），1685 条通过、9 条跳过；acceptance `LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=72`、`SPEC-LINT files=43 findings=0`。`node --test .github/scripts/test/workflow-shape-cases.mjs` 63 条全过；`node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=634 gaps=0 todo=0 unresolved=0`；`corepack pnpm secrets` 没有发现。没有推送，没有用 GitHub 写命令；`package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`docs/tier.md`、`docs/ops/authorizations.md`、`.ai/`、`playwright.config.ts` 都没改。改过的锁定用例 `follow:approved-view` 没在浏览器里跑（全量 e2e 只由 CI 跑，follow 还没交付）。

**还开着的**：F5 的四条和 R1-F20 的两连接用例都要等推送后 CI 的 verify 作业给出实跑结果，看过运行编号再把 RK-040、RK-041 改成"已关闭"；F1 的 `need` 一步要等第一次开了槽位模式的 e2e 运行才在 GitHub 上实跑；F3 由编排处理；62 条 `reference` 要重跑 E1c 第 6 步（见上）。

### F. 合并前最终审查第 15 轮（被审 `6206d8e`，结论 human）的返修

回执在 `local/review/stage-0/r15/receipt.json`（同目录 `result.md`）。必修 4 条（F1 到 F4）都处理了：F1、F3、F4 在地基里修；F2 的补丁和核对都在 E1c 候选树里，交给编排。suggest 15 条没修，逐条登记成欠账（见下面"欠账"）。每条都先写一条在当前代码上失败的用例，或者先跑回执的复现命令确认它失败，再修。锁定验收只改正了一条断言的写法（F3），没有删断言。夹具、场景都没动。

| 条目 | 改了什么 | 用例与证据 | 提交 |
|---|---|---|---|
| F1（CI，S2） | `.github/workflows/e2e.yml` 的 `slot` 作业 `need` 一步：部署记录写的是提交号时要读 PR，最多读三次，间隔 5 秒。三次都读不到，或者读到的认不出恰好一条（deploy 已经认过一次，再读一次结果变了），就打一条 `::warning::`、退出 0、不写 `required`。这样后三步不运行（不查状态），预期值为空，`slot` 作业算成功，browser 照跑，整次工作流的结论由 browser 决定。真要槽位的预览由开跑前核对中止：见到槽位模式却没有预期值（`e2e/support/preflight.ts` 第 77 行），不会假绿。deploy 作业、browser 的条件、证据文件一个字都没改。 | 回执的复现命令：改前 `AssertionError: Got unwanted exception`，改后通过（不设 `NEED_RETRY_MS`，实际等了两次 5 秒）。`src/lib/testing/stage0-workflows.test.ts` 新增 `r15-F1` 两条（第一、二次读失败、第三次读到时照常定 `required`；回执复现在 `vm` 里跑，不抛错、不写输出）。原来的 `r14-F1 读不到 PR、认不出……失败` 一条，期望改成"不失败、不写 required、不查状态、读三次"（改名 `r14-F1/r15-F1`）。改前这三条都失败，改后 30 条通过、1 条跳过。`node --test .github/scripts/test/workflow-shape-cases.mjs` 63 条全过 | `fa6bcc7` |
| F2（E1c 第三种反例，G2-g7-03） | 地基里没有可改的。M-10 的实现补丁、预置补丁和 Codex 核对都在候选树 `../BTDRinvestment/local/ref/rules/m10/` 里，这一轮按要求不动。`check.md` 末行仍是 `M10-CHECK: 退回 实现补丁同时改变了任务详情和决策写入之外的行为`，回执的复现命令（`rg -q '^M10-CHECK: 合格…'`）照旧失败。`docs/contract-gaps.md` 的 G2-g7-03 记下这一轮的结论，还是"部分补"。 | 交编排，见下一行 | 本节文档提交 |
| F3（锁定用例误导 follow） | `e2e/acceptance/follow.spec.ts` 的 `follow:approved-view`：r14 追加的份额断言只认"500 / 1800"。计划 2.9 规定的是份额怎么存（分子分母都存），4.8 只要求"看到……份额"，所以这是在改正写法，不是放松。现在认份额 500 ÷ 1800 的这几种写法：分子 / 分母（可约成 5/18，小数位、全角斜杠、千分位不限）、至少一位小数的百分数（27.8%、27.78%、27.7%、27.77%……，四舍五入或截断都算，全角 ％ 也算）、至少三位的小数（0.278、0.2778……）。前后紧挨着别的数字的不算。原有断言一条没动。 | 回执的复现命令：改前 `AssertionError … /500(?:\.0+)?\s*[/／]\s*1,?800(?:\.0+)?/`，改后通过。新文件 `src/lib/testing/follow-share-view.test.ts` 把这条用例的正文放在假的 page、expect 上实跑，共 4 条：回执复现；14 种正确写法都通过；13 种错的都失败（没写份额、`300 / 1800`、`1500 / 18000`、`500 / 18000`、`5/180`、`27.5%`、`127.78%`、`72.22%`、`28%`、`0.28`、`0.2`、`1/3`、`33.33%`）；原有的本金、估算、只看自己名下这几条断言照旧拦得住。改前 3 条失败（`27.78%` 被拒、`5/18` 被拒、`1500 / 18000` 被放过），改后 4 条全过。举一反三查了 9 份锁定用例里所有关于份额的断言，只有这一处规定了页面写法；`follow:lock` 第 281 行核对的是 `follow_locks` 里存的分子分母，那是计划 2.9 要求的存法，不改。 | `5e65def` |
| F4（更严清单，人工核对） | 照回执写的核对过了：原来的 console 用例（`first-batch-shared.test.ts`，`8af8998`）第 200 行用一句 `update commands set verify_status = 'verified'` 代替核验，没有核过动态码，没有占用周期，执行后也只写一条通知、回写执行状态，没有证据证明批准真的生效；本机 verify 还整份跳过了它。缺的证据都补上了。新文件 `src/lib/testing/command-thread.ts` 给两个替身任务，经地基的 `runCycle` 跑，每一轮都在 `job_runs` 里有记录：`console.commands` 照 plan 4.6 做，按数据库写下的提交时间核动态码，前后各容许一个周期，在同一个事务里占用周期（`totp_uses`）、更新连错次数（`totp_locks`）、改指令状态、删码，故障点 `console.commands.after-verify-writes` 在提交之前；`follow.commands` 照 4.8 做，只取已核验的批准指令（W-10 `verifiedCommands`），写批准名单、发通知（W-04）、经 `markCommandExecuted` 回写，同一个事务，故障点 `follow.commands.after-apply` 在回写之前。替身只给测试导入，不代替 console、follow 的验收。 | ① `src/lib/testing/command-thread.test.ts`（不设跳过；本机 verify 在 PGlite 上跑，CI 服务容器那一步也点名在 PostgreSQL 上跑）用同一条批准指令依次走：提交（网页角色把指令和码写在同一个事务里）→ 第 1 轮核验中断（整体回滚：仍待核验、周期没占、码还在；`job_runs` 里 `console.commands` 是 `crashed`、`follow.commands` 是 `pending`）→ 第 2 轮核验通过、留下凭证（`verified_at`、占用的周期、码已删），执行中断（名单、通知都回滚）→ 第 3 轮恢复（不重新核验，`verified_at` 不变、周期只占一个；名单多一人，`produced_by = follow.commands`、`command_id` 是这条指令；通知一条；`job_runs` 两个都是 `ok`）→ 第 4 轮重跑什么都不变 → 用同一个码重放被拒（`totp-replay`），错码被拒（`totp-wrong`），连错次数是 2，码都删了，`job_runs` 里没有码。② `first-batch-shared.test.ts` 的 console 用例换成同一对替身、同一条线：runner A 的核验中断、A 的锁连接被断开；runner B 取锁后核验通过、执行中断；恢复时另一条连接上的重复执行先等着，之后返回 `not-pending`；名单多一人；三轮的 `job_runs` 逐行核对。③ `command-thread.test.ts` 里的守卫：`first-batch-shared.test.ts` 不许再出现 `update commands set verify_status`，必须用这两个替身经 `runCycle` 跑。改前守卫失败，改后通过。**证据在哪**：①在本机 verify 里实跑过，已通过。①②在 CI 服务容器上的实跑结果要看推送后 verify 作业的那一步（`.github/workflows/ci.yml` 已点名 `command-thread.test.ts`）。②只在 PostgreSQL 上跑，本机没有 PostgreSQL 服务端（只有客户端工具，docker 守护进程没起），所以还没实跑过。 | `9eb91d7` |

**交编排**：M-10（r15-F2）按 `local/ref/rules/m10/check.md` 第 1、4 项改两处。一是把 `m10-impl.patch` 收窄到只跳过写当日决策那一句插入：任务详情（`details` 不加 `m10-not-written`）、已有决策查询、买入轮次到期更新、通知、跟投锁定截止都照原样。二是在同一基线上分两次实跑 `rules:scout-buy`，桌面、手机两个视口都跑：只打 `m10-seed.patch` 一次（`result.md` 指出参考实现当天已有决策就跳过插入，这个组合原来没跑过），收窄后的实现补丁加预置补丁一次。每次都核对 `job_runs` 里 `rules.decide` 那一行（`status`、`reason`、`produced_by`）。然后重新交 Codex 核对，`check.md` 末行要写成 `M10-CHECK: 合格`，再把结果回填到报告"E1c / 第三种反例"一节和 `docs/contract-gaps.md` 的 G2-g7-03。

**交编排**：这一轮 F1、F3、F4 改了代码和锁定用例 `follow:approved-view`，所以 62 条 `reference` 在新的头上都会过期。下次重跑 E1c 第 6 步时，follow 参考实现的份额写法（现在是 `500.00 / 1800.00`）新断言照样认，不用改。

**欠账**（suggest，没修。登记在 `docs/review-risks.md`，来源写"3.2b 审查 r15 的 <编号>"，负责 `foundation`，最迟关闭写"F2 之前"）：
- 已有的 5 行只在"来源"一栏补上 r15 的编号：RK-038（R1-F21）、RK-039（R1-F23）、RK-040（R1-F22）、RK-041（R11-F5，证据一栏补上 r15 F4 的 `9eb91d7`）、RK-042（R3-F17）。
- 新登记 10 行：RK-043（F5，第 5 节的未验证清单，未关闭）、RK-044（R1-F20，`caa85dd`）、RK-045（R2-F19，`245f302`、`123ac8a`）、RK-046（R3-F16，`df2cd29`）、RK-047（R4-F8，要等推送后 CI 的双视口报告，未关闭）、RK-048（R5-F5，`5055bec`）、RK-049（R7-F5，`5acc8a8`）、RK-050（R7-F6，`fa1ea17`）、RK-051（R10-F3，`fa1ea17`）、RK-052（R14-F6，`6e9d566`）。之前修过的写"已修待核对"，下次审查确认、或者 E3 实跑之后再改成"已关闭"。

**验证**（本机，在 `9eb91d7` 加本节文档的树上）：
- 平时只跑和改动有关的测试文件：`stage0-workflows.test.ts`、`follow-share-view.test.ts`、`command-thread.test.ts`、`first-batch-shared.test.ts`、`run-gate-concurrency.test.ts`（`r13-F2` 守卫在 `ci.yml` 多点名一个文件之后照样通过）。
- `corepack pnpm verify` 只跑了一次，全绿：typecheck、lint `--max-warnings 0` 都通过；105 个测试文件，103 个通过、2 个整份跳过（`admit-concurrency.test.ts`、`first-batch-shared.test.ts`，本机没有 `TEST_POSTGRES_URL`）；1693 条通过、9 条跳过；acceptance 三行是 `LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=72`、`SPEC-LINT files=43 findings=0`。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=634 gaps=0 todo=0 unresolved=0`；`node --test .github/scripts/test/workflow-shape-cases.mjs` 63 条全过；`corepack pnpm secrets` 没有发现。
- 回执里 F1、F3 的复现命令改后都通过；F2 的复现照旧失败（交编排）。
- 没有推送，没有用 GitHub 写命令，没有读 `.env`。`package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`docs/tier.md`、`docs/ops/authorizations.md`、`.ai/`、`playwright.config.ts` 都没改，E1c 候选树也没动。改过的锁定用例 `follow:approved-view` 没在浏览器里跑：全量 e2e 只由 CI 跑，follow 也还没交付。

**还开着的**：F2 等编排（见上）。F4 的两份用例在 PostgreSQL 上的实跑、F1 的 `need` 一步在 GitHub 上的实跑，都要等推送后的 CI；看过运行编号之后，再把 RK-041 改成"已关闭"。

### G. 合并前最终审查第 16 轮（被审 `352d6b4`，结论 changes）的返修

回执在 `local/review/stage-0/r16/receipt.json`（同目录 `result.md`）。必修 4 条，risk 都是 high，没有 P1。判断会话（`orch/judge/final-review/1.json`）决定 change：槽位查询、份额断言、第三种反例连着几轮在同一处反复，原因是逐点打补丁、反例口径偏窄，所以这一轮换修法，并定了顺序：F3 → F4 → F2 → 重跑 E1c → F1。F3、F4、F2 在地基里修了；重跑 E1c 和 F1 都要改候选树，交给编排。suggest 15 条没修，都已有欠账行，只在"来源"一栏补上 r16 的编号（见下面"欠账"）。每条都先写一条在当前代码上失败的用例，再修。锁定验收改了两份（`disclosures:dedupe` 收紧；`follow:approved-view` 改正份额的核对办法），没有删断言，也没有放松期望。夹具、场景都没动。

| 条目 | 改了什么 | 用例与证据 | 提交 |
|---|---|---|---|
| F3（锁定用例，计划 4.2） | `e2e/acceptance/disclosures.spec.ts` 的 `disclosures:dedupe`：附件正文原来认 `^\[redacted:\d+\]$`，改成 `^\[redacted:[1-9]\d*\]$`。调试读回把正文写成 `[redacted:<长度>]`（`src/lib/debug/run.ts` 第 310 行），长度 0 就是只存了空串。附件的 `sha256`、披露的 `source_hash` 原来只认 64 位十六进制，现在同一个正则里还排除空串的 SHA-256（`e3b0c442…b855`）。原来那几条正则是就地收紧的，没有另加断言，回执复现命令读的就是这几条。夹具 `disclosures-new` 的两份文档都有内容（`rawBody` 不为空），照计划写的实现照样能过。 | 新文件 `src/lib/testing/disclosures-dedupe-content.test.ts`：把这条用例的正文放在假的 `run` 上实跑，共 5 条。存了内容的通过。回执的复现（正文 `[redacted:0]`、哈希是空串的）失败；只有正文为空、只有哈希为空、`[redacted:007]`、原文哈希为空也都失败；原有的几条（重复记两条、少一个附件、来源不对、哈希不是十六进制）照样拦得住。改前 3 条失败，改后 5 条全过。回执的复现命令改后通过。**举一反三**：查了 9 份锁定用例里所有核对内容、哈希、说明是否为空的断言。`reason`、`status_reason` 都是 `String(… ?? "")).not.toBe("")`，`basis`、`finished_at`、`valid_until` 都是 `toBeTruthy()`，空串照样被拒。`follow` 里的 `tx_hash` 核对的是固定值。没找到别处也认空内容。`disclosures:resume` 没有核对正文和哈希，它只管补齐、不重复；保存由 `dedupe` 核对，这次没给它加断言。 | `2e780cb` |
| F4（锁定用例，计划 4.8、2.9） | `e2e/acceptance/follow.spec.ts` 的 `follow:approved-view`：不再给每种写法扩正则。先 `toContainText` 等页面出现份额样子的数（分数、带小数的百分数、`0.` 开头的小数，Playwright 会自动重试），再用 `main.innerText()` 读页面文字，解析出百分数（至少一位小数，全角 ％ 也认）、`0.` 开头的小数、分数（千分位、全角斜杠、小数位都不限），按数值和 500 ÷ 1800 比：差不超过 0.0008（约 0.08 个百分点）就算对。27.7%、27.8% 在里面，27.6%、27.9% 不在。一串数字不拆开认，所以 1500 / 18000 按 1500 ÷ 18000 算，127.78% 按 127.78% 算。原有的本金、股数、估算、只看自己名下这几条断言都没动。 | `src/lib/testing/follow-share-view.test.ts`：原来 14 种正确写法、13 种错误写法的结论一条没变，正确写法里加了 `27.7800%`。另外新增两条：回执的复现（`持有份额 27.7800%`）；按数值比较（`27.780 %`、`0.277800`、`1,000 / 3,600`、`27.85%`、`（27.78%）` 都通过；`27.9%`、`27.6%`、`0.279`、`0.2768`、不带 % 的 `27.78`、`2,778%`、`27.78‰`、`1000 / 36000` 都失败）。假的 page 加了 `innerText()`，假的 expect 加了 `toBe`。改前 3 条失败，改后 6 条全过。回执的复现命令改后通过：它取的是这条用例里第一个单独占一行的正则，现在就是那条"份额样子"的等待正则，对不对由后面按数值比较的那一步定。follow 参考实现写的 `500.00 / 1800.00` 按分数照样认。 | `75aad74` |
| F2（CI，S2） | `.github/workflows/e2e.yml` 的 `slot` 作业。先把整个作业读 GitHub 的地方一次查清，只有三处：`need` 一步读这个提交的 PR（`commits/<sha>/pulls`），`slot` 一步读状态列表（`commits/<sha>/statuses`），还有状态指向的运行（`actions/runs/<id>`，由 `slotExitCode` 的 `getRun` 读）。两段脚本里放了一个逐字相同的 `read`：`gh` 调用失败、读回的不是 JSON，都抛出标了可重试的错误，脚本退出 3。`need` 一步的 `run` 改成和 `slot` 一步同一个循环（90 次、间隔 20 秒，碰到 3 就再读），超时才失败。只有明确读到槽位失败状态（2）、来源不对、读回的数据不合法（状态列表或 PR 列表不是列表、运行不是对象）才返回 1，不重试。`need` 不再在脚本里读三次就放弃，`NEED_RETRY_MS` 也删了。读到了 PR 列表但认不出恰好一条时，照旧退出 0、不写 `required`。deploy 作业、browser 的条件、证据文件一个字都没改。 | `src/lib/testing/stage0-workflows.test.ts` 新增 `r16-F2` 五条：① 回执场景（`vm` 里 `execFileSync` 抛错）：不抛错，退出码 3，不写预期值；② `slot` 一步单次运行：读状态、读运行失败或读回的不是 JSON，都是 3；状态列表不是列表、运行是 `null`、来源不对是 1；槽位已回收是 2；就绪时写出 `slot=3`、`generation=5`；③ `need` 一步单次运行：读失败、不是 JSON 是 3，只读一次；不是列表是 1；认不出是 0、不写 `required`；④ 在 bash 里实跑 `run` 的循环（假的 `gh`、假的 `sleep`）：先失败再读到，照常写 `required` 和预期值；数据不合法不重试；一直读不到，读满 90 次后退出 1；⑤ 同一处理：两段 `read` 逐字相同，作业里调 `gh` 的只有这两处，没有 `gh api` 命令行，两步的循环除了脚本名和超时那一行的说明都一样。改前五条全失败。原有两条按新修法改了期望：`r14-F1/r15-F1/r16-F2`（读不到时这一次退出 3、只读一次，原来是 0、读三次），`r15-F1/r16-F2`（短暂失败后读到，改为经循环跑）。改后这份文件 35 条通过、1 条跳过。`node --test .github/scripts/test/workflow-shape-cases.mjs preview-evidence-cases.mjs failure-comment-cases.mjs` 193 条全过。**回执的复现命令照旧失败**：它断言 `exitCode` 等于 0，现在是 3。判断会话指定的就是"读取失败返回可重试码 3，由现有循环重试"：返回 0 会让 `slot` 一步不写预期值就算成功，之后不再重读；返回 3 才能由循环重读。所以照判断会话做，不照复现命令的 0。 | `5b2ff64` |
| F1（E1c 第三种反例，G2-g7-03） | 地基里没有可改的，交编排（见下面）。`m10/check2.md` 末行仍是退回，回执的复现命令照旧失败。`docs/contract-gaps.md` 的 G2-g7-03 记下这一轮的结论，仍是"部分补"。 | — | 本节文档提交 |

**交编排**（判断会话第 4 步，代码已定稿）：这一轮 F3、F4、F2 改了 CI、两份锁定用例和 `src/lib/testing/`，所以 62 条 `reference` 在新的头上都过期了。请在新的 `stage-0` 头上，照上一次的做法重跑 E1c 第 6 步（rules、trading、follow 都跑 `ref-verify.mjs run`），重新登记 `at`、`impl`、`evidence`。follow 参考实现写的 `500.00 / 1800.00` 照样能过新的份额核对，不用改。`disclosures:dedupe` 不在 E1c 的三个板块里。

**交编排**（判断会话第 5 步，F1）：在第 4 步的同一基线上，把 M-10 的实现补丁改成：`rules.decide` 保留任务登记，处理函数整体空返回，不跑任何决策逻辑（不查已有决策、不写决策、不更新轮次、不发通知、不写跟投截止）。再加上原来的 `m10-seed.patch`，`rules:scout-buy` 在桌面、手机两个视口实跑。要核对三件事：`job_runs` 里 `rules.decide` 那一行是 `ok`；`details` 里没有 `existing: true`；两个视口都红在 `e2e/acceptance/rules.spec.ts` 第 18 行的 `produced_by` 断言上。然后交给另一家族的新核对会话，写明依据：计划第 431 行（"交付核对"一行，"任务没跑但结果已预置"）和 G2-g7-03；任务没跑时，连带也不产生任何副作用，这是预期行为。结论由核对方给出，不得代改。仍退回就走现有仲裁流程。结果回填到报告"E1c / 第三种反例"一节和 G2-g7-03。

**欠账**（suggest，没修。登记在 `docs/review-risks.md`，来源补"3.2b 审查 r16 的 <编号>"，最迟关闭都是"F2 之前"）：15 条都已有行，这一轮没新开行：RK-038（R1-F21）、RK-039（R1-F23）、RK-040（R1-F22）、RK-041（R11-F5）、RK-042（R3-F17）、RK-043（R15-F5）、RK-044（R1-F20）、RK-045（R2-F19）、RK-046（R3-F16）、RK-047（R4-F8）、RK-048（R5-F5）、RK-049（R7-F5）、RK-050（R7-F6）、RK-051（R10-F3）、RK-052（R14-F6）。状态没改。

**注意**：`slot` 作业的 `timeout-minutes` 还是 40，`need`、`slot` 两步各自最多重试 30 分钟。分两种情况。`need` 一直读不到：30 分钟后自己失败，没写 `required`，后三步不运行，browser 照跑，由开跑前核对把关，碰不到作业超时。`need` 重试了一阵才读到、定下要槽位，`slot` 一步又一直读不到：两步加起来可能超过 40 分钟，作业被超时终止（结论同样是失败）。这时 `required` 是 `true`，browser 不跑，和 `slot` 一步自己读满 90 次失败的结果一样。只有 GitHub 接口长时间不可用才会碰到，结果也不会假绿，所以这一轮没改超时。

**验证**（本机，在 `5b2ff64` 加本节文档的树上）：
- 平时只跑和改动有关的测试文件：`disclosures-dedupe-content.test.ts`、`follow-share-view.test.ts`、`stage0-workflows.test.ts`。
- `corepack pnpm verify` 只跑了一次，全绿：typecheck、lint `--max-warnings 0` 都通过；106 个测试文件里 104 个通过、2 个整份跳过（`admit-concurrency.test.ts`、`first-batch-shared.test.ts`，本机没有 `TEST_POSTGRES_URL`）；1705 条通过、9 条跳过；acceptance 三行是 `LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=72`、`SPEC-LINT files=43 findings=0`。
- `node .ai/bin/contract-matrix.mjs` 末行 `CONTRACT-MATRIX cases=134 accesses=634 gaps=0 todo=0 unresolved=0`；`node --test` 跑 `workflow-shape-cases.mjs`、`preview-evidence-cases.mjs`、`failure-comment-cases.mjs`，193 条全过；`corepack pnpm secrets` 没有发现。
- 回执的复现命令：F3、F4 改后通过；F2 照旧失败（判断会话要的是 3，见上）；F1 照旧失败（交编排）。
- 没有推送，没有用 GitHub 写命令，没有读 `.env`。`package.json`、`pnpm-lock.yaml`、`docs/plan.md`、`docs/changes.md`、`docs/tier.md`、`docs/ops/authorizations.md`、`.ai/`、`playwright.config.ts` 都没改，E1c 候选树也没动。改过的锁定用例 `disclosures:dedupe`、`follow:approved-view` 没在浏览器里跑：全量 e2e 只由 CI 跑，两个板块也都还没交付。F2 的循环在 GitHub 上的实跑，要等第一次开了槽位模式的 e2e 运行。

**还开着的**：重跑 E1c 和 F1 等编排（见上）。全部做完之后再送终审。

## AI 代你决定

- 2026-12-30：按发起人定的新审查规则，把 6 条 P2/P3（r13-F3、R1-F21、R1-F23、R1-F22、R11-F5、R3-F17）转为欠账，登记在 `docs/review-risks.md` 的 RK-037 到 RK-042。撤回办法：把它们改回挡住合并，在本轮修完。
- 2026-12-30：欠账行按发起人给的写法登记。"来源""采纳""最迟关闭"三栏和 RK-037 的状态"已修待核对"，不在 `docs/review-risks.md` 规则 6 列的取值里。撤回办法：发起人要求按规则 6 的取值改写时，"采纳"改为"已改计划"、"最迟关闭"改为"F2"、RK-037 在审查确认前写"未关闭"。
- 2026-12-30：R1-F20 选"调用方事务不是 read committed 就拒绝登记"，没有另建名额计数表。计数表要新迁移、新表的行级策略，还要改清理时的计数同步，范围大，撤回也难。撤回办法：删掉 `admitAccountTx` 里的隔离级别核对，改回原来先数再插的两条语句（咨询锁保留）。
- 2026-12-31：照判断会话（最终审查 r16，决定 change）换修法，不再逐点打补丁。份额改为按数值和 500 ÷ 1800 比较；`slot` 作业的读取失败统一返回 3，由循环重试；第三种反例改成处理函数整体空返回（交编排）。理由：没有 P1，但四条必修 risk 都是 high，槽位查询、份额断言、第三种反例连着几轮在同一处反复。撤回办法：`git revert 75aad74 5b2ff64`，回到 r15 的写法（份额用正则认写法；`need` 读三次后不写 `required`、退出 0；`slot` 读失败退出 1）。
- 2026-12-31：F2 的回执复现断言 `exitCode` 为 0，判断会话要的是 3（可重试，由循环重读）。照判断会话做，复现命令照旧失败，理由写在"G"节 F2 一行。撤回办法：在 `SLOT_CHECK` 的 `catch` 里把可重试的错误改成退出 0、不写预期值（不重读，由开跑前核对把关）。
- 2026-12-31：F4 的容差 0.0008（约 0.08 个百分点）不只用于百分数，分数、小数也按同一个容差比较。没有对分数另设精确相等：页面上写成 `27.78 / 100` 也是正确的份额。撤回办法：在 `follow:approved-view` 里，对 `m[3]`（分数）那一支改用 `Math.abs(v - 500 / 1800) < 1e-9`。F3 的"不等于空串哈希"除了附件的 `sha256`，也用在披露的 `source_hash` 上（计划 4.2 的"有原文哈希"）。撤回办法：把 `source_hash` 那一行改回 `/^[0-9a-f]{64}$/`。

## E1c

档位是高保障（`docs/tier.md`），E1c 至少要验证 2 个板块。上一次登记（`6206d8e`）的基是 `6e9d566`。之后地基又按最终审查 r15 返修过（`fa6bcc7`、`5e65def`、`9eb91d7`、`f8bac78`），其中 F1、F3、F4 改了 CI、`e2e/acceptance/follow.spec.ts` 和 `src/lib/testing/`，所以上次登记的 62 条 `reference` 都过期了。这一次在新地基 `f8bac78` 上，用 `node .ai/bin/ref-verify.mjs run` 把 3 个板块重跑了一遍，都是 `counted=yes`，退出码 0。然后照手册 E1c 第 8 步重新登记 `e2e/support/required-tests.json`：这 3 个板块的 `reference` 用例共 62 条（就是各自 `result.json` 的 `verifiedCases`），`verified` 的 `at`、`impl`、`evidence`、`cases` 换成这次的值，同一板块的写法完全一样；`skip` 的 3 条仍是 `unverified`；别的字段都没动。`cases` 名单和上次相同，所以实际变的只有 `at`、`impl`、`evidence`。除了登记，代码、spec、夹具、场景一处都没改。现在还是 `unverified` 的业务用例仍是 54 条：第 5 节里另外 5 个板块的全部用例，加上下面"skip"里的 3 条。

### 选了哪几个板块、为什么

- **rules**、**trading**：计划第 0 节（`docs/plan.md` 第 20 行）写明"E1c 用参考实现验证 `rules` 和 `trading`"。
- **follow**：计划 3.2"护栏：谁来装，怎么证明"一表里"锁定验收、交付开关"一行（CR-002）要求另验 `follow` 的批准、赎回和付款核对。这次验证的用例里有 `follow:approve`、`follow:redeem-sign`、`follow:redeem-once`、`follow:redeem-cash`、`follow:payout-verify`，变异里有 M-02（批准）、M-09（赎回）、M-13（付款核对）。
- **console**：先前照 `ref-verify.mjs suggest` 的建议做过，这次不计入，登记里仍全部是 `unverified`。

### 结果

三个板块的 `base` 都是 `f8bac78d345dc67a2f5b45e627b0ef6592dd0ed2`（`stage-0` 头，也就是这次登记的上一个提交）。`impl` 是参考实现在新地基上的提交，在不推送的候选分支 `ref/<板块>` 上：每个都是把 `f8bac78` 合进上一次的参考实现（rules `05e5256`、trading `3ca7d9a`、follow `73178b6`）得到的合并提交，和上一次参考实现相比，改动正好就是 `6e9d566..f8bac78` 的地基改动，参考实现自己的代码没动。反例由另一家模型写或核对（Codex CLI，openai 家族；参考实现是 anthropic 家族写的），每个补丁最后一次核对的结论见下面"补丁核对记录"。

| 板块 | `impl`（ref-plan.json 的 head） | REF-VERIFY 末行（原样） |
|---|---|---|
| rules | `2fdd8289112227026f675fb68b3338951124a202` | `REF-VERIFY module=rules base=f8bac78d345d head=2fdd82891122 cases=18 verified=18 skipped=0 pass=18 mutations=7 caught=7 survived=0 wrong=0 inconclusive=0 counted=yes` |
| trading | `cf2d108b5eefab5a29fecdd4dc305a36c0f6fe33` | `REF-VERIFY module=trading base=f8bac78d345d head=cf2d108b5eef cases=28 verified=26 skipped=2 pass=26 mutations=6 caught=6 survived=0 wrong=0 inconclusive=0 counted=yes` |
| follow | `e8ce55a4567000ea90faacdd363f78198929601a` | `REF-VERIFY module=follow base=f8bac78d345d head=e8ce55a45670 cases=19 verified=18 skipped=1 pass=18 mutations=6 caught=6 survived=0 wrong=0 inconclusive=0 counted=yes` |

三个板块这次都只跑了一次（`run1`），结束时间依次是 2026-12-31T00:45:59Z（rules）、00:55:06Z（trading）、00:44:54Z（follow）。`run1-exit` 记的是退出码 0、结束时间和同一行，但整个文件只有 184 个字节，那一行在 `counte`（rules）、`coun`（trading）、`count`（follow）处截断，`counted=yes` 没有留下来；所以登记照同一次运行日志 `run1.log` 里的完整末行写，`run1-exit` 里的那段是它的开头。

正例：三个板块验证的用例在桌面、手机两个视口都通过（rules 18/18、trading 26/26、follow 18/18），`positive` 都为空。

### 每个变异的结果（取自 `result.json`）

进了 ref-verify 的 19 个变异（rules 7 个、trading 6 个、follow 6 个），每个都在目标用例上、在桌面和手机两个视口里被抓到（`caught`）。没有 `survived`、`wrong-failure`、`inconclusive`。补丁文件和上次登记时相同：`patch-checked.tsv` 里记的 sha256 和现在 `mutations/` 下的补丁逐个对得上。rules 表里的 M-10 不在 ref-verify 里，是另外单独实跑的，见下面"第三种反例"。

**rules**（ref-verify 7 个，全部 caught；另有 M-10）

| 编号 | 错法 | 目标用例 | 结果 |
|---|---|---|---|
| M-01 | 确认仓只分配 20%，规定是 40% | `rules:confirm-buy` | caught（desktop、mobile） |
| M-02 | 收盘价比防追高上限高 0.01，仍判买入 | `rules:chase-cap` | caught（desktop、mobile） |
| M-04 | 确认恢复后把整条红线永久当作已知晓，新披露再触发也不停买 | `rules:red-flag-ack` | caught（desktop、mobile） |
| M-05 | V-13 没完成，但实际利率低于 9.5% 时仍判先锋仓买入 | `rules:scout-buy` | caught（desktop、mobile） |
| M-06 | 租金实收待核实时按已到账算，判确认仓买入 | `rules:confirm-each-missing` | caught（desktop、mobile） |
| M-07 | 买入窗口到期后自动开下一轮 | `rules:window` | caught（desktop、mobile） |
| M-09 | 先锋仓浮亏恰好 50% 时不建议卖出 | `rules:sell-scout` | caught（desktop、mobile） |
| M-10 | 任务没跑但结果已预置（来源：最终审查 r14-F4；计划 3.2"交付核对"一行的第三种反例，`docs/plan.md` 第 431 行）：`rules.decide` 照常登记、照常执行，但不写当日决策；`rules-scout` 的预置里多一条当天的买入决策，来源由灌种写成 `fixture` | `rules:scout-buy` | 不在 ref-verify 里，在同一基线 `2fdd828` 上单独实跑（r15-F2 之后的重做）：只打预置补丁（A）、收窄后的实现补丁加预置补丁（B），desktop、mobile 都失败在第 18 行的 `produced_by` 断言；但 B 没有执行到实现补丁改的那一行。Codex 核对结论是**退回** |

**trading**（6 个，全部 caught）

| 编号 | 错法 | 目标用例 | 结果 |
|---|---|---|---|
| M-01 | 买入成交后漏扣手续费 | `trading:buy` | caught（desktop、mobile） |
| M-03 | 合并仓位手续费分摊一律向下取到分（0.17 记成 0.16） | `trading:pool-allocation` | caught（desktop、mobile） |
| M-04 | 交易密钥开了提现权限，拦住下单但漏发风险通知 | `trading:permissions` | caught（desktop、mobile） |
| M-06 | 跟投人赎回成交后，连发起人名下的股数也一起扣 | `trading:redeem-sell` | caught（desktop、mobile） |
| M-08 | 连续两个交易日下单被拒，仍允许交易 | `trading:two-failures` | caught（desktop、mobile） |
| M-09 | 参考价跌破确认价 98% 后作废原确认，但没有生成新的卖出建议 | `trading:sell-denied` | caught（desktop、mobile） |

**follow**（6 个，全部 caught）

| 编号 | 错法 | 目标用例 | 结果 |
|---|---|---|---|
| M-01 | 跟投人 A 能经接口读到跟投人 B 的数据 | `follow:auth` | caught（desktop、mobile） |
| M-02 | 只开通短信验证的申请人也进了批准名单 | `follow:approve` | caught（desktop、mobile） |
| M-04 | 窗口内有两笔同额转账时自动挑一笔确认到账 | `follow:claim` | caught（desktop、mobile） |
| M-06 | 实际到账 499.50，仍按登记的 500.00 计入本金 | `follow:moved-in` | caught（desktop、mobile） |
| M-09 | 赎回后新本金快照覆盖旧快照 | `follow:redeem-cash` | caught（desktop、mobile） |
| M-13 | 改地址生成新付款单后，原付款单仍可付款 | `follow:payout-verify` | caught（desktop、mobile） |

**反例表里有、这次没进 ref-verify 的**（不在 `ref-plan.json` 里，所以也不在 `result.json` 里；理由取自本机 `local/ref/<板块>/mutations-notes.md`）：
- rules M-03（唯一的停买红线因更正披露消失后，不经确认和动态码就自动解除停买）：前后两次仲裁（都由 Codex 做），第二次判"写不出"：锁定夹具里没有明确指向触发 R3 的那条原现金流事实的更正证据。所以从 `ref-plan.json` 拿掉了。仲裁认为这类风险由锁定用例覆盖：`rules:red-flags` 第 118–124 行（重算后 R3 消失，仍停买，没有恢复事件）、`foundation:state-transitions`（拒绝自动的或未经核验的恢复）、`console:resume`（发起人确认、动态码核验通过后才恢复）。拿掉之后，rules 进 ref-verify 的变异里没有"权限"类（未经确认和动态码不得解除停买）了。
- rules M-08（同一天另存多条决策）：地基的 `decisions` 有 `unique (scope, decision_date)`，在 rules 的可写路径里写不出这个错。
- rules M-10：预置补丁要改受保护的夹具 `e2e/fixtures/scenarios/rules-scout.json`，ref-verify 不许，所以改成在它之外单独实跑，见下面"第三种反例"。
- trading M-07（有未处理的暂停指令仍发单）：地基的 `placeOrder` 发请求前会再判一次暂停，在 trading 的可写路径里写不出这个错。
- trading M-11（交易所已受理买单，中断重启后换编号再发一张）：补丁复核一直被退回，之后由 Codex 从参考实现重新写，它判定"跑不到"；另开一个 Codex 新会话核对，认为跳过理由成立。具体是：`after-accepted` 夹具在原单结算后，交易所仍报 1000.00 USDC，账本是 902.23 USDC，补发先被账实核对拦下；就算余额对齐，本笔也只剩 2.23 USDC，一股都买不了。所以从 `ref-plan.json` 拿掉了。Codex 写的覆盖用例：`trading:crash-restart`（重启先查单，只发一张）、`trading:redeem-guard`、`trading:mismatch`、`trading:cap`，重复下单另由 `trading:guards`、`trading:duplicate-id`、`trading:timeout-filled` 覆盖。
- trading M-02、M-05、M-10、M-12：补丁重写了三次，核对仍认为改动多于反例，没有纳入。M-11 拿掉之后，trading 进 ref-verify 的变异里没有"持久化"类（中断重启、超时补记、备份恢复：M-10、M-11、M-12）了。
- follow M-05（一笔转账两条登记都确认）：地基唯一索引 `follow_claims_tx_once` 挡住了，写不出。follow M-07：参考实现没有做 `follow.lock`，目标用例也在 skip 里。follow M-08：原用例抓不到，已由地基返修 `a1bc99c` 加强 `follow:redeem-sign`，这一轮没有重做这个补丁。follow M-03、M-10、M-11、M-12：最近一次核对仍认为改动多于反例，没有纳入。

### 补丁核对记录

每个补丁最后一次由 Codex（另一家）核对的结论和轮次，取自本机 `local/ref/<板块>/` 下的 `check-result-1.md`、`check-result-2.md`、`check-result.md`、`patch-check-final.md`、`patch-checked.tsv`，rules M-10 取自 `m10/check.md`、`m10/check2.md`。这里只写编号、结论、轮次，不贴补丁。轮次的意思是：第 1、2、3 轮是整批核对，依次是 `check-result-1.md`、`check-result-2.md`、`check-result.md`；第 3 轮之后对单个补丁的复核，记在 `patch-check-final.md` 和 `patch-checked.tsv`。`patch-checked.tsv` 里写 `seeded-from-earlier-check` 的条目沿用第 3 轮的结论；表里记的 sha256 和现在 `mutations/` 下的补丁文件逐个对得上，说明核对之后补丁没改过。这次重跑开头的复核日志（`patch-check.log`）三个板块都是 `nothing to check`。follow 没有 `patch-check-final.md`。

| 板块 | 编号 | 最后一次 Codex 核对的结论 | 轮次 |
|---|---|---|---|
| rules | M-01、M-02、M-04、M-05、M-06、M-07、M-09 | 合格 | 第 3 轮 |
| rules | M-08（不做补丁） | 合格（省略理由成立） | 第 3 轮 |
| rules | M-03（已拿掉） | 写不出（第二次仲裁）。第 3 轮之后的单独复核都是退回（`patch-check-final.md` 记了 8 次），第一次仲裁维持退回 | 第二次仲裁（`patch-checked.tsv`：`unreachable-arbitrated`，2026-12-30T21:33:33Z） |
| rules | M-10（ref-verify 之外） | 退回：① 实现补丁（v2）退回；② 预置补丁合格；③ 报告一致性合格；④ 作为第三种反例的证据退回。第 1 次核对（`m10/check.md`）也是退回 | 第 2 次（r15-F2 之后的重做，`m10/check2.md`） |
| trading | M-03、M-04、M-06、M-08、M-09 | 合格 | 第 3 轮 |
| trading | M-07（不做补丁） | 合格（理由成立） | 第 3 轮 |
| trading | M-01 | 合格（第 3 轮退回，复核后合格） | 第 3 轮之后的单独复核第 1 轮（`patch-checked.tsv`：`round1`，2026-12-30T18:13:02Z） |
| trading | M-11（已拿掉） | 合格：跳过理由成立（跑不到）。在这之前的补丁复核都是退回（`patch-check-final.md` 记了 7 次） | Codex 新会话核对第 1 次（`patch-checked.tsv`：`unreachable-ok`、`codex-check-1`，2026-12-30T19:54:56Z） |
| trading | M-02、M-05、M-10、M-12（没纳入） | 退回 | 第 3 轮 |
| follow | M-01、M-02、M-04、M-06、M-09、M-13 | 合格 | 第 3 轮 |
| follow | M-05、M-07、M-08（不做补丁） | 合格（省略理由成立） | 第 3 轮 |
| follow | M-03、M-10、M-11、M-12（没纳入） | 退回 | 第 3 轮 |

进了这次 ref-verify 的 19 个补丁，最后一次 Codex 核对都是合格：18 个是第 3 轮，trading M-01 是第 3 轮之后的单独复核第 1 轮。没进 ref-verify 的里面，rules M-03、trading M-11 是 Codex 判定写不出、跑不到之后拿掉的；rules M-10 最后一次核对是退回，见下一节。

### 第三种反例：任务没跑但结果已预置（计划 3.2"交付核对"一行，`docs/plan.md` 第 431 行）

- **为什么在 ref-verify 之外跑**（理由取自本机 `local/ref/rules/mutations-notes.md`）：`rules:scout-buy` 请求的锁定场景是 `rules-scout`、变体 `with-v13`，它本身不预置决策（地基的 `src/lib/testing/e1c-preseeded.test.ts` 也锁住了"锁定场景本身不预置决策"）。如果只在 rules 可写路径里让 `rules.decide` 不写决策，当天就一条决策都没有，失败会落在第 16 行 `toHaveLength(1)` 上。那是第二种反例（少一条锁定结果），到不了第 18 行。要让第 18 行失败，预置里得多一条当天的决策。这只能改 `e2e/fixtures/scenarios/rules-scout.json`，而 `e2e/fixtures/` 是受保护路径，ref-verify 不许补丁碰它。让 rules 的代码自己以 `fixture` 来源写决策是伪造来源，没有这样做。
- **以哪次为准**：一共实跑过两次。第一次（`m10/result.md`、`m10/check.md`）在旧基线 `05e5256`（基 `6e9d566`）上，Codex 退回：实现补丁的提前返回还改写了任务详情，并跳过了已有决策查询、买入轮次到期更新、通知和跟投锁定截止；没有核对 `job_runs`。r15-F2 之后按 `check.md` 第 1、4 项重做（`m10/result2.md`、`m10/check2.md`、`m10/run2-A/`、`m10/run2-B/`），下面以重做为准。
- **同一基线**：候选树 `ref/rules` 的 `2fdd8289112227026f675fb68b3338951124a202`，就是上面 ref-verify 的 head，基是 `f8bac78`。两次反例运行前后都是这个提交，树是干净的。
- **正例**（ref-verify `run1`，2026-12-31T00:45:59Z 结束）：`rules:scout-buy` 在 `verifiedCases` 里，`positive` 为空，桌面、手机两个视口都通过。同一条用例上的 M-05 在两个视口都是 caught。
- **反例的补丁**：`m10-impl-v2.patch` 只改 `src/features/rules/decide.ts` 一处，把写当日决策的 `insert into decisions … returning id` 换成本地生成的编号，已有决策查询和它的提前返回、买入轮次到期更新、开轮次、通知、跟投锁定截止、任务详情都没动。`m10-seed.patch` 没改：只改 `rules-scout.json`，`seed` 里加一条 2027-01-05 的先锋仓第一笔买入决策，不写 `produced_by`，由灌种按 `fixture` 写入。
- **反例的两次运行**：A 只打 `m10-seed.patch`（Playwright `stats.startTime` 2026-12-31T00:59:18.037Z，`E2E_RUN_ID=m10a-20261231T005913`）；B 打 `m10-impl-v2.patch` 加 `m10-seed.patch`（00:59:43.045Z，`m10b-20261231T005939`）。两次都照 ref-verify 的做法：`delivered/rules.json` 临时设成 `true`，从空环境起，执行 `playwright test e2e/acceptance/rules.spec.ts -g 'rules:scout-buy ' --project=desktop --project=mobile`，重试 0 次，退出码都是 1。运行期间另开只读轮询记下 `job_runs` 里 `rules.decide` 那一行（用例收尾的清理会删掉它）。每次跑完把树还原：`rules.json` 回到 `false`，`git status` 为空。
- **失败在哪条断言**：A、B 的报告各 2 条，都是 failed（expected 0、flaky 0）。desktop 和 mobile 都失败在 `e2e/acceptance/rules.spec.ts:18:25`，也就是 `decisionOn` 里的 `expect(d.produced_by).toBe("rules.decide")`（第 38 行 `decisionOn(withV13, "2027-01-05")` 调进来），报 `Expected: "rules.decide"` / `Received: "fixture"`。前面第 16 行的 `toHaveLength(1)` 通过了，读到的那条就是预置的决策。四个视口运行的 `job_runs` 都是 `status` `ok`、`reason` `null`、`produced_by` `foundation.run-cycle`，`details` 都是 `existing: true`：`rules.decide` 查到预置的那条，走"已有就跳过"提前返回了，B 里 v2 补丁改的那一行没有执行到，所以 A、B 区分不开。
- **Codex 核对**（`m10/check2.md`）：总结论**退回**（`M10-CHECK: 退回 v2 若执行到改动处会改变跟投截止行为，而双视口实跑均未触发该变异。`）。分四项：① 实现补丁退回：按代码推演，先锋仓第一笔买入走到改动处时，跟投截止会因生成的编号查不到决策而抛错，同一事务里的到期更新和通知跟着回滚；② 预置补丁合格；③ 报告一致性合格（A、B 两个视口的失败位置和 `job_runs` 与 `result2.md` 一致）；④ 作为第三种反例的证据退回：两个视口都证实 `rules:scout-buy` 会拒绝预置决策，但 A、B 都走了已有决策分支，B 没有执行变异语句，没有覆盖计划 3.2 要的"任务漏跑"。
- **结论**：同一基线 `2fdd828` 上，`rules:scout-buy` 的正例在两个视口都通过，反例在两个视口都红在第 18 行的产物来源断言上，而且这时任务记录本身是 `ok`，抓的是来源而不是任务失败。但核对没有判合格，所以第三种反例的记录**仍不算合格**。卡在：只要场景里预置了当日决策，参考实现就不会走到写决策那一步，"任务没跑"这个前提由预置行造成，不由实现补丁造成；而实现补丁要真正跳过写决策，又会让跟投截止查不到决策而回滚（读代码推的，没实跑）。怎么再做，交给编排决定。

### skip 的理由（取自 `ref-plan.json`，这几条在登记里保持 `unverified`）

| 用例 | 理由 |
|---|---|
| `trading:follow-chain` | `needs-db:`：`price_readings` 表要等 prices 的迁移；follow 等上游任务和 W-35 到 W-37 都还没交付 |
| `trading:full-chain` | `other:`：disclosures、facts、prices、rules、notify 的任务都还没交付（jobs-not-delivered） |
| `follow:lock` | `other:`：截止那一步要真实的 `rules.decide`，rules 还是占位；参考实现没有做 `follow.lock` |

rules 没有 skip。

### 运行环境

候选代码在服务器 agent 账户下运行，用候选树里的本机测试配置（连远端共享测试库），M-10 那两次和 ref-verify 正例用的是同一套。这一轮没有另外核对测试库分支名。候选树都在主副本的 `local/ref/<板块>/tree`，分支 `ref/<板块>` 没有推送、没有合并。`result.json` 只留在本机，不进仓库；E2 动作 8a、8d 用 `main` 上固定提交的 `required-tests.mjs status` 拿它核对这里的登记。

### 验证

本机在 `f8bac78` 上加这次的登记和本节，跑了下面这些：
- `corepack pnpm acceptance`：`LABELS ok rows=92`、`REQUIRED-TESTS ok cases=134 unverified=72`、`SPEC-LINT files=43 findings=0`。72 条 = 地基 18 条 + 业务 54 条。
- `node .ai/bin/required-tests.mjs check`：`REQUIRED-TESTS ok cases=134 unverified=72`，退出码 0。
- `corepack pnpm verify`：全绿，只跑了一次：typecheck 通过，lint `--max-warnings 0` 通过；105 个测试文件，103 个通过、2 个整份跳过；1693 条通过、9 条跳过；acceptance 三行同上，退出码 0。这些数和上一节"最终审查 r15"的验证一样。
- 登记和 `HEAD` 逐字段比过：变的只有 rules、trading、follow 那 62 条 `verified` 里的 `at`、`impl`、`evidence`（各 62 处），`cases` 名单和别的字段都没变。
- 没有推送，没有用 GitHub 写命令。代码、`e2e/acceptance/**`、夹具、场景、`package.json`、`pnpm-lock.yaml`、`.ai/`、`.github/` 都没改。这次提交改的只有 `docs/stage0-report.md` 的 E1c 一节、`docs/contract-gaps.md` 的 G2-g7-03 结论和 `e2e/support/required-tests.json` 的登记。
