# 模板盘点

> 这份盘点随模板带来，B1+ 不用现场盘点。
> 定开发方式（set-executor）时会自动只留下所选那一版的内容。
> 模板文件改了之后，由维护模板的人按 `prompts/P-B1-inventory.md` 重新生成。

## 1. 执行器

- `cloud`（云端版）：Cezar 在云服务器上按 `.ai/cezar/workflows/` 的工作流图执行。

## 2. 文件

### .ai/

- `.ai/executor`：记着所选的开发方式，定型时生成
- `.ai/variants/pristine.json.gz`：模板原件包，切换开发方式时用，不要打开或改，定型时生成
- `.ai/variants/README.md`：说明这个目录只给定型和切换命令用（定型后原件包也放在这里）
- `.ai/bin/acceptance-lib.mjs`：锁定验收脚本的公用函数；`gen-labels`、`required-tests`、`spec-lint`、`contract-matrix`、`ref-verify` 导入
- `.ai/bin/annotate-html.mjs`：把 README.md 这类 md 做成浏览器里的批注页，再把你的批注读出来给 AI 照着改（md 不改）；G2 定 README（不走 D～G 的项目是做完交付前）调用，导入 `questionnaire-html.mjs`、`open-file.mjs`
- `.ai/bin/approvals.mjs`：把要你决定的事列成单子并批量决定；你在自己的终端运行
- `.ai/bin/automerge.sh`：审查通过后按提交号合并 PR，或收回自动合并；执行器流程和 `merge-pr.sh` 调用
- `.ai/bin/batch-cycle.mjs`：提交服务每一轮的派发逻辑；`submit-modules.mjs` 调用（仅云端版）
- `.ai/bin/batch-evidence.mjs`：按运行和 PR 的证据判定板块状态；`batch-cycle.mjs`、`batch-finish.mjs` 调用（仅云端版）
- `.ai/bin/batch-finish.mjs`：批次收尾和通知；`submit-modules.mjs`、`ledger.mjs` 调用（仅云端版）
- `.ai/bin/batch-io.mjs`：读 GitHub 和事件记录的公用函数；`integration-head`、`real-chain` 等导入
- `.ai/bin/batch-state.mjs`：台账和板块清单校验的公用函数；GitHub 守卫、`check-modules.mjs` 等导入
- `.ai/bin/batch-watch.mjs`：长时间运行只提醒不停止的看门狗；`submit-modules.mjs` 调用（仅云端版）
- `.ai/bin/check-modules.mjs`：核对 `docs/modules.json` 的格式和板块规模；C3 写计划时运行
- `.ai/bin/ci-infra.sh`：判断失败是否属于基础设施类；执行器流程和 `infra-wait.sh` 调用
- `.ai/bin/ci-red.sh`：判断 PR 是否真的检查失败；执行器流程调用
- `.ai/bin/claim.mjs`：认领看板和合并锁；执行器流程、另开的会话、`merge-pr.sh` 调用
- `.ai/bin/classify-failure.mjs`：把红的检查分类；`wait-checks.sh`、`infra-wait.sh` 和红灯评论工作流调用
- `.ai/bin/config-schedule.mjs`：按接入清单预判配置断点；C5、E 结束、F1 第一轮后运行
- `.ai/bin/contract-matrix.mjs`：核对锁定用例访问的页面和接口都有业主；E2 动作 8c 你在本机运行
- `.ai/bin/debt.mjs`：审查遗留台账和 F2、G2 两道门；总报告、`merge-gate.mjs` 和你调用
- `.ai/bin/delivery-base.mjs`：按档位给出交付分支和必过检查；各交付脚本调用
- `.ai/bin/delivery.sh`：核对任务范围并执行交付步骤（地基返修分支对到 `origin/stage-0`、快进推回 `stage-0`、找回原来的地基草稿 PR）；执行器流程调用
- `.ai/bin/estimate.mjs`：完成时间估算（最初估计、完成占比、实时估计和最晚时间，按估算记录修正）；`progress.mjs` 导入
- `.ai/bin/failure-title.sh`：识别失败标题、生成成功标题；`delivery.sh`、`automerge.sh`、`merge-pr.sh` 调用
- `.ai/bin/dotenv.mjs`：按 dotenv 的规则读 `.env.local`（多行、带引号的值整段取）；`env-value.mjs`、`real-chain.mjs` 导入
- `.ai/bin/env-value.mjs`：把 `.env.local` 里一个值接给下一条命令（同步测试密钥到 Vercel、GitHub 时用；不在屏幕上打印，`--check` 只说有没有、几行）
- `.ai/bin/file-perm.mjs`：核对或锁定只有你能读的文件；D1 配置时运行，`secret-paste.mjs` 导入
- `.ai/bin/foundation-fix.mjs`：云端地基返修的后备路：平常的返修在驾驶舱里提交（每次新分支，`delivery.sh` 快进推回 `stage-0`），驾驶舱提交不了时由它在服务器上为 `stage-0` 另建返修工作树，按地基交付图走一遍（仅云端版）
- `.ai/bin/gen-labels.mjs`：从计划的界面名称表生成冻结副本和代码；C3 自检、E1 地基、`pnpm acceptance` 调用
- `.ai/bin/health-probe.mjs`：判红前探测测试预览和数据库是否健康；`wait-checks.sh` 调用
- `.ai/bin/infra-wait.sh`：基础设施失败时等待后重跑那次检查；执行器流程调用
- `.ai/bin/intake_md.py`：从接入清单 JSON 生成 `.md` 并核对是否过期；C4、C5、D1 调用
- `.ai/bin/integration-head.mjs`：核对交付分支当前头的迁移和全量 e2e；E3、F1 开跑前和开批次时调用
- `.ai/bin/integration-pr.sh`：读 PR 和退回草稿的公用函数；`automerge.sh`、`wait-merged.sh` 引入
- `.ai/bin/judge.mjs`：等你决定时的判断：返修中每次审查要求修改之后按宏观视角判断还值不值得修，熔断之后、要停下等你之前判断下一步（新开会话、同一家 AI 的另一个型号）；两张交付图和目标文件调用
- `.ai/bin/ledger.mjs`：查看和改批次账本（重做、收养、修正）；经 `ledger.sh` 运行（仅云端版）
- `.ai/bin/ledger.sh`：拿提交服务的锁再运行 `ledger.mjs`；你在服务器上运行（仅云端版）
- `.ai/bin/merge-evidence.mjs`：极简档下读合并时必过检查全绿的凭据；`batch-io.mjs` 导入
- `.ai/bin/merge-pr.sh`：唯一合并入口，经可信副本判定后合并；执行器流程、另开的会话和你调用
- `.ai/bin/open-file.mjs`：用系统默认程序打开要你读或填的文件，另带一个读 Windows“下载”文件夹真实位置的函数（给 `questionnaire-html.mjs` 用）；各阶段提示词调用
- `.ai/bin/overlap.mjs`：判断落后的 PR 要不要合基线；`automerge.sh` 和另开的会话调用
- `.ai/bin/pool.sh`：准备任务的依赖和环境，管理池位工作树；执行器流程和另开的会话调用
- `.ai/bin/privacy_scan.py`：推送前扫描新增行里的隐私，只报位置；D1、D2 运行
- `.ai/bin/progress.mjs`：开发进度快照（阶段、状况、地基分段、批次、预计完成时间），只写估算记录；你或电脑上的进度侧边栏插件运行；导入 `estimate.mjs`
- `.ai/bin/questionnaire-html.mjs`：把问卷做成网页填写再写回 md；C1 和问卷环节调用
- `.ai/bin/quiet-run.sh`：跑检查命令，完整输出写进日志文件，屏幕上只留失败的行和结尾（AI 会话每一轮都会重读屏幕输出）；两张交付图、目标文件和 `AGENTS.md` 的"省着读"用
- `.ai/bin/real-chain.mjs`：在联调部署上跑最小真实链路；E3 你运行
- `.ai/bin/ref-verify.mjs`：用参考实现在本机验证锁定用例；E1c 和用例勘误时运行
- `.ai/bin/report-facts.sh`：写入并核对总报告的事实段；总报告流程调用
- `.ai/bin/required-tests.mjs`：核对验收登记和用例状态；`pnpm acceptance`、E2 动作 8 调用
- `.ai/bin/review-run.mjs`：调另一家 AI 命令行审查并提交回执，手写改动超过 60 个文件时自动分块审查（手册 3.2）；执行器流程和另开的会话调用
- `.ai/bin/run-report.mjs`：从台账和 GitHub 生成总报告事实表；批次收尾时调用
- `.ai/bin/session-prompt.mjs`：生成返修、地基修订、审查会话的提示词；你另开会话前运行
- `.ai/bin/secret-paste.mjs`：密钥粘贴文件：要你填 API key 这类时开一个只要粘贴的文本文件，填完写进 `.env.local` 并锁成只有你能读，不打印值；导入 `file-perm.mjs`、`open-file.mjs`
- `.ai/bin/set-executor.mjs`：定开发方式或切换版本；C2 动作 7 调用
- `.ai/bin/set-agents.mjs`：云端版谁写代码、谁审查和代决，同时改 `.ai/cezar/agents.json` 和五张图；C2 定云端版、A2 时运行（仅云端版）
- `.ai/bin/slim.mjs`：瘦身：计划定下不走模板 D～G 流程（小工具、脚本这类）时，删掉用不上的模板文件并在本地提交；按计划动手前运行一次，见 `docs/reply-style.md`
- `.ai/bin/smoke.sh`：冒烟任务的分支核对和交付步骤；D3 冒烟流程调用
- `.ai/bin/spec-lint.mjs`：静态核对锁定 spec 的写法；`pnpm acceptance` 调用
- `.ai/bin/status.mjs`：输出一行批次状态；你和另开的会话运行
- `.ai/bin/submit-modules.mjs`：提交服务本体，按依赖把板块提交给 Cezar；`submit-modules.sh` 调用（仅云端版）
- `.ai/bin/submit-modules.sh`：拿项目锁并启动提交服务；systemd 服务或你运行（仅云端版）
- `.ai/bin/park-policy.mjs`：读授权清单里的"搁置后自动处理"表，定子任务的种类和允许改的路径；提交服务和 `child-scope.mjs` 用（仅云端版）
- `.ai/bin/child-scope.mjs`：子任务推送前核对改动只属于派发的那一种；子任务图调用（仅云端版）
- `.ai/bin/trust-entry.sh`：服务器上的可信入口，装成 `/usr/local/bin/cezar-trust`，以单独的系统用户持有机器账号令牌，代 `review-run.mjs` 提交审查回执（仅云端版）
- `.ai/bin/trusted-export.mjs`：从 `main` 固定提交导出可信脚本副本；`trusted-run.sh`、`review-run.mjs`、`wait-checks.sh` 调用
- `.ai/bin/trusted-run.sh`：在可信副本里运行合并入口；`merge-pr.sh` 使用
- `.ai/bin/validate_intake.py`：校验接入清单和 D1 门禁；C4、C5、D1 运行
- `.ai/bin/wait-checks.sh`：等必过检查结果，失败时记录并分类；执行器流程调用
- `.ai/bin/wait-merged.sh`：等 PR 按批准的提交号合并；执行器流程调用
- `.ai/bin/waivers-check.mjs`：F1 开跑前核对未关闭的豁免；开批次时调用
- `.ai/cezar/agents.json`：云端版的分工，默认 Claude Code 写代码、Codex 审查和代决；只用 `set-agents.mjs` 改，提交脚本按它提交任务（仅云端版）
- `.ai/cezar/workflows/final-report.yaml`：总报告工作流图（仅云端版）
- `.ai/cezar/workflows/foundation-delivery.yaml`：地基交付工作流图（仅云端版）
- `.ai/cezar/workflows/foundation-revision.yaml`：子任务工作流图：搁置的板块等的地基修订、锁定用例勘误、类型同步，由提交服务按"搁置后自动处理"表派发（仅云端版）
- `.ai/cezar/workflows/module-delivery.yaml`：板块和返修交付工作流图（仅云端版）
- `.ai/cezar/workflows/smoke.yaml`：冒烟工作流图（仅云端版）
- `.ai/prompts/child-task.md`：子任务（搁置后自动处理）的做法，子任务图的 `implement`、`fix` 节点用（仅云端版）
- `.ai/prompts/final-report.md`：总报告撰写提示词
- `.ai/prompts/foundation-review.md`：地基审查正文
- `.ai/prompts/macro-view.md`：宏观视角（还值得在这里修吗），`judge.mjs` 用
- `.ai/prompts/maintainer-review.md`：维护者类别改动的审查正文
- `.ai/prompts/module-review.md`：板块审查正文
- `.ai/prompts/must-human.md`："必须你"清单
- `.ai/prompts/predict-reply.md`：预判你的回复（要停下等你之前先想你会怎么回），`judge.mjs`、`decide` 节点和目标文件第六节用
- `.ai/prompts/review-arbitrate.md`：审查意见仲裁提示词
- `.ai/prompts/review-output.md`：审查回执格式，`review-run.mjs` 附在提示词末尾
- `.ai/prompts/session-foundation-fix.md`：地基修订会话模板，`session-prompt.mjs` 填写
- `.ai/prompts/session-module-fix.md`：板块返修会话模板，`session-prompt.mjs` 填写
- `.ai/prompts/session-reviewer.md`：审查会话模板，`session-prompt.mjs` 填写
- `.ai/prompts/strict-review.md`：改护栏、锁定测试等的更严审查清单
- `.ai/systemd/submit-modules@.service`：让提交服务常驻的 systemd 单元，一个项目一个实例 `submit-modules@<项目名>`（仅云端版）

### .claude/

- `.claude/skills/cloud-progress/`：开发进度侧边栏（Claude Code 插件，两版都用）：信任项目文件夹后自动加载，每隔几分钟跑 `progress.mjs`，进入 E、F 阶段时自动打开，画地基分段或批次的流动进度条；云端版读 D3 写下的 `local/progress-target.json` 经 SSH 接上

### .github/

- `.github/protected-paths.txt`：受保护路径清单，守卫按它拒绝越界改动
- `.github/release-approvals.json`：地基修订的批准记录，模板里是空的
- `.github/scripts/change-classes.mjs`：允许合并的变更类别表；守卫、预览证据、发布链共用
- `.github/scripts/failure-comment.mjs`：在 PR 上写红灯原因评论；`failure-comment.yml` 调用
- `.github/scripts/guard.mjs`：核对 PR 改动范围、开关和迁移；`guard.yml` 调用
- `.github/scripts/local-permissions.sql`：迁移演练后核对跨 schema 权限；迁移工作流调用
- `.github/scripts/local-roles.sql`：在演练用的本地数据库建角色和 schema；迁移工作流调用
- `.github/scripts/merge-gate.mjs`：按档位判定 PR 能否合并，只读；`merge-pr.sh` 调用
- `.github/scripts/migrate-schema.mjs`：执行迁移、体检和隔离核对；迁移和体检工作流调用
- `.github/scripts/migration-sql.mjs`：迁移 SQL 的静态核对；类别表和迁移脚本导入
- `.github/scripts/normalize-cli-types.mjs`：整理命令行生成的数据库类型以便比对；迁移工作流调用
- `.github/scripts/package.json`：可信迁移脚本自己的依赖声明
- `.github/scripts/path-pattern.mjs`：可写路径匹配规则，也可查某个路径归哪个板块；守卫和 C3 使用
- `.github/scripts/pnpm-lock.yaml`：上述依赖的锁文件
- `.github/scripts/preview-evidence.mjs`：核验测试预览部署和数据库状态；e2e 和守卫工作流调用
- `.github/scripts/preview-slots-admin.sql`：预览 schema 槽位的一次性建库脚本，只由你用管理员角色执行
- `.github/scripts/preview-slots-db.mjs`：预览槽位的数据库读写；`preview-slots-entry.mjs` 调用
- `.github/scripts/preview-slots-entry.mjs`：预览槽位工作流入口；`preview-slots-apply.yml`、`preview-slots-reap.yml` 调用
- `.github/scripts/preview-slots.mjs`：预览槽位生命周期的纯函数
- `.github/scripts/release-preview.mjs`：合并前预演发布会认成哪一类、还缺什么；`guard.yml` 和你运行
- `.github/scripts/review-record.mjs`：审查回执的校验和签发；`independent-review.yml`、`review-run.mjs` 使用
- `.github/scripts/schema-types.mjs`：从数据库结构生成类型；`migrate-schema.mjs` 导入
- `.github/scripts/test/`：模板自测，给维护模板的人用，不运行
- `.github/scripts/tier.mjs`：从 `main` 读档位和授权上限；合并、发布和守卫脚本导入
- `.github/scripts/trusted-release.mjs`：发布链的证据核对；迁移工作流调用
- `.github/workflows/ci.yml`：PR 上跑 `verify` 和密钥扫描
- `.github/workflows/db-advisors.yml`：测试库体检；迁移后调用，也可手动，并按定时运行
- `.github/workflows/e2e-status.yml`：把 e2e 结果发成可信状态
- `.github/workflows/e2e.yml`：测试预览部署成功后跑 e2e
- `.github/workflows/failure-comment.yml`：检查失败后在 PR 上写原因
- `.github/workflows/guard.yml`：可信守卫和发布预演
- `.github/workflows/independent-review.yml`：核对审查回执并签发审查状态
- `.github/workflows/integration-merged.yml`：交付分支有新合并时发信号，触发测试库迁移
- `.github/workflows/migrate-integration.yml`：演练并把增量迁移应用到测试库
- `.github/workflows/migrate.yml`：手动迁移（首次测试地基或生产）
- `.github/workflows/preview-slots-apply.yml`：建预览 schema 槽位（开关打开才运行）
- `.github/workflows/preview-slots-reap.yml`：定时回收预览槽位（开关打开才运行）
- `.github/workflows/preview-slots-request.yml`：登记预览槽位请求（开关打开才运行）
- `.github/workflows/prod-readonly.yml`：手动对生产站点做只读冒烟

### docs/

- `docs/changes.md`：C3 定稿后的需求变更单
- `docs/design-references/README.md`：按页面类型选设计参考
- `docs/design-references/ant-design/DESIGN.md`：后台页设计参考
- `docs/design-references/ant-design/LICENSE`：上面参考的许可
- `docs/design-references/apple/DESIGN.md`：公开内容页设计参考
- `docs/design-references/apple/LICENSE`：上面参考的许可
- `docs/explain/executor.md`：云端版与本地版的讲解，你追问才看
- `docs/explain/tier.md`：开发档位的讲解，你追问才看
- `docs/field-notes.md`：项目里实测过的结果记录
- `docs/fix-entry.md`：返修入口说明：你说问题到复验通过
- `docs/intake-checklist.sample.json`：接入清单样例
- `docs/intake-checklist.sample.md`：样例生成的可读表
- `docs/intake-checklist.schema.json`：接入清单的 JSON Schema
- `docs/intake-checklist.schema.md`：接入清单格式说明
- `docs/ops/authorizations.md`：授权清单，只由你改
- `docs/reply-style.md`：AI 回复你的规范
- `docs/requirements.md`：你的需求原话
- `docs/review-risks.md`：评审预警的风险登记
- `docs/review-scope.md`：板块审查的必修范围（哪些问题挡合并）；`review-run.mjs` 从 `origin/main` 读
- `docs/template-inventory.md`：本盘点
- `docs/tier.md`：开发档位记录
- `docs/waivers.md`：豁免登记
- `docs/workflow-manual.md`：完整流程手册

### prompts/

- `prompts/P-B1-explore.md`：B1 先头脑风暴还是直接开始；头脑风暴时在对话里陪你聊开，收拢后写发散记录
- `prompts/P-B1-inventory.md`：重新生成本盘点
- `prompts/P-C1-ask.md`：C1 读需求后追问
- `prompts/P-C1-check.md`：C1 你答完问卷后核对
- `prompts/P-C1-tier.md`：C1 选开发档位，调档也用
- `prompts/P-C2-adopt.md`：C2 采纳评审意见
- `prompts/P-C2-contracts.md`：C2 核对外部服务的关键假设
- `prompts/P-C2-draft.md`：C2 起草方案
- `prompts/P-C2-executor.md`：C2 末尾定开发方式，定型后正文清空
- `prompts/P-C2-review.md`：C2 换窗口审查方案
- `prompts/P-C2-revise.md`：C2 修订方案
- `prompts/P-C3-adopt.md`：C3 采纳评审意见
- `prompts/P-C3-final.md`：C3 定稿计划和板块清单
- `prompts/P-C3-review.md`：C3 换窗口审查计划
- `prompts/P-C4-accept.md`：C4 生成验收脚本
- `prompts/P-C4-intake.md`：C4 写接入清单
- `prompts/P-C4-samples.md`：C4 补合成样例和契约冒烟
- `prompts/P-C5-schedule.md`：C5 配置排程
- `prompts/P-D1-config.md`：D1 逐项配凭据并冒烟
- `prompts/P-D2-privacy.md`：D2 推送前人工复看隐私
- `prompts/P-D3-write.md`：D3 动作 4 写工作流图、脚本和提示词
- `prompts/P-E1b-gap.md`：E1b 只读审计地基契约缺口
- `prompts/P-E1c-negative.md`：E1c 只读设计刻意错误的行为
- `prompts/P-F2-fix.md`：F2 每条问题开一个返修分支
- `prompts/P-F2-report.md`：F1 收尾写总报告，F2 你读
- `prompts/P-G1-skin.md`：G1 试装皮肤
- `prompts/P-G3-retro.md`：G3 复盘和回写草案
- `prompts/P-hero-image.md`：生成首页主图
- `prompts/README.md`：提示词索引

### 根目录

- `.gitattributes`：换行统一为 LF
- `.gitignore`：忽略密钥文件、依赖、构建产物和 `local/`
- `README.md`：模板说明；C3 计划定稿后 AI 把它换成本项目的介绍

## 3. 约定

### 板块清单 `docs/modules.json`

- 格式是 `{"modules":[…]}`，每项有 `id`、`dependsOn`、`writablePaths`，业务板块另有 `estimate`。出处：`.ai/bin/batch-state.mjs`。
- `id` 用小写英文、数字和短横线，字母开头，不重复。出处：`.ai/bin/batch-state.mjs`。
- 必须有 `id` 为 `foundation`、`dependsOn` 为空的一项；依赖的板块要存在，不能循环。出处：`.ai/bin/batch-state.mjs`。
- `writablePaths` 非空，用相对路径，不含 `..` 和反斜杠。出处：`.ai/bin/batch-state.mjs`。
- 业务板块的可写路径要含它的 `docs/decisions/<板块ID>.md`。出处：`prompts/P-C3-final.md`。
- `estimate` 是整数 `lockedTests`、`files`，业务板块上限 30 和 60；`foundation` 也要写，`files` 只算手写文件（不含机器生成的测试数据），上限 100，`lockedTests` 是它要写的锁定用例总数，不设上限；超限要写 `oversizeReason`。出处：`.ai/bin/check-modules.mjs`。
- 通配只有 `*`（不跨 `/`）和 `**`，其余字符按字面比较；以点开头的名字要用以点开头的模式段匹配。出处：`.github/scripts/path-pattern.mjs`。
- `src/app/page.tsx`、`src/app/maintain/page.tsx`、`src/features/*/jobs.ts` 是共享入口，只能写完整文件名归一个业务板块。出处：`.github/scripts/path-pattern.mjs`、`.github/scripts/guard.mjs`。

### 数据库迁移

- 目录是 `db/migrations/`。出处：`.github/scripts/change-classes.mjs`。
- 文件名是 `<14 位 UTC 时间戳>_<板块ID>_<说明>.sql`，说明只用小写字母、数字、下划线。出处：`.github/scripts/change-classes.mjs`。
- 板块只能新增自己名下、时间戳不重复的迁移，且可写路径要包含它。出处：`.github/scripts/guard.mjs`。
- `<时间戳>_foundation_schema.sql` 只属于地基交接前的 `stage-0`。出处：`.github/scripts/change-classes.mjs`。
- 删表、删列等写成 `_destructive_` 单独迁移、单独 PR，文件里带声明。出处：`.github/scripts/change-classes.mjs`、`.github/scripts/migration-sql.mjs`。
- 种子文件是 `db/seed.sql`，类型文件是 `src/lib/database.types.ts`。出处：`.github/scripts/migrate-schema.mjs`。

### 默认数据库栈

- Postgres：通用连接串加 `pg` 驱动；手册的建库步骤按 Neon 写。出处：`docs/workflow-manual.md`、`.github/scripts/package.json`。
- 工作流用 `psql` 和 Supabase 命令行；后者只从连接串生成类型，不登录云服务。出处：`.github/workflows/migrate.yml`、`.github/workflows/migrate-integration.yml`。
- schema 是 `business_test`、`business_prod`。出处：`.github/scripts/local-roles.sql`。
- 密钥变量：`TEST_MIGRATOR_DATABASE_URL`、`SCHEMA_DATABASE_URL`、`PREVIEW_MIGRATOR_DATABASE_URL`。出处：`.github/workflows/`。
- 仓库变量：`EXPECTED_DATABASE_HOST`、`EXPECTED_DATABASE_NAME`、`DATABASE_CA_CERT_BASE64`、`EXPECTED_PRODUCTION_DATABASE_HOST`、`EXPECTED_PRODUCTION_DATABASE_NAME`。出处：`.github/workflows/`。
- 应用连接串用 `DATABASE_URL`，后台任务用 `WORKER_DATABASE_URL`。出处：`docs/workflow-manual.md` B.7。
- 迁移连接必须直连（不用连接池主机名）、端口 5432、校验证书。出处：`.github/scripts/migrate-schema.mjs`。
- 换成别家 Postgres：核对 `.github/scripts/migration-sql.mjs`（服务商公开角色名）、`.github/scripts/migrate-schema.mjs`（连接核对）、`.github/scripts/preview-slots-admin.sql`、`docs/intake-checklist.sample.json`、`docs/workflow-manual.md`。
- 换成非 Postgres：还要改 `.github/scripts/` 下的迁移、类型、槽位脚本和 SQL，以及迁移、体检、槽位工作流。

### 密钥放哪里

- 本机 `.env.local`、服务器环境文件 `~/secrets/<项目名>.env.local`、Vercel Preview、GitHub Secrets。出处：`docs/workflow-manual.md` B.7。
- 测试迁移连接串只放 GitHub Environment `db-admin`，生产的只放 `prod-db-admin`。出处：`.github/workflows/migrate.yml`。

### 执行与台账

- 提交服务从 `origin/main` 读板块清单，台账在服务器 `~/cezar-state/<项目名>/`。出处：`.ai/bin/submit-modules.mjs`、`docs/workflow-manual.md`。

### 交付开关、受保护路径、分支

- 开关是 `e2e/acceptance/delivered/<板块ID>.json`，内容只有布尔 `delivered`，地基预建。出处：`.github/scripts/guard.mjs`。
- 板块只能把自己的开关从 `false` 改成 `true`。出处：`.github/scripts/guard.mjs`。
- 受保护路径主要有：`.github/`、`.ai/`、AI 规则文件、根配置与依赖文件、`db/`、`e2e/support/`、`e2e/fixtures/`、锁定 spec、`scripts/`、`src/lib/`、`src/components/ui/`、全局布局与样式、`docs/modules.json`、`docs/tier.md`、`docs/waivers.md`、`docs/ops/authorizations.md`。全表见 `.github/protected-paths.txt`。
- 档位写在 `docs/tier.md` 的 `tier:` 一行（`minimal`、`standard`、`high`），只认 `main` 上的。出处：`.github/scripts/tier.mjs`。
- 交付分支：极简档是 `main`，其余是 `integration`。出处：`.ai/bin/delivery-base.mjs`。
- 分支类别：`stage-0`、`module/<板块ID>`、`fix/<板块ID>-<序号>`、`skin/<名称>`、`report/<YYYY-MM-DD>`。出处：`.github/scripts/change-classes.mjs`。
- 维护类别：`fix/foundation-<序号>`、`sync/main-<序号>`、`approval/pr-<编号>`、`d1/<名称>`、`integration` 到 `main` 的发布。出处：`.github/scripts/change-classes.mjs`。

## 4. 校验器

只列命令。盘点时不运行；`.github/scripts/test/` 下的模板自测不要运行。

- `node .ai/bin/check-modules.mjs docs/modules.json`：板块清单格式和规模；C3。
- `node .github/scripts/path-pattern.mjs owners docs/modules.json <路径>...`：路径归哪个板块；C3。
- `node .ai/bin/gen-labels.mjs --lint`：计划里的界面名称表格式；C3。
- `node .ai/bin/gen-labels.mjs --check`：名称表和生成文件一致；`pnpm acceptance`。
- `node .ai/bin/required-tests.mjs check`：验收登记和 spec、计划、接线表对得上；`pnpm acceptance`。
- `node .ai/bin/spec-lint.mjs`：锁定 spec 的写法；`pnpm acceptance`。
- `python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json`：接入清单；C4、C5。
- `python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json --d1-gate`：D1 门禁；D1。
- `python3 -I .ai/bin/intake_md.py docs/intake-checklist.json --check`：清单的 `.md` 没过期；C4、D1。
- `node .ai/bin/config-schedule.mjs --at c5`：配置断点；C5，之后换 `--at e-end`、`--at f1-round1`。
- `node .ai/bin/file-perm.mjs check <路径> --mode 600`：环境文件只有你能读；D1。
- `python3 -I .ai/bin/privacy_scan.py`：新增内容里的隐私；D1、D2 推送前。
- `node .ai/bin/ref-verify.mjs run --tree <树> --plan <ref-plan.json>`：参考实现能过、错误实现会败；E1c。
- `node .ai/bin/contract-matrix.mjs`：契约缺口；E2 动作 8c。
- `node .ai/bin/integration-head.mjs`：交付分支当前头是否可信为绿；E3、F1 开跑前。
- `node .ai/bin/waivers-check.mjs --gate f1`：没有未关闭的开跑前豁免；F1 开跑前。
- `node .ai/bin/debt.mjs check --gate F2 --full`：审查遗留是否阻断；F2（G2 换 `--gate G2`）。
- `node .github/scripts/release-preview.mjs --pr <编号>`：PR 会认成哪一类、缺什么证据；合维护类 PR 前。
- `node .github/scripts/merge-gate.mjs --self-check`：合并入口依赖的文件齐全；改过守卫脚本后。

## 5. 计划写作约束

- 板块清单沿用 `id`、`dependsOn`、`writablePaths`、`estimate` 四个字段；要加字段就写明谁读它。
- 地基单独成块，`id` 是 `foundation`，不依赖任何板块。
- 每个业务板块不超过 30 个锁定用例、60 个文件，超了就拆。
- 每个业务板块的可写路径含自己的决策文件，并在计划里写"规模"一行。
- 可写路径只用 `*`、`**` 两种通配；共享入口写完整文件名，且只归一个板块。
- 迁移放 `db/migrations/`，按既定文件名写，只追加；删数据的迁移单独开 PR。
- 表归哪个板块要在计划里写明，该板块的可写路径要含自己的迁移文件名模式。
- 数据库默认用 Postgres 和既有变量名；换别家要在计划里单列要改的模板文件。
- 类型文件由迁移工作流核对，不手写。
- 每个板块有一个交付开关，地基按板块清单预建，初始为 `false`。
- 地基要提供 `package.json` 的 `verify`、`acceptance`、`e2e`、`secrets` 脚本和 `pnpm-lock.yaml`。
- 地基要提供 `.env.example`、`scripts/check-stage0.mjs`、`scripts/d1-probe.mjs`、`e2e/support/check-delivered.ts`。
- `tsconfig`、ESLint、Vitest、secretlint 都要排除 `local/`。
- 有界面名称时，计划单列"界面名称表"一节，格式按 `prompts/P-C3-final.md`。
- 板块不改受保护路径；公共改动走地基修订或 `main` 维护。
- 分支名按第 3 项的类别起。
- D3 只核对和实例化已有的脚本、提示词和工作流，不从零重写。
- 执行器是 Cezar，沿用 `.ai/cezar/workflows/` 的五张图和提交服务。
- 密钥落点按本机、服务器环境文件、Vercel Preview、GitHub Secrets 写。

## 手册核对

手册与实际文件不一致的地方：无（模板发布前已核对）

## 附：本项目 B1 盘点时的记录

> 本项目 B1（2026-12）时模板还没带这份盘点，当时按 `P-B1-inventory` 现场写了一份（全文见提交 904690f 的 `docs/template-inventory.md`；`docs/direction-review.md`、`docs/plan-review.md` 里说的"template-inventory 第 5 节"指那一版的"计划写作约束"）。上面的正文换成了模板新版自带的盘点（2027-01-01 同步到上游 5fba942）；下面只留当时记下的、手册与实际文件不一致的地方，是当时模板的情况，新版模板发布前已另行核对。

### 手册与实际文件不一致的地方（共 4 处）

1. **`docs/modules.json` 是否受保护。** 手册 3.10 总清单写"受保护：否"（理由是提交脚本只读 `origin/main`）。实际 `.github/protected-paths.txt` 含 `^docs/modules\.json$`，即它是受保护路径。以实际文件为准。
2. **`check-modules.mjs` 检查哪些字段。** 手册 C3 完成标准（行 405）写"检查 `id`、`dependsOn`、`writablePaths` 三个字段"；同一手册的行 408、B1+ 提示词也说它读 `estimate`。实际 `check-modules.mjs` 在 `verifyModules` 之外还检查每个业务板块的 `estimate` 与 `oversizeReason`，缺 `estimate` 会退出 1（已试跑）。以实际文件为准：四个字段（`estimate` 只在 `check-modules.mjs` 里读，守卫不读）。
3. **默认数据库栈。** 手册（第 1 节默认工具、B.2、B.3、B.7、D1）写默认是 Vercel + Neon，并给出 Neon 建库 SQL、Neon Auth。实际 `.github/workflows/` 与 `.github/scripts/` 里没有任何 Neon 命令或 API：用的是通用 PostgreSQL 连接串（`SCHEMA_DATABASE_URL`、`TEST_MIGRATOR_DATABASE_URL` 等）、`psql`、`postgres:16.15` 容器，类型生成用 Supabase CLI（`supabase/setup-cli@v1`、`supabase gen types`）；Neon 只出现在注释里。
4. **手册 3.10 脚本总清单不全。** 手册总清单没有列出实际存在的这些 `.ai/bin/` 脚本：`delivery.sh`、`merge-evidence.mjs`、`batch-evidence.mjs`、`batch-finish.mjs`、`batch-io.mjs`、`batch-state.mjs`、`batch-watch.mjs`、`submit-modules.mjs`（只写了 `submit-modules.sh`）、`ledger.mjs`/`ledger.sh`（别处提到，但总清单没有）；`batch-cycle.mjs`、`trusted-export.mjs`、`overlap.mjs`、`smoke.sh` 在手册别处出现，也不在总清单里。总清单里的 `.github/scripts/` 也只列了 `review-record.mjs`、`failure-comment.mjs`。以仓库实际文件（2.2.1、2.3 节）为准。
