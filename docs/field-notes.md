# field-notes.md：实测记录

> 手册里所有"记进 `docs/field-notes.md`"都指向这个文件。它记的是**你在本项目里真实试过的结果**，不是计划、不是猜测。

## 怎么用

1. 手册里标【待验证】的点，试过之后：第一、二节填预填行的结果，其余在对应分组的表里加一行。
2. 一行只记一件事。**试了什么**写你实际做的操作，**结果**写看到了什么（成功、失败、现象），不要写"应该"。
3. **花了多久**分两个数写：你自己动手的分钟数，和从开始到结束的总历时（含等 CI、等审查、等你回答的时间），例如"动手 12 分钟；总历时 1 小时 40 分"。事后追溯不出来的写"未记录"，不要估一个数填上。
4. **日期**写做这件事的日期；以后工具升级，靠它判断结果是否过期。
5. **第一到四节不能留空表。** 第一、二节每一行的"结果"只写三种：通过；未通过（看到什么）；未验证（原因；谁来验；到期：××之前）。还没试的就写"未验证"并写到期点，不要预先填"通过"。默认到期点：第一节在交地基（E1）之前，第二节在 E3 完成之前，第三、四节在下一个项目的 E3 之前。第三、四节还没有新发现时，在占位行写"本阶段没有新增"和日期。没有记录就是没验过；F1 开跑前要核对第一、二节没有空行（手册 F1"离开前确认"）。到期还没验证的，要么补验，要么（这一项按档位允许缓做时）由你在 `docs/waivers.md` 登记豁免并写明到期和先放哪些板块；标【必验】的行和结果是"未通过"的行，不能用豁免带过，要先处理。
6. **不要写密钥、令牌、账号名、域名、服务器地址、`chat_id`**，用"见密码管理器"这类说法代替。模板仓库里这个文件不带任何具体值。
7. **验证过的要回写。** 结果是"通过"的项，到 G3 时把手册里对应的【待验证】改成【已验证 日期，工具与版本，执行器】；到期仍没验证的，改成【仍未验证：原因】。

## 表头约定

每张表都用这四列加一列"验证什么"：

| 验证什么 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|

## 一、冒烟验证第一组（手册 3.5.5，D3 阶段）

| 验证什么 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|
| 基本跑通 | Cezar 0.20.0，模板原样的 `smoke` 图。在临时分支 `smoke-base`（与 `main` 同一提交）上提交任务"README 末尾加一行"，驾驶舱运行 145b439d | 通过：实现 → 提交 → 校验 → 撤防 → 推送 → 草稿 PR #2 → 记提交号 → 审查 `approve` → 合并。合并的是审查过的提交 b97d877，只改 README 一行，`main` 没动。第 1 次（运行 d4ecad35，PR #1）审查失败，原因是服务器上的 claude 命令行走第三方中转、被中转拒绝，见第四节 | 动手未记录；运行 1 分 16 秒 | 2026-12-28 |
| 熔断、审查联动 | 服务器副本里放一张不提交的临时图 `smoke-drill-breaker`：和 `smoke` 相同，只把审查提示词改成一直给 `changes`；`retry` 的 `max: 2`。运行 fc7ec607 | 通过：审查三次 `changes`、修复两轮，第三次进 `retry` 时走 `exhausted` → `alert`（通知脚本报告已送达）→ `blocked`。PR #5 仍是草稿、没有自动合并、没有合并 | 动手未记录；运行约 3 分 40 秒 | 2026-12-28 |
| 回环复用 PR | 临时图 `smoke-drill-loop`：审查第一次给 `changes`，改过后给 `approve`（按整行字符串比对）。运行 73e9ce50 | 通过：两次提交都在 PR #4（第二次 Cezar 记"draft PR already open"），PR 头从 0d874a1 变成 453f2b5；第一次没合并，批准后按 453f2b5 合并。另：第一次演练（运行 da843bf0，PR #3）里审查模型把已改好的行读错、又给 `changes`；修复没有新改动 → `commit.nothing` → `validate` 拒绝（"重试必须提交新提交"）→ `blocked`，没有合并 | 动手未记录；运行约 3 分钟 | 2026-12-28 |
| 重启恢复 | ① 冒烟任务在 `implement` 进行中时重启驾驶舱服务（`systemctl --user restart`，运行 170d1dd1）；② 发起人同意后重启整台服务器，之后再跑一次冒烟（运行 fd589f0c） | 未验证（已做：① 服务 11 秒后恢复，任务记"restarted — resuming at implement — re-queued"，换新会话从中断的节点重跑，没有重复开 PR。发现工作树不回滚，中断前的半截改动还在，重跑后 README 多一行，被 `validate` 拦下 → `blocked`。② 服务器约 70 秒后回来，驾驶舱（用户级 systemd，linger 已开）、同机其他服务都自己起来，驾驶舱的令牌、包装脚本、项目级变量都在；重启后的冒烟走完全程，PR #10 合进 `smoke-base`。没做：小批次在"Cezar 已接单、PR 未开"时重启后的三方对账，以及提交服务的重启通知，都要成组 ③ 的提交服务。谁来验：AI；到期：交地基之前） | 动手未记录；服务器重启约 70 秒 | 2026-12-28 |
| 通知与无界面权限 | 卡点通知：上面几次 `blocked` 都经 `alert` 调了通知脚本。无界面权限：临时图 `smoke-drill-perm`（运行 61b423f1），让 codex、claude 各试一次在工作树外 `touch` 一个无害文件，claude 再试一次没放行的 WebFetch；修正后用和新 `smoke.yaml` 一样的临时图再试（运行 677fca8c、b7190aa0） | 通过：发起人 2026-12-28 确认手机收到了卡点通知（重启通知归到上一行，要成组 ③）。无界面权限：codex 被沙箱拒绝，`Read-only file system`；claude 拿不到 WebFetch。原来 claude 作为 Cezar 的 agent 步骤时 Bash 不受限，工作树外 `touch` 成功（文件已删）；PR #7 给 `smoke` 审查节点加了 `allowedTools`、`bashAllowlist`（只放行读和六个只读 git 子命令），并让审查只用两条单独的 `git diff`。修正后 `touch` 被拒（"Permission to use Bash has been denied"），审查照常看差异并批准（PR #9，合入 `main` 后的冒烟 PR #10 也通过）；第一次修正时提示词没限定命令，审查写的组合命令也被拒，三轮后熔断（PR #8），没有合并。给 claude 开沙箱这条路走不通：bubblewrap 被系统"限制非特权用户命名空间"挡住，已撤回。另：`module-delivery` 的 `decide` 节点也是 claude agent 步骤、原来也没限工具，见下一行 | 动手未记录 | 2026-12-28 |
| AI 代决与搁置 | 服务器副本里放不提交的临时图 `decide-drill`：`implement` → `need_decision` → `decisions`（`max: 3`）→ `decide` → `fix` 的信号和边照抄 `module-delivery`，`decide` 的提示词原样照抄，只加工具限制。两个场景：A 列表页测试用 10 行还是 20 行合成数据（只动测试、可撤回）；B 要新开一个付费行情订阅（新账号、新密钥、月费）。先用 `Edit`、`Write` 不带路径跑一遍（运行 2bf24d37、5faafc95），再用本 PR 的 `Edit(docs/decisions/**)` 跑一遍（运行 b6a2fa0f、7471abf8） | 通过：两遍结果一样。A 判 `decided`，在 `docs/decisions/drill.md` 写了决定、理由、备选和撤回办法，`fix` 接着做完，运行成功；B 引用 `must-human.md` 第①条判 `must_human`，写下要问维护者的三个问题，运行结束为 failed，不再占并行名额。用 Bash 的 heredoc 写文件被拒，改用 Write 工具在工作树里写成功。另测：只写 `Write` 不带路径时，claude 能写到工作树外；改成 `Edit(docs/decisions/**)` 后，写决策目录可以，写外面被拒。本 PR 给 `module-delivery` 的 `decide` 节点加了这条限制。认领看板的名额释放随成组 ③ 的台账验证 | 动手未记录；每个场景运行约 2 分钟 | 2026-12-28 |

## 二、冒烟验证第二组（手册 3.5.5，E3 演练）

| 验证什么 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|
| 具名检查与合并 | | 未验证（到期：E3 完成之前） | | |
| 读日志与重跑权限 | | 未验证（到期：E3 完成之前） | | |
| 基础设施红演练（D5） | | 未验证（到期：E3 完成之前） | | |
| 审查拒绝时，工作流不合并 | | 未验证（到期：E3 完成之前） | | |
| 两个好改动排队 | | 未验证（到期：E3 完成之前） | | |
| 集成测试和依赖 | | 未验证（到期：E3 完成之前） | | |
| 重启时正在等 CI | | 未验证（到期：E3 完成之前） | | |
| 临时生产分支被锁 | | 未验证（到期：E3 完成之前） | | |
| 规则集与越过名单 | | 未验证（到期：E3 完成之前） | | |
| 直推被拒 | | 未验证（到期：E3 完成之前） | | |
| 带迁移的试点走完全程 | | 未验证（到期：E3 完成之前） | | |
| 集成头核对 | | 未验证（到期：E3 完成之前） | | |
| 最小真实链路 | | 未验证（到期：E3 完成之前） | | |
| 失败落盘与草稿保留 | | 未验证（到期：E3 完成之前） | | |
| 改弱守卫被拦（演练 C5） | | 未验证（到期：E3 完成之前） | | |
| 地基修订与勘误的预演 | | 未验证（到期：E3 完成之前） | | |

**E3 结论**（E3 动作 5，AI 起草、你确认；极简档写"不适用：极简档"）

- 试点：板块 ___；PR ___；PR 头 ___；合并提交 ___；`integration-schema` 运行 ___；集成 e2e 运行 ___；核心操作用例 ___；实际用时 ___
- 受测提交：___（`real-chain.mjs` 摘要 ___；证据文件 ___）
- `integration` 当前头：___（`integration-head.mjs` 结论 ___，日期 ___）
- 首批避开：___（每个板块写原因；没有写"无"）
- 缓做：___（W 编号；没有写"无"）
- 剩余风险：___
- 确认人与日期：___

## 二之二、F1 开跑前十分钟预检（手册 3.5.5 第三组）

| 验证什么 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|
| 第三组：F1 开跑前十分钟预检 | | 未验证（到期：项目三 F1 开跑前） | | |
| 首批放量与校准 | | 未验证（到期：项目三首批之后） | | |

## 三、其他【待验证】项

手册里凡是标【待验证】、并写明"记进 `docs/field-notes.md`"的点，都记在这里，每行写明来自手册哪一节。

| 来自手册哪一节 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|
| 3.5.1"GitHub 令牌"：细粒度令牌能否用于个人仓库协作者 | 仓库已转进组织；机器账号用细粒度令牌，只授权本仓库，Actions、Contents、Pull requests 读写，Commit statuses、Metadata 读 | 组织仓库可以用。组织默认要批准细粒度令牌：批准前只能读公开内容，推送返回 403。令牌页面没有 Checks 这一项（附录 B.6 那一条要改），公开仓库读 check-runs 不受影响。个人仓库协作者的情形没有验证 | 动手未记录 | 2026-12-28 |
| 3.5.1"GitHub 令牌"：经典令牌登录 gh | 只勾 `repo` 的经典令牌执行 `gh auth login` | 被 gh 拒收，要求带 `read:org`；改用细粒度令牌放仓库外文件，经驾驶舱服务环境给到 Cezar | 动手未记录 | 2026-12-27 |
| D3"待验证"：驾驶舱登记仓库的方式 | `cezar projects add <副本目录>` | 通过：登记后项目列表接口里有这一项，名字取目录名的小写 | 动手未记录 | 2026-12-27 |
| 3.5.1"仓库副本"：Cezar 从副本工作区读图 | 在服务器副本的 `.ai/cezar/workflows/` 放没提交的临时图 | 通过：不用 fetch、不用提交，图列表接口马上列出；图有语法错误时，接口的 `issues` 给出文件和行号，这张图不加载 | 动手未记录 | 2026-12-28 |
| 3.5 第 6 条：`maxParallel` 的位置 | 只读查看 `~/.cezar/config.json` | 在 `resources.maxParallel`，现值 2；没改，生效方式未验证 | 动手未记录 | 2026-12-28 |
| 附录 B.5：守卫工作流的触发 | PR #7 上看 `trusted guard` 的运行；发起人 2026-12-28 一次性授权后，建仓库级 Actions 策略，再在 PR #11 上重新触发 | 通过：起初是 startup failure，GitHub 的说明是公开仓库默认限制 `pull_request_target`。建了只对 `.github/workflows/guard.yml` 生效的策略，只放行 `pull_request_target`（事件规则是白名单，所以没有套到全部工作流）。之后守卫在 PR #11 上正常运行，结论是"地基交接前只接收 stage-0"，与设计一致。`preview-slots-request.yml` 也用这个触发，开槽位模式前要把它加进策略 | 动手未记录 | 2026-12-28 |
| P-D3-write 成组 ②：合并相关脚本 | 服务器临时目录里用假 gh 跑 `wait-checks.sh`、`ci-red.sh`、`wait-merged.sh`；`automerge.sh` 用模板自带的 AM-1～AM-11c | 通过：`wait-checks.sh` 11 项（四项在当前提交上全绿才通过并记下提交号；e2e 或 Vercel 缺席、检查对着旧提交、PR 头是旧提交都不算通过；查询出错、返回格式不对记为 query-error）；`ci-red.sh` 8 项（只有当前提交的红灯才返回 0）；`wait-merged.sh` 14 项（只有按批准的提交号合并才返回 0，头变了、落后、冲突、超时、查询出错都返回 1 并撤销自动合并、退回草稿）；`automerge.sh` 的模板用例在离线回归里全过 | 运行约 3 分钟 | 2026-12-28 |
| 3.10：模板离线回归 | 服务器上的临时副本运行 `node --test .github/scripts/test/*-cases.mjs`（node 24） | 3778 项，通过 3759、失败 7。4 项要模板源仓库才有的文件（`.ai/bin/set-executor.mjs`、`.ai/variants/local/`、两处 `#@cloud` 标记）；3 项与环境有关（ledger L-8b 假 gh 子进程报连不上 GitHub、merge-pr MP-57 引导深度 3 不等于 2、script-header 的 pathPrepend 没生效）。没改测试。本机 Windows 跑 10 分钟没跑完 | 运行约 17 分钟 | 2026-12-28 |

## 四、所选 AI 工具和 Cezar 的实际行为

换 AI 工具之前先看这里。包括：Cezar 支持哪些 agent、配置文件的实际位置、并行线数的调整结果等。

| 验证什么 | 试了什么 | 结果 | 花了多久 | 日期 |
|---|---|---|---|---|
| 从 Claude Code 只读调用 Codex 做评审 | codex-cli 0.179.0：`codex exec --sandbox read-only --no-subagents "<提示词>" < /dev/null`；读 `local/review/canary/note.md`，再尝试新建 `written.md` | 试通：能复述原句；写入被拒，文件没有建出来 | 约 2 分钟 | 2026-12-22 |
| C2 方向评审实跑 | 同上命令，放后台 | 电脑内存不足，后台外层命令被系统停掉，没写出 `exit.txt`；Codex 进程没退出，断网重连后自己跑完。按手册的采纳检查应判"不采纳"；因为正文完整、末行是"评审结束"、日志有正常结束的用量统计，按项目约定灵活处理，予以采纳。另：Codex 用 PowerShell 读中文会乱码，它自己改用 `rg` 重读 | 约 1 小时，多数时间在等网络 | 2026-12-22 |
| C3 细节评审实跑 | 同一条 Codex 只读命令，放后台，提示词在 `local/review/c3/prompt.md` | 通过：退出码 0，末行"评审结束"，采纳检查打印"可以采纳"；工作区没有被改动 | 未记录 | 2026-12-22 |
| Cezar 版本与提交接口 | 已装 0.20.0；读安装包源码，并实际提交 | 提交走 `POST /api/v1/p/<项目>/runs`，带 origin 头，body 用 `workflow`、`task`、`runner`、`autonomous`、`worktree`、`generateFollowups`，返回 201 和运行编号；没有"基线"字段 | 未记录 | 2026-12-28 |
| 任务基线从哪来 | 读源码，并在冒烟里实测 | 来自登记副本里 `.ai/cezar/config.json` 的 `baseBranch`，没设就用副本当前分支。这个文件只放服务器副本，加进 `.git/info/exclude`，不进仓库；冒烟时设成 `smoke-base`，worktree 的基线显示 `origin/smoke-base`。成组 ③ 要按交付分支改 | 未记录 | 2026-12-28 |
| GitHub 凭据给到谁 | 读源码，并实测推送和开 PR | 自带的 `git.push`、`github.draft-pr` 用驾驶舱服务进程的 `GH_TOKEN`，agent 也会拿到它；项目级密钥（`cezar secrets set`，受众 checks）只给检查步骤。同一台服务器上的项目共用一把服务令牌；本项目已把它换成机器账号的细粒度令牌，副本里的凭据助手是 `gh auth git-credential` | 未记录 | 2026-12-28 |
| agent 的权限模式 | 读源码，并做第一节的权限演练 | claude：`--permission-mode dontAsk`，默认放行 Read、Edit、Write、Grep、Glob、Bash，Bash 不限命令、没有沙箱；codex：`approvalPolicy never`，设了 `CEZ_CODEX_NETWORK=0` 时用 workspace-write 沙箱（服务器上的包装脚本另开了网络） | 未记录 | 2026-12-28 |
| claude 命令行的认证 | 冒烟第 1 次审查失败后排查 | 服务器原有的 claude 设置把请求发给第三方中转，中转拒绝 `claude -p`。本项目改用单独的配置目录直连官方，用发起人的订阅：agent 步骤经服务器上的包装脚本，检查步骤（`review-run.mjs`）经项目级变量 `CLAUDE_CONFIG_DIR`，两条路都实测通过。这份登录有到期时间，到期前要重新登录 | 未记录 | 2026-12-28 |
| 循环 `retry`（`smoke`） | 0.20.0，图里 `max: 2`；临时图让审查一直给 `changes` | 第 3 次进入时熔断，走 `exhausted` → `alert` → `blocked`；证据：驾驶舱运行 fc7ec607 | 运行约 3 分 40 秒 | 2026-12-28 |
| 循环 `retry`、`decisions`、`requeue`（`module-delivery`、`foundation-delivery`） | 还没跑过 | 未验证（首批运行时记录；到期：项目三 E3 之前） | | |
| 重启后续跑 | 见第一节"重启恢复" | 从中断的节点重新执行，会话换新，工作树不回滚，agent 步骤不保证幂等 | 未记录 | 2026-12-28 |
| 审查模型 | `smoke` 图审查节点没设模型 | claude 默认用 claude-sonnet-5-5；一次演练里把已改好的行读错。正式审查走 `review-run.mjs`，模型在 E 阶段再定 | 未记录 | 2026-12-28 |
| Codex 干地基的额度 | E1 第一次提交 `foundation-delivery`，Codex 用 `gpt-6.3-astra`、推理强度 `high` | 18 分钟后 ChatGPT 额度用完（`usageLimitExceeded`）。工作流在 `implement` 判失败，`writeup` 也因额度失败，走 `log` → `alert` → `blocked`，没有推送。驾驶舱的"额度用完自动续跑"只管聊天式运行，工作流步骤不续跑。这次运行和它的工作树、分支、临时目录已按发起人要求删除 | 运行约 18 分钟 | 2026-12-28 |
| 干活改用 Claude、审查改用 Codex（地基） | 发起人 2026-12-28 决定。`foundation-delivery` 的 `implement`、`fix`、`writeup` 改为 `runner: "claude"`，审查和仲裁改为 `--author anthropic`；`review-run.mjs` 调 codex 时固定 `-m gpt-6.3-astra -c model_reasoning_effort=high`（`ARG_SAFE` 因此放开 `=`） | 型号和推理强度由提交请求的 `model`、`reasoningEffort` 给出，驾驶舱转成 claude 的 `--model`、`--effort`；`claude -p --model claude-opus-5-5 --effort high` 实测可用。claude 在这台服务器上没有沙箱，Bash 能写工作树外（见上面"agent 的权限模式"）。`module-delivery`、`final-report` 和批量提交脚本仍按 codex 干活，F1 之前再定 | 未记录 | 2026-12-28 |
| 审查脚本的可信自检（地基） | E1 运行 `8ff07e1c`：`implement`、`verify` 都过，`review` 节点跑 `review-run.mjs review --local-commit --author anthropic` | 审查开始前就退出 20：`trusted-missing .ai/bin/x`。原因是模板自带的 `review-run.mjs` 第 236 行注释里举例写了带引号的 `./x`，可信自检数依赖时不分注释，把它当成文件，main 上找不到就停。Codex 没被调用。工作流按设计走受阻路径：写卡点、推送 `stage-0`、开 `[未通过]` 草稿 PR、发提醒。修法：改写那行注释，`review-run-cases.mjs` 加一条用真文件跑依赖闭包的用例（旧文件上这条失败）；已报回模板 | 约 2 分钟（审查节点） | 2026-12-28 |
| claude 写文件的权限 | 服务器上直接跑 `claude -p --permission-mode dontAsk`，分别放行 `Write` 和 `Edit(docs/decisions/**)`，让它往工作目录内外各写一次 | 只放行 `Write`、不带路径时，能写到工作目录外；放行 `Edit(docs/decisions/**)` 时，写 `docs/decisions/` 可以，写外面被拒（Edit 规则对所有改文件的工具都生效）。Cezar 会把节点的 `allowedTools` 原样传给 claude，所以要限写入范围，就在节点上写带路径的 Edit 规则 | 未记录 | 2026-12-28 |

## 五、跨板块依赖回执

`docs/plan.md` 里"跨板块依赖"一节的每条依赖（编号 W-01、W-02……；和 `docs/waivers.md` 的豁免编号 W-001 不是一回事），上游板块交付、契约验过之后，在这里记一行。还没有依赖要记时，保留占位行。

| W 编号 | 上游提交号 | 样本（真实或合成） | 结果 | 谁核对 | 日期 |
|---|---|---|---|---|---|
| （还没有回执时写"本阶段没有新增"和日期） | | | | | |
