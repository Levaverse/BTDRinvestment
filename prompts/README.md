# prompts：提示词索引

按"来源"分两类。使用时把 `[...]` 占位换成你自己的内容。提示词里引用手册内容的地方写的是"第 3.x 节""附录 B.x"，指向 `docs/workflow-manual.md`。

**每条提示词的末尾都有一句"回复按 `docs/reply-style.md`"**：AI 怎么跟你说话（结论先行、不暴露内部过程、只列要你做的事、决定做成选择题、自动推进）都在那份短文档里。需要你阅读或填写的文件，写完后 AI 用 `node .ai/bin/open-file.mjs <路径>` 自动打开。选档位和定开发方式时的"技术细节"放在 `docs/explain/`，你追问才给。

C 阶段里主会话用的提示词（只读审查员的 `P-C2-review`、`P-C3-review` 和纯核对的 `P-C1-check` 除外）另带一句阶段边界：本阶段不叫用户做 D 阶段的事，前置事项记进接入清单，规则见 `docs/reply-style.md` 的"阶段边界"。

## 一、手册原文（22 条，逐字抽取）

| 文件 | 用在哪一步 | 使用者 |
|---|---|---|
| `P-B1-inventory.md` | B1+：重新生成模板盘点（模板已带好，维护模板时用；模板没带时现场写） | 维护模板的人（或干活 agent） |
| `P-C1-tier.md` | C1 动作 1：选开发档位（以后调档也用它） | 干活 agent（主会话） |
| `P-C1-ask.md` | C1 动作 2：AI 读需求后追问 | 干活 agent（主会话） |
| `P-C1-check.md` | C1 动作 4：你答完问卷后 | 干活 agent（主会话） |
| `P-C2-draft.md` | C2 动作 1：起草方案 | 干活 agent（主会话） |
| `P-C2-revise.md` | C2 动作 2：修订 | 干活 agent（主会话） |
| `P-C2-review.md` | C2 动作 3：换模型的新窗口里审查 | 审查 agent（另一个模型家族） |
| `P-C2-adopt.md` | C2 动作 4：回到第一个会话采纳意见 | 干活 agent（回到第一个会话） |
| `P-C2-contracts.md` | C2 动作 6：列外部服务的关键假设并做低成本核对 | 干活 agent（主会话） |
| `P-C3-final.md` | C3 动作 1：定稿计划 | 干活 agent（主会话） |
| `P-C3-review.md` | C3 动作 2：换模型的新窗口里审查 | 审查 agent（另一个模型家族） |
| `P-C3-adopt.md` | C3 动作 3：回到第一个会话采纳意见 | 干活 agent（回到第一个会话） |
| `P-C4-intake.md` | C4 动作 1：写 `docs/intake-checklist.json`（唯一手写源），校验后生成 `docs/intake-checklist.md` | 干活 agent（主会话） |
| `P-C4-accept.md` | C4 动作 2：生成 `docs/acceptance-script.md` | 干活 agent（主会话） |
| `P-E1b-gap.md` | E1b 动作 1：另一家只读审计地基的契约缺口 | 审计 agent（另一个模型家族） |
| `P-E1c-negative.md` | E1c 动作 4：另一家只读写"刻意错误的行为" | 反例设计 agent（另一个模型家族） |
| `P-C4-samples.md` | C4 动作 3：为关键假设补合成样例、写契约冒烟 | 干活 agent（主会话） |
| `P-C5-schedule.md` | C5 动作 1：首次配置排程；E 结束、F1 第一轮之后重跑也用它 | 干活 agent（主会话） |
| `P-D1-config.md` | D1 动作 1：新会话里逐项配凭据并冒烟 | 干活 agent（新开会话） |
| `P-D2-privacy.md` | D2 动作 1：推送前隐私扫描之后的人工复看 | 干活 agent（主会话） |
| `P-F2-fix.md` | F2 动作 3：每条问题一个 fix 分支 | 干活 agent |
| `P-G1-skin.md` | G1 第 1 层：本地试装皮肤（不走 Cezar） | 干活 agent（本地会话） |

## 二、自拟提示词（4 条，非手册原文）

手册在这几处要求 AI 干活，但没给提示词，所以补上。它们**只是草稿，需要项目一的真实数据来验**。

| 文件 | 用在哪一步 | 使用者 |
|---|---|---|
| `P-B1-explore.md`（自拟） | B1 动作 5：需求写进文件后问你先头脑风暴还是直接开始；选头脑风暴就在对话里先问一件真事，再给 2～3 个很不一样的小画面挑着聊，要比较时才开一页短填写页，你说收再进 C1（以后想再发散也用它） | 干活 agent（主会话） |
| `P-D3-write.md`（自拟） | D3 动作 4；A2 动作 1 备模板也用它：写工作流图、脚本、提示词 | 干活 agent（主会话，新开） |
| `P-F2-report.md`（自拟） | F1 批次收尾（`final-report` 的汇总步骤）和 F2 动作 1 | 干活 agent 写报告，你读 |
| `P-G3-retro.md`（自拟） | G3 动作 1：复盘并出回写草案 | 干活 agent 出草案，你逐条批准 |

## 三、基础设计

- `P-hero-image.md` 用于缺合适首页主图的项目。先根据项目简介生成一张，核对桌面和手机效果。

## 四、会话提示词模板（在 `.ai/prompts/`，由脚本生成，不直接复制）

| 模板 | 什么时候用 | 怎么生成 |
|---|---|---|
| `session-module-fix.md` | 另开会话做某个板块的返修 | `node .ai/bin/session-prompt.mjs module-fix <板块ID>` |
| `session-foundation-fix.md` | 另开会话做地基修订 | `node .ai/bin/session-prompt.mjs foundation-fix` |
| `session-reviewer.md` | 另开会话审查一个 PR | `node .ai/bin/session-prompt.mjs reviewer --pr <编号> --author-family <作者家族>` |

## 不是提示词的

- `docs/fix-entry.md` 是返修入口的说明文档（你怎么说问题、五步怎么走），放在 `docs/`，不在本目录。它在 F2 里配合 `P-F2-fix.md` 使用，但自己不是提示词。
