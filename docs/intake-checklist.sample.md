<!-- 由 .ai/bin/intake_md.py 从 intake-checklist.sample.json 生成，不要手改；改 JSON 后重新运行 python3 -I .ai/bin/intake_md.py。 -->

# 接入清单

共 17 项，另有人工操作与预授权项 1 项。状态：未开始 17、已发起 0、已配置 0、已验证 0。F1 消耗 14 项，卡 D1 5 项。

## 一、等第三方回复

（无）

## 二、现在就能做（第 1 批）

| 编号 | 项目 | 你要做什么 | 落点（只写变量名） | 预算与告警 | 回调与冒烟（在哪一步） | 谁在哪一步消耗 | 第几批 | F1 消耗 | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| `email-service` | 邮件服务（例） | 注册、绑定域名、加 DNS | 本机：`EMAIL_SANDBOX_API_KEY`<br>执行器环境：`EMAIL_SANDBOX_API_KEY`<br>Vercel Preview：`EMAIL_SANDBOX_API_KEY` | 月度额度；超额是否停发 | 凭据（D1）：DNS 查 mail.example.com 的 TXT 记录应为 &lt;服务商给出的验证记录&gt;<br>契约（F2）：在 F2 窗口真实发一封到测试邮箱，核对发信接口的返回、退信和送达回执字段与适配器一致<br>备注：沙箱 key 按附录 B.7 放进 Preview：沙箱不真实发信；回调地址的登记见 email-webhook（第 2 批）；Vercel Preview 的沙箱 key 只给 manual-test 分支（附录 B.7） | E3·你（真实验证）<br>F2·你（真实验证） | 1 | 否 | 未开始 |
| `github-ruleset` | GitHub 规则集 | 私有仓库核对 Pro，按 B.6 开规则 | — | 查私有仓库 Actions 分钟数 | 凭据（E3）：gh api GET /repos/&lt;owner&gt;/&lt;repo&gt;/rulesets 应为 200：规则集列表可读，integration 规则集存在 | F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 |
| `main-lock` | main-lock 规则集 | 网页限制 main 更新、必须经 PR、禁止删除和强推；越过名单先只放你，D3 按档位加机器账号（手册附录 B.6） | — | — | 凭据（D3）：gh api GET /repos/&lt;owner&gt;/&lt;repo&gt;/rulesets 应为 200：main-lock 规则集存在且 enforcement 为 active<br>备注：D2 后、D3 邀请前确认 Active；E3 按档位验越过名单（E3 动作 4）【待验证】 | D3·执行器（缺了跑不起来）<br>F1·执行器（缺了跑不起来） | 1 | 是 | 未开始 |
| `vercel-project` | Vercel 项目 | 浏览器导入仓库，手选 Next.js，正式分支暂设未创建的 production【待验证】，D2 用 production-lock 锁住该分支名 | Vercel Preview：`APP_ENV` | 核对 Hobby 默认 1 个并发构建及商用限制，按实测调 CI 时限 | 凭据（D1）：人工：在 Vercel 控制台的部署记录里找 D1 推空提交触发的那一条；空仓库部署失败也算有记录；预期：存在对应提交的部署记录<br>备注：G2 切回 main 属人工操作，不在本清单验证 | E1·`foundation`（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 · 卡 D1 |
| `vercel-automation-bypass` | Vercel 自动化放行 | 生成 Protection Bypass for Automation 密钥 | GitHub Secrets：`VERCEL_AUTOMATION_BYPASS_SECRET` | — | 凭据（E2）：HTTP GET preview_url/ 应为 200（带放行头）<br>备注：D1 配置；风险见附录 B.7 | E2·CI 工作流（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 |
| `e2e-settings` | e2e 的测试设置（E2E_SETTINGS_JSON） | 地基交出后，照 docs/wiring.md 列的 E2E_ 名字，从测试密钥里拼成一段 JSON（{"E2E_名字": "值"}）写进这一个 GitHub 密钥；托管开着时由 AI 按授权清单 A6 写 | GitHub Secrets：`E2E_SETTINGS_JSON` | — | 凭据（E2）：人工：在 Actions 密钥页核对 E2E_SETTINGS_JSON 在（GitHub 读不回值）；地基 PR 的 e2e 跑起来，要用夹具账号的用例能登录；预期：密钥在，e2e 里用到它的用例通过<br>备注：D1 不用配：要哪些名字，等地基写进 docs/wiring.md 才知道。GitHub 读不回密钥，改其中一项要整段重写，值以测试密钥为准；e2e 工作流只导出其中 E2E_ 开头的键（附录 B.7） | E2·CI 工作流（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 |
| `ci-variables` | GitHub Actions 变量（测试预览） | 仓库 Settings → Secrets and variables → Actions → Variables 添加；值来自 D1 把仓库导入 Vercel 时产生的首个部署记录（失败也算）和 Vercel 项目设置，按附录 B.5 填 | GitHub 变量：`TEST_VERCEL_DEPLOYMENT_ENV`、`TEST_VERCEL_PROJECT_ID`、`TEST_VERCEL_ACTOR_ID`、`TEST_VERCEL_PROJECT_SLUG`、`TEST_VERCEL_PREVIEW_SUFFIX` | — | 凭据（D1）：gh api GET /repos/&lt;owner&gt;/&lt;repo&gt;/actions/variables 应为 200：变量名里有五个 TEST_VERCEL_ 开头的<br>备注：漏了它，每个 PR 的 e2e 会一直暂未出结果；还没有部署记录时先做完 vercel-project 一项 | E2·CI 工作流（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 · 卡 D1 |
| `migration-variables` | GitHub Actions 变量（迁移核对） | 同上页面添加；REVIEWED_MIGRATION_SHA 在测试地基首次迁移前填你独立核对过的提交号（附录 B.5） | GitHub 变量：`MAINTAINER_GITHUB_LOGIN`、`MACHINE_GITHUB_LOGIN`、`EXPECTED_DATABASE_HOST`、`EXPECTED_DATABASE_NAME`、`REVIEWED_MIGRATION_SHA`<br>另涉及：`vars.RELEASE_CHAIN_MODE`、`vars.DATABASE_CA_CERT_BASE64` | — | 凭据（E2）：人工：在 Actions 变量页核对 MAINTAINER_GITHUB_LOGIN、EXPECTED_DATABASE_HOST、EXPECTED_DATABASE_NAME、REVIEWED_MIGRATION_SHA 四个都已填写：EXPECTED_DATABASE_HOST 是测试库的直连主机（不含 -pooler），EXPECTED_DATABASE_NAME 是库名，REVIEWED_MIGRATION_SHA 是 40 位提交号；MACHINE_GITHUB_LOGIN 按备注填或不设；预期：四个都在且取值形如说明，MACHINE_GITHUB_LOGIN 与备注一致<br>备注：DATABASE_CA_CERT_BASE64 只在数据库用自定义证书时设，Neon 不用设；生产的主机和库名用 EXPECTED_PRODUCTION_DATABASE_HOST、EXPECTED_PRODUCTION_DATABASE_NAME，G2 时配（见 production-launch）；MACHINE_GITHUB_LOGIN 填机器账号的登录名（本地版只在高保障档给 AI 开了单独账号时填），independent-review.yml 只接受它与维护者触发；RELEASE_CHAIN_MODE 可不设，设为 full 才强制发布链全量核验 | E2·CI 工作流（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 |
| `login` | 登录（需要登录时；默认 Neon Auth） | 先按附录 B.2 登录一段核实并记日期和缺口，再在 Neon 测试项目里启用 Neon Auth、建合成测试用户 | — | 核对 Neon Auth 的额度与价格 | 凭据（E2）：人工：E2 在联调分支的预览上用合成测试用户登录一次再退出（附录 B.7）；预期：登录成功，页面显示该测试用户<br>契约（E3）：在联调分支预览上用合成测试用户登录再退出：页面显示该用户，退出后受保护页面回到登录入口，未登录访问受保护接口被拒<br>备注：启用后按 Neon 官方文档的变量名逐个补进落点：只在服务端用的不进浏览器可见的变量；自动验收走 mock 登录；不需要登录的项目删掉这一项 | E2·`foundation`（真实验证）<br>F2·你（真实验证） | 1 | 否 | 未开始 |
| `database` | 数据库（Neon 测试项目） | 新建 Neon 测试项目；按附录 B.5 的 SQL 建 business_test 和 test_migrator、test_web、test_worker；取 test_web、test_worker 的池化连接串给应用 | 本机：`DATABASE_URL`、`WORKER_DATABASE_URL`<br>执行器环境：`DATABASE_URL`、`WORKER_DATABASE_URL`<br>Vercel Preview：`DATABASE_URL`、`WORKER_DATABASE_URL` | 核对 Neon 套餐的计算时长、存储、闲置挂起和超限行为（以官方套餐页为准），写进 docs/capacity-budget.md | 凭据（D1）：TCP 连 &lt;数据库主机&gt;:5432<br>契约（D1）：用 DATABASE_URL 执行 select current_user, current_database(), 1：current_user 是 test_web、库名等于 EXPECTED_DATABASE_NAME、查询返回 1<br>备注：自动检查走 Mock；DATABASE_URL 是 test_web 的池化连接串，WORKER_DATABASE_URL 是 test_worker 的，项目没有后台任务就删掉后者；都只在服务端代码使用；开启预览 schema 槽位后（附录 B.6），这两个共享测试库凭据在 Vercel 只配给 integration 分支（分支级变量），PR 预览不设，PR 预览用 PREVIEW_SLOT_DATABASE_URL | E1·`foundation`（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 · 卡 D1 |
| `db-admin-environment` | db-admin Environment | GitHub Environment，只允许 main 使用 | db-admin：`TEST_MIGRATOR_DATABASE_URL`<br>另涉及：`environment:db-admin`、`vars.PREVIEW_SCHEMA_MODE`、`secrets.PREVIEW_MIGRATOR_DATABASE_URL@db-admin` | — | 凭据（D1）：gh api GET /repos/&lt;owner&gt;/&lt;repo&gt;/environments/db-admin 应为 200：Environment 存在且部署分支限定为 main<br>备注：E2 另验迁移和体检；模板不需要 NEON_API_KEY，项目自己要用时只放这里；PREVIEW_MIGRATOR_DATABASE_URL 与仓库变量 PREVIEW_SCHEMA_MODE 只在开启预览 schema 槽位时才设（可选，附录 B.6），不开就不设 | E2·CI 工作流（缺了跑不起来）<br>F1·CI 工作流（缺了跑不起来） | 1 | 是 | 未开始 · 卡 D1 |
| `server-d1` | 云服务器（D1 范围） | A1 开机；检查两种用户能 ssh 和环境文件 | — | 月租、续费、磁盘；清理已推送且结束的旧 worktree | 凭据（D1）：~/secrets/&lt;项目名&gt;.env.local 的权限应为 600<br>备注：环境文件路径为 ~/secrets/&lt;项目名&gt;.env.local，变量由各项目分别登记；D1 同时检查两种用户能 ssh | D3·执行器（缺了跑不起来）<br>F1·执行器（缺了跑不起来） | 1 | 是 | 未开始 · 卡 D1 |
| `machine-account` | 机器账号（A1、D3 范围） | main-lock 生效后邀请机器账号，给 Write；令牌用 gh auth login --with-token 登录 | 执行器环境：`MACHINE_ACCOUNT_TOKEN` | — | 凭据（E3）：gh api GET /repos/&lt;owner&gt;/&lt;repo&gt;/collaborators/&lt;machine-account&gt;/permission 应为 200：权限为 write，没有绕过权<br>备注：A1 验登录属人工步骤（枚举外）；令牌不得带 workflow 权限 | D3·执行器（缺了跑不起来）<br>F1·执行器（缺了跑不起来） | 1 | 是 | 未开始 |
| `server-a1-d3` | 云服务器（A1、D3 范围） | 登录 AI 命令行，克隆 ~/projects/&lt;项目名&gt; | 执行器环境：`AGENT_CLI_LOGIN` | 模型费用限额 | 凭据（D3）：人工：以 agent 用户登录服务器，在项目副本里用 AI 命令行无界面跑一个读文档并提交的小任务；预期：任务正常结束且提交可见<br>备注：AGENT_CLI_LOGIN 是登录凭据的逻辑名，不是真实环境变量 | D3·执行器（缺了跑不起来）<br>F1·执行器（缺了跑不起来） | 1 | 是 | 未开始 |
| `cezar-cockpit` | Cezar 驾驶舱（A1、D3 范围） | 安装固定版、登记、限制访问 | 执行器环境：`CEZAR_SERVICE_PASSPHRASE` | 模型平台月度上限或告警 | 凭据（D3）：人工：分别在手机和电脑浏览器打开驾驶舱并用服务口令登录一次；预期：两台设备都能登录并看到任务列表<br>备注：A1 范围的登录检查属人工步骤；另一份口令存在你的密码管理器 | D3·执行器（缺了跑不起来）<br>F1·执行器（缺了跑不起来） | 1 | 是 | 未开始 |
| `notify-channel` | 通知渠道（A1 范围） | 用 @BotFather 建 bot、取自己的 chat_id；Slack、Discord 备选 | 执行器环境：`NOTIFY_BOT_TOKEN`、`NOTIFY_CHAT_ID` | — | 凭据（D3）：人工：在服务器上触发一条测试通知，在你自己的手机上查看是否收到；预期：手机收到测试消息<br>备注：A1 发测试消息；D3 前必须已通过 | F1·你（真实验证） | 1 | 是 | 未开始 |

## 三、后面阶段才用（第 2、3 批）

| 编号 | 项目 | 你要做什么 | 落点（只写变量名） | 预算与告警 | 回调与冒烟（在哪一步） | 谁在哪一步消耗 | 第几批 | F1 消耗 | 状态 |
|---|---|---|---|---|---|---|---|---|---|
| `email-webhook` | 邮件服务回调（第 2 批） | E 结束、有了联调分支（附录 B.7）的稳定预览域名后，在服务商后台登记回调地址并取签名密钥 | 本机：`EMAIL_WEBHOOK_SIGNING_SECRET`<br>执行器环境：`EMAIL_WEBHOOK_SIGNING_SECRET`<br>Vercel Preview：`EMAIL_WEBHOOK_SIGNING_SECRET` | — | 回调 `/api/webhooks/email`<br>凭据（E3）：人工：在服务商后台发一次测试事件，到联调分支预览的 /debug 按编号找到这条记录；预期：验签通过并记下事件<br>契约（E3）：向联调分支预览的验签路径真实投递一次，核对签名校验、重投去重和事件字段与适配器一致 | E3·你（真实验证）<br>F2·你（真实验证） | 2 | 否 | 未开始 |

## 四、人工操作与预授权项（生产和不可逆）

| 编号 | 项目 | 你要做什么 | 预算与告警 | 怎么确认 | 涉及的工作流名称 | 状态 |
|---|---|---|---|---|---|---|
| `production-launch` | 生产上线：正式站地址、私密样本路径、生产迁移 Environment | 上线前由你配置：仓库 Actions 变量 PRODUCTION_ORIGIN、PRODUCTION_PRIVATE_PROBE_PATH（附录 B.5），以及只允许 main 的 prod-db-admin Environment（放生产迁移连接信息）；prod-db-admin 里放生产迁移角色直连串 SCHEMA_DATABASE_URL，仓库变量 EXPECTED_PRODUCTION_DATABASE_HOST、EXPECTED_PRODUCTION_DATABASE_NAME 填生产库（必须是另一个 Neon 项目） | — | 人工：上线前在 Actions 运行 Production read-only smoke，看到首页、调试页和私密样本三项都通过；预期：三项都通过 | `vars.PRODUCTION_ORIGIN`、`vars.PRODUCTION_PRIVATE_PROBE_PATH`、`environment:prod-db-admin`、`secrets.SCHEMA_DATABASE_URL`、`secrets.TEST_MIGRATOR_DATABASE_URL@prod-db-admin`、`vars.EXPECTED_PRODUCTION_DATABASE_HOST`、`vars.EXPECTED_PRODUCTION_DATABASE_NAME` | 未开始 |
