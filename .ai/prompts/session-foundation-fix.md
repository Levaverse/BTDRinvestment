# 地基修订会话（foundation-fix）

这份提示词由 `node .ai/bin/session-prompt.mjs` 在 {{generatedAt}} 生成。里面不写分支号、提交号、基线和档位，开工时现查。

**先读**
1. `AGENTS.md`、`{{stateDir}}/current.md`（只读）和它列出的文件；手册 F2"出错怎么办"表和 3.1c。
2. 运行 `node .ai/bin/status.mjs` 和 `node .ai/bin/claim.mjs list`。

**开工**
- 认领：`node .ai/bin/claim.mjs claim --kind fix --module foundation --holder session:<你的会话名>`，分支、基线、认领编号取它输出的 `branch`、`base`、`claimId`；退出码 3 停下告诉使用者。
- 状态文件：只写 `{{stateDir}}/sessions/<认领编号>.md`；日志在 `{{stateDir}}/log.md` 末尾追加一行。
- 改动要能被 `release-preview` 认出类别：只改 `src/lib/database.types.ts`（类型同步）；只追加一份 `<时间戳>_foundation_<名>.sql`（追加式地基迁移）；只修改 1 到 3 个锁定验收或夹具文件（锁定测试勘误）；删表、删列只用单独一份声明过的 `_destructive_` 迁移（附录 B.5）；其余地基修订审查通过后由合并入口按改动路径生成批准记录。开 PR 后运行 `node .github/scripts/release-preview.mjs --pr <编号>` 看类别和缺的证据。
- 开 PR 时描述第一行写 `<!-- author-family: <你的家族> -->`。

**禁止**
- 不改 `.github/`、`.ai/`（那是改护栏，走 `main`，见 F2）；不改交付开关 `e2e/acceptance/delivered/`。
- 不夹带板块业务逻辑；能拆回板块返修的拆回去（`.ai/prompts/strict-review.md` 的 S5）。
- 合并只用 `bash .ai/bin/merge-pr.sh <PR 编号>`，不用 `gh pr merge`，不直接调合并接口。
- 不 rebase，不强推，不用 `--no-verify`。

**审查**：`verify`、`e2e`、`Vercel` 结束后（这类 PR 守卫为红是预期的）运行 `node .ai/bin/review-run.mjs review <PR 编号> --author <你的家族> --wait-minutes 8`；必须另一家族审查，清单轻重由脚本按改动算（类型同步、追加式迁移用普通清单，其余用更严清单）。退出码同返修会话：0 去合并；5 原样再运行；10 先 `repro`、再按需 `arbitrate`；11、12、20、21 停下告诉使用者。

**合并**：`bash .ai/bin/merge-pr.sh <PR 编号>`。0 已合并；5 等一会儿再运行（包括它在生成批准记录、等审查；极简档合并之后还要追加批准记录，输出 `approval-record-pending` 时 PR 已经合了，原样再运行同一条等记录落地，不要重开 PR）；6 要使用者合并（高保障档），停下告诉他；1 按输出的原因修或停下（`reason` 为 `approval-record-conflict` 时关闭这个 PR、从当前头另开新 PR，不要重复运行批准记录）。

**汇报**
- 更新自己的状态文件，在日志追加一行；`node .ai/bin/claim.mjs release --id <认领编号> --reason "<一句话>"`。
- 最后打印：`EVIDENCE foundation-fix foundation <merged|blocked|needs-human> pr=<编号> sha=<提交号> note=<一句话>`
