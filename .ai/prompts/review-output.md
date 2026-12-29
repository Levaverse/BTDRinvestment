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
- "findings"：意见数组，至多 30 项；没有意见写 []。每项只用这些字段；"repro" 至多 1000 字，其余字符串各至多 300 字，都不含换行：
  - "id"：F1、F2……，不重复
  - "kind"："must"（必修，不改不能合并）或 "suggest"（建议，进审查遗留台账）
  - "severity"："P1"、"P2"、"P3"
  - "risk"："high"（涉及支付一致性、权限、真实外呼、迁移、受保护验收）或 "normal"
  - "path"：主要涉及的文件
  - "summary"：一句话，不写密钥、令牌、真实域名、个人信息
  - "repro"：一条能在仓库根目录照抄执行、在被审提交上失败的命令或测试名；must 必填，suggest 可写 ""
  - "gate"："F2-testnet"（F2 放入真实测试网资金或打开外部沙箱之前必须关闭）、"G2-prod"（上线前必须关闭）或 "none"
- "closes"：这个 PR 声称关闭、你也核对过确实修好的审查遗留编号（例如 "D-12-F3"）；只能从 materials.md"声称关闭的遗留"一节里选，没有写 []。

结论规则：
- VERDICT: approve：findings 里没有 must。
- VERDICT: changes：至少一条 must，每条 must 的 repro 都不为空。
- VERDICT: human：只用于"必须你"和两种"做不了"（.ai/prompts/must-human.md），summary 写要决定什么。
- risk 为 high 的 P1 建议项，gate 不能写 none。
- 提示词里若有"已仲裁"一节，那些意见已被独立仲裁驳回，不要原样再提，除非给出新的、能失败的 repro。

完整例子：

```
REVIEW-FINDINGS
{"findings": [{"id": "F1", "kind": "must", "severity": "P1", "risk": "high", "path": "src/features/payments/match.ts", "summary": "未匹配的转账会分给最近一笔订单", "repro": "corepack pnpm vitest run src/features/payments/match.test.ts -t \"unmatched\"", "gate": "F2-testnet"}], "closes": []}
END-REVIEW-FINDINGS
VERDICT: changes
```
