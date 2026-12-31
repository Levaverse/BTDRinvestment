# 板块 prices 决策记录

## 2026-12-31 第 5 次尝试：受阻（工作树测试环境未备好）

**状态：** blocked（环境问题，不是 prices 代码缺陷；本板块代码未改）

**错误：** Cezar `setup` 步骤里 `.ai/bin/pool.sh prepare` 调用 `node scripts/check-stage0.mjs --env-file <测试环境文件>` 失败：

```
STAGE0 DEBUG_TOKEN 要有至少 16 个字符的测试值
STAGE0 MOCK_SESSION_SECRET 要有至少 32 个字符的测试值
STAGE0 problems=2
```

**定位：**
- `CEZAR_WORKTREE_ENV_FILE` 未设置，项目副本根目录也没有 `.env.local`，所以 `pool.sh prepare` 用的是默认路径 `~/secrets/BTDRinvestment.env.local`（存在，权限 600）。
- 对这个文件单独运行 `node scripts/check-stage0.mjs --env-file ~/secrets/BTDRinvestment.env.local`，报出同样两条问题：`DEBUG_TOKEN` 和 `MOCK_SESSION_SECRET` 的测试值缺失或太短（只核对了变量名和长度检查结果，没有读取或打印任何值）。
- 因为 prepare 失败，工作树里没有 `.env.local`，后续 verify 和 e2e 都跑不了。

**已尝试：**
1. 核对了 `pool.sh` 的三个候选来源（`CEZAR_WORKTREE_ENV_FILE`、`~/secrets/<项目>.env.local`、副本根目录的 `.env.local`），确认用的是哪个文件。
2. 在当前工作树对该文件重跑校验，结果相同，可以确定原因。
3. 没有改代码：这个文件在授权的可写路径之外，是维护者的密钥文件；AI 不读、不写、不生成密钥值（`authorizations.md` 中"永远不允许"一节，以及 `must-human.md` ⑤）。

**下一步（维护者在自己的终端里做）：**
- 在 `~/secrets/BTDRinvestment.env.local` 里填上 `DEBUG_TOKEN`（至少 16 个字符）和 `MOCK_SESSION_SECRET`（至少 32 个字符）两个测试值，例如用 `openssl rand -hex 32` 生成；保持 `chmod 600`。`DEBUG_TOKEN` 要和仓库 secret、Vercel Preview 里的同名值一致（见 `.env.example`）。
- 运行 `node scripts/check-stage0.mjs --env-file ~/secrets/BTDRinvestment.env.local`，确认输出 `STAGE0 problems=0`。
- 然后重新开始本板块的这次尝试（从 `setup` 步骤开始）。prices 代码这边不需要改动。
