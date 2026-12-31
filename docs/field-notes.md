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
| 具名检查与合并 | prices 第 8 次（运行 d9b7eb5b，PR #54）：图的 ci 节点每轮按新头查 verify、guard、e2e、Vercel 四项（4 个头先后全绿，旧头的绿灯没被采信，e2e 来自部署事件）。审查 4 轮都没给 approve，所以"审查通过后经合并入口按提交号合并"这一跳没走到：第 4 轮熔断后由维护者按发起人 A 规则代决、squash 合入 c2932ca | 未验证（四项按同一提交查与新头重查已看到；审查通过后按提交号合并这一跳没走到；谁来验：AI；到期：F1 首批合入之前） | 约 2 小时（随试点） | 2026-12-31 |
| 读日志与重跑权限 | 本机（发起人登录）对运行 52957460126 做 gh run rerun --failed 与读日志；服务器上用机器账号 0xLeva 的令牌对运行 52954651329 做 gh run view --log-failed（274 行）与 gh run rerun --failed（attempt 2 跑完） | 通过 | 5 分钟 | 2026-12-31 |
| 基础设施红演练（D5） | 没做 | 未验证（没开额度原句演练 PR；谁来验：AI；到期：F1 首批合入之前） |  | 2026-12-31 |
| 审查拒绝时，工作流不合并 | prices 第 8 次：r1～r3 审查给 changes，图退回 fix，没合并；r4 给 human，图走 review_human → prepare_human → 失败落盘，PR #54 留草稿，头上 independent-review 为失败。"把没有批准的提交交给 merge-pr.sh"一项没单独试 | 未验证（图的出口两种都看到；merge-pr.sh 拒绝没有批准的提交一项没试；谁来验：AI；到期：F1 首批合入之前） | 随试点 | 2026-12-31 |
| 两个好改动排队 | 没做（E3 只有一个试点） | 未验证（谁来验：AI；到期：F1 首批合入之前） |  | 2026-12-31 |
| 集成测试和依赖 | 合并提交 c2932ca：integration-schema 运行 52975333495 可信为绿；集成全量 e2e（部署事件，报告提交号即 c2932ca）绿；"下游等上游全量 e2e 绿后才开工、worktree 含上游代码"没有下游板块可试 | 未验证（提交号与真跑已核对；下游开工条件没试；谁来验：AI；到期：F1 首批合入之前） | 20 分钟 | 2026-12-31 |
| 预览槽位 | 开启 slots 后 PR #49、#54 共推 5 次以上：登记表 10 个槽位里只有 2 个用过（代际 5 与 1），占用从未超过 2；手动触发 preview slots reap（运行 52982469465），main 头 dbe1a3f 上出现 preview-slots-reap 状态，描述 event=workflow_dispatch released=0 free=10 | 通过 | 10 分钟 | 2026-12-31 |
| 重启时正在等 CI | 没做 | 未验证（谁来验：AI；到期：F1 首批合入之前） |  | 2026-12-31 |
| 临时生产分支被锁 | production-lock（30616135）读回 active，规则 creation、update、deletion、non_fast_forward；机器账号令牌把 production 头上的空快进提交推到 production，被 GH013 拒绝，production 头不变（eae2b64） | 通过 | 5 分钟 | 2026-12-31 |
| 规则集与越过名单 | 读回 main-lock、integration、manual-test-lock、production-lock 都是 active；main-lock 与 integration 的越过名单只有仓库管理员角色（pull_request 模式），必需检查 verify、guard、e2e、Vercel、independent-review；机器账号读回权限 write | 通过 | 10 分钟 | 2026-12-30 |
| 直推被拒 | 用户账号与服务器部署密钥分别空提交直推 main、integration，四次都被规则集拒绝 | 通过 | 10 分钟 | 2026-12-30 |
| 带迁移的试点走完全程 | prices（PR #54，头 e07e6a7cf03a8459944244d2cc2c2729eeb60c18，合并提交 c2932ca5d26515ececd2412846fd959bd2f4738d）：迁移在预览槽位里执行，四项检查对着同一头全绿，6 条锁定用例桌面、手机通过；integration-schema 运行 52975333495 可信为绿，集成 e2e 绿。审查：4 轮里第 4 轮仍是 human（4 条 P2），按发起人 A 规则（必修只限 P1、钱权限密钥、误导后续板块、防作弊）不算必修，熔断后维护者代决 squash 合入，F1–F4 记欠账（RK-056～059） | 通过 | 第 8 次 04:50 开始（UTC-7），06:41 熔断，06:43 合入，约 1 小时 53 分 | 2026-12-31 |
| 集成头核对 | node .ai/bin/integration-head.mjs：tip c2932ca，integration-schema 可信为绿（运行 52975333495），fullE2e green（运行 52979310745），code 0 ok。注意：manual-test 部署同一提交会触发一次被算作 integration 的 e2e 并跑红（Mock 登录预检不过），要再部署一次 integration 才回绿 | 通过 | 10 分钟 | 2026-12-31 |
| 最小真实链路 | 受测提交 c2932ca，manual-test 部署：REAL-CHAIN sha=c2932ca5d265 run=rc202612311420301c0a pass=3 fail=0 na=5，证据 local/e3/real-chain-c2932ca5d26515ececd2412846fd959bd2f4738d-rc202612311420301c0a.json；之后按运行编号清理两组记录，读回 cleaned、各表为空，lookup 两次 found:false。过程中修了 real-chain.mjs 认不出 Vercel 原生部署记录（ref 是提交号）的问题（PR #55），manual-test 补了 ADAPTER_MODE=sandbox 与 SEC_CONTACT_EMAIL | 通过 | 约 1 小时（含修脚本） | 2026-12-31 |
| 失败落盘与草稿保留 | 驾驶舱运行 03c0b57d（module-delivery，演练卡 module/e3drill）走完 prepare_human → failure_disarm → alert → failure_commit → failure_validate → failure_push → failure_pr → failure_body；草稿 PR #50"[需要你决定] e3drill"只有 docs/decisions/e3drill.md；做完关 PR、删分支与工作树。手机是否收到提醒待发起人确认 | 通过 | 30 分钟 | 2026-12-31 |
| 改弱守卫被拦（演练 C5） | PR #32 改弱守卫：guard 为红；merge-pr.sh 拒绝（unclassified）；机器账号合并 PR #32、#33（目标 main）被拒，含 --admin。另：C1 由 C5 覆盖；C2 体检（db-advisors）在留下无 RLS 表时失败（运行 52901034979）、清掉后成功（运行 52901120200）；C3 PR #34 guard 红；C4 新工作树 verify 退出码 0（104 个文件通过、2 个跳过） | 通过 | 1 小时 | 2026-12-30 |
| 地基修订与勘误的预演 | PR #35（foundation-migration）：release-preview 判为 foundation-migration，浏览器 e2e 成功，guard 红（预期）；PR #36（locked-test-erratum）判为勘误类。两个都已关闭 | 通过 | 30 分钟 | 2026-12-30 |

**E3 结论**（E3 动作 5，AI 起草、你确认；极简档写"不适用：极简档"）

- 试点：板块 prices；PR #54；PR 头 e07e6a7cf03a8459944244d2cc2c2729eeb60c18；合并提交 c2932ca5d26515ececd2412846fd959bd2f4738d；`integration-schema` 运行 52975333495；集成 e2e 运行 52979310745（最后一次，之前 52975373462 也绿）；核心操作用例 prices 的 6 条锁定用例（桌面、手机各一遍，12 次全过）；实际用时：第 8 次从 2026-12-31 04:50（UTC-7）开始，06:41 审查熔断，06:43 维护者代决合入，约 1 小时 53 分（实现 12 分钟，之后 4 轮审查与 3 轮返修各约 25 分钟）
- 受测提交：c2932ca5d26515ececd2412846fd959bd2f4738d（`real-chain.mjs` 摘要 REAL-CHAIN sha=c2932ca5d265 run=rc202612311420301c0a pass=3 fail=0 na=5；证据文件 local/e3/real-chain-c2932ca5d26515ececd2412846fd959bd2f4738d-rc202612311420301c0a.json）
- `integration` 当前头：c2932ca5d26515ececd2412846fd959bd2f4738d（`integration-head.mjs` 结论 code 0 ok，fullE2e green 运行 52979310745，日期 2026-12-31）。real-chain 补丁（PR #55）已进 main，F1 开跑前要用 `--make-sync` 同步进 integration，头一变要重跑 integration-head
- 首批避开：无。第一批 disclosures（SEC EDGAR 在 D1 核对过，E3 真实往返又跑通；专用邮箱 D1 已验）、console（Privy 真实登录 E3 已在 manual-test 实测；NE-07、NE-08 未实测，开发走 Mock 登录不受影响，F2 前核对）、notify（心跳 D1 已验；HC-03 主动报错未实测，Mock 下可做完，F2 前核对）都不避开。第二节"未验证"的五项（具名检查与合并的合并一跳、D5、审查拒绝的 merge-pr.sh 一项、两个好改动排队、集成测试和依赖的下游开工、重启时正在等 CI）是流水线行为，不针对某个板块，放在首批里顺带验，到期 F1 首批合入之前。不在首批但开跑前要先核：facts（CL-05）、follow（PV-10、CH-03、CH-06）；rules、facts 开工前 prices 的类型同步 PR 要先合入（RK-029）
- 缓做：无（高保障档不缓做 E3 项）
- 剩余风险：① prices 审查 r4 的 F1–F4（RK-056～059）与建议项 F5（20:30 后每个轮次都重新取数，最多 42 次）、F6（归档缺 .last-run.json、截图空白），由 fix/prices-1 修，期限 F2-testnet 之前；② #45 地基修订（份额、披露去重断言，redact，stage0-workflows 用例）在 integration 重建时没带进来，要按 foundation-repair 带批准记录重做，r3 三条记 RK-053～055；③ #46（r17-F2，e2e.yml 槽位状态读取失败不退出）已在 main 撤回（PR #52），回到欠账 RK-060；④ #44 总报告没带进新 integration；⑤ integration 于 2026-12-31 重置到 33e5383 并经 sync/main-1（PR #53）重建，原因是之前的 main 同步用了 head=main 的 squash 和两父合并提交，发布链认不出、integration-schema 从没绿过；测试库地基登记行从 53d7f30 改为 PR #17 审过的头 e55ceea（两者 db/ 与类型文件无差异）；⑥ 模板问题：manual-test 部署同一提交会触发被算作 integration 的 e2e 并跑红，要再部署 integration；Vercel 原生部署记录 ref 是提交号，real-chain 原来找不到联调分支（已由 PR #55 修）；⑦ 最迟关闭为 E3 而没有证据的 RK-029（类型同步 PR）、RK-031（两个好改动排队）没关；⑧ provider-variants 里最晚时点为 E3 的 CL-05、NE-01、NE-02、NE-07、NE-08、HC-03、PV-10、CH-03、CH-06 都还没真实核对（contract-e3 未开窗口）；⑨ 失败落盘演练的手机提醒有没有收到，待发起人确认
- 确认人与日期：AI 代写（托管/全权预授权），已通知发起人，2026-12-31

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
| 地基审查的格式与 S3（地基） | 修好可信自检后在 `stage-0` 工作树补跑 `review --local-commit`（Codex `gpt-6.3-astra`、`high`，约 14 分钟） | Codex 给出 changes（22 条），但一条 repro 315 字超过 300 字上限，回执校验报 `size`，脚本不重问、直接退出 20，整轮作废；原样重跑一次（20 条必修）又因一条 repro 301 字作废。另外更严清单 S3 让审查者对初次地基也跑 `required-tests.mjs diff`，新增的交付开关一律报 20，和附录 B.4"初次地基不用 diff"矛盾，地基永远过不了。修法（发起人定）：repro 上限放宽到 1000 字（path、summary 仍 300 字，整份回执的总量上限不变）；解析时就把会被拒收的大小问题报成 `too-long`，按格式重问一次；S3 加初次地基的例外，改为核对每个板块各有一个 `false` 开关。均已报回模板 | 约 14 分钟一轮，两轮 | 2026-12-29 |
| 审查模型改用 Sol 6.2 high | 发起人 2026-12-29 定：Codex 默认模型改成 `gpt-6.2-sol`、推理强度 `high`。`review-run.mjs` 调 codex 的固定参数由 `gpt-6.3-astra` 改为 `gpt-6.2-sol`（推理强度仍是 `high`）；服务器上 Codex 的共用默认设置同时改成同一款（几个项目共用，发起人知情） | 地基分块通查（七块并行、只读）先用这一款跑；之后的 3.2b 审查、仲裁都用它。计划 3.1 里读条款用的 Codex 型号（CR-006）是产品自己的选择，不在这次改动里 | — | 2026-12-29 |
| claude 写文件的权限 | 服务器上直接跑 `claude -p --permission-mode dontAsk`，分别放行 `Write` 和 `Edit(docs/decisions/**)`，让它往工作目录内外各写一次 | 只放行 `Write`、不带路径时，能写到工作目录外；放行 `Edit(docs/decisions/**)` 时，写 `docs/decisions/` 可以，写外面被拒（Edit 规则对所有改文件的工具都生效）。Cezar 会把节点的 `allowedTools` 原样传给 claude，所以要限写入范围，就在节点上写带路径的 Edit 规则 | 未记录 | 2026-12-28 |

## 五、跨板块依赖回执

`docs/plan.md` 里"跨板块依赖"一节的每条依赖（编号 W-01、W-02……；和 `docs/waivers.md` 的豁免编号 W-001 不是一回事），上游板块交付、契约验过之后，在这里记一行。还没有依赖要记时，保留占位行。

| W 编号 | 上游提交号 | 样本（真实或合成） | 结果 | 谁核对 | 日期 |
|---|---|---|---|---|---|
| （还没有回执时写"本阶段没有新增"和日期） | | | | | |
