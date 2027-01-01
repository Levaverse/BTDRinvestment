# 总报告：2027-01-02

> 一句话结论：共 8 项：已合并 4，等你 3，熔断 0，跳过 0，进行中 1。最要紧的是：facts 带着 3 条没修的 P1 合进了交付分支，要在 trading 真钱试单前修完。

> 本报告只是汇总。报告任务失败时仍有批次摘要，不要依赖本报告；摘要在 ~/cezar-state/btdrinvestment/f1b3-summary.md。

<!-- run-report:facts:start v1 -->
## 事实表（脚本生成，不要手改）

> 来源：计划提交 `896ca044b4af` 的全部板块；台账 e3pilot，f1b1，f1b2，f1b3；生成于 2027-01-01T11:32:52.010Z。同一板块按最新一次尝试计。
> 共 8 项：已合并 4，等你 3，熔断 0，跳过 0，进行中 1。

| 板块 | 结局 | 证据 |
|---|---|---|
| console | 搁置，等你决定（第 3 次尝试） | PR #70 · AI 代决 0 |
| disclosures | 已合并 | PR #60 · 合并 `f8896a30d810` · 在交付分支上 · AI 代决 1 |
| facts | 已合并 | PR #78 · 合并 `0dad6e5fdd77` · 在交付分支上 · AI 代决 1 |
| follow | 搁置，等你决定 | PR #90 · AI 代决 1 |
| notify | 已合并 | PR #62 · 合并 `bfedd37fd532` · 在交付分支上 · AI 代决 1 |
| prices | 已合并 | PR #54 · 合并 `c2932ca5d265` · 在交付分支上 · AI 代决 4 |
| rules | 搁置，等你决定 | PR #80 · AI 代决 1 |
| trading | 尚未启动 | 没有任何台账记过它 |

### 缺证据（0）
无
<!-- run-report:facts:end -->

## 需要你决定（6 件）

一句话结论：先看 follow 和它的地基修订，trading 在等 follow。

**1. follow 和地基修订 8**
- 板块与卡在哪：follow 第 2 轮审查结论是 human，地基修订 8 的 guard、e2e、审查都是红的。
- 我的推荐：让地基修订先修绿并过审，再由你签批准记录、合入 main；两轮审查的具体意见本报告没读到。
- 如果你选"不做"：follow 保持草稿，trading 继续等；决策文件给的最迟决定时间是 2027-01-15。
- 去哪里处理：[PR #92](https://github.com/Levaverse/BTDRinvestment/pull/92)、[PR #90](https://github.com/Levaverse/BTDRinvestment/pull/90)

**2. facts 带 P1 合入，是否认可**
- 板块与卡在哪：AI 破例合入；设备送抵当交付、加点当实际利率、净流出当正现金流三条 P1 还没修。
- 我的推荐：认可，但把"真钱试单前修完"当硬门；修它的返修已暂停，试单准备前要重新启动。
- 如果你选"不做"：撤回合并（见下一节第 1 条），依赖 facts 的工作要等它重新交付。
- 去哪里处理：[PR #78](https://github.com/Levaverse/BTDRinvestment/pull/78)、[PR #88](https://github.com/Levaverse/BTDRinvestment/pull/88)

**3. "已验收"算不算一期交付**
- 板块与卡在哪：facts 决策第 25 条还在等你定，改成不算等于推翻计划 2.3 的答案。
- 我的推荐：维持计划，只认正式验收。
- 如果你选"不做"：按现状继续；验收测试、临时验收本来就不算。
- 去哪里处理：[PR #78](https://github.com/Levaverse/BTDRinvestment/pull/78)

**4. 带欠账合并的授权依据**
- 板块与卡在哪：prices、disclosures、notify 的合并评论写着"按全权预授权代决"，但 main 的授权清单里没找到对应条目。
- 我的推荐：确认你给过这个授权；要长期有效，就由你写进授权清单。
- 如果你选"不做"：以后同类合并按"没有授权"处理，停下等你；已合的三个仍在交付分支上。
- 去哪里处理：[PR #54](https://github.com/Levaverse/BTDRinvestment/pull/54)、[PR #60](https://github.com/Levaverse/BTDRinvestment/pull/60)、[PR #62](https://github.com/Levaverse/BTDRinvestment/pull/62)

**5. 欠账没有逐条进台账**
- 板块与卡在哪：下面的债务台账对 #54、#60、#62 只记了"没有审查回执"，没列出它们记欠账的具体项。
- 我的推荐：在 F2 测试网前补登：prices F1–F6、disclosures F1–F3、notify F1–F4；三者的返修 PR 本报告未找到。
- 如果你选"不做"：开发可继续，但 F2 前容易漏修；disclosures 的回执仍按旧口径写，目前靠下单读取方的凭据核对挡住。
- 去哪里处理：[PR #54](https://github.com/Levaverse/BTDRinvestment/pull/54)、[PR #60](https://github.com/Levaverse/BTDRinvestment/pull/60)、[PR #62](https://github.com/Levaverse/BTDRinvestment/pull/62)

**6. 几处数字对不上**
- 板块与卡在哪：事实表写等你 3，摘要只列 follow 1 项；console（PR #70）和 rules（PR #80）不在摘要里，本报告不展开。摘要的 AI 代决合计 8 条，决策文件里的条目远多于此。
- 我的推荐：console 和 rules 直接去各自 PR 看；代决以决策文件为准，并修正摘要的计数口径。另外事实表的"进行中 1"对应尚未启动的 trading。
- 如果你选"不做"：不挡开发，但以后的报告仍可能少报待办和代决。
- 去哪里处理：[PR #70](https://github.com/Levaverse/BTDRinvestment/pull/70)、[PR #80](https://github.com/Levaverse/BTDRinvestment/pull/80)；计数差异出自服务器摘要

## 替你做的决定里影响最大的 5 条

一句话结论：这 5 条改动最难撤回或影响面最大。

本批共 8 条 AI 代决（摘要计数），另有 75 条自行记录的小决定。第 1、3、4 条取自 PR 评论。

**1. facts 带着 P1 欠账合入交付分支**
- 决定了什么：facts 现在就合入，剩下的必修项记欠账，期限是 trading 真钱试单前。
- 为什么：发起人没采用"关键事实由自己确认"；审查每轮仍能找出新的误确认。
- 怎么撤回：另开 PR，在 `integration` 上 `git revert 0dad6e5`（PR #78）。

**2. follow 对认不出归属的来款自动原路退回**
- 决定了什么：冻结后仍待核实的候选转账，经链上复核后生成退款付款单。
- 为什么：计划 2.9 要求指定不了归属的款原路退回。
- 怎么撤回：改 `module/follow` 上 `src/features/follow/lock.ts` 的一个函数；已生成的单走付款单作废流程。PR #90 还没合入。

**3. prices、disclosures、notify 带审查欠账合入**
- 决定了什么：三个板块不再循环返修，先合入，F2 测试网前补修。
- 为什么：prices、notify 已到熔断轮次；disclosures 缺的地基契约另开修订。
- 怎么撤回：另开 PR，在 `integration` 上分别 `git revert c2932ca`、`f8896a3`、`bfedd37`；撤前要查后续板块的依赖。

**4. 安排地基修订 8**
- 决定了什么：零头折现过账、本次操作二次认证、登记与关闭的事务门禁合成一个地基 PR。
- 为什么：三项都碰钱或权限，follow 板块内改不了。
- 怎么撤回：合入前关闭 PR #92；合入后按它的回退流程另开 PR。

**5. facts 在只有一笔债时仍确认融资条款**
- 决定了什么：整份披露只有一笔债、没提公司债和别的项目时，即使没写 Tydal 也确认。
- 为什么：锁定场景 `facts-rates` 的引文没写 Tydal，计划要求能算出利率。
- 怎么撤回：先由维护者把锁定场景改成写明 Tydal，再删 `src/features/facts/confirm.ts` 里 `debtProblem` 的第 4 步。

## 其余

一句话结论：已合并 4，搁置 1（仅摘要范围），熔断和跳过都是 0。

<details><summary>已合并（4）</summary>

一句话结论：4 个板块已在交付分支上，都是此前批次合并的（prices 在 e3pilot，其余在 f1b1、f1b2）。

| 板块 | PR | 预览链接 |
|---|---|---|
| prices | [#54](https://github.com/Levaverse/BTDRinvestment/pull/54) | [预览](https://btdrinvestment-git-module-prices-0x991-thomas-projects.vercel.app) |
| disclosures | [#60](https://github.com/Levaverse/BTDRinvestment/pull/60) | [预览](https://btdrinvestment-git-module-disclosures-0x991-thomas-projects.vercel.app) |
| facts | [#78](https://github.com/Levaverse/BTDRinvestment/pull/78) | [预览](https://btdrinvestment-git-module-facts-0x991-thomas-projects.vercel.app) |
| notify | [#62](https://github.com/Levaverse/BTDRinvestment/pull/62) | [预览](https://btdrinvestment-git-module-notify-0x991-thomas-projects.vercel.app) |

</details>
<details><summary>搁置（1）</summary>

一句话结论：摘要范围内只有 follow 搁置。

| 板块 | 原因 | PR |
|---|---|---|
| follow | 缺零头过账、二次认证、事务门禁三个共享能力；完整验收还要等 rules | [#90](https://github.com/Levaverse/BTDRinvestment/pull/90) |

</details>
<details><summary>熔断（0）</summary>

一句话结论：本批没有熔断的板块。

</details>
<details><summary>跳过（0）</summary>

一句话结论：本批没有跳过的板块。

</details>
<details><summary>其余自行记录的小决定</summary>

一句话结论：下面按板块列出决策文件里编号或归在"AI 代决"下的条目，含已被返修取代的；审查返修表里的决定没有计入。

- prices：读数日按交易日美东 20:30 之后取当天，否则取上一交易日。
- prices：两源各取 450 个日历日的日线。
- prices：两源用复权价比较，指标只按主源算。
- prices：两源相差超过 0.5% 判"无法判断"。
- prices：周按 ISO 周、月按自然月，取最后一个有数的交易日。
- prices：信号只按最近走完的一周或一个月判断。
- prices："无法判断"的读数不算指标、不带信号，并写明原因。
- prices：拆合股后按新口径整体重算已有读数。
- prices：连续 3 个交易日读不到就停买并通知一次。
- prices：验收开关 prices 改为已交付。
- disclosures：交易日固定时刻扫描，09:30–15:30 每 15 分钟加扫。
- disclosures：按文件编号去重，没读全的每轮重读。
- disclosures：原文哈希用附件正文的 SHA-256 组合计算。
- disclosures：非 htm、被拦或超时的附件只记"没读全"。
- disclosures：发布时间不带时区时按美东。
- disclosures：没见过的披露类型照样读全，提醒一次。
- disclosures：每次扫描写一条回执。
- disclosures："都已判断"按完整且无新读披露记（审查已否决，待返修）。
- disclosures：连续 3 个交易日没有完整扫描就停买。
- disclosures：任务状态分成功、推迟、失败，原因只写代码。
- disclosures：IR 邮件满 24 小时没对应披露就提醒漏读。
- disclosures：监测只看 EDGAR 的近期清单。
- disclosures：退信不改通知状态。
- disclosures：验收开关 disclosures 改为已交付。
- notify：不加表，投递状态放在现有两张表里。
- notify：发送前先记一条开始记录。
- notify：一轮只投一次，结果不明再发一次后放弃。
- notify：每日一般邮件上限 20 封，例外类到 40 封。
- notify：21:30 把待发通知合成一封汇总。
- notify：状态级通知只在状态页显示。
- notify：心跳在本轮任务健康时报成功。
- notify：卖出建议前 7 天每天提醒，之后每周一次。
- notify：等你处理的事项满 48 小时提醒一次。
- notify：月报在每月 1–7 日发上个月的。
- notify：月报三项抽查指标因计划没定义，写"待核实"。
- notify：验收开关 notify 改为已交付。
- facts：按固定时刻取数，一轮读新披露最多 10 分钟。
- facts：先用 Codex 读，再用 Claude。
- facts：只读 550 天内的披露，持股申报类不送模型。
- facts：两家不一致记待核实，引文不完整记作废。
- facts：两家都没提到的键不写。
- facts：长文只送相关段落，没读全时按保守处理。
- facts：推算需要的原始输入另存为事实键。
- facts：连续两季环比只用同一份业绩稿里的两列。
- facts：经营现金流转正不剔除客户预付款。
- facts：取位往对条件不利的方向。
- facts：利率输入凑不齐就不给。
- facts：超时提醒按披露各一次，额度用完每月一次。
- facts：服务端拒收按 0 结算，费用不明不释放预留。
- facts：验收开关 facts 改为已交付。
- facts：初版统一核对引文、数值、主体和肯否（已被白名单取代）。
- facts：Tydal 的键要在引文里写明主体和期次（已并入白名单）。
- facts：有符号金额按括号、负号和字眼定正负（已并入白名单）。
- facts：增发按类别区分，普通股私募不算大额低价增发。
- facts：每次写事实时重算并作废过期的推算值。
- facts：不再跨轮复用模型输出。
- facts：失败调用用量未知时保留最坏预留。
- facts：确认条件改成逐键白名单。
- facts：白名单写成正反例测试。
- facts：正式验收算交付（仍待你定）。
- facts：总股本只认同一句写明 A、V 两类合计。
- facts：正文核对整句，表格核对整行加表头。
- facts：一句里有多个日期、期次、债项或数值就待核实。
- facts：否定句只在对象完全一致时成立。
- facts：融资条款按同一笔债归集，混债全部待核实。
- facts：原文换版时撤回旧确认。
- facts：锁定正例照常确认，其余写法从严。
- facts：补齐三轮审查反例的回归测试。
- follow：以 E1c 参考实现为起点。
- follow：冻结最多等 1 个交易日，款项都有结果就提前冻结。
- follow：冻结不另起版本号。
- follow：发起人本金按授权预算减试单损耗。
- follow：只有截止前认领并入账的款算进快照，其余生成退款单。
- follow：赎回签名接 Privy 签名专用钱包。
- follow：跟投页不另判断二次认证是否开通，批准时已挡掉。

</details>

## 审查遗留（债务台账）

截至提交：cde4b1947d5903693b1c6d053b70e852da4fbf2a　生成：2027-01-01T16:08:14Z　数据指纹：c84f59ec5b3be22a

| 编号 | 板块 | 负责 | 严重度 | 风险 | 门 | 状态 | 摘要 | 复现 | 来源 | 关闭证据 |
|---|---|---|---|---|---|---|---|---|---|---|
| D-7-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #7 没有可读的审查回执（missing） | — | PR #7 @0336995 | — |
| D-11-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #11 没有可读的审查回执（missing） | — | PR #11 @61bc33a | — |
| D-12-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #12 没有可读的审查回执（missing） | — | PR #12 @3d8e83d | — |
| D-13-R0 | d1 | foundation | P2 | high | F2-testnet | open | PR #13 没有可读的审查回执（missing） | — | PR #13 @45b3294 | — |
| D-14-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #14 没有可读的审查回执（missing） | — | PR #14 @1defb3a | — |
| D-15-R0 | d1 | foundation | P2 | high | F2-testnet | open | PR #15 没有可读的审查回执（missing） | — | PR #15 @b8149f7 | — |
| D-16-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #16 没有可读的审查回执（missing） | — | PR #16 @137ab57 | — |
| D-17-R0 | foundation | foundation | P2 | high | F2-testnet | open | PR #17 没有可读的审查回执（missing） | — | PR #17 @e55ceea | — |
| D-18-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #18 没有可读的审查回执（missing） | — | PR #18 @2be9506 | — |
| D-19-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #19 没有可读的审查回执（missing） | — | PR #19 @5bf6843 | — |
| D-20-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #20 没有可读的审查回执（missing） | — | PR #20 @2296ed3 | — |
| D-21-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #21 没有可读的审查回执（missing） | — | PR #21 @6b0896a | — |
| D-22-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #22 没有可读的审查回执（missing） | — | PR #22 @c52b925 | — |
| D-23-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #23 没有可读的审查回执（missing） | — | PR #23 @0048aa4 | — |
| D-24-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #24 没有可读的审查回执（missing） | — | PR #24 @0cad608 | — |
| D-25-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #25 没有可读的审查回执（missing） | — | PR #25 @2125e7d | — |
| D-26-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #26 没有可读的审查回执（missing） | — | PR #26 @c7f1396 | — |
| D-27-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #27 没有可读的审查回执（missing） | — | PR #27 @792f935 | — |
| D-28-R0 | maintenance | foundation | P2 | high | F2-testnet | open | PR #28 没有可读的审查回执（missing） | — | PR #28 @72027cc | — |
| D-54-R0 | prices | prices | P2 | high | F2-testnet | open | PR #54 没有可读的审查回执（missing） | — | PR #54 @e07e6a7 | — |
| D-57-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #57 没有可读的审查回执（missing） | — | PR #57 @20f04ba | — |
| D-59-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #59 没有可读的审查回执（missing） | — | PR #59 @d2a13d5 | — |
| D-60-R0 | disclosures | disclosures | P2 | high | F2-testnet | open | PR #60 没有可读的审查回执（missing） | — | PR #60 @1442a02 | — |
| D-62-R0 | notify | notify | P2 | high | F2-testnet | open | PR #62 没有可读的审查回执（missing） | — | PR #62 @5eba777 | — |
| D-63-F1 | foundation | foundation | P2 | high | F2-testnet | open | 同一轮共用时钟且事实版本未变时，取数完成前写入的判断凭据会在补写取数凭据后被 W-20 接受。 | `人工核对：沿用 completion.test.ts 第 130–134 行先写 judge、后写 extract 的顺序，把两次 at 设为同一时刻并保持 facts 行不变。completion.ts 第 106–123 行在取数凭据缺失时仍保存判断凭据，第 196–202 行因时刻相等返回 ok: true，latestScanCovering 随即放行。docs/decisions/f` | PR #63 @a7f38d9 run 53014228314 | — |
| D-63-F2 | foundation | foundation | P3 | high | F2-testnet | open | 付款勘误仍缺旧用例的报错原文、修订后 Mock 桌面和手机视口的通过记录，以及刻意改坏实现后的失败记录。 | — | PR #63 @a7f38d9 run 53014228314 | — |
| D-63-R1-F4 | foundation | foundation | P2 | high | F2-testnet | open | 付款勘误证据缺少旧测试的原始报错、修正后桌面与手机的通过记录，以及故意引入错误行为后的实跑结果。 | — | PR #63 @a7f38d9 run 53014228314 | — |
| D-63-R2-F3 | foundation | foundation | P3 | high | F2-testnet | open | 付款勘误证据缺少旧用例报错原文、修订后 Mock 双视口运行编号，以及刻意改坏实现后的实跑结果。 | — | PR #63 @a7f38d9 run 53014228314 | — |
| D-66-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #66 没有可读的审查回执（missing） | — | PR #66 @438ac73 | — |
| D-69-F1 | foundation | foundation | P2 | high | F2-testnet | open | W-03 已要求恢复指令携带确认时的 payload.pauseSnapshot，但接线表第 300、349 行仍只说明 pauseSeenAt，后续板块照表提交的已核验指令会被拒绝恢复。 | `git grep -n -F payload.pauseSnapshot HEAD -- docs/wiring.md` | PR #69 @15374af run 53027208921 | — |
| D-69-F2 | foundation | foundation | P3 | high | F2-testnet | open | 两份锁定夹具的变更缺少手册 B.4 要求的六项勘误证据，尤其是正确实现通过桌面和手机两个视口的记录。 | — | PR #69 @15374af run 53027208921 | — |
| D-72-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #72 没有可读的审查回执（missing） | — | PR #72 @d7602a3 | — |
| D-74-F1 | foundation | foundation | P3 | high | F2-testnet | open | 勘误证据第 4 项缺少修后通过的桌面及手机视口运行编号，亦可补充 ref-verify.mjs erratum 的通过末行。 | — | PR #74 @6ce0da9 run 53030715563 | — |
| D-75-R0 | foundation | foundation | P2 | high | F2-testnet | open | PR #75 没有可读的审查回执（missing） | — | PR #75 @c349705 | — |
| D-77-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #77 没有可读的审查回执（missing） | — | PR #77 @3c81ed7 | — |
| D-78-F1 | facts | facts | P1 | high | F2-testnet | open | 设备送抵工地会被确认为 Tydal 一期正式交付，可能错误满足先锋仓条件。应核对交付、验收或起租的对象确为一期项目，主体不明时记待核实。 | `人工核对：在 check.ts 的 reconcile 中给两家相同的 phase1_delivered=true，全文和引文均为“The equipment for Tydal Phase 1 was delivered to the construction site.”。实测返回 confirmed=true。` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F10 | facts | facts | P3 | normal | F2-testnet | open | PR 描述仍将已经进入基线的并发测试 CI 接线列为待代决，容易重复发起审批。建议更新描述，并归档本提交 verify 作业中两条 PostgreSQL 并发用例的逐条结果。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-F2 | facts | facts | P1 | high | F2-testnet | open | 浮动融资的加点可被确认为实际年化利率，可能漏报 R2 并误开先锋仓。实际利率和票面都应校验百分数是否包含基准，用披露时的基准利率计算，缺基准时记待核实。 | `人工核对：在 confirm.ts 的 percentProblem 和 check.ts 的 reconcile 中，两家以“Tydal project financing has an effective annual interest rate of EURIBOR plus 3%.”填报 financing_disclosed_rate_pct=3。实测 derive.ts 输出 co` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F3 | facts | facts | P1 | high | F2-testnet | open | 表格中的净流出会被写成正经营现金流，直接错误满足升级仓的现金条件。应在表格核对时把行名的流入流出语义与单元格符号统一，冲突时记待核实。 | `人工核对：表头为“Three months ended September 30, 2026 (USD in millions)”，行名为“Net cash used in operating activities”，数值格为 50。两家用该整行填报 2026-Q3 的 operating_cash_flow_usd=50000000。实测 reconcile 确认正值，derive 输出 c` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F4 | facts | facts | P2 | high | F2-testnet | open | 表格解析只读倍率，导致欧元资产被写成美元，并与美元负债混算。应保留表头和数值列的币种，核对后才写入美元事实，币种不明时记待核实。 | `人工核对：分别构造两个截至 2026-09-30 的单行表，表头为“EUR in millions”和“USD in millions”，行分别是“Total current assets 120”和“Total current liabilities 100”。两家按表格原行填报 120000000 美元资产和 100000000 美元负债。实测 derive 确认流动比率为 1.20。` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F5 | facts | facts | P2 | high | F2-testnet | open | 历史期间内没有增发会被确认为当前无大额低价增发，给先锋仓提供错误的否决项依据。应保留否定句的覆盖日期并按规则窗口核验，覆盖不足时记待核实。 | `人工核对：披露日设为 2026-11-02，全文和两家的引文均为“No offering of securities was announced in 2025.”，填报 large_low_offering=false。实测 reconcile 写出 2026-Q4 的 confirmed=false，原文只覆盖 2025 年。` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F6 | facts | facts | P2 | high | F2-testnet | open | 单一业务分部的营收和毛利可被确认为公司总额，可能错误满足升级仓。应要求公司合并口径的证据，并在核对同比、环比时检查各期口径一致。 | `人工核对：构造三句“For the quarter ended [日期], Bitcoin mining revenues were $[金额] million.”，依次填入 September 30, 2026 与 100、June 30, 2026 与 90、September 30, 2025 与 80。两家各用对应整句填报三个季度的 revenue_usd。实测 derive 确认 r` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F7 | facts | facts | P2 | high | F2-testnet | open | 付息频率仅从票面利率引文读取，披露另句写明按年付息时仍会套用半年频率，可跨过 9.5% 门槛。应把有引文、已核对的付息频率按同一债项归集，只有未披露时才默认半年。 | `人工核对：同一份披露逐句写 Notes A 的票面 9.3%、发行价 100%、费用 0、本金 1 亿美元和 2031-11-02 到期，另有“Notes A: Interest is payable annually.”。披露日为 2026-11-02，两家用各条款所在句填报。实测 derive 得 9.52%，按披露的年付频率计算为 9.30%。` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F8 | facts | facts | P2 | high | F2-testnet | open | Claude 截断响应带有可结算用量时仍占用最坏预留，会提前耗尽月额度。建议批准单独修订 W-17，让失败结果保留已知用量并按实际费用结算，费用未知时继续保留预留。 | `人工核对：将 HTTP 200、stop_reason=max_tokens、input_tokens=4000、output_tokens=300 的 Mock 响应经 src/lib/adapters/llm/parse.ts 的 parseClaudeMessage 交给 calls.ts 的 readWith。实测 cost_usd 和 usage 均为 null，仍占 0.15000` | PR #78 @b600b41 run 53120887916 | — |
| D-78-F9 | facts | facts | P3 | normal | F2-testnet | open | facts 的截图仅为空白浏览器视口，归档缺少绑定清单所列的 .last-run.json 和逐条 axe 结果。建议补齐缺失文件和两个视口的 axe 明细，并标注 facts 场景只验后台行为。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R1-F10 | facts | facts | P3 | normal | F2-testnet | open | 决策记录和 PR 描述仍把 r13-F2 写成待维护者批准的卡点，容易误触发归档恢复。更新为本次基线已接入 CI 的状态，并补上同提交 PostgreSQL 并发和无锁对照用例的实跑记录。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R1-F9 | facts | facts | P3 | normal | F2-testnet | open | 首页两端的 axe 严重和致命违规断言均通过。为便于逐项复核，建议随同提交报告保留脱敏的 axe 明细，并让绑定清单只登记下载后可核对的文件，本次清单里的 .last-run.json 未随产物提供。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R2-F12 | facts | facts | P3 | normal | F2-testnet | open | 本地预览归档缺少绑定清单列出的 .last-run.json，axe 只可通过首页用例的断言结果复核。归档时保留完整绑定文件与两个视口的 axe 扫描结果。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R2-F13 | facts | facts | P3 | normal | F2-testnet | open | PR 描述仍把已同步的预算并发 CI 列为当前待决定事项。更新描述并引用本提交的 verify 记录，避免工作流将已解决的护栏事项再次交代决。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R3-F10 | facts | facts | P3 | normal | F2-testnet | open | PR 描述仍把已同步的并发测试 CI 接线列为待代决事项，可能重复发起维护者审批。建议更新 PR 描述，并归档当前头提交 verify 作业中双连接用例的逐条实跑记录。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-78-R3-F9 | facts | facts | P3 | normal | F2-testnet | open | facts 的 18 张用例截图为空白，且归档缺少绑定清单列出的 .last-run.json 和逐条 axe 结果，独立复核只能依赖首页截图和通过断言。建议补齐清单文件与两个视口的 axe 明细。 | — | PR #78 @b600b41 run 53120887916 | — |
| D-81-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #81 没有可读的审查回执（missing） | — | PR #81 @5bcfc63 | — |
| D-84-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #84 没有可读的审查回执（missing） | — | PR #84 @1d4bf16 | — |
| D-86-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #86 没有可读的审查回执（missing） | — | PR #86 @43dd7c7 | — |
| D-89-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #89 没有可读的审查回执（missing） | — | PR #89 @1a3bbea | — |

未能读到回执的 PR：#7、#11、#12、#13、#14、#15、#16、#17、#18、#19、#20、#21、#22、#23、#24、#25、#26、#27、#28、#54、#57、#59、#60、#62、#66、#72、#75、#77、#81、#84、#86、#89
