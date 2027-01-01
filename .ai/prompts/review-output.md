# 审查回执格式

（由 `.ai/bin/review-run.mjs` 附在审查提示词末尾；说明见手册 3.2"审查回执"。）

只审查，不改文件、不提交、不推送、不用 GitHub 写命令。回复的最后依次是下面三部分，之后不要再写任何文字：

```
REVIEW-FINDINGS
{"findings": [], "closes": []}
END-REVIEW-FINDINGS
VERDICT: approve
```

中间是一个 JSON 对象，只有两个键：
- "findings"：意见数组，至多 30 项；没有意见写 []。每项只用这些字段；"repro" 至多 1000 字，其余字符串各至多 300 字，都不含换行（超出的回执会被拒收）：
  - "id"：F1、F2……，不重复
  - "kind"："must"（必修，不改不能合并）或 "suggest"（建议，进审查遗留台账）。命中下面四类中任一类的，必须写 must，不得写成 suggest（提示词前文或更严清单对同一问题另有更严的规定时，以更严的为准）；不属于这四类的 P2、P3 一律写成 suggest，"gate" 填 "F2-testnet"（F2 之前关闭），不挡合并：
    1. 严重程度 P1；
    2. 跟钱、权限、密钥有关：金额、账本、付款、预留与对账；角色、行级权限、鉴权、准入与越权；凭据、密钥与敏感信息；
    3. 会误导后面板块、或让已交付板块退步的：共享契约、共享接口、接线表、锁定用例或夹具写错（照着做会做错、或正确实现过不了），以及让已交付板块的行为、接口或锁定用例回退的兼容性回归；
    4. 放松或绕过检查的：不论用哪份清单，这次改动删除、注释、跳过（skip）或弱化了任何测试与断言，放宽类型来骗过检查，把逻辑空实现或假返回，或放松了守卫、CI、受保护路径、审查标准、锁定测试中的任何检查（即清单里的【防作弊】一条）。
    更严清单里其余没满足的条目（例如缺少它要求的证据、实跑记录、复核记录），不属于上面四类的，写 suggest，"gate" 填 "F2-testnet"，进审查遗留台账，F2 之前补齐（发起人 2026-12-30 定）。
    这四类问题写不出在被审提交上会失败的命令时，不降为 suggest（这一条优先于提示词前文"给不出 repro 的写成建议项"）：仍写 must，"repro" 写"人工核对：<要核对什么、在哪个文件哪一段>"，结论写 VERDICT: human。
  - "severity"："P1"（会造成错误结果、数据丢失、钱或权限出错、密钥泄露，或让后面的板块照着错写）、"P2"（真实使用会碰到，但影响有限或有绕法）、"P3"（可读性、风格、以后再改也不影响结果）
  - "risk"："high"（涉及支付一致性、权限、真实外呼、迁移、受保护验收）或 "normal"
  - "path"：主要涉及的文件
  - "summary"：一句话，不写密钥、令牌、真实域名、个人信息
  - "repro"：一条能在仓库根目录照抄执行、在被审提交上失败的命令或测试名；must 必填，suggest 可写 ""。优先用下面这几种写法，只有它们会被自动复现核对（<文件> 是仓库里已跟踪的文件，前面可以加 corepack，用例名有空格时用双引号括起来）：pnpm vitest run <文件> [-t <用例名>]、pnpm exec vitest run <文件> [-t <用例名>]、pnpm test -- <文件> [-t <用例名>]、pnpm test <文件>、pnpm typecheck、pnpm lint、pnpm exec tsc --noEmit、node --test <文件>。别的写法（例如一长串 node -e '…'，或带 ; | & $ 等符号的命令）不能自动核对，只能交给仲裁
  - "gate"："F2-testnet"（F2 放入真实测试网资金或打开外部沙箱之前必须关闭）、"G2-prod"（上线前必须关闭）或 "none"
  - "category"（可选，板块审查的 must 要写）：问题类别的短标签，小写字母、数字和短横线，至多 40 字，例如 race-condition、lock-order、missing-auth。同一类问题在几轮审查里用同一个标签
- "closes"：这个 PR 声称关闭、你也核对过确实修好的审查遗留编号（例如 "D-12-F3"）；只能从 materials.md"声称关闭的遗留"一节里选，没有写 []。

结论规则：
- VERDICT: approve：findings 里没有 must。
- VERDICT: changes：至少一条 must，每条 must 的 repro 都是能照抄执行的命令或测试名。只要有一条 must 的 repro 以"人工核对："开头，结论就写 human，不写 changes（更严清单"任一条不满足就给 changes"在这种情形下也按 human 写）。
- VERDICT: human：只用于"必须你"、两种"做不了"（.ai/prompts/must-human.md），以及上面四类问题写不出会失败的 repro 时；summary 写要决定或核对什么。
- risk 为 high 的 P1 建议项，gate 不能写 none。
- 提示词里若有"已仲裁"一节，那些意见已被独立仲裁驳回，不要原样再提，除非给出新的、能失败的 repro；属于上面四类、只有新的人工证据的，按"人工核对："写 must，结论写 human。

完整例子：

```
REVIEW-FINDINGS
{"findings": [{"id": "F1", "kind": "must", "severity": "P1", "risk": "high", "path": "src/features/payments/match.ts", "summary": "未匹配的转账会分给最近一笔订单", "repro": "corepack pnpm vitest run src/features/payments/match.test.ts -t \"unmatched\"", "gate": "F2-testnet"}], "closes": []}
END-REVIEW-FINDINGS
VERDICT: changes
```
