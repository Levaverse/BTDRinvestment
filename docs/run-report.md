# 总报告：2027-01-01

> 一句话结论：共 8 项：已合并 2，等你 2，熔断 0，跳过 0，进行中 4。最要紧的是：disclosures 已合并，但带着一条没修的 P1；修它的 PR #63 现在是红的。

> 本报告只是汇总。报告任务失败时仍有批次摘要，不要依赖本报告；摘要在 ~/cezar-state/btdrinvestment/f1b1-summary.md。

<!-- run-report:facts:start v1 -->
## 事实表（脚本生成，不要手改）

> 来源：计划提交 `8c246c35b7e0` 的全部板块；台账 e3pilot，f1b1；生成于 2026-12-31T17:39:14.873Z。同一板块按最新一次尝试计。
> 共 8 项：已合并 2，等你 2，熔断 0，跳过 0，进行中 4。

| 板块 | 结局 | 证据 |
|---|---|---|
| console | 搁置，等你决定 | PR #61 · AI 代决 0 |
| disclosures | 已合并 | PR #60 · 合并 `f8896a30d810` · 在交付分支上 · AI 代决 1 |
| facts | 尚未启动 | 没有任何台账记过它 |
| follow | 尚未启动 | 没有任何台账记过它 |
| notify | 搁置，等你决定 | PR #62 · AI 代决 1 |
| prices | 已合并 | PR #54 · 合并 `c2932ca5d265` · 在交付分支上 · AI 代决 4 |
| rules | 尚未启动 | 没有任何台账记过它 |
| trading | 尚未启动 | 没有任何台账记过它 |

### 缺证据（0）
无
<!-- run-report:facts:end -->

## 需要你决定

有 5 件事要你决定，前 2 件卡着 notify 和 console。

**1. notify：审查第 3 轮没过，返修次数用完**

- 卡在哪：还有 4 条必修（F1–F4）。其中 F3 要先给锁定测试数据补金额、链和交易编号，本板块无权改。最迟决定时间是 2027-01-05 01:30 UTC。
- 我的推荐：同意另开小 PR 补测试数据，合入后再修一轮，只限 F1–F4。再有新的必修项就停，推迟到下一批。注意：审查可能不认它是"窄勘误"，那就改按带批准记录的地基修订走。
- 如果你选"不做"：PR #62 保持草稿，推迟到下一批。依赖它的 follow、trading 继续等。
- 去哪里处理：[PR #62](https://github.com/Levaverse/BTDRinvestment/pull/62)。补数据的 PR 还没找到；#63 不含这项。

**2. console：锁定用例和计划对不上**

- 卡在哪：计划要求发起人自己写人工结清的原因，现在的页面替你预填了。去掉预填，锁定用例 `console:payout-mark` 就缺一步。审查另有 6 条要在板块内修，其中 F1 是 P1：付款金额 `619.005000` 显示成 `619.00`。
- 我的推荐：同意修订锁定用例。修订已写在 PR #63 里，但它的 `guard`、`e2e`、`independent-review` 都是红的。先让 #63 修绿并过审，再续做 console 的 F1–F7。
- 如果你选"不做"：PR #61 保持草稿，推迟到下一批。不依赖 console 的板块照常进行。
- 去哪里处理：[PR #61](https://github.com/Levaverse/BTDRinvestment/pull/61) 和 [PR #63](https://github.com/Levaverse/BTDRinvestment/pull/63)

**3. disclosures：已合并，但 P1 没修**

- 卡在哪：只扫描两轮、没取数也没查红线，回执也会记成"都已判断"。下单前的检查会信这个回执。F2、F3 也没修。
- 我的推荐：在 facts 开工前，先让 #63 过审合入，再返修 disclosures 的 F1–F3。
- 如果你选"不做"：facts 先不开工，也不要进测试网阶段。或者撤回 #60 的合并，办法见下一节第 3 条。
- 去哪里处理：[PR #63](https://github.com/Levaverse/BTDRinvestment/pull/63)，背景在 [PR #60](https://github.com/Levaverse/BTDRinvestment/pull/60)

**4. 两次"AI 代你合并"，授权文件里没有对应条目**

- 卡在哪：#54 和 #60 的审查都没批准，AI 仍以"全权预授权"为由合并。`main` 上的授权文件没有这一条；其中 A4 一行要求审查批准同一提交。#54 另引用了"P2 可记欠账"的规则，但 #60 带的是 P1，不在这条规则内。
- 我的推荐：你确认是否给过这个授权。给过，就写进授权文件，并写明 P1 能不能带着合。没给过，就要求以后审查没批准的一律不合。
- 如果你选"不做"：两次合并维持现状。以后遇到同样情况，仍说不清 AI 能不能合。
- 去哪里处理：[PR #54](https://github.com/Levaverse/BTDRinvestment/pull/54)、[PR #60](https://github.com/Levaverse/BTDRinvestment/pull/60) 的决定评论，以及 `docs/ops/authorizations.md`

**5. 几处记录对不上**

- 卡在哪：
  - 代决条数：事实表和摘要都写 prices 4、disclosures 1、notify 1、console 0。决策文件里"AI 代决"标题下的编号条目是 prices 10、disclosures 14、notify 12；console 另有 13 条小决定。
  - 熔断：事实表记 0，但 notify 的决策文件写明是第 3 次熔断。
  - 进行中：事实表计 4 项，表里这 4 项都是"尚未启动"。
  - 合并状态：prices 和 disclosures 的决策文件仍写着"保持草稿，不合并"，两个 PR 都已合并。
- 我的推荐：以决策文件的条目为准看代决。下一批前修正脚本的计数口径，并更新两份决策文件。
- 如果你选"不做"：不挡开发，但以后的报告会继续少报代决。
- 去哪里处理：四个板块的 `docs/decisions/<板块ID>.md`，计数出自服务器摘要

## 替你做的决定里影响最大的 5 条

这 5 条改动最难撤回或影响面最大，前 2 条的记录里没有完整的撤回办法。

本批共 6 条 AI 代决（按事实表计数），另有 13 条自行记录的小决定（console 的 C0–C12）。前一个数偏少，见上一节第 5 件。

**1. prices 审查没过，仍然合并（撤回办法缺失）**

- 决定了什么：第 4 轮审查后熔断，AI 代你合并了 PR #54。4 条 P2 记为欠账，要在测试网阶段之前修完。
- 为什么：4 条都是 P2，AI 判断不属于必须挡合并的几类。连续 4 轮审查各出新问题，不想再循环。
- 怎么撤回：撤回办法缺失。合并评论没写。这个 PR 带数据库迁移，直接回退会删掉已有迁移文件，而规则不许改已有迁移。

**2. 自动停买，同一段只停一次（撤回办法缺失）**

- 决定了什么：行情或披露连续 3 个交易日读不到，就自动停买并通知。你恢复之后，同一段故障不会再次停买。
- 为什么：3 天停买是计划的要求。"同一段不再停"是 AI 定的：你恢复时，就当你已知道这段故障。
- 怎么撤回：撤回办法缺失。两份决策文件都没写单项撤回。相关代码在 `src/features/prices/daily.ts` 和 `src/features/disclosures/`。

**3. disclosures 带着 P1 合并**

- 决定了什么：AI 代你合并了 PR #60，缺的完成凭据留给地基修订补。
- 为什么：`verify`、`guard` 和两个视口的验收都通过。AI 认为只有 facts 依赖它，而 facts 不在首批。
- 怎么撤回：另开 PR，在 `integration` 上 `git revert f8896a30d810`。这个 PR 没有数据库迁移。原评论没写撤回办法，这一条是本报告补的，没有试过。

**4. console 替你预填结清原因**

- 决定了什么：人工结清时，原因默认写成"多付部分已由跟投人线下退回"。
- 为什么：决策文件没写理由。后来的审查认定它违背计划，AI 也已建议删掉。
- 怎么撤回：删掉 `src/features/console/ui/forms.tsx` 里 `SettleForm` 的默认值，同时要改锁定用例。PR #61 没合并，现在还没生效。

**5. notify 的每日邮件上限怎么算**

- 决定了什么：普通邮件每天最多 20 封。成交、自动停买、赎回、付款、到账这几类可以发到 40 封。超出的并进当晚汇总。
- 为什么：决策文件没单独写理由，只说明这些条目只影响通知口径。
- 怎么撤回：不合并 PR #62 就不生效。只想改这一项，改 `module/notify` 分支的 `src/features/notify/`；决策文件没写具体步骤。

## 其余

已合并 2 项，搁置 2 项，熔断和跳过都是 0。

<details><summary>已合并（2）</summary>

两项都已进交付分支，都还有必修项没修。

| 板块 | PR | 预览链接 |
|---|---|---|
| prices（此前批次 e3pilot 合并，本批不再做） | [#54](https://github.com/Levaverse/BTDRinvestment/pull/54) | [预览](https://btdrinvestment-git-module-prices-0x991-thomas-projects.vercel.app) |
| disclosures | [#60](https://github.com/Levaverse/BTDRinvestment/pull/60) | [预览](https://btdrinvestment-git-module-disclosures-0x991-thomas-projects.vercel.app) |

</details>

<details><summary>搁置（2）</summary>

两项都在等你决定，PR 都是草稿。

| 板块 | 原因 | PR |
|---|---|---|
| console | 要先修订锁定用例；另有 6 条审查必修 | [#61](https://github.com/Levaverse/BTDRinvestment/pull/61) |
| notify | 要先补锁定测试数据；返修次数已用完 | [#62](https://github.com/Levaverse/BTDRinvestment/pull/62) |

</details>

<details><summary>熔断（0）</summary>

事实表记为 0。notify 实际是熔断后搁置，已列在上面。

| 板块 | 卡点 | PR |
|---|---|---|
| 无 | — | — |

</details>

<details><summary>跳过（0）</summary>

本批没有跳过的板块。

| 板块 | 因为谁 | 说明 |
|---|---|---|
| 无 | — | — |

</details>

<details><summary>其余自行记录的小决定</summary>

下面是摘要，全文在各 PR 分支的决策文件里。

prices：

- 交易日美东 20:30 之后取数，同一交易日只留一条读数。
- 两个来源都往前取 450 天，都用复权收盘价；指标只按主源算。
- 两源相差超过 0.5%，当天记"无法判断"。
- 周线、月线信号只看已经走完的一周、一个月。
- "无法判断"的读数不带指标和信号，也不用旧数据顶替。
- 发现拆合股，就把已有读数按新口径整体重算。
- 当天已有可用读数时，之后取数被限频也保留它；发现复权变化的除外。
- 返修都用本地 Mock 测试复现，不加浏览器场景。

disclosures：

- 交易日固定扫 4 次，09:30 到 15:30 另外每 15 分钟扫一次。
- 已读全的披露不再请求；没读全的每轮只补缺的附件。
- 每份附件和整份披露都存原文哈希。
- 不是 htm 的附件只记"没读全"，不存正文。
- 没带时区的发布时间按美东算。
- 没见过的披露类型照样读，并提醒一次。
- 每次扫描都写一条回执，列出没读全的编号。
- 被限频记"推迟"，其他读取问题记"失败"，原因只写简短代码。
- IR 邮件到达 24 小时后仍没有对应披露，就提醒可能漏读。
- 较早的披露清单这一步没读，留给后续阶段。
- 退信不改通知状态，留给 notify。

notify：

- 不加新表，连续失败次数每次从投递记录现算。
- 发信前先记一笔；中途断掉的按"结果不明"处理。
- 每条通知最多发 2 次，第 2 次标"可能重复"。
- 每晚 21:30 起发汇总，一封最多 50 件。
- 状态级通知只在状态页显示，不发邮件。
- 本轮有任务失败，心跳就报失败。
- 卖出建议前 7 天每天提醒，之后每 7 天一次。
- 付款单和跟投登记等你满 48 小时，提醒一次。
- 月报在每月 1 至 7 日发上个月的。
- 计划没说"3 项抽查指标"是哪三项，月报先写"待核实"。
- 付款单已处理完的旧提醒不再发出。
- 月报并进汇总时保留完整内容。

console：

- 以之前的参考实现为起点改写。
- 网页提交都走同一个指令接口，请求返回前不能连点。
- 卖出的股数、价格下限和有效期由服务端补全。
- 报价超过 2 分钟就拒绝确认。
- 稍后、拒绝、暂停不用动态码；其余指令连错 5 次锁 1 小时。
- 每条指令一个事务，同一范围排队执行。
- 没配动态码密钥时，指令留在待核验，任务记失败。
- 已有登记或本金的跟投人不能撤销批准。
- 页面数据和执行结果都走地基提供的接口。
- 测试范围清理之后，网页提交一律拒绝。
- 本机跑不了锁定用例，交给 CI；交付开关保持关闭。

</details>

## 审查遗留（债务台账）

截至提交：f8896a30d81098fe1967beb638ec3a65a6019f02　生成：2026-12-31T17:40:52Z　数据指纹：7340be985825b801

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

未能读到回执的 PR：#7、#11、#12、#13、#14、#15、#16、#17、#18、#19、#20、#21、#22、#23、#24、#25、#26、#27、#28、#54、#57、#59、#60
