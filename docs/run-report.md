# 总报告：2026-12-31

> 一句话结论：共 8 项：已合并 0，等你 0，熔断 1，跳过 0，进行中 7。最要紧的是：prices 卡在测试环境文件缺两个测试值，要你在自己的终端里补上。

> 本报告只是汇总。报告任务失败时仍有批次摘要，不要依赖本报告；摘要在 ~/cezar-state/btdrinvestment/e3pilot-summary.md。

<!-- run-report:facts:start v1 -->
## 事实表（脚本生成，不要手改）

> 来源：计划提交 `43f11cd0cbc5` 的全部板块；台账 e3pilot；生成于 2026-12-31T06:27:34.815Z。同一板块按最新一次尝试计。
> 共 8 项：已合并 0，等你 0，熔断 1，跳过 0，进行中 7。

| 板块 | 结局 | 证据 |
|---|---|---|
| console | 尚未启动 | 没有任何台账记过它 |
| disclosures | 尚未启动 | 没有任何台账记过它 |
| facts | 尚未启动 | 没有任何台账记过它 |
| follow | 尚未启动 | 没有任何台账记过它 |
| notify | 尚未启动 | 没有任何台账记过它 |
| prices | 熔断（第 5 次尝试） | PR #43 · AI 代决 0 |
| rules | 尚未启动 | 没有任何台账记过它 |
| trading | 尚未启动 | 没有任何台账记过它 |

### 缺证据（0）
无
<!-- run-report:facts:end -->

## 需要你决定

本批有 3 件要你决定。第 1 件挡住了 prices，后 2 件是记录对不上。

**1. prices 的测试环境文件缺两个测试值**
- 板块与卡在哪：prices 第 5 次尝试停在 `setup`。`pool.sh prepare` 校验测试环境文件时报 `DEBUG_TOKEN`（至少 16 个字符）和 `MOCK_SESSION_SECRET`（至少 32 个字符）缺失或太短。prices 代码没有改动。
- 我的推荐：在你自己的终端里补上这两个测试值，保持文件权限 600。`DEBUG_TOKEN` 要和仓库 secret、Vercel Preview 里的同名值一致。再运行 `node scripts/check-stage0.mjs --env-file <你的测试环境文件>`，看到 `STAGE0 problems=0` 后，从 `setup` 重开 prices。
- 如果你选"不做"：prices 停在熔断。下次重开前仍要先补这两个值，否则 `setup` 会同样失败。
- 去哪里处理：[PR #43](https://github.com/Levaverse/BTDRinvestment/pull/43) 分支 `module/prices` 上的 `docs/decisions/prices.md`。

**2. PR #43 的关闭留言提到"第 6 次尝试"，摘要里没有**
- 板块与卡在哪：PR #43 已关闭，留言写着 "superseded by ledger redo: e3pilot prices attempt 6"。摘要和事实表都以第 5 次尝试为最新。第 6 次尝试的记录未找到。
- 我的推荐：查一下台账，看第 6 次尝试有没有启动。如果启动了，等它到终态后重新生成本报告。
- 如果你选"不做"：本报告按第 5 次尝试算，prices 记为熔断。
- 去哪里处理：[PR #43](https://github.com/Levaverse/BTDRinvestment/pull/43) 的留言。

**3. 摘要说"均已到终态"，事实表却有 7 项"进行中"**
- 板块与卡在哪：摘要第一行写"本批板块和返修均已到终态"，只列了 prices。事实表把 console、disclosures、facts、follow、notify、rules、trading 记为"尚未启动"，计入"进行中 7"。按规则，本报告只写摘要里的 prices。
- 我的推荐：确认本批是否本来只派 prices。如果是，这 7 项留到下一批。如果不是，查一下为什么没有派发。
- 如果你选"不做"：这 7 个板块下一批照常从头开始，本批不留任何东西给它们。
- 去哪里处理：出自服务器摘要。

## 替你做的决定里影响最大的 5 条

本批没有 AI 代决，所以这里没有条目。

本批共 0 条 AI 代决，另有 0 条自行记录的小决定。摘要记 prices "AI 代决 0"。`docs/decisions/prices.md` 里只有一份受阻记录，没有决定条目。两边对得上。

## 其余

本批没有合并、搁置或跳过；只有 prices 一项熔断。

<details><summary>已合并（0）</summary>

无

</details>

<details><summary>搁置（0）</summary>

无

</details>

<details><summary>熔断（1）</summary>

| 板块 | 卡点 | PR |
|---|---|---|
| prices | 测试环境文件缺 `DEBUG_TOKEN`、`MOCK_SESSION_SECRET` 两个测试值，`setup` 失败，verify 和 e2e 都没跑 | [#43](https://github.com/Levaverse/BTDRinvestment/pull/43)（草稿，已关闭） |

</details>

<details><summary>跳过（0）</summary>

无

</details>

<details><summary>其余自行记录的小决定</summary>

- 无。

</details>

## 审查遗留（债务台账）

截至提交：e4a4479834c12bd04dc9814b3fe824fbd8da633e　生成：2026-12-31T06:28:49Z　数据指纹：c823bca0169527fe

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
| D-38-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #38 没有可读的审查回执（missing） | — | PR #38 @1cba742 | — |
| D-40-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #40 没有可读的审查回执（missing） | — | PR #40 @384d269 | — |
| D-42-R0 | maintainer-class | foundation | P2 | high | F2-testnet | open | PR #42 没有可读的审查回执（missing） | — | PR #42 @43f11cd | — |

未能读到回执的 PR：#7、#11、#12、#13、#14、#15、#16、#17、#18、#19、#20、#21、#22、#23、#24、#25、#26、#27、#28、#38、#40、#42
