# template-inventory.md：模板盘点

> 由 B1+ 按仓库里的实际文件生成（`git ls-files`、`cat .ai/executor`、读 `.ai/bin`、`.github/workflows`、`.github/scripts`、`docs/workflow-manual.md` 相关段落）。手册和实际文件不一致的地方，两边都写，汇总在第 6 节。
> 说明：下文"谁调用"来自对仓库文件的字符串检索（不含 `.github/scripts/test/`、`prompts/`、手册）；"人"指你或 AI 会话手动运行，"Cezar 图"指 `.ai/cezar/workflows/*.yaml`。模板里没有 `package.json`、`src/`、`scripts/`、`e2e/`、`db/`，这些由地基（stage-0）带来，工作流里引用到的相关命令（`pnpm verify`、`pnpm secrets`、`pnpm e2e`、`scripts/d1-probe.mjs`、`e2e/support/check-delivered.ts`）此刻在仓库里还不存在。

## 1. 执行器

- `.ai/executor` 的内容：`cloud`（云服务器 + Cezar）。

## 2. 文件

### 2.1 根目录

| 文件 | 用途 |
|---|---|
| `README.md` | 模板说明（自动生成，写明只改源仓库 `template/`）。 |
| `.gitignore` | 忽略 `.env*`（`.env.example` 除外）、`*.local` 等。 |
| `.gitattributes` | `* text=auto eol=lf`。 |

### 2.2 `.ai/`

| 文件 | 用途 |
|---|---|
| `.ai/executor` | 执行器标记，内容 `cloud`。 |
| `.ai/cezar/workflows/smoke.yaml` | 冒烟工作流图：一行 README 改动走独立审查并合进 `smoke-base`。 |
| `.ai/cezar/workflows/foundation-delivery.yaml` | 地基交付图：备好 stage-0，把审过的地基留在草稿 PR。 |
| `.ai/cezar/workflows/module-delivery.yaml` | 板块/返修交付图：跑具名 CI 与独立审查。 |
| `.ai/cezar/workflows/final-report.yaml` | 总报告图：读批次摘要，发布 `docs/run-report.md` 并在必过检查通过后合并。 |
| `.ai/prompts/final-report.md` | 总报告撰写者提示词（只产出 `docs/run-report.md`）。 |
| `.ai/prompts/foundation-review.md` | 地基审查正文（附录 B.1～B.7 逐项核对），供 `foundation-delivery`。 |
| `.ai/prompts/module-review.md` | 普通板块审查正文（范围边界、设计边界等逐项）。 |
| `.ai/prompts/maintainer-review.md` | 维护者类别（地基修订、装潢、类型同步、追加式地基迁移、main 同步、main 维护、发布、D1 清单）的审查正文。 |
| `.ai/prompts/strict-review.md` | 更严清单（改守卫、CI、规则集、锁定测试、破坏性迁移、豁免文件等时附在审查提示词后）。 |
| `.ai/prompts/review-arbitrate.md` | 审查意见仲裁提示词（必修意见无法复现时用）。 |
| `.ai/prompts/review-output.md` | 审查回执格式，由 `review-run.mjs` 附在审查提示词末尾。 |
| `.ai/prompts/must-human.md` | "必须你"清单（`decide` 节点依据）。 |
| `.ai/prompts/session-foundation-fix.md` | 地基修订会话提示词模板（由 `session-prompt.mjs` 填充）。 |
| `.ai/prompts/session-module-fix.md` | 板块返修会话提示词模板（同上）。 |
| `.ai/prompts/session-reviewer.md` | 审查会话提示词模板（只读，同上）。 |
| `.ai/systemd/submit-modules.service` | systemd 单元：在服务器上常驻运行 `submit-modules.sh`（Cezar 批量提交器）。 |
| `.ai/bin/*` | 见 2.2.1，逐个单列。 |

#### 2.2.1 `.ai/bin/` 逐个脚本（共 51 个）

| 脚本 | 做什么 | 谁调用 |
|---|---|---|
| `acceptance-lib.mjs` | 锁定验收资产脚本的公用库：Markdown 表格解析、标题查找、路径安全。无副作用。 | `contract-matrix.mjs`、`gen-labels.mjs`、`ref-verify.mjs`、`required-tests.mjs`、`spec-lint.mjs` |
| `approvals.mjs` | 预审摘要与批量决定：`digest` 列出要你决定的事、`decide` 在你的终端批量决定、`read-decision` 读决定。 | 人（你的终端）；`ledger.mjs`、`merge-pr.sh`、`status.mjs`、`submit-modules.mjs`、`.github/scripts/merge-gate.mjs`、`tier.mjs`、`.ai/prompts/must-human.md` 引用 |
| `automerge.sh` | 对已审提交号开自动合并；`--disarm` 收起旧 PR / 转草稿。退出码 3 表示批准提交变了、有冲突或需同步。 | Cezar 图 `module-delivery.yaml`；`delivery.sh`、`merge-pr.sh`、`wait-checks.sh`、`review-run.mjs`、`overlap.mjs` 等引用 |
| `batch-cycle.mjs` | 批量提交器的一轮循环：认领、处理合并、重试、台账条目状态转换。 | `submit-modules.mjs` |
| `batch-evidence.mjs` | 批次里"采纳的外部 PR"与上游合并凭据的核对函数。 | `batch-cycle.mjs`、`batch-finish.mjs` |
| `batch-finish.mjs` | 判批次是 `final` 还是 `quiet`（其余都在等人或派发窗口关了）。 | `batch-cycle.mjs`、`ledger.mjs`、`run-report.mjs`、`submit-modules.mjs` |
| `batch-io.mjs` | 批次读写：同项目其他批次台账、携带（carryOver）候选对 GitHub 与交付分支的核对。 | `batch-finish.mjs`、`batch-state.mjs`、`claim.mjs`、`integration-head.mjs`、`ledger.mjs`、`real-chain.mjs`、`submit-modules.mjs` |
| `batch-state.mjs` | 批次台账状态；导出 **`verifyModules`**（板块清单校验，守卫与 `check-modules.mjs` 共用）、`readPlan`（读 `origin/main` 固定提交上的 `docs/modules.json`）。 | `check-modules.mjs`、`config-schedule.mjs`、`session-prompt.mjs`、`status.mjs`、`ledger.mjs`、`run-report.mjs`、`approvals.mjs`、`merge-evidence.mjs`、`batch-*.mjs`、`submit-modules.mjs`、`.github/scripts/guard.mjs` |
| `batch-watch.mjs` | 看门狗纯函数：运行满 90 分钟提醒，之后每 60 分钟一次，只提醒不停止。 | `batch-cycle.mjs`、`submit-modules.mjs` |
| `check-modules.mjs` | 校验 `docs/modules.json`（`verifyModules` 加 `estimate` 规模核对）。 | 人（C3 自检，本机或会话）；仓库内无其他调用者 |
| `ci-infra.sh` | `quota`：判当前提交失败是否被分类为 infra-quota；`wait`：基础设施类失败后的等待入口。 | Cezar 图 `module-delivery.yaml`；`infra-wait.sh` |
| `ci-red.sh` | 仅当 `wait-checks.sh` 记录了真实失败才退出 0。 | Cezar 图 `module-delivery.yaml`；`wait-checks.sh` |
| `claim.mjs` | 认领看板（GitHub `ops-board` 分支上的 `board.json`）：谁在写哪个板块、哪个分支、合并锁在谁手里；`claim --kind fix …` 领取 `fix/<板块>-<n>`。 | 人（返修会话）；`automerge.sh`、`merge-pr.sh`、`batch-cycle.mjs`、`ledger.mjs`、`session-prompt.mjs`、`status.mjs`、`submit-modules.mjs`、`docs/fix-entry.md`、`.ai/prompts/session-*-fix.md` |
| `classify-failure.mjs` | 把红色具名检查归类为 infra-quota / infra-slot / infra-net / content / unknown，`--show` 读最近一条。 | `wait-checks.sh`、`health-probe.mjs`、`infra-wait.sh`、`batch-io.mjs`、`.github/scripts/failure-comment.mjs`、Cezar 图 `module-delivery.yaml` |
| `config-schedule.mjs` | 读接入清单（schema v2）与板块表，预判 F1 的硬/软配置断点（`--at c5\|e-end\|f1-round1`）。不连网。 | 人（C5、E3、F2，`node`） |
| `contract-matrix.mjs` | 契约完备性矩阵：把锁定用例访问的地址对到 `src/app` 页面/接口，找出没登记接线的缺口。 | 人（E2 动作 8c，本机可信副本，不进 CI） |
| `debt.mjs` | 审查遗留（债务台账）：`render` 生成台账一节，`check --gate F2\|G2` 按 `docs/run-report.md` 判门。 | `merge-pr.sh`、`review-run.mjs`、`report-facts.sh`、`approvals.mjs`、`.github/scripts/merge-gate.mjs`、`review-record.mjs`、`.ai/prompts/maintainer-review.md` |
| `delivery-base.mjs` | 打印交付分支（`main`＝极简档一层，`integration`＝其余）；`--json`、`--required-checks`。读不出档位退出 1。 | `wait-checks.sh`、`delivery.sh`、`integration-pr.sh`、`merge-evidence.mjs`、`claim.mjs`、`run-report.mjs`、`submit-modules.mjs`、`.github/scripts/guard.mjs`、`tier.mjs` |
| `delivery.sh` | 交付操作确认入口（退出 0 确认，1 停止交付）。 | Cezar 图 `foundation-delivery.yaml`、`module-delivery.yaml`、`final-report.yaml`；`automerge.sh`、`pool.sh` |
| `failure-title.sh` | `is-failure <title>` 判标题是否失败标题；`title-for <branch>` 给成功标题。 | `automerge.sh`、`delivery.sh`、`merge-pr.sh` |
| `gen-labels.mjs` | 读计划"界面名称表"，生成/核对 `e2e/support/labels.md` 与 `labels.ts`（`--lint`/`--frozen`/`--check`）。 | 人（C3 `--lint`；E1 地基生成；勘误 `--frozen`）；`pnpm verify` 里 `--check`；`required-tests.mjs`、`spec-lint.mjs` |
| `health-probe.mjs` | e2e 判红前的健康探针，输出 `ok`/`db_quota`/`db_unreachable`/`unavailable`，永远退出 0。 | `wait-checks.sh` |
| `infra-wait.sh` | 基础设施类失败（slot/net）后等待 N 分钟、重查 PR、只重跑失败检查。 | `wait-checks.sh`、`classify-failure.mjs`、Cezar 图 `module-delivery.yaml` |
| `intake_md.py` | 由 `docs/intake-checklist.json` 生成 `.md`；`--check` 核对漂移。`python3 -I` 运行。 | 人（C4、C5、D1） |
| `integration-head.mjs` | 核对交付分支当前头：`integration-schema` 是否可信为绿、集成全量 e2e 是否绿；`--branch main` 只看 schema。 | 人（E3、F1 开跑前）；`submit-modules.mjs`、`real-chain.mjs` |
| `integration-pr.sh` | 板块交付 PR 检查共用：任务目标必须是交付分支。 | `automerge.sh`、`wait-merged.sh` |
| `ledger.mjs` | 批次账本修改（`status`、`redo`、`adopt`、`reopen`、`amend`）；写命令只经 `ledger.sh`。 | `ledger.sh` |
| `ledger.sh` | 取提交服务那把锁后调用 `ledger.mjs`。退出 2＝用法/环境，4＝提交服务正持锁。 | 人；`approvals.mjs`、`batch-finish.mjs`、`batch-watch.mjs`、`status.mjs`、`submit-modules.mjs` 引用 |
| `merge-evidence.mjs` | 极简档合并凭据：证明合并时必过检查全绿。输出一行 JSON，退出 0/1/2/3。 | `batch-io.mjs`、`batch-state.mjs` |
| `merge-pr.sh` | **唯一合并入口**：始终从 `origin/main` 的可信导出运行；`--as-maintainer --sha <头>` 仅限你在自己终端。 | Cezar 图 `module-delivery.yaml`、`final-report.yaml`；`automerge.sh`、`approvals.mjs`、`session-prompt.mjs`、`.ai/prompts/session-*-fix.md`、`review-run.mjs` |
| `overlap.mjs` | PR 落后于 `integration` 时，判要不要为"追赶"合基线（`sync-needed`）。只用 Git。 | `automerge.sh`、`.ai/prompts/session-module-fix.md` |
| `pool.sh` | 池位与工作树：`prepare` 复制测试环境并按锁文件装依赖等。 | Cezar 图 `module-delivery.yaml`；`ledger.mjs`；`README.md` |
| `privacy_scan.py` | 推送前隐私扫描：只扫相对 `--base`（默认 `origin/main`）新增的行，只报位置不报内容。`python3 -I` 运行。 | 人（D2、D1 推 `d1/` 分支前） |
| `real-chain.mjs` | E3"最小真实链路"运行器（只读 GitHub，只对核验过的联调分支部署发 HTTP）。 | 人（你本机主副本，E3 动作 3） |
| `ref-verify.mjs` | E1c 锁定前验证：在本机候选树里用参考实现跑锁定用例（`run`），及勘误证据（`erratum`）。 | 人（E1c、勘误 PR） |
| `report-facts.sh` | `install` 写 `docs/run-report.md` 骨架加脚本生成的事实块；`check` 核对事实块逐字节未变。 | Cezar 图 `final-report.yaml`；`delivery.sh` |
| `required-tests.mjs` | 锁定用例登记核对：`check`、`status`（三态）、`proofs`（地基 PR 的 e2e 报告证明）、`diff`（L1/L2 判别）。只读。 | 人（E2 动作 8a/8b/8d）；`pnpm verify`（`check`）；`.github/workflows/e2e.yml`、`review-run.mjs`、`.ai/prompts/strict-review.md` |
| `review-run.mjs` | 审查执行器：备材料、只读调用另一家命令行、解析回执、提交给 main 上的 `independent-review` 工作流并核对签发。 | Cezar 图 `foundation-delivery.yaml`、`module-delivery.yaml`；`merge-pr.sh`、`.ai/prompts/session-*.md`、`.github/workflows/independent-review.yml` 与 `review-record.mjs` 引用 |
| `run-report.mjs` | 从台账与 GitHub 确定性生成总报告的事实表（同输入逐字节同输出）。 | `batch-finish.mjs`；`report-facts.sh` 所在的 final-report 链路 |
| `session-prompt.mjs` | 为人另开的 AI 会话生成提示词：`module-fix <板块ID>`、`foundation-fix`、reviewer。 | 人（交接时）；`.ai/prompts/session-*.md` |
| `smoke.sh` | 冒烟步骤脚本：守卫、GitHub 操作或合并后检查失败即停（退出 1）。 | Cezar 图 `smoke.yaml` |
| `spec-lint.mjs` | 锁定 spec 静态核对（名称写死、页面级歧义角色、拆字符串取控件、名称表缺键）。读 `e2e/acceptance/*.spec.ts`。 | `pnpm verify`（手册说法；仓库内无直接调用者） |
| `status.mjs` | 一行状态：读台账、GitHub、认领看板和基础设施事件；`--json` 兼作交接快照。只读。 | 人；`approvals.mjs`、`.ai/prompts/session-*-fix.md` |
| `submit-modules.mjs` | 批量提交器主程序：按 `origin/main:docs/modules.json` 把板块提交给 Cezar，维护台账。配置错误退出 78。 | `submit-modules.sh` |
| `submit-modules.sh` | 提交器的 shell 外壳；拿锁，已有实例持锁时退出 0。 | `.ai/systemd/submit-modules.service`；人 |
| `trusted-export.mjs` | 把 `main` 某固定提交上的 `.ai/bin` 与 `.github/scripts`（不含 `test/`）导出到 `<git 公共目录>/review-trusted/<提交号>/`。 | `trusted-run.sh`、`merge-pr.sh`、`automerge.sh`、`review-run.mjs`、`wait-checks.sh`、`health-probe.mjs` |
| `trusted-run.sh` | 只允许 `merge-pr.sh`：拉取并固定 `origin/main` 后从可信导出运行。 | Cezar 图 `module-delivery.yaml`、`final-report.yaml`；`automerge.sh`、`merge-pr.sh` |
| `validate_intake.py` | 校验 `docs/intake-checklist.json` 对 schema（含工作流引用核对、`--d1-gate`）。纯标准库，`python3 -I`。退出 0/1/2。 | 人（C4、C5、D1）；`intake_md.py`、`config-schedule.mjs`、`review-run.mjs` 引用 |
| `wait-checks.sh` | 等 PR 的交付分支必过检查在当前已发布提交上通过；红时调 `health-probe.mjs`、`classify-failure.mjs`。 | Cezar 图 `module-delivery.yaml`、`final-report.yaml`；`ci-red.sh`、`review-run.mjs`、`batch-io.mjs` |
| `wait-merged.sh` | 等 PR 以已批准提交号合并（退出 0）。 | Cezar 图 `module-delivery.yaml` |
| `waivers-check.mjs` | `--gate f1`：读 `origin/main` 上 `docs/waivers.md`，查"F1 开跑前"到期且仍生效/待批准的豁免。 | `batch-cycle.mjs`、`batch-state.mjs`、`submit-modules.mjs` |

### 2.3 `.github/`

| 文件 | 用途 |
|---|---|
| `.github/protected-paths.txt` | 受保护路径清单（一行一个正则，守卫与 `AGENTS.md` 以它为准）。 |
| `.github/release-approvals.json` | 批准记录存放处，现为 `{"approvals": []}`。 |
| `.github/workflows/ci.yml` | PR→`main`/`integration`：`pnpm install --frozen-lockfile`、`pnpm verify`、`pnpm secrets`。 |
| `.github/workflows/guard.yml` | `pull_request_target`：运行 `release-preview.mjs`、`preview-evidence.mjs schema`、`guard.mjs`。 |
| `.github/workflows/e2e.yml` | `deployment_status` 成功后核验 Vercel 部署来源，跑 `pnpm e2e` 与 `e2e/support/check-delivered.ts`。 |
| `.github/workflows/e2e-status.yml` | 在 e2e 结束后发布可信预览状态（`preview-evidence.mjs publish`）。 |
| `.github/workflows/independent-review.yml` | 手动触发，从 `main` 记录审查回执（`review-record.mjs record`）。 |
| `.github/workflows/failure-comment.yml` | ci/guard/e2e 失败后在 PR 上写"红灯原因"评论。 |
| `.github/workflows/integration-merged.yml` | `integration`/`main` 推送信号，驱动测试库增量迁移与 `integration-schema` 状态。 |
| `.github/workflows/migrate-integration.yml` | `trusted-release.mjs integration`：本地 Postgres 重放、测试库迁移、类型生成核对。 |
| `.github/workflows/migrate.yml` | 手动：`bootstrap-test` / `production` 迁移，用 Environment `db-admin` / `prod-db-admin`。 |
| `.github/workflows/db-advisors.yml` | 手动/定时：`migrate-schema.mjs checkup test`，只读核对角色与 RLS。 |
| `.github/workflows/preview-slots-request.yml` | 预览 schema 槽位请求（仅在 `PREVIEW_SCHEMA_MODE=slots` 时运行）。 |
| `.github/workflows/preview-slots-apply.yml` | 槽位落地与 `preview-schema` 状态（同上开关）。 |
| `.github/workflows/preview-slots-reap.yml` | 每两小时回收槽位（同上开关）。 |
| `.github/workflows/prod-readonly.yml` | 手动：对生产站点的公开/私有路由做只读冒烟（G2）。 |
| `.github/scripts/change-classes.mjs` | **变更类别表**与分类函数（守卫、预览证据、发布链共用）；`MIGRATIONS_DIR`、迁移文件名规则、`STRICT_*`、`MAIN_FIRST_PATHS`。 |
| `.github/scripts/guard.mjs` | PR 守卫：按目标分支 `docs/modules.json` 核对板块、可写路径、交付开关、迁移名。 |
| `.github/scripts/path-pattern.mjs` | `writablePaths` 的匹配规则（只有 `*`、`**` 通配）与共享入口 `sharedEntry`。 |
| `.github/scripts/tier.mjs` | 读 `main` 上 `docs/tier.md` 的档位与授权上限。 |
| `.github/scripts/merge-gate.mjs` | 按档位的合并入口判定（只读不合并）。 |
| `.github/scripts/release-preview.mjs` | 合并前发布预演：回答"会被认成哪一类、还缺什么"。 |
| `.github/scripts/review-record.mjs` | 审查回执的纯函数与记录。 |
| `.github/scripts/failure-comment.mjs` | 红灯原因评论的生成。 |
| `.github/scripts/trusted-release.mjs` | 发布链（`integration`/`manual`/`production-recheck`）。 |
| `.github/scripts/migrate-schema.mjs` | 迁移执行与核对（`local`、`test`、`checkup`、生产），含破坏性迁移备份。 |
| `.github/scripts/migration-sql.mjs` | 迁移 SQL 静态核对：规范化、破坏性迁移声明、追加式白名单。 |
| `.github/scripts/schema-types.mjs`、`normalize-cli-types.mjs` | 由库结构生成类型 / 规范化 Supabase CLI 生成的类型以做比对。 |
| `.github/scripts/preview-evidence.mjs` | 预览部署核验（Vercel 六项设置）与 `schema`/`slot`/`deployment`/`publish` 子命令。 |
| `.github/scripts/preview-slots.mjs`、`preview-slots-db.mjs`、`preview-slots-entry.mjs` | 预览槽位：纯函数生命周期 / 数据库层 / 工作流入口（`apply`、`reap`）。 |
| `.github/scripts/local-roles.sql`、`local-permissions.sql` | 隔离本地数据库的角色与权限（供 `migrate*.yml` 里 `psql` 执行）。 |
| `.github/scripts/preview-slots-admin.sql` | 预览槽位一次性建库脚本，只有维护者手动 `psql` 执行。 |
| `.github/scripts/package.json`、`pnpm-lock.yaml` | 可信迁移脚本的依赖（`pg`）。 |
| `.github/scripts/test/` | 离线测试：`*-cases.mjs` 共 80 个用例文件（用 `node --test` 运行）和 `helpers/` 下 38 个夹具文件。按目录归并一行，不逐个列。 |

### 2.4 `docs/`

| 文件 | 用途 |
|---|---|
| `docs/workflow-manual.md` | 工作流手册（唯一权威源，项目内瘦身版）。 |
| `docs/requirements.md` | 需求原话粘贴处（B1 填）。 |
| `docs/changes.md` | 需求变更单（C3 定稿后计划正文冻结，改计划先登记于此）。 |
| `docs/field-notes.md` | 实测记录。 |
| `docs/fix-entry.md` | 返修入口：说一句问题到复验通过（F2）。 |
| `docs/review-risks.md` | 评审预警的风险登记。 |
| `docs/waivers.md` | 豁免登记（受保护路径）。 |
| `docs/tier.md` | 开发档位（`tier:` 一行；现为"未选定"）。受保护路径。 |
| `docs/ops/authorizations.md` | 授权清单（受保护路径）。 |
| `docs/intake-checklist.schema.json` / `.schema.md` | 接入清单 JSON Schema 与格式说明。 |
| `docs/intake-checklist.sample.json` / `.sample.md` | 接入清单样例。 |
| `docs/design-references/README.md`、`ant-design/`、`apple/`（各含 `DESIGN.md`、`LICENSE`） | 设计参考原文。 |
| `docs/template-inventory.md` | 本文件。 |

### 2.5 `prompts/`

| 文件 | 用途 |
|---|---|
| `prompts/README.md` | 提示词索引。 |
| `prompts/P-B1-inventory.md` | B1+ 模板盘点。 |
| `prompts/P-C1-ask.md`、`P-C1-check.md`、`P-C1-tier.md` | C1：出问卷 / 核对 / 选档。 |
| `prompts/P-C2-draft.md`、`P-C2-contracts.md`、`P-C2-review.md`、`P-C2-adopt.md`、`P-C2-revise.md` | C2：计划草案、契约、方向评审、采纳、修订。 |
| `prompts/P-C3-review.md`、`P-C3-adopt.md`、`P-C3-final.md` | C3：细节评审、采纳、定稿。 |
| `prompts/P-C4-intake.md`、`P-C4-samples.md`、`P-C4-accept.md` | C4：接入清单、样例、验收脚本。 |
| `prompts/P-C5-schedule.md` | C5：配置排程。 |
| `prompts/P-D1-config.md`、`P-D2-privacy.md`、`P-D3-write.md` | D1 配置、D2 隐私扫描、D3 写入工作流。 |
| `prompts/P-E1b-gap.md`、`P-E1c-negative.md` | E1b 契约缺口审计、E1c 负例验证。 |
| `prompts/P-F2-fix.md`、`P-F2-report.md` | F2 返修、读报告。 |
| `prompts/P-G1-skin.md`、`P-G3-retro.md`、`P-hero-image.md` | G1 换皮肤、G3 复盘、首图。 |

## 3. 约定（每条写出处）

### 3.1 `docs/modules.json`

- 顶层是对象，板块数组在 **`modules`** 键下（`plan.modules`）。出处：`.ai/bin/check-modules.mjs`（`verifyModules(plan.modules)`）、`.ai/bin/batch-state.mjs` `readPlan`、`.github/scripts/guard.mjs`。
- 校验器 `node .ai/bin/check-modules.mjs docs/modules.json` 和 GitHub 守卫用同一个函数 `verifyModules`（`.ai/bin/batch-state.mjs`；`guard.mjs` 从 `../../.ai/bin/batch-state.mjs` 引入）。它检查：
  - `id`：小写英文、数字、短横线，`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`，不重复；
  - `dependsOn`：数组，元素同样是合法 ID，引用的板块必须存在；
  - `writablePaths`：非空数组，每项非空字符串，不含反斜杠和换行，不以 `/` 开头，不含 `..` 段；
  - 必须有 `id` 为 `foundation` 且 `dependsOn` 为空的一项；不得有循环依赖。
- `check-modules.mjs` 另外读 **`estimate`**：每个业务板块（`id` 非 `foundation`）必须有 `{"lockedTests": <整数>, "files": <整数>}`；`lockedTests > 30` 或 `files > 60` 视为超限，必须有 `oversizeReason`（去空白后至少 4 个字符），否则退出 1。出处：`.ai/bin/check-modules.mjs`（`MAX_LOCKED_TESTS=30`、`MAX_FILES=60`）。`oversizeReason` 只在这里被读。
- 其他字段（包括未来要加的）`verifyModules` 不看，也不会带进它的返回值（只返回 `id`、`dependsOn`、`writablePaths`）。计划要加字段时必须写明谁读它。
- `writablePaths` 写法：只有 `*` 与 `**` 是通配，其余字符按字面比较；以 `.` 开头的名字只被以字面 `.` 开头的模式段匹配。出处：`.github/scripts/path-pattern.mjs`。
- `docs/decisions/<板块ID>.md`：校验器**不检查**它在不在 `writablePaths` 里；但守卫对越界文件一律拒绝（`guard.mjs`：`!inScope(path, allowed)` → "撤回越界文件"），所以每个业务板块的 `writablePaths` 必须自己列上它的 `docs/decisions/<板块ID>.md`，否则板块写决策文件的 PR 会被守卫拒。出处：`guard.mjs`；`change-classes.mjs` 的 `MAIN_FIRST_EXCLUDED` 把 `docs/decisions/` 排除在"只能先改 main"之外。
- 共享入口 `src/app/page.tsx`、`src/app/maintain/page.tsx`、`src/features/<x>/jobs.ts`（`sharedEntry`）必须按**完整路径精确**写进 `writablePaths`，不走通配，并且只能被一个业务板块拥有。出处：`path-pattern.mjs`、`guard.mjs`。
- `docs/modules.json` 本身在 `.github/protected-paths.txt` 里（`^docs/modules\.json$`）；提交脚本只读 `origin/main` 上的版本（`batch-state.mjs` `readPlan`）。

### 3.2 数据库迁移

- 迁移目录：`db/migrations/`（`MIGRATIONS_DIR`）。出处：`.github/scripts/change-classes.mjs`。
- 文件名正则：`^(\d{14})_([a-z][a-z0-9]*(?:-[a-z0-9]+)*)_[a-z0-9][a-z0-9_]*\.sql$`，即 `<14 位 UTC 时间戳 YYYYMMDDHHMMSS>_<业主>_<名字>.sql`；时间戳必须是合法日期时间（`validTimestamp`），且在同一仓库内唯一。出处：`change-classes.mjs`（`migrationName`、`validTimestamp`）、`guard.mjs`。
- 业主：板块迁移的业主＝板块 ID；地基迁移业主＝`foundation`。出处：`change-classes.mjs`、`guard.mjs`（`matched[2] !== owner` 则拒绝）。
- 板块 PR：只能**新增**（状态 `A`、模式 `100644`）本板块业主的迁移，且路径必须在本板块 `writablePaths` 内（所以 `db/migrations/*_<板块ID>_*.sql` 之类的模式要写进 `writablePaths`）；不得含 `_destructive_` 文件。出处：`guard.mjs`、`change-classes.mjs`（`moduleRule`）。
- 地基：`stage-0` 引导迁移名为 `<时间戳>_foundation_schema.sql`，只属于交接前的 stage-0；交接后的追加式地基迁移（类别 `foundation-migration`）是 `<时间戳>_foundation_<名>.sql`，不得叫 `foundation_schema`，走 `fix/foundation-<n>` 分支。出处：`change-classes.mjs`（`FOUNDATION_SCHEMA`、`migrationFileProblem`）。
- 破坏性迁移（删表、删列、改列类型、清表）：文件名含 `_destructive_`（`<时间戳>_<业主>_destructive_<说明>.sql`），开头声明 `-- destructive: v1` 和 `-- destructive-object: …`；单独走类别 `destructive-migration`（分支 `fix/<板块ID>-<n>`，含 `fix/foundation-<n>`），按 strict 审查。出处：`change-classes.mjs`（`destructiveRule`、`STRICT_REVIEW_PATHS`）、`migration-sql.mjs`（`isDestructiveName`、`parseDestructiveDeclaration`）。
- 样本数据 `db/seed.sql`、类型文件 `src/lib/database.types.ts` 都在受保护路径内（`^db/`、`^src/lib/database\.types\.ts$`）；类型文件的单文件修改走类别 `type-sync`。出处：`protected-paths.txt`、`change-classes.mjs`。

### 3.3 默认数据库栈

- 实际用到的命令与变量：
  - 命令行：`psql`、`supabase gen types typescript --db-url … --schema business_test`（`supabase/setup-cli@v1`）、`node .github/scripts/migrate-schema.mjs`、`pg`（`.github/scripts/package.json` 依赖 `pg 8.23.1`）；本地重放用 `postgres:16.15` 服务容器。
  - 变量/密钥：`LOCAL_DATABASE_URL`、`SCHEMA_DATABASE_URL`（secrets）、`TEST_MIGRATOR_DATABASE_URL`、`PREVIEW_MIGRATOR_DATABASE_URL`、`EXPECTED_DATABASE_HOST/NAME`、`EXPECTED_PRODUCTION_DATABASE_HOST/NAME`；Environment `db-admin`、`prod-db-admin`；预览相关 `TEST_VERCEL_*`、`VERCEL_AUTOMATION_BYPASS_SECRET`、`PREVIEW_SCHEMA_MODE`。
  - schema 名：`business_test`（测试）、`business_test_backup`（备份）、`pr_slot_NN`（预览槽位）。
  - 出处：`.github/workflows/migrate.yml`、`migrate-integration.yml`、`db-advisors.yml`、`preview-slots-*.yml`、`.github/scripts/migrate-schema.mjs`、`preview-slots-admin.sql`、`local-roles.sql`。
- 结论：模板默认是**通用 PostgreSQL（连接串驱动）+ Vercel 预览部署 + Supabase CLI 生成类型**；脚本里没有 Neon API/CLI 调用。`Neon` 只出现在注释和提示里（`migrate-schema.mjs` 的"scale-to-zero 冷启动"、`preview-slots-admin.sql` 的"不要用 Neon 控制台 Roles 页建角色"），`migration-sql.mjs` 把 Supabase `anon`/`authenticated` 与 Neon Data API `anonymous`/`authenticated` 都列为服务商公开角色。手册则说默认是 Vercel + Neon（见第 6 节第 3 处）。
- 计划若选别家（例如不用 Supabase CLI 生成类型，或换成非 Postgres 的库），要改的模板文件（只列，不改）：
  - `.github/workflows/migrate.yml`、`.github/workflows/migrate-integration.yml`（`supabase/setup-cli`、`supabase gen types`、`postgres:16.15`、连接串变量）；
  - `.github/workflows/db-advisors.yml`、`preview-slots-apply.yml`、`preview-slots-reap.yml`、`preview-slots-request.yml`（连接串变量与槽位开关）；
  - `.github/workflows/e2e.yml`、`e2e-status.yml`（`TEST_VERCEL_*` 与预览部署核验，若换掉 Vercel）；
  - `.github/scripts/migrate-schema.mjs`、`migration-sql.mjs`（`PROVIDER_PUBLIC_ROLES`）、`schema-types.mjs`、`normalize-cli-types.mjs`、`local-roles.sql`、`local-permissions.sql`、`preview-slots-admin.sql`、`preview-slots-db.mjs`、`preview-evidence.mjs`、`trusted-release.mjs`；
  - 以上都在 `.github/**`，属受保护路径，改动走 `main` 维护类别。

### 3.4 交付开关、受保护路径、分支类别

- 交付开关目录：`e2e/acceptance/delivered/`，每个板块一个 `<板块ID>.json`（含 `foundation.json`），内容只能是单键布尔 `{"delivered": true|false}`。地基提交时必须含计划里全部板块的开关且只有 `foundation.json` 为 `true`；交付后板块 PR 只能把自己的开关从 `false` 改为 `true`，且不得增删开关。出处：`change-classes.mjs`（`FLAG_DIR`、`parseFlag`、`isOwnerFlagFlip`）、`guard.mjs`。
- 受保护路径清单：`.github/protected-paths.txt`，一行一个正则，共 51 行，含 `.github/`、`.ai/`、`.claude/`、`.codex/`、`.gemini/`、`AGENTS/CLAUDE/GEMINI/DESIGN.md`、`docs/modules.json`、`docs/waivers.md`、`docs/tier.md`、`docs/ops/authorizations.md`、`db/`、`src/lib/`、`e2e/acceptance/*.spec.ts`、`e2e/acceptance/delivered/`、`e2e/support/`、`e2e/fixtures/`、`scripts/`、`package.json`、`pnpm-lock.yaml`、`src/features/foundation/`、`src/features/<x>/jobs.ts` 等。出处：`.github/protected-paths.txt`。
- 允许的分支类别（`CLASS_TABLE`，数组顺序即优先级；出处 `change-classes.mjs`）：

| 类别 id | 头分支 | 目标 | 守卫自动放行 |
|---|---|---|---|
| `report` | `report/<YYYY-MM-DD>` | 交付分支 | 是（只许改 `docs/run-report.md`） |
| `bootstrap` | `stage-0` | `main` | 是（地基未交接时） |
| `destructive-migration` | `fix/<板块ID或foundation>-<n>` | 交付分支 | 否（更严审查） |
| `module` | `module/<板块ID>` 或 `fix/<板块ID>-<n>`（板块 ID 须登记在 `docs/modules.json`，非 `foundation`） | 交付分支 | 是 |
| `skin` | `skin/<名>` | 交付分支 | 否 |
| `type-sync` | `fix/foundation-<n>` | 交付分支 | 否 |
| `locked-test-erratum` | `fix/foundation-<n>` | 交付分支 | 否（strict） |
| `foundation-migration` | `fix/foundation-<n>` | 交付分支 | 否 |
| `foundation-repair` | `fix/foundation-<n>` | 交付分支 | 否（strict，需批准记录） |
| `main-sync` | `sync/main-<n>` | `integration` | 否 |
| `trusted-mirror` | 无 PR | — | — |
| `release` | `integration` | `main` | 否 |
| `approval-record` | `approval/pr-<n>` | `main` | 否 |
| `maintainer-config` | 任意（除 `d1/`、`approval/`、`stage-0`、`integration`） | `main` | 否（只改 `docs/tier.md`、`docs/ops/authorizations.md`） |
| `main-maintenance` | 同上 | `main` | 否（strict） |
| `d1-intake` | `d1/<小写字母数字短横线>` | `main` | 守卫单独判；只许改 `docs/intake-checklist.json`、`docs/intake-checklist.md` |

- "交付分支"由 `main` 上 `docs/tier.md` 的 `tier:` 行决定：`minimal` → `main`，其余及读不出 → `integration`（`.github/scripts/tier.mjs`、`delivery-base.mjs`）。当前 `docs/tier.md` 是"未选定"。
- 守卫自动放行的只有 `report`、`bootstrap`、`module` 三类（`guard.mjs` 的 `GUARD_CLASSES`）；其余类别由 `release-preview` 与维护者审查判定。

## 4. 校验器（模板自带、本机能直接运行）

在仓库根运行。已在本机实际试跑：`check-modules.mjs`（对合格与缺 `estimate` 的临时样例分别得到 OK / 退出 1）、`node --test .github/scripts/test/classes-cases.mjs`（205 条全过）。其余按脚本头注释读出，没有逐条试跑。

| 命令 | 检查什么 | 在哪一步跑 |
|---|---|---|
| `node .ai/bin/check-modules.mjs docs/modules.json` | 板块清单格式（`id`/`dependsOn`/`writablePaths`、`foundation`、无环）与 `estimate` 规模上限 | C3 自检；定稿后重新生成时 |
| `node .ai/bin/gen-labels.mjs --lint` | 计划里"界面名称表"的格式（只校验，不写文件） | C3 自检 |
| `node .ai/bin/gen-labels.mjs --check` | 冻结的 `labels.md`/`labels.ts` 与计划一致（内存比较） | `pnpm verify`（地基带来后）、每个 PR |
| `python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json [--d1-gate]` | 接入清单对 schema 的合规、重复键、工作流引用核对 | C4、C5、D1 |
| `python3 -I .ai/bin/intake_md.py --check` | `docs/intake-checklist.md` 与 JSON 是否漂移 | C4、C5、D1 |
| `node .ai/bin/config-schedule.mjs --at c5\|e-end\|f1-round1 …` | 按接入清单与板块表预判 F1 配置断点（退出 1＝有硬断点） | C5、E3、F2 |
| `node .ai/bin/spec-lint.mjs` | 锁定 spec 静态核对（需要 `e2e/acceptance/*.spec.ts`，地基带来后） | `pnpm verify` |
| `node .ai/bin/required-tests.mjs check` | 验收登记与 spec、计划、变更单、接线表对得上 | `pnpm acceptance`/`pnpm verify`（CI） |
| `node .ai/bin/required-tests.mjs status --trusted-ref <40 位>` | 每条锁定用例三态（本机，读 `local/ref/`） | E2 动作 8a、8d |
| `node .ai/bin/required-tests.mjs proofs …` | 地基 PR 的 e2e 报告上证明用例两个视口都过且与候选提交绑定 | E2 动作 8b |
| `node .ai/bin/contract-matrix.mjs [--all]` | 契约完备性矩阵（用例访问地址对到页面/接口、找缺口） | E2 动作 8c |
| `node .ai/bin/ref-verify.mjs run --tree … --plan …` | 候选树里用参考实现跑锁定用例（正确通过、刻意写错失败） | E1c |
| `python3 -I .ai/bin/privacy_scan.py [--base origin/main]` | 推送前新增行里的邮箱、长数字、IPv4、令牌形态、URL 里的密码 | D2；D1 推 `d1/` 分支前 |
| `node .ai/bin/waivers-check.mjs --gate f1 …` | `origin/main` 上 `docs/waivers.md` 里"F1 开跑前"到期的生效/待批准豁免 | F1 开跑前（也被提交器自动调用） |
| `node .ai/bin/integration-head.mjs [--branch main]` | 交付分支头的 `integration-schema` 与集成全量 e2e 是否绿（需 `gh` 登录） | E3、F1 开跑前 |
| `node .ai/bin/status.mjs [--json]` | 批次一行状态与交接快照（只读，需 `gh`） | 日常盯批次、交接 |
| `node .ai/bin/approvals.mjs digest` | 列出要你决定的事项 | F1、F2 |
| `node .ai/bin/debt.mjs check --gate F2\|G2` | 审查遗留台账判 F2/G2 两道门 | F2、G2 |
| `node .ai/bin/overlap.mjs <PR 头 40 位> [<基线>]` | PR 落后于 `integration` 时要不要合基线（只用 Git） | 自动合并前（也被 `automerge.sh` 调用） |
| `node .github/scripts/guard.mjs <base> <head> <baseBranch> <headBranch>` | PR 文件集守卫（需 40 位提交号与 `origin/main` 引用） | PR 上由 `guard.yml` 自动跑；本机可复现 |
| `node .github/scripts/release-preview.mjs pr <head> <base> <headBranch> <PR>` | 合并前预演：被认成哪一类、缺什么 | PR 上由 `guard.yml` 自动跑 |
| `node --test .github/scripts/test/*-cases.mjs`（可只跑单个文件） | 模板脚本自身的离线回归测试 | 改过 `.ai/bin`、`.github/scripts` 之后；D3 核对模板时 |

需要库、网络或凭据才能跑的（`migrate-schema.mjs`、`preview-slots-entry.mjs`、`trusted-release.mjs`、`real-chain.mjs`、`review-run.mjs`、`merge-pr.sh` 等）不属于"本机直接运行的检查"，不在此表。

## 5. 计划写作约束（C2、C3 写计划和 D3 实例化必须沿用）

1. `docs/modules.json` 的顶层必须是 `{"modules": [...]}`，每项只靠 `id`、`dependsOn`、`writablePaths` 被校验器认；`id` 用小写英文加短横线，必须有 `id` 为 `foundation`、`dependsOn` 为空的一项，不得有环。
2. 每个业务板块在 `docs/modules.json` 必须有 `"estimate": {"lockedTests": <整数>, "files": <整数>}`，超过 30 个用例或 60 个文件就拆板块，确实拆不开才写 `oversizeReason`（至少 4 个字符）；`estimate` 与 `oversizeReason` 只有 `check-modules.mjs` 读。
3. 计划若要在 `docs/modules.json` 加其他字段，必须在计划里写明由谁读它——`verifyModules` 与守卫都不会读，也不会往下传。
4. 每个业务板块的 `writablePaths` 必须列上自己的 `docs/decisions/<板块ID>.md`，并按 `path-pattern.mjs` 的写法（只有 `*`、`**` 通配、含 `[ ]`、`( )` 的目录照字面写）；校验器不查这一条，只有守卫在 PR 上查。
5. 业务板块要追加迁移，`writablePaths` 必须覆盖 `db/migrations/<14 位时间戳>_<板块ID>_<名>.sql` 的路径模式；迁移文件名必须符合 `^\d{14}_<业主>_[a-z0-9][a-z0-9_]*\.sql$`，板块迁移业主＝板块 ID，地基迁移业主＝`foundation`，目录固定 `db/migrations/`，时间戳唯一。
6. 删表、删列、改列类型、清表只能写成单独的 `<时间戳>_<业主>_destructive_<说明>.sql`（带 `-- destructive: v1` 声明），走 `fix/<板块ID或foundation>-<n>` 分支，不能夹在板块 PR 里。
7. 交付开关固定为 `e2e/acceptance/delivered/<板块ID>.json`，内容只能是 `{"delivered": false}`（地基里只有 `foundation.json` 为 `true`），计划里的板块 ID 必须与开关文件名一一对应。
8. 分支名只用模板认的：`stage-0`、`module/<板块ID>`、`fix/<板块ID>-<n>`、`fix/foundation-<n>`、`skin/<名>`、`report/<日期>`、`sync/main-<n>`、`approval/pr-<n>`、`d1/<名>`；计划与 D3 不得另起分支命名。
9. 板块只能改自己 `writablePaths` 里的文件；`.github/protected-paths.txt` 里的路径（含 `docs/modules.json`、`db/`、`src/lib/`、`e2e/acceptance/`、`e2e/support/`、`scripts/`、`package.json`）板块不能碰，需要改的写进 PR 的"需要地基变更"一节。
10. 数据库栈：沿用模板的"通用 PostgreSQL 连接串 + `business_test` schema + `psql`/Supabase CLI 生成类型 + Vercel 预览"；计划若换别家（包括手册说的 Neon 之外的任何方案），必须在 C2 技术问卷里提出，并列出 3.3 节的模板文件清单，不得在计划里悄悄另起一套。
11. 交付分支由 `docs/tier.md` 的 `tier:` 行决定（`minimal`→`main`，其余→`integration`），计划不得自行假定分支结构；当前尚未选档。
12. D3 与以后只核对、实例化模板已有的文件（2.2 到 2.5 节）：`.ai/cezar/workflows/` 四张图、`.ai/prompts/`、`.ai/bin/` 全部脚本、`.github/workflows/` 14 个文件、`.github/scripts/`，不从零重写，也不另写同功能脚本（如另一个合并脚本、校验脚本）。
13. 板块清单与接入清单的校验必须用模板自带命令：`node .ai/bin/check-modules.mjs docs/modules.json`、`python3 -I .ai/bin/validate_intake.py`、`python3 -I .ai/bin/intake_md.py --check`，不得另写校验器。
14. 工作流里已经引用、但模板没有带来的东西必须由地基交付并命名一致：`pnpm verify`、`pnpm secrets`、`pnpm e2e`、`scripts/d1-probe.mjs`、`e2e/support/check-delivered.ts`、`scripts/check-stage0.mjs`（`pool.sh prepare` 依赖，见手册 3.10）、`src/app/api/health/route.ts`。

## 6. 手册与实际文件不一致的地方（共 4 处）

1. **`docs/modules.json` 是否受保护。** 手册 3.10 总清单写"受保护：否"（理由是提交脚本只读 `origin/main`）。实际 `.github/protected-paths.txt` 含 `^docs/modules\.json$`，即它是受保护路径。以实际文件为准。
2. **`check-modules.mjs` 检查哪些字段。** 手册 C3 完成标准（行 405）写"检查 `id`、`dependsOn`、`writablePaths` 三个字段"；同一手册的行 408、B1+ 提示词也说它读 `estimate`。实际 `check-modules.mjs` 在 `verifyModules` 之外还检查每个业务板块的 `estimate` 与 `oversizeReason`，缺 `estimate` 会退出 1（已试跑）。以实际文件为准：四个字段（`estimate` 只在 `check-modules.mjs` 里读，守卫不读）。
3. **默认数据库栈。** 手册（第 1 节默认工具、B.2、B.3、B.7、D1）写默认是 Vercel + Neon，并给出 Neon 建库 SQL、Neon Auth。实际 `.github/workflows/` 与 `.github/scripts/` 里没有任何 Neon 命令或 API：用的是通用 PostgreSQL 连接串（`SCHEMA_DATABASE_URL`、`TEST_MIGRATOR_DATABASE_URL` 等）、`psql`、`postgres:16.15` 容器，类型生成用 Supabase CLI（`supabase/setup-cli@v1`、`supabase gen types`）；Neon 只出现在注释里。
4. **手册 3.10 脚本总清单不全。** 手册总清单没有列出实际存在的这些 `.ai/bin/` 脚本：`delivery.sh`、`merge-evidence.mjs`、`batch-evidence.mjs`、`batch-finish.mjs`、`batch-io.mjs`、`batch-state.mjs`、`batch-watch.mjs`、`submit-modules.mjs`（只写了 `submit-modules.sh`）、`ledger.mjs`/`ledger.sh`（别处提到，但总清单没有）；`batch-cycle.mjs`、`trusted-export.mjs`、`overlap.mjs`、`smoke.sh` 在手册别处出现，也不在总清单里。总清单里的 `.github/scripts/` 也只列了 `review-record.mjs`、`failure-comment.mjs`。以仓库实际文件（2.2.1、2.3 节）为准。
