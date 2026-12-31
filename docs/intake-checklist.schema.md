> **自拟，非手册原文。** 这是 `docs/intake-checklist.json` 的格式说明，配套 `intake-checklist.schema.json`（JSON Schema draft 2020-12）。字段格式以本文和 schema 为准；口径（三批、D1 门禁、落点分层）见手册 3.6 和附录 B.7。

# 接入清单（机器可读版）格式说明

`docs/intake-checklist.json` 是接入清单唯一的手写源，C4 由干活 agent 按 `P-C4-intake` 写；给人看的 `docs/intake-checklist.md` 由 `.ai/bin/intake_md.py` 从它生成，不手改。样例见 `intake-checklist.sample.json`，它生成的表是 `intake-checklist.sample.md`。

校验命令（在项目根目录运行；校验脚本随模板放在 `.ai/bin/`，受保护，只用 Python 3 标准库；`python3` 不可用时换成 `python`）：

```
python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json
python3 -I .ai/bin/intake_md.py docs/intake-checklist.json
```

`--d1-gate`：校验通过后，再判 D1 门禁是否放行（输出 `D1-GATE OK`、`MISSING`、`EMPTY`，见手册 D1）。加了它，**退出码以门禁结果为准**：清单合法时总是先打印 `OK: valid ...`，之后只有 `D1-GATE OK gate=<n>` 才退出 0；`D1-GATE MISSING <编号>`（卡 D1 的项还没到 verified；契约冒烟的 `when` 为 D1 而 `evidence` 为空或不是 `pass` 的项写成 `<编号>:contract`，不论它卡不卡 D1）和 `D1-GATE EMPTY`（没有卡 D1 的项）都退出 1；`D1-GATE WAITING-ELSEWHERE <编号>` 只是提示（不卡 D1、状态为 pending 的项在别处等），不改变退出码。`--d1-gate` 是 D1 的正式结果，只在真读了项目工作流并核对过覆盖（R14、R15）之后才给：不能和 `--no-workflows`、`--dev-template` 同用（报错退出 2，不打印任何 `D1-GATE` 行）；`--workflows` 指到没有工作流文件、或认不出作业的目录，同样退出 2。清单有违规时只打印违规行、退出 1，不打印任何 `D1-GATE` 行。所以 `OK: valid` 只说明格式合法，不说明门禁放行；自动化一律以进程退出码判断，不要只看输出里有没有 `OK: valid`。

源仓库里校验未定型的模板要加 `--dev-template`；`--no-workflows` 只在排查时用；两者的输出写 `workflow coverage: skipped`，C4、D1 的完成标准都不认，也不能和 `--d1-gate` 同用。

不加 `--d1-gate` 时，通过退出码 0；有违规退出码 1 并逐条打印"字段路径 + 违反的规则"，**不打印值**。两种模式下，退出码 2 都表示脚本或 Schema 自身有问题。

## 1. 总体结构

| 顶层字段 | 含义 |
|---|---|
| `schema_version` | 固定为 `2`（v1 不再接受） |
| `items` | 沙箱/测试/开发环境的接入项。需要等待的项排最前（生成的 `.md` 再按段排列） |
| `manual_only` | 生产和不可逆操作相关项，**无人值守运行中不使用**（可为空数组） |

## 2. `items` 每一项的字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 小写字母、数字、连字符，整个文件内唯一 |
| `name` | 是 | 项目名称 |
| `where_to_get` | 是 | 去哪里取、点什么：写完整网址，尽量直达要操作的那一页，只用服务商官方站点；网址里的用户名、仓库名写成 `<owner>`、`<repo>`（最长 300 字） |
| `budget_alert` | 是 | 预算或告警；没有写 `null` |
| `callback_url` | 是 | 固定回调地址（路径或不带查询串的 URL）；没有写 `null`。示例用 `example.com`，不得带 `?`、`#`、`@` |
| `placements` | 是 | 落点，见第 3 节。值只写变量名 |
| `forbidden_placements` | 是 | 禁止落点，见第 4 节 |
| `smoke` | 是 | 冒烟方式，只能从第 5 节的预定义类型里选 |
| `verify_step` | 是 | 在哪一步验，枚举 `D1` / `D3` / `E2` / `E3` / `F2`（F2 指人工窗口） |
| `status` | 是 | 状态四档，见第 6 节 |
| `evidence` | 是 | 脱敏证据，见第 7 节；没有写 `null` |
| `waiting_for` | `pending` 时必填 | 在等什么（域名解析、账号审核、充值等） |
| `credential_scopes` | 带机器账号令牌时必填 | 令牌权限范围，不得含 `workflow`（R7） |
| `notes` | 否 | 备注。有多个验证步骤时，枚举内的主检查放 `verify_step` / `smoke`，其余（含 A1、D2、G2 这类枚举外步骤）写这里；CLI 做不到、要你在网页上手点的原因也写这里 |
| `batch` | 是 | 属于第几批：`1` E 开跑前必须好，`2` E 结束、有了预览地址之后才能配，`3` F1 第一轮之后才有东西可验（含 F2 人工窗口）。和 `verify_step` 要对得上（R12） |
| `consumers` | 是 | 谁在哪一步消耗：数组，每条 `{"step": 步骤, "by": 消耗方, "need": "mock" 或 "real"}`。步骤取 D1、D3、E1～E3、F1、F2、G1、G2；消耗方写 `docs/modules.json` 里的板块 ID，或 `ci`（GitHub 工作流）、`runner`（执行器：云端 worker 或本地执行副本）、`maintainer`（你）；`mock` 指缺了它流水线或该板块的 Mock 路径就跑不起来，`real` 指只推迟真实验证 |
| `contract_smoke` | 是（可为 `null`，见 R13） | 契约冒烟：`when`（D1 / E3 / F2）、`how`（核对哪些成功、拒绝、回调和响应形状，至少 12 个字）、`evidence`（同第 7 节，没有写 `null`），可选 `sample`（假设编号和合成样例放在哪） |
| `covers` | 否 | 这一项交代了哪些工作流引用却没有落点：`vars.名字`、`secrets.名字`（可加 `@Environment 名`）或 `environment:名字`（见 R14） |

关于 `verify_step`：只收一个主检查，选能由体检脚本自动做的那一步；其余步骤（含 A1、D2、G2 这类枚举外步骤）写进 `notes`。

## 3. 四处落点 `placements`

对应附录 B.7 的落点。GitHub 一列拆成"仓库级 Secrets"和"`db-admin` Environment"两个键，所以共六个键，**必须全部出现**，没有就写空数组 `[]`：

| 键 | 落点 |
|---|---|
| `local_env_local` | 本机 `.env.local` |
| `server_env_file` | 服务器环境文件或服务配置 |
| `vercel_preview` | Vercel Preview |
| `github_repo_secrets` | GitHub 仓库级 Secrets |
| `github_repo_variables` | GitHub 仓库级 Actions 变量（不是密钥；工作流里写作 `vars.名字`） |
| `github_environment_db_admin` | GitHub Environment `db-admin`（目前唯一接受的 Environment） |

每个键的值是**变量名数组**，变量名只能是大写字母、数字、下划线。**绝不写密钥值。** 不是环境变量的凭据（AI 命令行登录、机器账号登录）用大写的逻辑名代表，如 `AGENT_CLI_LOGIN`，并在 `notes` 说明。

## 4. 禁止落点 `forbidden_placements`

数组，元素取自六个落点键加 `git_repository`。含义：这一项的变量**不许**出现在这些地方。

- 必须含 `git_repository`（密钥永不进仓库）。
- 列在这里的落点，对应 `placements` 里必须是空数组（R10，自相矛盾会被拒绝）。
- 没有任何变量的项（如规则集），建议把六个全列上。
- 用到 `db-admin` 的项，必须同时禁止 `local_env_local`、`server_env_file`、`vercel_preview`、`github_repo_secrets`（R3）。

## 5. 冒烟方式 `smoke`（只许预定义类型，不许自由写命令）

每个类型的字段都是固定的，**多写任何字段（如 `command`）都会被拒绝**。需要别的检查方式时，用 `manual` 并把人怎么确认写清楚，不要自造类型。

| `type` | 必填参数 | 说明 |
|---|---|---|
| `http_status` | `base`（`preview_url` / `integration_url` / `callback_url`）、`url_path`（以 `/` 开头，无查询串）、`method`（`GET` / `HEAD`）、`expect_status`（100-599） | 可选 `with_automation_bypass: true`，表示带 Vercel 放行头请求 |
| `query_balance` | `what`（查什么，至少 4 个字）、`read_only`（必须为 `true`）、`expect`（`reachable` / `balance_at_least`） | `expect` 为 `balance_at_least` 时必须给 `threshold`，为 `reachable` 时不许给 |
| `dns_resolve` | `domain`、`record_type`（`A` / `AAAA` / `CNAME` / `MX` / `TXT` / `NS`）、`expect_value` | 域名可写占位 `<域名>` |
| `tcp_connect` | `host`、`port`（1-65535） | 可选 `timeout_seconds`（1-30）。只测端口通不通 |
| `gh_api_read` | `api_path`（以 `/repos`、`/orgs`、`/user`、`/users`、`/rate_limit` 开头，无查询串，无 `..`）、`method`（只能 `GET`）、`expect_status`、`expect`（预期结果的文字说明） | 只读 `gh api`；路径里的占位用英文，如 `<owner>`、`<repo>` |
| `file_perm` | `path`（以 `/` 或 `~/` 开头，不含空格、引号和 shell 符号）、`expect_mode`（如 `600`） | 用 `.ai/bin/file-perm.mjs check <路径> --mode <expect_mode>` 核对：Linux、macOS 查权限位；Windows 的磁盘没有权限位，改用 icacls，只允许当前用户、系统和 Administrators，出现 Everyone、Users 等别的账号就不通过（`lock` 子命令可自动锁定） |
| `manual` | `how_to_confirm`（人怎么确认，至少 12 个字）、`expect`（至少 4 个字） | 人工确认 |

`manual_only` 里的项只能用 `manual`。人工项不写 `batch`、`consumers`、`contract_smoke`，可以写 `covers`。

## 6. 状态四档 `status`

| 值 | 含义 | 附带规则 |
|---|---|---|
| `not_started` | 未开始 | `evidence` 必须是 `null` |
| `pending` | 已发起（等待项） | 必须写 `waiting_for` |
| `configured` | 已配置 | `evidence` 可有可无 |
| `verified` | 已验证 | `evidence` 必须有，且 `conclusion` 为 `pass` |

状态照实写：没验过的不写 `verified`，不得因为写了 JSON 就升档；有发起依据的才写 `pending`。

## 7. 脱敏证据 `evidence`

只允许三个字段，多写会被拒绝：

| 字段 | 说明 |
|---|---|
| `conclusion` | `pass` / `fail` / `pending` |
| `checked_at` | 时间，格式 `2026-01-01T08:00:00Z` |
| `summary` | 脱敏摘要，如 `HTTP 200`；最长 120 字，只允许字母数字、中文、空格和 `.,:%()/_=-` |

`summary` 里出现形如令牌的串会被拒绝（R6）：`ghp_`、`gho_`、`github_pat_`、`sk-`、`eyJ`、`xox*-`、`AKIA…`、`-----BEGIN`、`0x` 加 32 位以上十六进制，以及连续 24 个以上的字母数字串。其他文本字段用同一套规则，门槛放宽到连续 40 个以上。

## 8. 规则编号对照（校验输出里的 `R*`）

| 编号 | 规则 | 依据 |
|---|---|---|
| R1 | 冒烟方式只能是预定义类型，不许自由命令 | 本文第 5 节 |
| R2 | 状态只有四档 | 本文第 6 节 |
| R3 | 数据库管理凭据只能出现在 `github_environment_db_admin`，其他落点**一律判为非法**：迁移角色连接串（变量名以 `MIGRATOR_DATABASE_URL` 结尾，如 `TEST_MIGRATOR_DATABASE_URL`）、服务商管理令牌（`NEON_API_KEY`；旧项目的 `SUPABASE_ACCESS_TOKEN`）、数据库密码（变量名形如 `*_DB_PASSWORD`、`PGPASSWORD`）。模板本身不需要 `NEON_API_KEY` | 附录 B.7 |
| R4 | 主网私钥、助记词、生产密钥、`ALLOW_MAINNET` 不得出现在任何落点。变量名含 `MAINNET`、`MNEMONIC`、`SEED_PHRASE`，或含独立的 `PROD` / `PRODUCTION` 一段，即判非法。`SCHEMA_DATABASE_URL` 是生产迁移的密钥（放在 `prod-db-admin` 环境），同样不进任何落点，只在人工项的 `covers` 里交代。 | 附录 B.7 |
| R5 | 生产和不可逆项只放 `manual_only`，不带落点（名字可写在 `covers` 里）、不带 `verify_step`，`unattended_use` 必须为 `false` | 手册 3.6 节、P-C4-intake |
| R6 | 证据和文本字段不得含令牌形串 | 本文第 7 节 |
| R7 | GitHub 机器账号令牌的 `credential_scopes` 不得含 `workflow`；落点里出现 `MACHINE_ACCOUNT_TOKEN` 或 `GH_TOKEN` 时必须声明 `credential_scopes` | 附录 B.7 |
| R8 | 机器账号令牌、AI 命令行登录、Cezar 口令、通知令牌与 `chat_id`（逻辑名 `MACHINE_ACCOUNT_TOKEN`、`GH_TOKEN`、`AGENT_CLI_LOGIN`、`CEZAR_SERVICE_PASSPHRASE`、`NOTIFY_BOT_TOKEN`、`NOTIFY_CHAT_ID`）只能放 `server_env_file` | 附录 B.7 |
| R9 | `VERCEL_AUTOMATION_BYPASS_SECRET` 只能放 `github_repo_secrets` | 附录 B.7 |
| R10 | 禁止落点必须含 `git_repository`；列为禁止的落点不得有变量 | 本文第 4 节 |
| R11 | 格式：UTF-8 无 BOM、无重复键、无换行等控制字符、`id` 唯一 | 本文 |
| R12 | `batch` 与 `verify_step` 对得上：第 1 批在 D1、D3、E2、E3 验，第 2 批在 E3 或 F2，第 3 批只在 F2 | 手册 3.6 |
| R13 | 有回调地址，或有板块要靠这一项做真实验证，或你要在 E3、F2 窗口真实验证它时，`contract_smoke` 不能为 `null`；`when` 为 D1 的契约冒烟要在 D1 做完并通过，`--d1-gate` 会核对 | 手册 3.6、第 7 节 |
| R14 | 定型后的项目里，`.github/workflows/` 引用的每个 `vars.`、`secrets.`、`environment:` 在它所在作业的每个 Environment（没有则为仓库）都要有交代：名字写进对应落点（`vars.` 进 `github_repo_variables`；`secrets.` 进 `github_repo_secrets`，或在 `db-admin` 作用域进 `github_environment_db_admin`），或写进某一项的 `covers`（可加 `@Environment 名`）；`a \|\| b` 有一个交代即可。生产 Environment 和没有落点的密钥只能写在人工项的 `covers` 里；普通项写 `covers` 要在 `notes` 说明。变量、Secrets 与 Environment 的名称按 GitHub 的规则不分大小写（`vars.test_vercel_project_id` 与 `TEST_VERCEL_PROJECT_ID` 是同一个）。测试预览必需的五个仓库变量（`TEST_VERCEL_` 开头）不能只靠 `covers` 或人工项：每一个都必须写进 `github_repo_variables`，且那一项要卡 D1（开跑前体检按它读仓库）；它和别的名称写成 `a \|\| b` 时，别的名称的落点不能代替它的落点。`jobs:` 后的注释和一致的缩进（2 空格、4 空格都行）都能读；带引号的键（`"if"`）与带引号的值照 YAML 的规则读，`${{ }}` 到引号外的第一个 `}}` 结束，注释里的 `${{` 不计入；flow 写法 `{ }`、`[ ]` 里的键和值（含 `if`）与多行单引号值同样先按 YAML 的规则解码（单引号里的 `''` 是一个引号）再读，flow 写法里的 `${{ }}` 要放在引号里；认不出的写法（Tab 缩进、锚点、别名与标签——flow 写法 `{ }`、`[ ]` 里的也算、flow 写法里不带引号的 `${{ }}`、`if` 的值是集合、`<<`、flow 写法的作业、认不全的动态 Environment、`vars['X']` 或 `toJSON(vars)` 这类读不出名称的写法、没写完的引号或括号、一行里没结束的 `${{`）、没有工作流文件或认不出作业的目录，都带文件名和行号报错退出 2。`--list-workflow-refs` 列出全部引用 | 手册 3.6、附录 B.5 |
| R15 | R15 只适用于实际覆盖了工作流需求的普通项（`items` 里，落点或 `covers` 对上了某条引用，作用域与 R14 一致，同名但在别的 Environment 里用的不算）：`consumers` 里必须有一条 `ci`、`mock`；`manual_only` 的人工项没有 `consumers`，不适用 | 手册 3.6 |

R8、R9 靠变量名识别，所以请使用上表的约定名；换了名字就不受这两条保护。

## 9. 如何扩展

新增冒烟类型、新增 Environment 或放宽任一规则，都要同时改 Schema、`.ai/bin/validate_intake.py` 和本文，并在模板的源仓库里重跑 `tools/preflight/tests/` 下的正反例。**不要让干活 agent 顺手改这些文件**：它们是清单的"尺子"。板块 PR 改它们过不了守卫；确需改尺子的 PR 按改护栏处理：极简、标准档由另一模型家族按更严的清单审查（重点看有没有放松检查），通过后经 `bash .ai/bin/merge-pr.sh <编号>` 合并，高保障档由你合。`main` 锁住之前没有守卫，C4、D1 完成标准里的"尺子核对"负责发现改动。
