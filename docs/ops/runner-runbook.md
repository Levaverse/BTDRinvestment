# 生产 runner 运行手册

> 地基交付（docs/plan.md 第 3 节"生产 runner"、1.3 到 1.6、第 11 节）。这里只写变量名和步骤，**不写任何密钥、连接串、账号、邮箱、服务器地址或所在地区**。
> 所有命令都在 runner 服务器上以 root（`sudo`）运行；脚本在 `scripts/runner/`，部署后的路径是 `/opt/btdr/current/scripts/runner/`。

## 1. 布局

| 东西 | 位置 | 所有者与权限 |
|---|---|---|
| 代码仓库（只用来取提交） | `/opt/btdr/repo` | root，`agent` 只读 |
| 每个部署的版本 | `/opt/btdr/releases/<提交号>`；当前版本 `/opt/btdr/current`，上一个 `/opt/btdr/previous` | root，别人只读 |
| 密钥与配置 | `/etc/btdr-runner/runner.env` | root，600；systemd 读出后交给 runner |
| 发起人的核对记录 | `/etc/btdr-runner/evidence.json` | root，600 |
| runner 自己的状态 | `/var/lib/btdr-runner`（含限速冷却文件 `rate-limits.json`，见第 6 节） | `btdr-runner`，750 |
| 备份 | `/var/backups/btdr-runner`（`BACKUP_DIR`；不能放在 runner 的状态目录下） | root，700；它和每一级上级都归 root，runner 写不了（`check-isolation.sh` 核对） |
| Codex 用户的家目录与登录 | `/var/lib/btdr-codex`（`.codex/` 只有它自己能读） | `btdr-codex`，700 |
| Codex 启动脚本 | `/usr/local/libexec/btdr-codex-exec`（外层，`CODEX_LAUNCHER`）、`/usr/local/libexec/btdr-codex-inner`（内层） | root，755 |
| sudo 规则 | `/etc/sudoers.d/btdr-codex`：`btdr-runner` 只能以 `btdr-codex` 运行内层脚本这一条 | root，440 |
| systemd | `btdr-runner.service` + `.timer`（每 5 分钟一轮）、`btdr-backup.service` + `.timer`（美东 21:00） | root |

用户：`btdr-runner`（跑任务）、`btdr-codex`（只跑 `codex exec`），两者和 `agent` 没有共同的组（plan 1.6）。

旧版本把备份放在 `/var/lib/btdr-runner/backups`：那里 runner 可写，里面的文件不再可信。`install.sh` 发现它时会提示；由发起人核对校验值后决定搬到 `/var/backups/btdr-runner` 还是删掉。

## 2. 安装（一次）

1. 系统先装好 Node（与 `package.json` 的 `engines` 一致）和 corepack。root 和 `btdr-runner` 的 `PATH` 里都要有 `node`：备份和恢复经 `scripts/runner/pg-env.mjs` 把连接串拆成 `PG*` 变量交给 `psql`、`pg_dump`，root 和 runner 两种身份都会调用它。
2. `sudo CODEX_VERSION=<D1 冒烟验过的版本> REPO_URL=<仓库克隆地址> scripts/runner/install.sh`。它装 `git`、`postgresql-client`、`age`，建两个用户和上表的目录，把 `/proc` 改为 `hidepid=invisible` 挂载，装 Codex 命令行、启动脚本、sudo 规则和 systemd 单元。可以重复运行。
3. 填 `/etc/btdr-runner/runner.env`（每行 `变量名=值`，文件保持 root 600）。要填的变量见第 6 节。
4. 以 `btdr-codex` 登录 ChatGPT 一次（脚本不碰登录）：`sudo -u btdr-codex -H bash -lc 'CODEX_HOME=~/.codex ~/.local/bin/codex login'`，选设备码方式（以所装版本的 `codex login --help` 为准），在浏览器里确认。
5. 运行 `sudo scripts/runner/check-isolation.sh`，每项都是 `PASS`、最后一行 `ISOLATION PASS` 才继续。
6. 首次部署：`sudo scripts/runner/deploy.sh <main 上的提交号>`（`--first-start` 仍接受，但不再改变检查内容；每次部署都按同样的条件核对）。它先跑隔离检查，确认提交号在 `origin/main` 上、不早于跟投回退下限，停 runner（停不下来就拒绝），取出代码装依赖，再核对六个板块已交付、`evidence.json` 的 `migration` 就是这次的提交号，通过后以 `watch` 启动定时器，然后等 runner 自己发出的成功心跳（心跳任务只在本轮应跑任务都成功后才发），最多 `HEARTBEAT_WAIT_MINUTES` 分钟（默认 75）。启动后心跳变绿才算部署成功；超时就停 runner 并拒绝，按第 5 节"回退"处理。

## 3. 核对记录 `evidence.json`

有些条件只能由发起人确认（演练、真实核对）。确认后在 `/etc/btdr-runner/evidence.json` 里写通过日期；`set-mode.sh`、`set-follow.sh` 读它。没写的一律当作没通过。

```json
{
  "migration": "<生产迁移收据里的 40 位提交号，等于当前部署的提交号>",
  "V-2": "YYYY-MM-DD",
  "replay-and-scenarios": "YYYY-MM-DD",
  "restore-drill": "YYYY-MM-DD",
  "heartbeat-drill": "YYYY-MM-DD",
  "V-11": "YYYY-MM-DD"
}
```

授权（plan 第 16 节第 1 到 4 行）抄进 `docs/ops/authorizations.md` 的授权表时，"编号"一格写 `P16-1` 到 `P16-4`；"撤销日期"一格有内容就当作已撤销。脚本还核对每一行的内容对得上第 16 节（不对就当作没有这一行）："授权对象"写 `runner`；"所需最小权限"写"交易密钥"；"资源范围"写 BTDR（`P16-4` 也可以写"跟投"），不能写"测试"；"上限"写出金额；"操作"分别含"自动买入"（`P16-1`）、"试单"（`P16-2`，上限不超过 30）、"赎回"（`P16-3`）、"V-11"或"全链路"（`P16-4`，上限不超过 30）。生效日期 ≤ 今天 < 到期日。脚本只认 `main` 上的这一份：每次先 `git fetch origin main`，再读 `origin/main:docs/ops/authorizations.md`；取最新失败或文件不在就当作没有授权，不退回读发布目录里的副本。

## 4. 日常操作

| 要做什么 | 命令 | 说明 |
|---|---|---|
| 看状态 | `sudo scripts/runner/run-as-runner.sh node_modules/.bin/tsx --conditions=react-server src/runner/admin.ts status` | 模式、暂停、跟投开关、部署提交号、心跳、shadow 干净天数、试单 |
| 暂停 | `sudo scripts/runner/set-pause.sh buy <理由>` 或 `… all <理由>` | 和网页"暂停全部交易"写同一个状态；只能升级 |
| 恢复 | 网页"暂停与恢复"页，输入动态码 | 服务器上没有恢复命令（plan 1.5） |
| 切模式 | `sudo scripts/runner/set-mode.sh <watch\|shadow\|trial\|live> [理由]` | 只能一级一级往上，条件不满足就列出原因并拒绝；往下随时可以。切 `trial`、`live` 前自动跑隔离检查 |
| 打开真实下单闸 | 切到 `trial` 或 `live` 之后，在 `runner.env` 里设 `ALLOW_MAINNET=true` | 脚本不替你打开；切回 `watch`、`shadow` 时脚本会把它设回 `false` |
| 跟投开关 | `sudo scripts/runner/set-follow.sh <off\|test\|on> [理由]` | `off` 随时可以；`test` 只给 V-11；`on` 要 `live`、V-11 通过、授权第 3、4 行 |
| V-2 币安只读核对 | `sudo scripts/runner/run-as-runner.sh node scripts/runner/binance-readonly-check.mjs` | 只读；末行 `V-2 RESULT readable` 才算通过；股数一行决定 `POSITION_SOURCE` |
| 看 runner 日志 | `journalctl -u btdr-runner.service --since today` | 只有任务名、状态和简短原因 |

## 5. 升级、回退、备份与恢复

**升级**按 plan 第 11 节的顺序：发布 PR 合进 `main` → `systemctl stop btdr-runner.timer` 并 `sudo scripts/runner/backup.sh` → 从 `main` 手动触发 `migrate.yml` 的 `production` 模式，填同一个提交号，把收据里的提交号写进 `evidence.json` 的 `migration`（每次部署都要写，没有新迁移的发布也一样：`deploy.sh` 要求它等于这次的提交号） → Vercel 正式部署同一提交、`prod-readonly.yml` 通过 → `sudo scripts/runner/deploy.sh <提交号>`（以 `watch` 启动）→ 查清未了结订单、对账通过后用 `set-mode.sh` 恢复原来的模式。跟投开关是开着的，第一步之前先 `set-follow.sh off`，最后再打开。

**回退**：`sudo scripts/runner/rollback.sh [提交号]`，以 `watch` 运行。`runner.env` 里的 `FOLLOW_ROLLBACK_FLOOR` 是跟投回退下限；一旦有人存过钱，脚本拒绝回退到它之前的版本。

**备份**：定时器每天 21:00（美东）运行 `backup.sh`：以后台角色导出 live 数据（只含数据，只导出业务 schema `business_prod`，不含迁移工具的两张账本），用 `BACKUP_PUBLIC_KEY`（age 公钥）加密，存进备份目录并写校验值，保留 90 份。私钥由发起人保管，不放服务器。

**恢复**：
1. 停 runner：`systemctl stop btdr-runner.timer btdr-runner.service`。
2. 准备隔离库（不能是正式库），用 `migrate.yml` 或本机复验流程建好表结构；再用隔离库的库主执行一次 `alter database <隔离库名> set btdr.restore_target = 'isolated';`（新连接才生效）。`restore.sh` 只认带这个标记、且正式库读得到并不带标记的目标，不比主机名（同一个库的直连和池化主机名不同）。正式库永远不设这个标记。
3. `sudo scripts/runner/restore.sh <备份文件> <私钥文件>`，在提示下输入隔离库的连接串（不回显）。不要写成 `sudo RESTORE_DATABASE_URL=… restore.sh`：那样连接串会出现在 sudo 的命令行上，进程列表看得到。私钥文件从发起人自己的介质读，用完不留在服务器上。
4. 在隔离库里和交易所核对成交、挂单、余额，补核备份之后的充值、赎回、付款单和链上付款；有差异就保持全停，跟投开关保持关闭。
5. 发起人确认后覆盖正式库：先确认 `systemctl is-active btdr-runner.timer btdr-runner.service` 两个都是 `inactive`（`deactivating`、查询出错都不算，脚本会拒绝），再 `sudo scripts/runner/restore.sh <备份文件> <私钥文件> --overwrite-production`，在提示下输入正式库的库主连接（不回显），再输入目标库名。脚本核对目标就是 runner 配置的正式库（库名、oid、实例启动时间三项与 `WORKER_LOCK_DATABASE_URL` 读到的完全相同，且不带隔离库标记），并在灌回数据的同一个事务里把 live 设成全停、跟投关闭，记暂停原因 `restored-from-backup`。
6. 全停已由恢复脚本写好（再跑一次 `set-pause.sh all 恢复备份后` 也无妨），`systemctl start btdr-runner.timer`，再核对一次，发起人用动态码恢复。

## 6. 换密钥与变量

`runner.env` 里的变量（含义见 `src/lib/env/spec.ts`，`.env.example` 由它生成）：

`WORKER_DATABASE_URL`、`WORKER_LOCK_DATABASE_URL`、`ADAPTER_MODE=real`、`NEXT_PUBLIC_PRIVY_APP_ID`（Privy 应用编号，不是密钥；批准跟投查用户、核验赎回签名都要它）、`PRIVY_VERIFICATION_KEY`、`OWNER_PRIVY_USER_ID`、`PRIVY_APP_SECRET`、`FOLLOW_TEST_PRIVY_USER_ID`、`CHAIN_RPC_URLS`、`SEC_CONTACT_EMAIL`、`TIINGO_TOKEN`、`ALPACA_KEY`、`ALPACA_SECRET`、`ANTHROPIC_API_KEY`、`MAIL_USER`、`MAIL_APP_PASSWORD`、`NOTIFY_TO`、`HEARTBEAT_URL`、`BINANCE_READ_KEY`、`BINANCE_READ_SECRET`、`BINANCE_TRADE_KEY`、`BINANCE_TRADE_SECRET`（进 `trial` 前才建）、`TOTP_SECRET`、`BACKUP_PUBLIC_KEY`、`ALLOW_MAINNET`、`TRADING_MODE`、`POSITION_SOURCE`、`FOLLOW_ROLLBACK_FLOOR`。`RUNNER_ENV`、`RUNNER_REVISION`、`TRADING_MODE` 由脚本维护；`CODEX_LAUNCHER`、`RATE_LIMIT_STATE_FILE`（`/var/lib/btdr-runner/rate-limits.json`）在 systemd 单元里写死。

`RATE_LIMIT_STATE_FILE` 存各服务商的限速冷却截止时间（429 的 `Retry-After` 可能长过一轮，runner 每轮是新进程，靠它跨轮保留）。删掉这个文件就清空所有限速冷却：只在确认服务商已解除限速时做。

换一个密钥：
1. `set-pause.sh all 换密钥`（换交易所密钥时必须；换别的可以省）。
2. 在服务商处建新密钥（交易所密钥：绑定 IP，关掉提现、内部划转、万向划转、杠杆、合约）。
3. 编辑 `runner.env` 换值，确认仍是 root 600。
4. 换交易所只读密钥后重跑 V-2；换交易密钥后跑 `check-isolation.sh`。
5. 在服务商处删掉旧密钥；网页上用动态码恢复。

## 7. 发布记录

每次发布记一行（plan 第 11 节）。四个值是同一个提交；第一个带跟投表和查账、赎回、核销代码的版本在"备注"里标"跟投回退下限"，并把它写进 `runner.env` 的 `FOLLOW_ROLLBACK_FLOOR`。

| 日期 | `main` 合并提交 | 迁移收据 | Vercel 部署编号 | runner 部署的提交号 | 备注 |
|---|---|---|---|---|---|
