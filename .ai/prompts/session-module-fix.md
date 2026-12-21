# 返修会话（module-fix）：板块 {{module}}

这份提示词由 `node .ai/bin/session-prompt.mjs` 在 {{generatedAt}} 生成。里面不写分支号、提交号、基线和档位，开工时现查。

**先读**
1. `AGENTS.md`、`{{stateDir}}/current.md`（总状态，只读）和它列出的文件。
2. 运行 `node .ai/bin/status.mjs`，看一行状态（细节加 `--json`）。
3. 运行 `node .ai/bin/claim.mjs list`，确认没有别的会话在改 `{{module}}`；有就停下告诉使用者。

**开工**
- 认领：`node .ai/bin/claim.mjs claim --kind fix --module {{module}} --holder session:<你的会话名>`。它输出一行 JSON：分支用其中的 `branch`，基线用其中的 `base`，认领编号用其中的 `claimId`；退出码 3 表示名额满或已被占，停下告诉使用者。不用任何旧消息里的分支号或提交号。
- 状态文件：只写 `{{stateDir}}/sessions/<认领编号>.md`（覆盖写自己的进度、待验项、下一步），不改 `current.md` 和别的会话的文件；日志在 `{{stateDir}}/log.md` 末尾追加一行。
- 可写路径（生成时 `origin/main` 上 `docs/modules.json` 的快照；开工时用 `git show origin/main:docs/modules.json` 现查为准）：
{{writablePaths}}
- 开 PR 时描述第一行写 `<!-- author-family: <你的家族：Codex 写 openai，Claude Code 写 anthropic> -->`。

**禁止**
- 合并只用 `bash .ai/bin/merge-pr.sh <PR 编号>`，不用 `gh pr merge`（尤其不带 `--admin`），不直接调合并接口。
- 不为追赶基线而合基线、重推；只有 `node .ai/bin/overlap.mjs` 报告与你改的文件重叠时才同步（手册第 7 节）。
- 不改受保护路径（`.github/protected-paths.txt`）和其他板块的文件；需要地基改动的，写进 `docs/decisions/{{module}}.md` 和 PR 的"需要地基变更"，停下告诉使用者。
- 不 rebase，不强推，不用 `--no-verify`。

**审查**：`verify`、`guard`、`e2e`、`Vercel` 全绿后运行 `node .ai/bin/review-run.mjs review <PR 编号> --author <你的家族> --wait-minutes 8`。退出码：0 通过，去合并；5 还在后台运行，原样再运行同一条（累计 60 分钟仍是 5 就停下告诉使用者）；10 要修改，先运行 `node .ai/bin/review-run.mjs repro <PR 编号> --wait-minutes 8`，0 就照 `local/review/<任务>/latest.md` 修，10 再运行 `node .ai/bin/review-run.mjs arbitrate <PR 编号> --author <你的家族> --wait-minutes 8`（0 去修，10 回到审查，11 停下）；11、12、20、21 停下告诉使用者，把输出最后几行贴给他。

**合并**：`bash .ai/bin/merge-pr.sh <PR 编号>`。0 已合并；5 等一会儿原样再运行；6 要使用者合并，停下告诉他；其他停下告诉使用者。

**汇报**（做完或卡住时）
- 更新自己的状态文件，在日志追加一行。
- 释放认领：`node .ai/bin/claim.mjs release --id <认领编号> --reason "<一句话>"`。
- 最后在对话里打印：`EVIDENCE module-fix {{module}} <merged|blocked|needs-human> pr=<编号> sha=<提交号> note=<一句话>`
