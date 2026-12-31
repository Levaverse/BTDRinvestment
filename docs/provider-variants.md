# 外部服务的关键假设（C2 动作 6）

> 只查了官方文档、SDK 类型定义和本机已有的存档，没有登录控制台，没有调用需要账号的接口。读取日期都是 2026-12-22，除非另有说明。
> "期望"一栏写程序遇到这种情况怎么做。涉及资金、身份、签名而文档没说清的，一律按更严的做。
> "上线前只读核对"指开发 `trading` 之前，用只读密钥在生产服务器上查一次（`docs/plan.md` 第 10 节 V-2）。标"试单"的在 `trial` 阶段核对。这两类排不进手册的 D1、E3、F2，因为真实账户只在生产服务器上能用。
> 每节末尾的"合成样例"是手写的假数据，供离线测试用，形状按文档推断，**不代表真实返回**。小节里的数组样例表示逐个取值代入。

## 1. 币安美股（下单、查单、账户）

> 2026-12-22 替换原来的 Bitget 一节（草案 T20）。
> 读过的资料：官方文档 stocks-trading 下的 trade、account、market-data、tokenized、user-streams 页，general-info、error-code，钱包的 asset 和 api-key-permission 页（都来自网页工具摘要）；官方 SDK `@binance/stocks` 1.2.2 的类型定义（读了原文，没有运行）。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| BN-01 | 全部接口 | 错误的形状 | 失败返回 `code` 和 `msg`；参数错误是负数码，业务错误是 `486xxx` | HTTP 200 且字段齐全才接受；其他一律当失败 | 错误码页（**未读全**，来自摘要） | — | 成功时有没有外层包装 | 上线前只读核对 | trading |
| BN-02 | 全部私有接口 | 签名 | 请求头 `X-MBX-APIKEY`；毫秒 `timestamp`；`recvWindow` 默认 5000，最大 60000 | 用官方 SDK 签名，`recvWindow` 用 5000；被拒就停，不换写法重试 | general-info | SDK 类型写明上限 60000 | 真实返回 | 上线前只读核对 | trading |
| BN-03 | `GET /sapi/v1/account/apiRestrictions` | 密钥权限 | `ipRestrict`、`enableWithdrawals`、`enableInternalTransfer`、`permitsUniversalTransfer`、`enableMargin`、`enableFutures` 等，**没有股票权限** | `ipRestrict` 必须为真，其余五项必须为假；缺字段也拒绝启动真实下单 | 密钥权限页 | — | 股票下单要开哪一项权限：**待验** | 上线前只读核对 | trading |
| BN-04 | `POST /sapi/v1/equity/account/disclaimer` | 免责声明 | 返回 `success`；没签就下单报 `486410` | 发起人在 D1 签；runner 遇到 `486410` 就暂停，不代签 | account 页、错误码页 | SDK 类型一致 | 子账户能否签 | D1 | trading |
| BN-05 | `GET /sapi/v1/equity/market/exchangeInfo` | 交易规则 | `tradability` 为 `BUY_SELL`、`BUY`、`SELL`、`NONE`；未知标的返回空数组，不报错 | 只有 `BUY_SELL` 才买；空数组、缺字段都不下单；数量按 `stepSize`、`minQty`、`minNotional` 核对 | market-data 页 | SDK 类型一致 | `BTDR` 是否在列 | 上线前只读核对 | trading |
| BN-06 | `GET /sapi/v1/equity/market/quote` | 买一卖一 | 最多滞后约 5 秒；没有报价时返回**空内容**，不是 `null`；没有时间字段 | 空内容、缺一边、数量为 0、买价不低于卖价，都不下单 | market-data 页 | SDK 类型确认没有时间字段 | 停牌时的样子 | 上线前只读核对 | trading |
| BN-07 | `POST /sapi/v1/equity/order/place` | 必填组合 | 限价单要 `price`、`quantity`、`tradingSession`，不许带 `notional` | 固定 `LIMIT`、`DAY`、`RTH`、`quoteAsset=USDC`、`walletType=CARD`，整股，价格 2 位小数 | trade 页 | SDK 的组合表一致 | — | 试单 | trading |
| BN-08 | 同上 | `tokenize` | 默认 `true`；标的不支持代币化时忽略 | 每次明写 `false`；余额里出现代币就暂停 | trade 页 | SDK 说明一致 | — | 试单 | trading |
| BN-09 | 同上 | `clientOrderId` | `^[a-zA-Z0-9-_]{32,36}$`；重复报 `486449` | 由唯一键和第几次尝试推导；收到 `486449` 就去查那一单，不换号重下 | trade 页、错误码页 | SDK 格式一致 | 查重能保持多久，没写；所以主要靠自己的账本 | 试单 | trading |
| BN-10 | 同上 | 下单成功的含义 | `status` 为 `S` 或 `F`，写明不是订单状态 | `S` 只当作已受理，成交以查单为准；`F` 也要查一次单 | trade 页 | SDK 说明一致 | `F` 时有没有 `orderId` | 试单 | trading |
| BN-11 | 同上 | 结果未知 | `-1006`、`-1007`：是否执行未知 | 按 `clientOrderId` 查单，绝不直接重下；网络超时同样处理 | 错误码页 | — | 股票接口是否真会返回这两个码 | 试单 | trading |
| BN-12 | `GET /sapi/v1/equity/order/detail` | 订单状态 | `NEW`、`ACCEPTED`、`PARTIALLY_FILLED`、`FILLED`、`CANCELED`、`EXPIRED`、`REJECTED` | 七种都接受；其他值按"待核实"，停止下单 | trade 页 | SDK 列出同样七种，但类型只标为字符串 | 查不到时返回什么 | 试单 | trading |
| BN-13 | 同上 | 数量、均价、费用 | 字符串：`filledQty`、`avgFilledPrice`、`fee`（美元）；没成交时均价为 `null` 或没有 | 按十进制字符串解析；缺失不当 0 | trade 页 | SDK 类型一致，全部字段都标为可缺省 | 费用是不是从 USDC 余额里扣 | 试单 | trading |
| BN-14 | `POST /sapi/v1/equity/order/cancel` | 撤单 | 返回 `S` 或 `F`，不是订单状态；`486446` 表示撤单中仍可能成交 | 再查单到终态才入账 | trade 页、错误码页 | — | 撤单与成交同时发生时的结果 | 试单 | trading |
| BN-15 | `GET /sapi/v1/equity/trade/history` | 成交分页 | 必填起止时间；`rows` 加 `total`，每页最多 100；一笔成交一行，没有单笔费用 | 翻到取满 `total`；费用从订单里取 | trade 页 | SDK 类型一致 | 保留多久、一次最长跨度，没写 | 上线前只读核对 | trading |
| BN-16 | `POST /sapi/v1/asset/get-funding-asset` | 余额和持仓 | `asset`、`free`、`locked`、`freeze` 等；写着支持 "Stock Token" | USDC 从这里读。**能否读到股票持仓：待验**；读不到就用成交累计加余额核对 | wallet asset 页（**未读全**） | SDK 里没有持仓接口 | 是否返回 `EQ_BTDR` | 上线前只读核对 | trading |
| BN-17 | `GET /sapi/v1/equity/corp-action/history` | 拆股、分红 | 按时间倒序，用 `nextTime`、`nextId` 翻页 | 每天读一次；有新记录先暂停，等人工确认 | tokenized 页 | SDK 说明一致 | 没有持仓时返回什么 | 上线前只读核对 | trading |
| BN-18 | 全部接口 | 地区限制 | 被限制的地区返回 HTTP 451 | 立即停，不重试，不走代理，通知发起人 | 文档没写 | 实测：结果按访问 IP 而定，要在生产服务器上测（D1 生产服务器返回 200） | 生产服务器能否访问 | D1 | trading |
| BN-19 | 全部接口 | 限频 | 下单每分钟 200 次；超限 `-1003` | 我们远低于上限；遇到就停 5 分钟 | general-info、trade 页 | SDK 说明一致 | — | F2 | trading |

本服务没有查到可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`trading`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `bn-error-486410` | BN-01 | 反例 | 当失败。旧解析会失败：只看 HTTP 200 就当成功；修正后先看有没有 `code` | 适配器解析 |
| `bn-sign-rejected` | BN-02 | 反例 | 停止，不换写法重试 | Mock 响应 |
| `bn-key-ok` | BN-03 | 正例 | 允许继续检查 | 适配器解析 |
| `bn-key-field-missing` | BN-03 | 反例 | 缺 `permitsUniversalTransfer`，拒绝启动。旧解析会失败：把缺字段当假 | 适配器解析 |
| `bn-disclaimer-missing` | BN-04 | 反例 | 停买并通知，不代签 | Mock 响应 |
| `bn-rule-buy-sell` | BN-05 | 正例 | 可以买 | 适配器解析 |
| `bn-rule-sell-only` | BN-05 | 反例 | 不买，已确认的卖出仍可执行。旧解析会失败：只要查到标的就买 | 适配器解析 |
| `bn-rule-empty` | BN-05 | 反例 | 不下单 | 适配器解析 |
| `bn-quote-ok` | BN-06 | 正例 | 中间价 3.00 | 适配器解析 |
| `bn-quote-empty-body` | BN-06 | 反例 | 不下单。旧解析会失败：对空内容做 JSON 解析会抛错，或当成 `null` | 适配器解析 |
| `bn-order-limit` | BN-07 | 正例 | 请求体与此逐字段一致 | 单元测试 |
| `bn-order-with-notional` | BN-07 | 反例 | 发出前就拦下 | 单元测试 |
| `bn-tokenize-omitted` | BN-08 | 反例 | 缺 `tokenize`，发出前拦下。旧解析会失败：漏写就按默认 `true` 买成代币 | 单元测试 |
| `bn-duplicate-id` | BN-09 | 反例 | 查那一单，不换号重下 | Mock 响应 |
| `bn-place-accepted` | BN-10 | 降级 | 只记"已受理"，再查单。旧解析会失败：把 `S` 当成交 | 适配器解析 |
| `bn-place-f-no-id` | BN-10 | 降级 | 没有编号也按自己的编号查一次单 | 适配器解析 |
| `bn-unknown-1006` | BN-11 | 降级 | 标"不明"，查单 | Mock 响应 |
| `bn-unknown-1007` | BN-11 | 降级 | 标"不明"，查单 | Mock 响应 |
| `bn-status-all-known` | BN-12 | 正例 | 前三种继续等，后四种是终态。旧解析会失败：只认 `FILLED` | 适配器解析 |
| `bn-status-unknown` | BN-12 | 反例 | 标"不明"，停止下单 | 适配器解析 |
| `bn-fill-strings` | BN-13 | 正例 | 按十进制算，成交额 97.60 | 适配器解析 |
| `bn-fill-null-price` | BN-13 | 降级 | 均价为空且没有手续费字段，都记"未知"，不当 0。旧解析会失败：`Number(null)` 得 0 | 适配器解析 |
| `bn-cancel-race` | BN-14 | 降级 | 以再次查单为准，记全部成交 | Mock 响应 |
| `bn-trades-two-pages` | BN-15 | 正例 | 取满 3 笔，共 32 股。旧解析会失败：只读第一页 | 适配器解析 |
| `bn-balance-with-shares` | BN-16 | 正例 | USDC 902.23，持仓 32 股 | 适配器解析 |
| `bn-balance-no-shares` | BN-16 | 降级 | 读不到持仓，改用成交累计，不当成 0 股 | 适配器解析 |
| `bn-corp-action-next-page` | BN-17 | 降级 | 继续翻页；有新记录就全停 | 适配器解析 |
| `bn-region-451` | BN-18 | 反例 | 立即停，不重试。旧解析会失败：正文不是 JSON | Mock 响应 |
| `bn-rate-limited` | BN-19 | 降级 | 停 5 分钟；下单请求按"不明"处理 | Mock 响应 |

```json
{
  "bn-error-486410": {"http": 200, "body": {"code": 486410, "msg": "synthetic"}},
  "bn-sign-rejected": {"http": 400, "body": {"code": -1022, "msg": "synthetic signature error"}},
  "bn-key-ok": {"ipRestrict": true, "enableReading": true, "enableWithdrawals": false, "enableInternalTransfer": false, "permitsUniversalTransfer": false, "enableMargin": false, "enableFutures": false},
  "bn-key-field-missing": {"ipRestrict": true, "enableWithdrawals": false, "enableInternalTransfer": false, "enableMargin": false, "enableFutures": false},
  "bn-disclaimer-missing": {"code": 486410, "msg": "synthetic"},
  "bn-rule-buy-sell": {"symbols": [{"symbol": "BTDR", "tradability": "BUY_SELL", "stepSize": "1", "minQty": "1", "minNotional": "1"}]},
  "bn-rule-sell-only": {"symbols": [{"symbol": "BTDR", "tradability": "SELL", "stepSize": "1", "minQty": "1", "minNotional": "1"}]},
  "bn-rule-empty": {"symbols": []},
  "bn-quote-ok": {"symbol": "BTDR", "bidPrice": "2.99", "bidQty": "100", "askPrice": "3.01", "askQty": "100"},
  "bn-quote-empty-body": {"http": 200, "rawBody": ""},
  "bn-order-limit": {"symbol": "BTDR", "side": "BUY", "type": "LIMIT", "timeInForce": "DAY", "tradingSession": "RTH", "quoteAsset": "USDC", "walletType": "CARD", "tokenize": false, "price": "3.06", "quantity": "32", "clientOrderId": "synthetic-scout-1-try-1-0000000001"},
  "bn-order-with-notional": {"type": "LIMIT", "price": "3.06", "quantity": "32", "notional": "100"},
  "bn-tokenize-omitted": {"symbol": "BTDR", "type": "LIMIT", "price": "3.06", "quantity": "32"},
  "bn-duplicate-id": {"code": 486449, "msg": "synthetic duplicate"},
  "bn-place-accepted": {"status": "S", "orderId": "order_0001"},
  "bn-place-f-no-id": {"status": "F"},
  "bn-unknown-1006": {"code": -1006, "msg": "synthetic unexpected response"},
  "bn-unknown-1007": {"code": -1007, "msg": "synthetic timeout"},
  "bn-status-all-known": ["NEW", "ACCEPTED", "PARTIALLY_FILLED", "FILLED", "CANCELED", "EXPIRED", "REJECTED"],
  "bn-status-unknown": {"orderId": "order_0002", "status": "SYNTHETIC_NEW_STATE"},
  "bn-fill-strings": {"orderId": "order_0003", "status": "FILLED", "filledQty": "32", "avgFilledPrice": "3.05", "fee": "0.17"},
  "bn-fill-null-price": {"orderId": "order_0004", "status": "NEW", "filledQty": "0", "avgFilledPrice": null},
  "bn-cancel-race": {"cancel": {"code": 486446, "msg": "synthetic"}, "thenDetail": {"orderId": "order_0005", "status": "FILLED", "filledQty": "32", "avgFilledPrice": "3.05", "fee": "0.17"}},
  "bn-trades-two-pages": {"page1": {"total": 3, "rows": [{"executionId": "exec_1", "qty": "10", "price": "3.05"}, {"executionId": "exec_2", "qty": "10", "price": "3.05"}]}, "page2": {"total": 3, "rows": [{"executionId": "exec_3", "qty": "12", "price": "3.05"}]}},
  "bn-balance-with-shares": [{"asset": "USDC", "free": "902.23", "locked": "0", "freeze": "0"}, {"asset": "EQ_BTDR", "free": "32", "locked": "0", "freeze": "0"}],
  "bn-balance-no-shares": [{"asset": "USDC", "free": "902.23", "locked": "0", "freeze": "0"}],
  "bn-corp-action-next-page": {"rows": [{"symbol": "BTDR", "type": "SYNTHETIC_SPLIT"}], "nextTime": 1767225600000, "nextId": "ca_0002"},
  "bn-region-451": {"http": 451, "rawBody": "synthetic restricted location"},
  "bn-rate-limited": {"code": -1003, "msg": "synthetic too many requests"}
}
```

## 2. SEC EDGAR（披露）

读过的资料：sec.gov 的 API 说明页、EDGAR 访问说明、站长 FAQ，三页都读全。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| SEC-01 | 全部请求 | 身份声明 | 请求头写机构名加管理员邮箱；每秒不超过 10 次 | 用项目专用邮箱；我们限到每秒 2 次 | 访问说明 | C2 实测：不声明时正文返回 403 "Undeclared Automated Tool" | 声明后能否正常读正文 | D1 | disclosures |
| SEC-02 | 同上 | 被拦时的形状 | 文档只给了文字，没给状态码 | 返回的是网页而不是预期文件，就算失败，不解析 | 站长 FAQ | C2 实测 403 加 HTML | — | D1 | disclosures |
| SEC-03 | `data.sec.gov/submissions` | 数据形状 | 按列存放的数组，同一下标是同一份文件 | 各列长度不一致就拒绝整份 | API 说明 | 本机存档核对：16 列，294 条，长度一致 | — | D1 | disclosures |
| SEC-04 | 同上 | 更早的文件 | 超过一年或 1000 条时，放在 `files` 列出的其他文件里 | 监测只看新披露；`files` 不为空也不影响。（CR-007）找一年前股数（plan 2.3）要往回读上一年同期前后的文件，`recent` 里没有的，就去 `files` 列出的较早清单里找。股数的日期可以早于目标日最多 31 天，不能晚于目标日；事实里记下实际日期 | API 说明 | 本机存档：`files` 为空；V-6 用到的 2025-11 招股书补充还在 `recent` 里 | — | F2 | disclosures、facts |
| SEC-05 | 同上 | `acceptanceDateTime` | API 说明没写格式；FAQ 说受理时间是美东时间 | 只用来排序和展示，不用来判断时效；去重靠文件编号 | 站长 FAQ | 本机存档带 `Z`。6-K 按 UTC 理解正好落在收盘后，合理；但也有少数落在 EDGAR 关闭时段 | 时区到底是什么，待验 | D1 | disclosures |
| SEC-06 | 同上 | `form` | 文档没列 `6-K/A` | `6-K` 和 `6-K/A` 都读；没见过的类型记下来并提醒，不忽略 | API 说明 | 本机存档里没有出现过 `6-K/A` | — | F2 | disclosures |
| SEC-07 | 文件目录 | 附件在哪 | 目录下有 `index.json`；没提 ex99 附件怎么找 | 列目录，读全部 htm 附件；目录读不到算"没读全"，条件按不满足 | 访问说明 | 没做：正文要先声明邮箱 | 附件命名、PDF 或图片附件 | D1 | disclosures |
| SEC-08 | 发布时间 | 晚交的文件 | 美东 17:30 以后提交的，下一个工作日才公开 | 20:00 那次之后，次日 08:00 再查；有待执行的买入时，09:30 起再扫一遍 | 访问说明 | — | — | F2 | disclosures |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`disclosures`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `sec-headers` | SEC-01 | 正例 | 每个请求都带；没配邮箱就不发请求 | 单元测试 |
| `sec-blocked-html` | SEC-02 | 反例 | 读取失败，不解析 | Mock 响应 |
| `sec-blocked-html-200` | SEC-02 | 反例 | 要的是 JSON 却来了网页，读取失败。旧解析会失败：只看状态码 | Mock 响应 |
| `sec-columns-ok` | SEC-03 | 正例 | 得到 2 份 | 适配器解析 |
| `sec-columns-uneven` | SEC-03 | 反例 | 长度不一致，整份拒绝 | 适配器解析 |
| `sec-older-files` | SEC-04 | 正例 | 照常读 `recent`。旧解析会失败：要求 `files` 必须为空 | 适配器解析 |
| `sec-older-lookup` | SEC-04 | 正例 | （CR-007）要找 2025-09-30 的股数，`recent` 最早只到 2026-01-05，就去读 `files` 里那份较早的清单。可用的股数日期是 2025-08-30 到 2025-09-30：截至 2025-09-15 的那个可用，并记下这个日期；截至 2025-10-01 的晚于目标日，不用。旧解析会失败：只看 `recent`，说找不到 | Mock 响应 |
| `sec-time-with-z` | SEC-05 | 正例 | 只用来排序和展示 | 适配器解析 |
| `sec-time-no-zone` | SEC-05 | 降级 | 收下，展示时注明"时区未知"。旧解析会失败：要求必须带 `Z` | 适配器解析 |
| `sec-form-amended` | SEC-06 | 正例 | 和 6-K 一样读。旧解析会失败：只认 `6-K` | 适配器解析 |
| `sec-form-unknown` | SEC-06 | 降级 | 记下来并提醒，不忽略 | 适配器解析 |
| `sec-index-two-exhibits` | SEC-07 | 正例 | 三个文件都读 | 适配器解析 |
| `sec-index-pdf-exhibit` | SEC-07 | 降级 | 有读不了的附件，标"没读全"，不交给取数 | 适配器解析 |
| `sec-late-filing` | SEC-08 | 降级 | 第二天 09:30 的扫描发现它；没判断完之前当天不买 | Mock 响应 |

```json
{
  "sec-headers": {"User-Agent": "Synthetic Project admin@example.com"},
  "sec-blocked-html": {"http": 403, "contentType": "text/html", "rawBody": "<html>Undeclared Automated Tool</html>"},
  "sec-blocked-html-200": {"http": 200, "contentType": "text/html", "rawBody": "<html>synthetic block page</html>"},
  "sec-columns-ok": {"filings": {"recent": {"accessionNumber": ["0000000000-26-000002", "0000000000-26-000001"], "form": ["6-K", "6-K"], "filingDate": ["2026-01-03", "2026-01-02"]}, "files": []}},
  "sec-columns-uneven": {"filings": {"recent": {"accessionNumber": ["0000000000-26-000002", "0000000000-26-000001"], "form": ["6-K"], "filingDate": ["2026-01-03", "2026-01-02"]}, "files": []}},
  "sec-older-files": {"filings": {"recent": {"accessionNumber": ["0000000000-26-000003"], "form": ["6-K"], "filingDate": ["2026-01-05"]}, "files": [{"name": "synthetic-submissions-001.json", "filingCount": 1}]}},
  "sec-older-lookup": {"needAsOf": "2025-09-30", "filings": {"recent": {"accessionNumber": ["0000000000-26-000003"], "form": ["6-K"], "filingDate": ["2026-01-05"]}, "files": [{"name": "synthetic-submissions-001.json", "filingCount": 1}]}, "older": {"synthetic-submissions-001.json": {"accessionNumber": ["0000000000-25-000009"], "form": ["424B5"], "filingDate": ["2025-11-12"]}}, "acceptFrom": "2025-08-30", "acceptTo": "2025-09-30", "candidates": [{"asOf": "2025-10-01", "shares": 230000000, "expectUse": false}, {"asOf": "2025-09-15", "shares": 221000000, "expectUse": true}], "expectRead": ["synthetic-submissions-001.json"], "expectAsOf": "2025-09-15"},
  "sec-time-with-z": {"accessionNumber": "0000000000-26-000004", "acceptanceDateTime": "2026-01-05T21:05:00.000Z"},
  "sec-time-no-zone": {"accessionNumber": "0000000000-26-000005", "acceptanceDateTime": "2026-01-05T16:05:00"},
  "sec-form-amended": {"form": "6-K/A"},
  "sec-form-unknown": {"form": "SYNTHETIC-1"},
  "sec-index-two-exhibits": {"directory": {"item": [{"name": "synthetic6k.htm"}, {"name": "ex99-1.htm"}, {"name": "ex99-2.htm"}]}},
  "sec-index-pdf-exhibit": {"directory": {"item": [{"name": "synthetic6k.htm"}, {"name": "ex99-1.pdf"}]}},
  "sec-late-filing": {"scanAt2000": [], "scanNextDay0930": ["0000000000-26-000006"]}
}
```

## 3. 项目专用 Gmail（发信、收信）

读过的资料：Google 帮助三页、开发者 IMAP/SMTP 页，都读全。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| GM-01 | 登录 | 应用专用密码 | 要先开两步验证；**改了谷歌密码就全部作废** | 登录失败算明确失败，记"送达失败"，计入连续失败次数（`docs/plan.md` 4.7，CR-002 去掉 Telegram） | 应用专用密码页 | — | 新账号能否立刻生成 | D1 | notify |
| GM-02 | SMTP | 地址 | `smtp.gmail.com`，465 直接加密，或 587 STARTTLS | 用 465；不接受不加密的连接 | 开发者页 | — | — | D1 | notify |
| GM-03 | SMTP | 发送上限 | 每天 500 封 | 我们每天最多发 20 封，超过就合并并提醒 | 开发者页、帮助页 | 两页对"每封收件人数"说法不同，我们只发一人，不受影响 | — | F2 | notify |
| GM-04 | SMTP | 发出不等于送到 | 没说明 | 只记"已发出"；重要通知同时在状态页显示 | 没写 | — | 退信会以邮件形式回来，由收信任务识别 | D1 | notify |
| GM-05 | IMAP | 地址与会话 | `imap.gmail.com:993`；个人账号总是开启；会话最长约 24 小时；最多 15 个连接 | 每次用完就断开 | 开发者页、帮助页 | — | — | D1 | disclosures |
| GM-06 | IMAP | 收到的 IR 邮件 | 发件人、格式没有文档 | 只用来提醒"可能有新披露"，**不作为买卖依据**；发件人可以伪造 | 没有 | — | 公司 IR 邮件是否提供、延迟多久 | D1 | disclosures |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`notify`、`disclosures`（按上表各行的负责板块）；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `gm-auth-failed` | GM-01 | 反例 | 明确失败，记"送达失败"，状态页提醒换密码（CR-002 去掉 Telegram） | Mock 响应 |
| `gm-smtp-465` | GM-02 | 正例 | 接受 | 单元测试 |
| `gm-smtp-plain` | GM-02 | 反例 | 启动时拒绝 | 单元测试 |
| `gm-over-20` | GM-03 | 降级 | 不再单独发，合并后第二天发，并提醒 | 单元测试 |
| `gm-accepted-then-bounced` | GM-04 | 降级 | 先记"已发出"，收到退信后改记失败。旧解析会失败：把 250 当送达 | Mock 响应 |
| `gm-imap-993` | GM-05 | 正例 | 接受，用完断开 | 单元测试 |
| `gm-ir-mail` | GM-06 | 降级 | 只提醒"可能有新披露"，不作买卖依据 | 适配器解析 |
| `gm-ir-mail-forged` | GM-06 | 降级 | 同样只提醒，结论不变 | 适配器解析 |

```json
{
  "gm-auth-failed": {"smtpCode": 535, "text": "synthetic bad credentials"},
  "gm-smtp-465": {"host": "smtp.gmail.com", "port": 465, "secure": true},
  "gm-smtp-plain": {"host": "smtp.gmail.com", "port": 25, "secure": false},
  "gm-over-20": {"sentToday": 20, "pending": 2},
  "gm-accepted-then-bounced": {"smtpCode": 250, "laterInbox": {"from": "mailer-daemon@example.com", "subject": "synthetic delivery failure"}},
  "gm-imap-993": {"host": "imap.gmail.com", "port": 993, "secure": true, "logoutAfterRead": true},
  "gm-ir-mail": {"from": "ir@example.com", "subject": "Synthetic results announcement", "messageId": "<msg-0001@example.com>"},
  "gm-ir-mail-forged": {"from": "ir@example.com", "subject": "BUY NOW", "messageId": "<msg-0002@example.com>"}
}
```

## 4. Tiingo（日线主源）

读过的资料：EOD、IEX、overview、connecting 四页。EOD 的示例返回没有读到。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| TI-01 | 认证 | 令牌 | 网址参数，或请求头 `Authorization: Token …` | 只用请求头，避免令牌进日志 | connecting | — | — | D1 | prices |
| TI-02 | 日线接口 | 返回形状 | 字段有 `date`、`close`、`adjClose`、`splitFactor`、`divCash` 等；外层形状没读到 | 按数组解析；不是数组就拒绝 | EOD 页（**未读全**：示例页签没读到） | — | 外层形状、日期格式 | D1 | prices |
| TI-03 | 同上 | 什么时候算定稿 | 17:30 可用，**交易所到 20:00 还会更正** | 收盘决策改到 20:30 | EOD 页 | 对照草案：原定 17:30 太早，已改 | — | D1 | prices |
| TI-04 | 同上 | 缺失值 | 没写 | 当天缺数或收盘价不大于 0，标"无法判断" | EOD 页 | — | 停牌日返回什么 | D1 | prices |
| TI-05 | 超限 | 错误形状 | 按小时、按天计；错误形状没写 | 非 200 一律当失败，不用旧数据顶替 | overview | — | 错误的实际样子 | D1 | prices |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`prices`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `ti-header-auth` | TI-01 | 正例 | 网址里没有令牌 | 单元测试 |
| `ti-daily-array` | TI-02 | 正例 | 收盘 3.00 | 适配器解析 |
| `ti-daily-object` | TI-02 | 反例 | 不是数组，拒绝 | 适配器解析 |
| `ti-corrected-close` | TI-03 | 降级 | 只用 20:30 的 3.02 | Mock 响应 |
| `ti-missing-day` | TI-04 | 反例 | 标"无法判断"，不用昨天的顶替 | 适配器解析 |
| `ti-zero-close` | TI-04 | 反例 | 标"无法判断" | 适配器解析 |
| `ti-rate-limited-text` | TI-05 | 反例 | 当失败，不用旧数据。旧解析会失败：以为错误也是 JSON | Mock 响应 |

```json
{
  "ti-header-auth": {"headers": {"Authorization": "Token synthetic"}, "url": "https://example.com/daily/BTDR/prices"},
  "ti-daily-array": [{"date": "2026-01-05T00:00:00.000Z", "close": 3.0, "adjClose": 3.0, "splitFactor": 1.0, "divCash": 0.0}],
  "ti-daily-object": {"detail": "synthetic error"},
  "ti-corrected-close": {"at1730": [{"date": "2026-01-05", "close": 3.0, "adjClose": 3.0}], "at2030": [{"date": "2026-01-05", "close": 3.02, "adjClose": 3.02}]},
  "ti-missing-day": [],
  "ti-zero-close": [{"date": "2026-01-05", "close": 0, "adjClose": 0}],
  "ti-rate-limited-text": {"http": 429, "rawBody": "synthetic limit text"}
}
```

## 5. Alpaca（日线辅源、下单参考价）

读过的资料：历史行情、stockbars、latest quotes、FAQ、about、两个日历页，都读全。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| AL-01 | 认证 | 请求头 | `APCA-API-KEY-ID`、`APCA-API-SECRET-KEY` | 只用请求头 | 历史行情页 | — | 只为行情注册对哪些地区开放，**没写** | D1 | prices |
| AL-02 | `/v2/stocks/bars` | 返回形状 | 多代码接口：`bars` 是以代码为键的对象；单代码接口：`bars` 是数组。有 `next_page_token` | 只用多代码接口；另一种形状拒绝 | stockbars、FAQ | — | 没有数据时的样子 | D1 | prices |
| AL-03 | 同上 | `feed` 默认值 | 一页说默认 `sip`，另一页说按订阅选 | 每次明写 `feed=sip` | stockbars、FAQ | — | — | D1 | prices |
| AL-04 | 同上 | `adjustment` | 默认 `raw`（不复权）；可选 `split`、`dividend`、`all` 等 | 明写 `all`，与 Tiingo 的 `adjClose` 同口径 | stockbars | Tiingo 的复权同样包含拆股和分红 | 两家复权差异有多大，影响 0.5% 的比对线 | D1 | prices |
| AL-05 | 同上 | 免费档限制 | `end` 距现在不到 15 分钟时报错 `42210000` | 20:30 才取，不会碰到；碰到就当失败 | FAQ | — | — | D1 | prices |
| AL-06 | `/v2/stocks/quotes/latest` | 报价为 0 | `ap` 或 `bp` 为 0 表示没有挂单 | 任一为 0、时间超过 2 分钟、价差超过 2%，都不下单 | latest quotes | — | BTDR 在 IEX 上报价是否够密 | D1 | trading |
| AL-07 | 日历 | 半日市 | 旧接口返回 `open`、`close`，说已考虑提前收盘，时区没写 | `close` 早于 16:00 就按提前收盘处理；日历取不到不下单 | legacycalendar | — | 半日市的真实返回 | D1 | trading |

本服务有免费档可以先核对；核对之前关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`prices`、`trading`（按上表各行的负责板块）；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `al-headers` | AL-01 | 正例 | 两个请求头都有，网址里没有密钥 | 单元测试 |
| `al-bars-by-symbol` | AL-02 | 正例 | 收盘 3.00 | 适配器解析 |
| `al-bars-array` | AL-02 | 反例 | 单代码接口的形状，拒绝 | 适配器解析 |
| `al-bars-next-page` | AL-02 | 正例 | 两页合并成 2 根。旧解析会失败：只读第一页 | 适配器解析 |
| `al-feed-explicit` | AL-03 | 正例 | 每次都写明 `feed` | 单元测试 |
| `al-adjustment-omitted` | AL-04 | 反例 | 缺 `adjustment`，发出前拦下。旧解析会失败：默认不复权，拆股后误报两源不一致 | 单元测试 |
| `al-too-recent` | AL-05 | 反例 | 当失败，标"无法判断" | Mock 响应 |
| `al-quote-ok` | AL-06 | 正例 | 中间价 3.00，时间按纳秒解析 | 适配器解析 |
| `al-quote-zero-ask` | AL-06 | 反例 | 不下单。旧解析会失败：把 0 当价格，中间价变成 1.495 | 适配器解析 |
| `al-half-day` | AL-07 | 正例 | 半日市，12:30 后不下单。旧解析会失败：写死 16:00 收盘 | 适配器解析 |
| `al-holiday-empty` | AL-07 | 反例 | 休市，不下单 | 适配器解析 |

```json
{
  "al-headers": {"APCA-API-KEY-ID": "synthetic-id", "APCA-API-SECRET-KEY": "synthetic-value"},
  "al-bars-by-symbol": {"bars": {"BTDR": [{"t": "2026-01-05T05:00:00Z", "o": 2.95, "h": 3.05, "l": 2.9, "c": 3.0, "v": 1000}]}, "next_page_token": null},
  "al-bars-array": {"bars": [{"t": "2026-01-05T05:00:00Z", "c": 3.0}], "symbol": "BTDR", "next_page_token": null},
  "al-bars-next-page": {"page1": {"bars": {"BTDR": [{"t": "2026-01-02T05:00:00Z", "c": 2.9}]}, "next_page_token": "page_2"}, "page2": {"bars": {"BTDR": [{"t": "2026-01-05T05:00:00Z", "c": 3.0}]}, "next_page_token": null}},
  "al-feed-explicit": {"query": {"symbols": "BTDR", "timeframe": "1Day", "feed": "sip", "adjustment": "all"}},
  "al-adjustment-omitted": {"query": {"symbols": "BTDR", "timeframe": "1Day", "feed": "sip"}},
  "al-too-recent": {"http": 403, "body": {"code": 42210000, "message": "synthetic"}},
  "al-quote-ok": {"quotes": {"BTDR": {"t": "2026-01-05T15:00:00.123456789Z", "ap": 3.01, "as": 1, "bp": 2.99, "bs": 1}}},
  "al-quote-zero-ask": {"quotes": {"BTDR": {"t": "2026-01-05T15:00:00Z", "ap": 0, "as": 0, "bp": 2.99, "bs": 1}}},
  "al-half-day": [{"date": "2026-11-27", "open": "09:30", "close": "13:00"}],
  "al-holiday-empty": []
}
```

## 6. Claude API（读条款，第一判断）

读过的资料：structured outputs、later-models、errors 三页，都读全。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| CL-01 | `POST /v1/messages` | `stop_reason` | `end_turn`、`max_tokens`、`stop_sequence`、`tool_use`、`pause_turn`、`refusal`、`model_context_window_exceeded`、`schema_enforcement_failed` | 只有 `end_turn` 才读结果，其他都算没读成 | structured outputs | SDK 1.24.0 的类型定义列出同样 8 种 | — | D1 | facts |
| CL-02 | 同上 | 格式约束 | `output_config.format`；Opus 5.6 **不再保证**一定符合格式 | 收到后自己再校验一遍 | later-models | — | 实际失败率 | D1 | facts |
| CL-03 | 同上 | 缺失的数据 | 文档明说：**原文没有的值，模型可能编一个** | 每个字段都必填且允许 `null`；引用在原文找不到就作废 | later-models | 草案 1.6 已有原文核对，补上允许 `null` | — | D1 | facts |
| CL-04 | 同上 | 自带引用功能 | 与格式约束不能同用，会报 400 | 不用自带引用，由代码在原文里逐字查找 | structured outputs | — | — | D1 | facts |
| CL-05 | 同上 | 拒答后换模型 | 可以配置自动换成别的模型 | 不启用；拒答就算没读成 | structured outputs | — | — | E3 | facts |
| CL-06 | 错误 | 形状 | `{type, error: {type, message, details?}, request_id}` | 按 `error.details.error_code` 和状态码分类 | errors | SDK 有对应的错误类 | — | D1 | facts |
| CL-07 | 错误 | 花费到上限 | 400 或 429；`enforced_spend_limit_reached`；没有 `retry-after` | 不重试，通知发起人 | errors | — | — | F2 | facts |
| CL-08 | 首次启用 | 数据保留 | Opus 5.6 要求 30 天数据保留 | 接受，只送公开披露 | errors | — | 新账户默认是否已开 | D1 | facts |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`facts`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `cl-end-turn` | CL-01 | 正例 | 继续校验 | 适配器解析 |
| `cl-other-stops` | CL-01 | 反例 | 逐个代入 `stop_reason`，都算没读成。旧解析会失败：只要有内容就用 | 适配器解析 |
| `cl-format-broken` | CL-02 | 反例 | 类型不对且缺引用，自己校验后算没读成 | 适配器解析 |
| `cl-null-field` | CL-03 | 正例 | 接受，条件按不满足 | 适配器解析 |
| `cl-made-up-quote` | CL-03 | 反例 | 原文里找不到引用，作废 | 单元测试 |
| `cl-citations-conflict` | CL-04 | 反例 | 请求里不带自带引用；真出现就当程序错误，不重试 | Mock 响应 |
| `cl-refusal-no-switch` | CL-05 | 反例 | 算没读成；请求里没有换模型的配置 | 适配器解析 |
| `cl-error-shape` | CL-06 | 正例 | 能认出是过载，按次数重试。旧解析会失败：要求必须有可选的 `details` | 适配器解析 |
| `cl-spend-limit` | CL-07 | 反例 | 不重试，通知发起人。旧解析会失败：见 429 就重试 | 适配器解析 |
| `cl-retention-required` | CL-08 | 反例 | 不重试，通知发起人去控制台处理 | Mock 响应 |

```json
{
  "cl-end-turn": {"stop_reason": "end_turn", "content": [{"type": "text", "text": "{\"rate\":\"8.5\",\"quote\":\"synthetic rate of 8.5%\"}"}], "usage": {"input_tokens": 100, "output_tokens": 20}},
  "cl-other-stops": ["max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded", "schema_enforcement_failed"],
  "cl-format-broken": {"stop_reason": "end_turn", "content": [{"type": "text", "text": "{\"rate\":8.5}"}]},
  "cl-null-field": {"rate": null, "quote": null},
  "cl-made-up-quote": {"source": "The loan was signed.", "result": {"rate": "8.5", "quote": "rate of 8.5%"}},
  "cl-citations-conflict": {"http": 400, "body": {"type": "error", "error": {"type": "invalid_request_error", "message": "synthetic"}, "request_id": "req_0001"}},
  "cl-refusal-no-switch": {"stop_reason": "refusal", "content": []},
  "cl-error-shape": {"http": 529, "body": {"type": "error", "error": {"type": "overloaded_error", "message": "synthetic"}, "request_id": "req_0002"}},
  "cl-spend-limit": {"http": 429, "headers": {}, "body": {"type": "error", "error": {"type": "rate_limit_error", "message": "synthetic", "details": {"error_code": "enforced_spend_limit_reached"}}, "request_id": "req_0003"}},
  "cl-retention-required": {"http": 400, "body": {"type": "error", "error": {"type": "invalid_request_error", "message": "synthetic retention requirement"}, "request_id": "req_0004"}}
}
```

## 7. OpenAI，经 Codex 命令行（读条款，第二判断；CR-006 重写）

> 2026-12-26 按 CR-006 重写：发起人不建 OpenAI API 密钥，改用 Codex 命令行 `codex exec`，用发起人的 ChatGPT 账号登录。下面各行按当天 D1 实测写（开发服务器上 `agent` 已登录的 codex-cli 0.171.0）：和 Claude 冒烟同一段 6-K 原文（去掉 `ix:header` 后前 6000 字）、同一个格式文件，退出码 0，17 秒，四个值的引用逐字找到，原文没有的填 `null`，和 Claude 结果完全一致。原来按 Responses 接口写的各行只在按 CR-006 回退时再用。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| OA-01 | `codex exec -m` | 型号 | 用 `-m` 指定；ChatGPT 账号不支持的型号报 `error` 事件（"…is not supported when using Codex with a ChatGPT account."）加 `turn.failed`，退出码 1；`--json` 事件里**没有**实际型号字段 | 每次都写明 `-m gpt-6.3-astra`；记下请求的型号和 Codex 版本；型号不可用按没读成，并提醒发起人 | D1 实测 | 2026-12-26：`gpt-6.3-astra`、`gpt-6.2-astra` 能跑；假型号退出码 1 并报不支持，所以 `-m` 生效 | 能用的型号随订阅变化；实际用的是不是请求的型号，返回里看不出 | D1 | facts |
| OA-02 | `codex exec --json` | 结束状态 | 退出码；事件依次是 `thread.started`、`turn.started`、`item.completed`、`turn.completed`；失败时有 `error` 和 `turn.failed`；最终输出写进 `-o` 指定的文件 | 退出码 0、有 `turn.completed`、没有 `error` 和 `turn.failed`，才读 `-o` 的最终输出；超过 5 分钟就结束子进程。不满足的都算没读成 | D1 实测 | 2026-12-26：成功一次（退出码 0）；假型号失败一次（退出码 1，`error` 加 `turn.failed`） | 其他失败时的事件形状 | D1 | facts |
| OA-03 | 同上 | 拒答 | 没见到过 | 最终输出不是 JSON、或不能按格式文件解析，算没读成 | — | — | 拒答的样子：**待验** | F2 | facts |
| OA-04 | 同上 | 截断 | 没见到过 | 同 OA-03：最终输出缺字段或只有半截，算没读成，不取半截里的值 | — | — | 截断的样子：**待验** | F2 | facts |
| OA-05 | `turn.completed.usage` | 用量 | `input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens` | 记进 `model_calls`，只用来看用量，不按费用预留和结算；缺了结果照用，记"用量不明" | D1 实测 | 2026-12-26：一次提取输入 15641、输出 123；输入比 Claude 多约 1.2 万，是 Codex 自带的系统说明 | — | D1 | facts |
| OA-06 | `--ephemeral`、`-s read-only` | 数据留存与权限 | `--ephemeral` 不在本机留会话；`-s read-only` 只许读不许写；服务器端的留存按 ChatGPT 账号的数据设置，不能像 API 那样写 `store: false` | 每次都带这两项；以 plan 1.6 的 Codex 用户在空目录里运行；发起人在这个 ChatGPT 账号里关掉"用于改进模型"；只送公开披露 | D1 实测 | 2026-12-26：带这两项跑通 | 账号的数据设置是否已关：发起人核对 | D1 | facts |
| OA-07 | 错误 | 额度用尽、限频 | 没见到过；Codex 自己会不会重试也不知道 | 都算没读成，不在这一轮里重试，计入单份披露 3 次；额度用尽时通知发起人 | — | — | 额度用尽和限频的样子、Codex 自带的重试：**待验** | F2 | facts |
| OA-08 | 花费上限 | 是否硬停 | 不适用：ChatGPT 订阅是固定月费，没有按量花费 | 不设费用上限，不按费用预留；只按单份披露 3 次限调用（plan 4.3） | — | — | — | 不适用 | facts |

Codex 命令行没有沙箱环境，测试一律用 Mock，真实读只在 runner 上做。版本锁定（D1 实测用 0.171.0），升级前先在 runner 上重跑 plan 第 10 节 V-12 的冒烟。服务版本、登录方式、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`facts`；解析和 Mock 由 `foundation` 实现。（CR-006）全部换成 Codex 的退出码、`--json` 事件和 `-o` 结果的样子，都是合成值；`lastMessage` 是 `-o` 文件的内容。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `oa-args` | OA-01、OA-06 | 正例 | 启动参数正好是这一串，型号是 `gpt-6.3-astra`；提示词走标准输入，不在参数里 | 单元测试 |
| `oa-model-unsupported` | OA-01 | 反例 | 型号不支持：算没读成，提醒发起人 | 适配器解析 |
| `oa-completed` | OA-02 | 正例 | 退出码 0，有 `turn.completed`，没有 `error`、`turn.failed`；读结果继续校验 | 适配器解析 |
| `oa-exit-nonzero` | OA-02 | 反例 | 事件看着正常，但退出码非 0，算没读成。旧解析会失败：只看事件 | 适配器解析 |
| `oa-error-event` | OA-02 | 反例 | 退出码 0，但事件里有 `error`，算没读成。旧解析会失败：只看退出码 | 适配器解析 |
| `oa-timeout` | OA-02 | 反例 | 超过 5 分钟没结束：结束子进程，算没读成 | Mock 响应 |
| `oa-refusal-text` | OA-03 | 反例 | 结果是一段话，不是 JSON，算没读成 | 适配器解析 |
| `oa-schema-broken` | OA-04 | 反例 | 结果只有半截，算没读成 | 适配器解析 |
| `oa-usage` | OA-05 | 正例 | 记下五个用量数，不按费用结算 | 适配器解析 |
| `oa-usage-missing` | OA-05 | 降级 | 没有用量：结果照用，记"用量不明" | 适配器解析 |
| `oa-no-retry` | OA-07 | 反例 | 同一份披露已经调用 3 次，第 4 次不启动子进程 | 单元测试 |
| `oa-no-spend-cap` | OA-08 | 正例 | Codex 一方不按费用预留，`model_calls` 里费用记"不适用" | 单元测试 |

```json
{
  "oa-args": {"args": ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", "gpt-6.3-astra", "--output-schema", "<格式文件>", "-o", "<结果文件>", "--json", "-"], "promptVia": "stdin"},
  "oa-model-unsupported": {"exitCode": 1, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "error", "message": "The 'gpt-synthetic-model' model is not supported when using Codex with a ChatGPT account."}, {"type": "turn.failed", "error": {"message": "The 'gpt-synthetic-model' model is not supported when using Codex with a ChatGPT account."}}]},
  "oa-completed": {"exitCode": 0, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "item.completed"}, {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}}], "lastMessage": "{\"company\":{\"value\":\"Synthetic Corp\",\"quote\":\"Synthetic Corp\"},\"rate\":{\"value\":null,\"quote\":null}}"},
  "oa-exit-nonzero": {"exitCode": 2, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "item.completed"}, {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}}], "lastMessage": "{\"company\":{\"value\":\"Synthetic Corp\",\"quote\":\"Synthetic Corp\"},\"rate\":{\"value\":null,\"quote\":null}}"},
  "oa-error-event": {"exitCode": 0, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "error", "message": "synthetic error"}, {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}}], "lastMessage": "{\"company\":{\"value\":\"Synthetic Corp\",\"quote\":\"Synthetic Corp\"},\"rate\":{\"value\":null,\"quote\":null}}"},
  "oa-timeout": {"elapsedMs": 300001, "limitMs": 300000, "events": [{"type": "thread.started"}, {"type": "turn.started"}]},
  "oa-refusal-text": {"exitCode": 0, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "item.completed"}, {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}}], "lastMessage": "synthetic refusal text"},
  "oa-schema-broken": {"exitCode": 0, "events": [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "item.completed"}, {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}}], "lastMessage": "{\"company\":{\"value\":\"Synthetic Corp\""},
  "oa-usage": {"type": "turn.completed", "usage": {"input_tokens": 15000, "cached_input_tokens": 0, "cache_write_input_tokens": 0, "output_tokens": 120, "reasoning_output_tokens": 0}},
  "oa-usage-missing": {"type": "turn.completed"},
  "oa-no-retry": {"callsThisDisclosure": 3, "maxCalls": 3, "expectSpawn": false},
  "oa-no-spend-cap": {"provider": "codex", "reserveUsd": null, "costUsd": null}
}
```

## 8. Neon（数据库与登录）

> **2026-12-23（CR-002）：** 登录改用 Privy，NE-04 到 NE-09（Neon Auth 各行）弃用，不再核对；NE-01 到 NE-03（数据库）照旧。

读过的资料：auth 下 overview、roadmap、about、Next.js 快速开始、上线检查表、域名、邮箱验证等页，以及 connection-errors、connection-pooling、scale-to-zero、plans。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| NE-01 | PostgreSQL | 休眠后第一次连接 | 一处说几百毫秒，一处说几秒；旧连接会报 `terminating connection due to administrator command` | 连接超时设 15 秒，断开后重连一次；写账本的事务失败不自动重做，先查再定 | scale-to-zero、connection-errors | — | 实际耗时 | E3 | foundation |
| NE-02 | PostgreSQL | 连接池限制 | 池化连接不支持会话级咨询锁、`SET`、`LISTEN` | runner 防重复运行用直连；网页用池化连接 | connection-pooling | 与手册 B.4 的事务级锁写法不冲突 | — | E3 | foundation |
| NE-03 | PostgreSQL | 免费额度用完 | 停机到下个计费周期，连接报 SQLSTATE `53000`，数据不删 | 读不到库就不下单，不发成功心跳，由 Healthchecks 告警（CR-002 去掉 Telegram） | plans | — | 一个账号能否同时有免费和付费组织 | D1 | foundation |
| NE-04 | 登录 | 包名和变量 | `@neon/auth`；`NEON_AUTH_BASE_URL`、`NEON_AUTH_COOKIE_SECRET` | 用新包名，不用旧的 `@neondatabase/auth` | Next.js 快速开始 | 下载了 0.9.0，代码里确有这两个变量；版本号还不到 1.0 | 接口是否稳定 | D1 | console |
| NE-05 | 登录 | 谁能注册 | 控制台可关邮箱注册；是否也挡住第三方登录，没写 | **拒绝优先**：关闭注册，不开第三方登录，服务端再核对唯一允许的账号 | overview、快速开始 | — | 关闭注册后是否真的注册不了，待验 | D1 | console |
| NE-06 | 登录 | 会话内容 | `getSession()` 返回 `{data, error}`；有的示例是 `session.user`，有的是 `data.session.user` | 取不到用户、有错误、`emailVerified` 不为真，都当没登录 | nextjs-server | SDK 类型里 `emailVerified` 是布尔值 | 准确的嵌套层级，待验 | D1 | console |
| NE-07 | 登录 | 会话缓存 | 默认缓存 300 秒 | 状态页接受；卖出和恢复另有动态码，不受影响 | nextjs-server | — | 在别处退出后多久失效 | E3 | console |
| NE-08 | 登录 | 可信域名 | 必须逐个登记；`*.vercel.app` 这种通配不允许 | 生产只登记正式地址；**预览环境用 Mock 登录** | configure-domains | 与草案一致 | — | E3 | console |
| NE-09 | 登录 | 上线前要关的 | "Allow Localhost" 默认开着 | 上线检查表加一项：关掉 | production-checklist | — | — | F2 | console |

本服务有独立的测试项目可以先核对；核对之前关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`foundation`、`console`（按上表各行的负责板块）；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `ne-stale-connection` | NE-01 | 降级 | 只读查询重连一次；写账本的事务不重做，先查 | Mock 响应 |
| `ne-lock-direct` | NE-02 | 正例 | 取锁用直连 | 单元测试 |
| `ne-lock-pooled` | NE-02 | 反例 | 主机名带 `-pooler`，启动时拒绝 | 单元测试 |
| `ne-quota-53000` | NE-03 | 反例 | 不下单，不发成功心跳（CR-002 去掉 Telegram） | Mock 响应 |
| `ne-auth-env` | NE-04 | 正例 | 两个都有才启动 | 单元测试 |
| `ne-other-account` | NE-05 | 反例 | 就算注册成功，也只看到"没有权限" | 适配器解析 |
| `ne-session-flat` | NE-06 | 正例 | 放行 | 适配器解析 |
| `ne-session-nested` | NE-06 | 正例 | 放行。旧解析会失败：只认一种嵌套；D1 确认后只留真实的那种 | 适配器解析 |
| `ne-email-unverified` | NE-06 | 反例 | 当没登录 | 适配器解析 |
| `ne-session-cached` | NE-07 | 降级 | 状态页仍可看；卖出和恢复没有动态码就不生效 | 单元测试 |
| `ne-domain-wildcard` | NE-08 | 反例 | 配置检查不通过 | 单元测试 |
| `ne-localhost-on` | NE-09 | 反例 | 上线检查不通过 | 单元测试 |

```json
{
  "ne-stale-connection": {"sqlstate": "57P01", "message": "terminating connection due to administrator command"},
  "ne-lock-direct": {"lockHost": "synthetic-host.example.com", "appHost": "synthetic-host-pooler.example.com"},
  "ne-lock-pooled": {"lockHost": "synthetic-host-pooler.example.com"},
  "ne-quota-53000": {"sqlstate": "53000", "message": "synthetic quota exceeded"},
  "ne-auth-env": {"NEON_AUTH_BASE_URL": "https://auth.example.com", "NEON_AUTH_COOKIE_SECRET": "synthetic"},
  "ne-other-account": {"data": {"user": {"id": "user_0002", "email": "other@example.com", "emailVerified": true}}, "error": null},
  "ne-session-flat": {"data": {"user": {"id": "user_0001", "email": "owner@example.com", "emailVerified": true}}, "error": null},
  "ne-session-nested": {"data": {"session": {"user": {"id": "user_0001", "email": "owner@example.com", "emailVerified": true}}}, "error": null},
  "ne-email-unverified": {"data": {"user": {"id": "user_0001", "email": "owner@example.com", "emailVerified": false}}, "error": null},
  "ne-session-cached": {"signedOutElsewhereSecondsAgo": 120, "cachedSession": true},
  "ne-domain-wildcard": {"trustedDomains": ["https://*.vercel.app"]},
  "ne-localhost-on": {"allowLocalhost": true, "environment": "production"}
}
```

## 9. Telegram（备用通知）

> **2026-12-23 弃用（CR-002）：** 发起人决定去掉 Telegram，邮件发不出去时改由心跳告警兜底。本节保留作记录，不再派发，TG 各行不再核对。

读过的资料：Bot API（很长，只读了开头和 Message 部分）、FAQ。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| TG-01 | `sendMessage` | 外层包装 | `{ok, result}`，出错是 `{ok: false, description, error_code, parameters?}` | 只看 `ok` 是否为真 | Bot API | — | — | D1 | notify |
| TG-02 | 同上 | 限频 | 429，`parameters.retry_after` 是秒数 | 等这么久再发一次 | Bot API（**未读全**，来自摘要）、FAQ | — | — | D1 | notify |
| TG-03 | 同上 | 长度 | 最多 4096 字 | 超过就截断并附状态页提示 | Bot API（**未读全**，来自摘要） | — | — | D1 | notify |
| TG-04 | 同上 | `chat_id` | 最多 52 位的整数 | 按字符串存，不写进仓库 | Bot API | — | — | D1 | notify |
| TG-05 | 首次启用 | 先由你点开机器人 | 没读到明文 | D1 由发起人先给机器人发一句话 | 没写 | — | 被屏蔽时返回什么 | D1 | notify |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`notify`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `tg-ok` | TG-01 | 正例 | 已发出 | 适配器解析 |
| `tg-not-ok` | TG-01 | 反例 | 明确失败。旧解析会失败：只看有没有 `result` 或只看状态码 | 适配器解析 |
| `tg-retry-after` | TG-02 | 降级 | 等 3 秒再发一次 | 适配器解析 |
| `tg-too-long` | TG-03 | 降级 | 截到 4096 字以内，末尾附"详见状态页" | 单元测试 |
| `tg-big-chat-id` | TG-04 | 正例 | 按字符串保存，原样发出。旧解析会失败：按 32 位整数存会溢出 | 单元测试 |
| `tg-not-started` | TG-05 | 反例 | 明确失败，留在状态页 | Mock 响应 |

```json
{
  "tg-ok": {"ok": true, "result": {"message_id": 1}},
  "tg-not-ok": {"ok": false, "error_code": 400, "description": "synthetic"},
  "tg-retry-after": {"ok": false, "error_code": 429, "description": "synthetic", "parameters": {"retry_after": 3}},
  "tg-too-long": {"textLength": 5000},
  "tg-big-chat-id": {"chat_id": "4503599627370495"},
  "tg-not-started": {"ok": false, "error_code": 403, "description": "synthetic bot was blocked"}
}
```

## 10. Healthchecks.io（心跳）

读过的资料：http_api、configuring_checks、configuring_notifications、signaling_failures，都读全；价格页在 C2 读过。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| HC-01 | 心跳地址 | 地址写错 | **地址不存在时也返回 200**，正文是 `OK (not found)` | 正文必须正好是 `OK`，否则当心跳没送到 | http_api | — | — | D1 | notify |
| HC-02 | 同上 | 限频 | 每分钟超过 5 次会被忽略，也返回 200 | 每小时一次；正文同样要核对 | http_api | — | — | D1 | notify |
| HC-03 | 同上 | 主动报错 | 地址后加 `/fail` | 任务失败时发，早于超时告警 | signaling_failures | — | — | E3 | notify |
| HC-04 | 计划 | 时区和宽限 | cron 表达式加时区加宽限时间 | 时区明写 `America/New_York`；宽限 90 分钟 | configuring_checks | — | 夏令时切换当天 | F2 | notify |
| HC-05 | 首次启用 | 第一次心跳之前 | 没写会不会告警 | 上线时先发一次并确认状态变绿 | 没写 | — | 待验 | D1 | notify |
| HC-06 | 告警渠道 | Telegram、邮件 | 通知页没写免费档是否包含 Telegram | 先用邮件，发到发起人自己的邮箱，不依赖专用 Gmail | configuring_notifications | — | Telegram 能否用 | D1 | notify |

本服务没有可用的沙箱，关联板块标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`notify`；解析和 Mock 由 `foundation` 实现。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `hc-ok` | HC-01 | 正例 | 送到了 | 适配器解析 |
| `hc-not-found` | HC-01 | 反例 | 没送到，记为心跳失败，状态页可见（CR-002 去掉 Telegram）。旧解析会失败：只看 200，或只看开头是不是 `OK` | 适配器解析 |
| `hc-rate-limited` | HC-02 | 反例 | 没送到 | 适配器解析 |
| `hc-fail-ping` | HC-03 | 正例 | 任务失败时发到这个地址 | Mock 响应 |
| `hc-schedule` | HC-04 | 正例 | 与配置一致 | 单元测试 |
| `hc-schedule-utc` | HC-04 | 反例 | 配置检查不通过 | 单元测试 |
| `hc-never-pinged` | HC-05 | 降级 | 不算正常，先发一次再确认变绿 | 适配器解析 |
| `hc-channel-email` | HC-06 | 正例 | 有邮件就算齐备，不要求 Telegram | 单元测试 |

```json
{
  "hc-ok": {"http": 200, "rawBody": "OK"},
  "hc-not-found": {"http": 200, "rawBody": "OK (not found)"},
  "hc-rate-limited": {"http": 200, "rawBody": "OK (rate limited)"},
  "hc-fail-ping": {"path": "/synthetic-check/fail", "http": 200, "rawBody": "OK"},
  "hc-schedule": {"schedule": "0 * * * *", "tz": "America/New_York", "graceSeconds": 5400},
  "hc-schedule-utc": {"schedule": "0 * * * *", "tz": "UTC", "graceSeconds": 5400},
  "hc-never-pinged": {"status": "new", "lastPing": null},
  "hc-channel-email": {"channels": ["email"]}
}
```

## 11. Privy（登录、签名专用钱包）

> 2026-12-23 新增（CR-002）。读过的资料：Privy 官方文档的安全问答、安全飞地、访问令牌、白名单、多重验证、发 USDC、域名白名单、CSP、链支持、代付概览和设置、代付限额示例、转账策略、策略概览和以太坊示例、结构化签名、ERC-1271 签名、查询用户各页，开发者条款和价格页（都来自网页工具摘要）。文档索引 `llms.txt` **未读全**：只读到约前 4 万字。没读：用户对象页、回调事件页、代付安全页、多重验证设置页、`signMessage` 页。官方 SDK `@privy-io/node` 0.43.0 的类型定义读了原文，没有运行。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| PV-01 | 访问令牌核验 | 令牌内容 | ES256 签名；`iss` 为 `privy.io`，`aud` 为应用编号，`exp` 一般是签发后 1 小时；SDK 核验后返回 `app_id`、`issuer`、`issued_at`、`expiration`、`session_id`、`user_id` | 每个请求都在服务端核验；签发方、应用编号、过期时间任一不对就拒绝；身份只认 `user_id` | access-tokens 页 | SDK 0.43.0 `lib/auth.d.ts` 的返回类型与文档一致。文档一处说核验公钥是 Ed25519，但令牌是 ES256：**说法矛盾** | 真实公钥的格式：**待验** | D1 | follow |
| PV-02 | 查询用户 | 钱包归属 | 按用户编号查：`GET /api/v1/users/<编号>`（要应用密钥）；按钱包地址查：`POST /api/v1/users/wallet/address`；按编号查有限频 | 批准跟投时由服务端查一次，确认钱包地址属于这个用户，把两者一起写进批准名单；之后只认名单。钱包换了或解绑了，不跟着改，拒绝并通知发起人。（CR-005）同时取 `linked_accounts` 里类型为 `email` 的登录邮箱，一起写进名单，只用来发到账邮件；没有邮箱就不批准 | querying-users 页 | — | 返回里钱包列表和邮箱的形状（用户对象页没读）：**待验** | D1 | follow |
| PV-03 | 结构化签名 | 返回的签名 | 只写返回 `signature` 字符串。开了代付的钱包会被升级成合约钱包，地址上有合约代码；这种钱包要用 ERC-1271 模式签名，核验方调用 `isValidSignature`，不用 `ecrecover` | 赎回签名**默认拒绝**，只有下面一种情况接受：`ecrecover` 得到的地址正好等于批准名单里的签名钱包地址，内容的应用编号、链编号、地址、一次性编号、签名时间都对。CR-003 之后签名钱包不开代付，是普通账户，不走合约核验 | sign-typed-data 页、erc-1271 页 | 参数名文档写 `signatureOptions`，示例代码写 `signature_options`：**说法矛盾** | 代付钱包的签名格式：**待验** | D1 | follow |
| PV-04（2026-12-23 弃用，CR-003 不再用钱包转账和代付） | 钱包地址 | 开代付后地址会不会变 | 没明说；文档说钱包被"升级"成合约，并与另建合约账户的做法对比 | 批准名单按地址登记；地址一变，按 PV-02 拒绝 | gas overview、erc-1271 页 | — | 升级前后地址是否相同：**待验** | D1 | follow |
| PV-05（2026-12-23 弃用，CR-003 不再用钱包转账和代付） | 发 USDC | 转账 | 调用 USDC 合约的 `transfer`，用 `sendTransaction` 发出；示例在 Base（链编号 8453） | 收款地址、USDC 合约、链编号都取自受保护配置，不接受页面参数；拿到交易编号后按第 13 节在链上核对 | send-usdc 页 | — | 代付时返回的是交易编号还是批量调用编号：**待验** | D1 | follow |
| PV-06（2026-12-23 弃用，CR-003 不再用钱包转账和代付） | 代付 | 计费和上限 | 预付额度或后付（后付只给企业版）；主网代付要绑支付方式；必须用安全飞地执行；每笔交易可单独决定代不代付；每人、每天的上限要应用自己写 | 只给已批准的跟投人、只给"向登记的充值地址转 USDC"代付；每人每天最多 2 次。预付额度就是硬上限，登记进授权清单"外部上限" | gas overview、setup、限额示例页 | — | 额度用完时的样子；Privy 自己有没有限频：**待验** | D1 | follow |
| PV-07（2026-12-23 弃用，CR-003 不再用钱包转账和代付） | 转账策略 | 只许转到指定地址 | 策略可以限定币种、链和收款地址，默认拒绝；用户自己在浏览器里签名的钱包是否也受策略约束，没写 | 能配就配上，但**不当作唯一防线**；仍靠受保护配置和 runner 的链上核对 | transfer policies、policies overview 页 | — | 对浏览器内钱包是否生效：**待验** | D1 | follow |
| PV-08 | 多重验证 | 能否强制 | 由用户自己开通；应用可以规定哪些动作要多重验证；支持通行密钥、验证器和短信，文档提醒短信可被劫持 | 跟投人没开通通行密钥或验证器，就不显示存入和赎回；不接受短信 | mfa overview 页 | — | 能否在应用层强制开通：**待验** | D1 | follow |
| PV-09 | 允许的域名 | 来源限制 | 不设就默认放行；不支持 `*.vercel.app` 这种通配；不能带路径 | 生产应用只填正式域名；测试应用只填 `manual-test` 的稳定域名和本机。没设域名的应用不上线，D1 在控制台核对 | allowed-domains 页、安全问答 | — | — | D1 | follow |
| PV-10 | 内容安全策略 | 需要放行的来源 | 至少 `https://auth.privy.io`（框架、连接）和 `https://*.rpc.privy.systems`（连接）；建议先用只报告模式 | 用严格的 CSP，只放行这些来源和自己的接口；SDK 升级后重测 | csp 页 | — | 代付和多链需要的其他来源：**待验** | E3 | follow |
| PV-11 | 会话 | Cookie | 可以设成 HttpOnly | 打开 | allowed-domains 页 | — | — | D1 | follow |
| PV-12 | 托管 | 谁能动钱 | 私钥在安全飞地里分片，Privy 不能单方面动用户的钱；开发者如果配置了代签，就能在策略范围内代用户签名；用户可以导出私钥 | 不配置任何代签；D1 在控制台核对没有开启 | 安全问答、开发者条款 | — | — | D1 | follow |
| PV-13 | 防滥用 | 注册 | 建议打开隐形验证码，屏蔽网络电话号码、带"+"的邮箱和临时邮箱 | 全部打开 | 价格页 | — | — | D1 | follow |
| PV-14 | 价格 | 免费档 | 每月 0 到 499 个活跃用户免费，含 5 万次签名、100 万美元交易额；超出后 Core 档每月 299 美元 | 到 400 个活跃用户发邮件提醒；不自动升级 | 价格页 | — | — | D1 | follow |
| PV-15 | 条款 | 责任 | 按现状提供；直接损失的赔偿上限是过去 12 个月付的费用；开发者对自己提供的服务负全责 | 接受；风险写进 plan-draft 11.9 | 开发者条款（2025-12-16 版） | — | 可接受使用政策没读 | D1 | follow |

本服务有测试应用可以先核对；核对之前 `follow` 标"外部契约待验"，其他工作照常继续。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`follow`、`console`；解析和 Mock 由 `foundation` 实现。签名样例只给消息，签名本身由测试里一把固定的测试私钥现算，不存任何真实私钥。PV-04 到 PV-07 已弃用，不写样例。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `privy-token-ok` | PV-01 | 正例 | 核验通过，身份取 `sub` | 适配器解析 |
| `privy-token-wrong-aud` | PV-01 | 反例 | 应用编号不对，拒绝 | 适配器解析 |
| `privy-token-expired` | PV-01 | 反例 | 过期，拒绝 | 适配器解析 |
| `privy-token-alg-none` | PV-01 | 反例 | 拒绝。旧解析会失败：只解码不验签就会收下 | 适配器解析 |
| `privy-key-ed25519` | PV-01 | 反例 | 公钥类型与令牌算法对不上，拒绝，不回落成不校验 | 单元测试 |
| `privy-user-ok` | PV-02、PV-08 | 正例 | 找到签名专用钱包和通行密钥，可以批准 | Mock 响应 |
| `privy-user-wallet-in-linked` | PV-02 | 正例 | 从 `linked_accounts` 里找到类型为 Privy 的钱包。旧解析会失败：只读顶层 `wallet` 字段会说"没有钱包" | 适配器解析 |
| `privy-user-no-wallet` | PV-02 | 反例 | 签名钱包没建好，不批准 | Mock 响应 |
| `privy-user-sms-only` | PV-08 | 反例 | 只开了短信验证，不批准 | Mock 响应 |
| `privy-user-no-email` | PV-02 | 反例 | （CR-005）`linked_accounts` 里没有邮箱，不批准 | Mock 响应 |
| `privy-sig-ok` | PV-03 | 正例 | 恢复出的地址等于登记地址，收下 | 单元测试 |
| `privy-sig-wrong-chain` | PV-03 | 反例 | 链编号不对，拒绝 | 单元测试 |
| `privy-sig-stale` | PV-03 | 反例 | 签名时间早于提交时间 5 分钟以上，拒绝 | 单元测试 |
| `privy-sig-wrapped` | PV-03 | 反例 | 签名比 65 字节长（合约钱包包装过），拒绝。旧解析会失败：截取前 65 字节去恢复会得到错误地址 | 单元测试 |
| `privy-domains-ok` | PV-09 | 正例 | 生产应用只有正式域名，通过 | 单元测试 |
| `privy-domains-wildcard` | PV-09 | 反例 | 出现通配或空列表，配置检查不通过 | 单元测试 |
| `privy-csp-ok` | PV-10 | 正例 | 放行的来源只有这几个 | 单元测试 |
| `privy-cookie-off` | PV-11 | 反例 | 没开 HttpOnly，配置检查不通过 | 单元测试 |
| `privy-signers-on` | PV-12 | 反例 | 配了代签，配置检查不通过 | 单元测试 |
| `privy-antibot-ok` | PV-13 | 正例 | 防机器人都打开，通过 | 单元测试 |
| `privy-accounts-400` | PV-14 | 降级 | 到 400 个账号，拒绝新账号登录，老账号照常 | Mock 响应 |

```json
{
  "privy-token-ok": {"header": {"alg": "ES256"}, "claims": {"iss": "privy.io", "aud": "app_test_0001", "sub": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", "sid": "sess_0001", "iat": 1798000000, "exp": 1798003600}},
  "privy-token-wrong-aud": {"header": {"alg": "ES256"}, "claims": {"iss": "privy.io", "aud": "app_other_0002", "sub": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", "iat": 1798000000, "exp": 1798003600}},
  "privy-token-expired": {"header": {"alg": "ES256"}, "claims": {"iss": "privy.io", "aud": "app_test_0001", "sub": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", "iat": 1797990000, "exp": 1797993600}, "now": 1798000000},
  "privy-token-alg-none": {"header": {"alg": "none"}, "claims": {"iss": "privy.io", "aud": "app_test_0001", "sub": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", "exp": 1798003600}},
  "privy-key-ed25519": {"verificationKeyType": "Ed25519", "tokenAlg": "ES256"},
  "privy-user-ok": {"id": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa", "linked_accounts": [{"type": "email", "address": "follower_0001@example.com"}, {"type": "wallet", "wallet_client_type": "privy", "chain_type": "ethereum", "address": "0x00000000000000000000000000000000000000f1"}], "mfa_methods": [{"type": "passkey"}]},
  "privy-user-wallet-in-linked": {"id": "did:privy:bbbbbbbbbbbbbbbbbbbbbbbbb", "linked_accounts": [{"type": "email", "address": "follower_0002@example.com"}, {"type": "wallet", "wallet_client_type": "privy", "chain_type": "ethereum", "address": "0x00000000000000000000000000000000000000f2"}], "mfa_methods": [{"type": "totp"}]},
  "privy-user-no-wallet": {"id": "did:privy:ccccccccccccccccccccccccc", "linked_accounts": [{"type": "email", "address": "follower_0003@example.com"}], "mfa_methods": [{"type": "passkey"}]},
  "privy-user-sms-only": {"id": "did:privy:ddddddddddddddddddddddddd", "linked_accounts": [{"type": "wallet", "wallet_client_type": "privy", "chain_type": "ethereum", "address": "0x00000000000000000000000000000000000000f4"}], "mfa_methods": [{"type": "sms"}]},
  "privy-user-no-email": {"id": "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee", "linked_accounts": [{"type": "wallet", "wallet_client_type": "privy", "chain_type": "ethereum", "address": "0x00000000000000000000000000000000000000f5"}], "mfa_methods": [{"type": "passkey"}]},
  "privy-sig-ok": {"domain": {"name": "btdr-follow", "version": "1", "chainId": 8453}, "message": {"appId": "app_test_0001", "signer": "<测试私钥对应的地址>", "nonce": "nonce_0001", "signedAt": "2027-03-01T15:00:00Z"}, "submittedAt": "2027-03-01T15:01:00Z"},
  "privy-sig-wrong-chain": {"domain": {"name": "btdr-follow", "version": "1", "chainId": 1}, "message": {"appId": "app_test_0001", "signer": "<测试私钥对应的地址>", "nonce": "nonce_0002", "signedAt": "2027-03-01T15:00:00Z"}, "submittedAt": "2027-03-01T15:01:00Z"},
  "privy-sig-stale": {"domain": {"name": "btdr-follow", "version": "1", "chainId": 8453}, "message": {"appId": "app_test_0001", "signer": "<测试私钥对应的地址>", "nonce": "nonce_0003", "signedAt": "2027-03-01T15:00:00Z"}, "submittedAt": "2027-03-01T15:06:01Z"},
  "privy-sig-wrapped": {"signatureBytes": 130, "note": "测试里把普通签名再包一层，长度超过 65 字节"},
  "privy-domains-ok": {"app": "prod", "allowedOrigins": ["https://app.example.com"]},
  "privy-domains-wildcard": {"app": "prod", "allowedOrigins": ["https://*.vercel.app"]},
  "privy-csp-ok": {"frame-src": ["https://auth.privy.io"], "connect-src": ["'self'", "https://auth.privy.io", "https://*.rpc.privy.systems"]},
  "privy-cookie-off": {"httpOnlyCookies": false},
  "privy-signers-on": {"sessionSigners": ["signer_0001"], "agentSigners": []},
  "privy-antibot-ok": {"captcha": true, "blockVoip": true, "blockPlusEmail": true, "blockTempEmail": true},
  "privy-accounts-400": {"accountsSeen": 400, "newAccount": "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee", "existingAccount": "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa"}
}
```

PV-15（条款）没有可解析的数据，不写样例，D1 由发起人人工核对。

## 12. 币安充值（发起人转入的跟投款）

> 2026-12-23 新增（CR-002）。**CR-003 之后**跟投人不再直接充值到子账户，本节只用来核对发起人把跟投款转进子账户的那笔（BD-02 到 BD-07）；BD-01 不再用。读过的资料：币安开发文档全文 `llms-full.txt`（本机下载，约 8.5 MB，只搜读了充值、子账户、旅行规则相关段落），官方 SDK `@binance/wallet` 22.2.12 的类型定义（读了原文，没有运行）。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| BD-01（2026-12-23 弃用，CR-003 不再给跟投人看子账户充值地址） | `GET /sapi/v1/capital/deposit/address` | 充值地址 | 参数 `coin`、`network`；返回 `address`、`coin`、`tag`、`url`，都可缺省 | 每条登记的链单独查；`tag` 必须为空；与受保护配置里的地址不一致，就关闭那条链的存入并发邮件。不默认各链地址相同 | Wallet 充值地址页 | SDK 类型一致，四个字段都标为可缺省 | 子账户的只读密钥能否调用：**待验** | D1 | follow |
| BD-02 | `GET /sapi/v1/capital/config/getall` | 每条网络的设置 | 每条网络有 `depositEnable`、`contractAddress`、`minConfirm`、`unLockConfirm`、`depositDust`、`busy`、`sameAddress`、`withdrawTag` 等，都可缺省 | `contractAddress` 必须等于登记的原生 USDC 合约；`depositEnable` 为假或 `busy` 为真，就暂停那条链的存入；低于 `depositDust` 不让发起转账；缺字段按不能存处理 | Wallet 全币种信息页 | SDK 类型列出了这些字段 | USDC 在哪几条链开了充值：**待验** | 上线前只读核对 | follow |
| BD-03 | `GET /sapi/v1/capital/deposit/hisrec` | 充值记录 | `id`、`amount`（字符串）、`coin`、`network`、`status`、`address`、`txId`、`insertTime`、`completeTime`、`transferType`、`confirmTimes`、`unlockConfirm`、`walletType`、`travelRuleStatus`，都可缺省；`status` 为 0 待确认、1 成功、2 拒绝、6 已入账但不能提、7 充错、8 等用户确认；默认查 90 天，一次最多 1000 条 | 只认 `status` 为 1 且 `travelRuleStatus` 为 0 的；6 先等，7、8、2 都不计入并发邮件；金额按十进制字符串解析；交易编号、网络、币种、地址都要和链上核对的结果一致；缺充值地址的记待核实 | Wallet 充值记录页、变更日志 | SDK 类型和状态枚举与文档一致 | 各状态的真实返回：**待验** | 上线前只读核对 | follow |
| BD-04 | 同上，`includeSource=true` | 来源地址 | 文档说会返回 `sourceAddress`；SDK 的返回类型里**没有**这个字段 | 不靠它判断是谁转的；来源以链上转账事件为准（CH-01） | SDK `DepositHistoryRequest` 的注释 | 文档与 SDK 类型不一致 | 是否真的返回：**待验** | 上线前只读核对 | follow |
| BD-05 | 同上 | 旅行规则 | `travelRuleStatus` 为 1 表示要补填汇款人信息才能用；补填接口只给"需要旅行规则的本地实体" | 不代填；发邮件请发起人在币安里手动处理，处理好之前不计入本金 | 变更日志 2025-09-12、旅行规则页 | — | 发起人的账户属不属于这类实体：**待验** | 上线前只读核对 | follow |
| BD-06 | 同上 | 站内转账 | 站内转账的交易编号以 "Off-chain transfer" 开头 | 不计入；跟投只认链上转账 | 变更日志 2024-05-28 | — | — | 上线前只读核对 | follow |
| BD-07 | 余额 | USDC 到了哪个钱包、能不能直接买股票 | 没写清 | 按 BN-16 的读法读余额；读不到就不买，发邮件 | — | — | 充值进来的 USDC 能否直接用于美股下单：**待验** | 上线前只读核对 | trading |

本服务没有沙箱；关联板块标"外部契约待验"。D1 由发起人在币安 App 里按 V-10 小额实测（人工项 `receive-wallet`）；接口形状要等只读密钥建好，在上线前只读核对（V-2）时一起核对。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`follow`（核对发起人转进子账户的跟投款）、`trading`；解析和 Mock 由 `foundation` 实现。地址、合约、交易编号都是假值。BD-01 已弃用，不写样例。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `bd-config-ok` | BD-02 | 正例 | USDC 在这条链可充值，合约与配置一致 | 适配器解析 |
| `bd-config-disabled` | BD-02 | 反例 | `depositEnable` 为假，这条链不开放 | 适配器解析 |
| `bd-config-busy` | BD-02 | 反例 | `busy` 为真，这条链暂停 | 适配器解析 |
| `bd-config-no-contract` | BD-02 | 反例 | 缺 `contractAddress`，按不能存处理 | 适配器解析 |
| `bd-history-ok` | BD-03 | 正例 | 状态成功，按 499.50 计入 | Mock 响应 |
| `bd-history-amount-number` | BD-03 | 反例 | 金额是数字不是字符串，记"待核实"。旧解析会失败：直接当浮点数用会带进误差 | 适配器解析 |
| `bd-history-pending` | BD-03 | 降级 | 状态 0，等下一轮 | Mock 响应 |
| `bd-history-credited-locked` | BD-03 | 降级 | 状态 6，先等 | Mock 响应 |
| `bd-history-wrong` | BD-03 | 反例 | 状态 7，不计入并通知 | Mock 响应 |
| `bd-history-source` | BD-04 | 正例 | 有 `sourceAddress` 也不拿来判断归属 | 适配器解析 |
| `bd-history-travel-rule` | BD-05 | 反例 | 要补填汇款人信息，不计入并通知 | Mock 响应 |
| `bd-history-offchain` | BD-06 | 反例 | 站内转账，不计入 | 适配器解析 |
| `bd-balance-usdc` | BD-07 | 正例 | 读到 USDC 可用余额 | Mock 响应 |
| `bd-balance-missing` | BD-07 | 降级 | 读不到 USDC，不买并发邮件 | Mock 响应 |

```json
{
  "bd-config-ok": {"coin": "USDC", "networkList": [{"network": "BASE", "depositEnable": true, "busy": false, "contractAddress": "0x00000000000000000000000000000000000000a1", "minConfirm": 1, "unLockConfirm": 10, "depositDust": "0.01", "withdrawIntegerMultiple": "0.000001"}]},
  "bd-config-disabled": {"coin": "USDC", "networkList": [{"network": "BASE", "depositEnable": false, "busy": false, "contractAddress": "0x00000000000000000000000000000000000000a1"}]},
  "bd-config-busy": {"coin": "USDC", "networkList": [{"network": "BASE", "depositEnable": true, "busy": true, "contractAddress": "0x00000000000000000000000000000000000000a1"}]},
  "bd-config-no-contract": {"coin": "USDC", "networkList": [{"network": "BASE", "depositEnable": true, "busy": false}]},
  "bd-history-ok": [{"id": "dep_0001", "amount": "499.5", "coin": "USDC", "network": "BASE", "status": 1, "address": "0x00000000000000000000000000000000000000b2", "txId": "0x000000000000000000000000000000000000000000000000000000000000c001", "insertTime": 1798000000000, "travelRuleStatus": 0, "transferType": 0}],
  "bd-history-amount-number": [{"id": "dep_0002", "amount": 499.5, "coin": "USDC", "network": "BASE", "status": 1, "txId": "0x000000000000000000000000000000000000000000000000000000000000c002", "travelRuleStatus": 0}],
  "bd-history-pending": [{"id": "dep_0003", "amount": "100", "coin": "USDC", "network": "BASE", "status": 0, "txId": "0x000000000000000000000000000000000000000000000000000000000000c003", "travelRuleStatus": 0}],
  "bd-history-credited-locked": [{"id": "dep_0004", "amount": "100", "coin": "USDC", "network": "BASE", "status": 6, "txId": "0x000000000000000000000000000000000000000000000000000000000000c004", "travelRuleStatus": 0}],
  "bd-history-wrong": [{"id": "dep_0005", "amount": "100", "coin": "USDC", "network": "BASE", "status": 7, "txId": "0x000000000000000000000000000000000000000000000000000000000000c005"}],
  "bd-history-source": [{"id": "dep_0006", "amount": "100", "coin": "USDC", "network": "BASE", "status": 1, "address": "0x00000000000000000000000000000000000000b2", "txId": "0x000000000000000000000000000000000000000000000000000000000000c006", "travelRuleStatus": 0, "sourceAddress": "0x00000000000000000000000000000000000000e9"}],
  "bd-history-travel-rule": [{"id": "dep_0007", "amount": "100", "coin": "USDC", "network": "BASE", "status": 1, "txId": "0x000000000000000000000000000000000000000000000000000000000000c007", "travelRuleStatus": 1}],
  "bd-history-offchain": [{"id": "dep_0008", "amount": "100", "coin": "USDC", "network": "BASE", "status": 1, "txId": "Off-chain transfer 0000000001", "travelRuleStatus": 0}],
  "bd-balance-usdc": [{"asset": "USDC", "free": "1499.5", "locked": "0", "freeze": "0"}],
  "bd-balance-missing": []
}
```

## 13. 公链只读接口（核对转账和付款）

> 2026-12-23 新增（CR-002）。按以太坊 JSON-RPC 的通用规范和 ERC-20 的 `Transfer` 事件写，没有读具体服务商的文档。**CR-004 之后**每条链只用一家服务商，2026-12-24 定为 Alchemy（CH-04）；找转账改用 Alchemy 自有的 `alchemy_getAssetTransfers`，回执仍用标准接口核对，2026-12-24 在测试网实测过（CH-01、CH-03）。

| 编号 | 接口或回调 | 字段或行为 | 文档写的取值或形状 | 期望 | 文档依据 | 已做的低成本核对与结果 | 还没验证的 | 最晚真实核对时点 | 负责板块 |
|---|---|---|---|---|---|---|---|---|---|
| CH-01 | `alchemy_getAssetTransfers`、`eth_getTransactionReceipt`（CR-004，原为 `eth_getLogs`） | 找转入收款地址的转账 | 转账接口按 `toAddress`、`contractAddresses`、`category`（`erc20`）、`fromBlock`、`toBlock` 查，带 `withMetadata`、`maxCount`，按 `pageKey` 翻页；每条有 `hash`、`blockNum`、`uniqueId`（"交易编号:log:序号"）、`rawContract.value`（原始值）、`rawContract.decimal`（`0x6`）、`metadata.blockTimestamp`。回执里有 `status` 和 USDC 合约的 `Transfer(from, to, value)` 事件 | （CR-003）只认登记的原生 USDC 合约发出的 `Transfer`：`to` 等于发起人的收款地址、金额（6 位小数）正好等于跟投人登记的到账金额、在认领窗口里（CR-005：点"已跟投"前 20 分钟到点击后 1 小时）。（CR-004）转账接口按 `pageKey` 翻到最后一页，按 `uniqueId` 去重；每笔候选再查回执：`status` 为 `0x1`，日志里有这笔 `Transfer`，对不上的不算。区块已最终确认才计入，没确认的先显示"已看到"（CR-005）。**不看 `from`**：交易所提币的转出方是交易所。窗口结束后仍不是正好一笔，就转人工（CR-005） | ERC-20、JSON-RPC 规范；转账接口按 D1 实测 | 2026-12-24 测试网已验（CR-004）：免费档 `eth_getLogs` 一次只许 10 个区块（报 `-32600`，提示升级 PAYG），48 小时窗在 Base Sepolia 约 86.4 万块、Arbitrum Sepolia 约 63.9 万块，20 分钟在 Base 也有约 6000 块，按段扫做不到；转账接口一次查完整个窗口，按 `pageKey` 翻页不重叠；逐笔查回执能对上（`status` 为 `0x1`、USDC 合约发出的 `Transfer`、金额相等、区块号不大于最终确认块） | 主网：**待验**（V-11） | D1 | follow |
| CH-02 | `eth_chainId` | 链编号 | 十六进制字符串 | 每次核对先确认链编号等于登记的那条链，不对就拒绝 | JSON-RPC 规范 | — | — | D1 | follow |
| CH-03 | 确认数 | 回滚 | 新块可能被回滚 | 至少等到币安的 `minConfirm`（BD-02）和我们自己定的确认数中较大的那个，再计入 | — | 2026-12-24 测试网实测：最终确认块落后最新块，Base Sepolia 约 9010 块（约 30 分钟），Arbitrum Sepolia 约 4193 块（约 17 分钟）；用作跟投页预计时间的初值（CR-005） | 各链取多少：C3 定；主网的落后时间：**待验**（V-11） | E3 | follow |
| CH-04 | 服务商 | 返回是否可信 | 单个服务商可能出错或被篡改 | （CR-004）每条链只用一家服务商，不做两家比对。服务商报错或超时就返回"不可用"，不计入；429 照限速规则记"推迟"。计入本金前还要核对币安充值记录（BD-03） | — | — | 已定 Alchemy（CR-004） | D1 | follow |
| CH-05 | 原生 USDC 合约 | 各链的合约地址 | 由发行方 Circle 公布 | 写进受保护配置；必须同时等于 Circle 公布的地址和币安返回的 `contractAddress`（BD-02），否则那条链不开放 | — | — | Circle 官方地址表没读：**待验** | D1 | follow |
| CH-06 | 付款核对 | 发起人转给跟投人的钱 | 同 CH-01 | `to` 等于付款单上的地址，链和 USDC 合约对得上，金额正好等于应付；一笔链上转账只能核销一张付款单；不满足就在页面显示"金额不符"，不显示"已付" | 同 CH-01 | — | — | E3 | follow |

本服务按通用规范写（CR-004 起找转账用 Alchemy 自有接口），没有沙箱之分；测试用测试网和 Mock。服务版本、中转或部署入口、配置改变时，这一节的真实核对要重做。

### 合成样例

使用的板块：`follow`、`console`；解析和 Mock 由 `foundation` 实现。金额按 USDC 的 6 位小数，500.000000 USDC 即 `500000000`。（CR-004）`ch-logs-*` 和 `ch-not-finalized` 里的 `logs` 现在当回执里的日志用；找转账的返回见 `ch-transfers-*`。回执必须带 `transactionHash`、`blockNumber`（等于候选的交易编号和 `blockNum`），每条日志必须带 `logIndex`（等于候选 `uniqueId` 的序号）；缺一项就是"读不清"，整次不可用。Mock 和真实一样核（第四次审查 F26，地基返修收尾）。

| 用例名 | 行 | 类型 | 期望 | 用在 |
|---|---|---|---|---|
| `ch-logs-one-match` | CH-01 | 正例 | 正好一笔转入收款地址的 500.00，认领 | Mock 响应 |
| `ch-logs-two-same` | CH-01 | 反例 | 同额两笔，记"待核实" | Mock 响应 |
| `ch-logs-wrong-token` | CH-01 | 反例 | 不是原生 USDC 合约发出的，不算 | Mock 响应 |
| `ch-logs-value-hex` | CH-01 | 正例 | 金额按十六进制解析为 500.000000。旧解析会失败：当十进制读会得到错误金额 | 适配器解析 |
| `ch-transfers-one-page` | CH-01 | 正例 | （CR-004）转账接口一页一笔：`rawContract.value` 按十六进制、`rawContract.decimal` 为 `0x6`，解析为 500.000000；交易编号取 `hash`，区块时间取 `metadata.blockTimestamp` | 适配器解析 |
| `ch-transfers-paged` | CH-01 | 正例 | （CR-004）第一页带 `pageKey`，再查第二页；两页合起来 3 笔，`uniqueId` 不重复。旧解析会失败：只读第一页，漏掉第三笔 | Mock 响应 |
| `ch-receipt-failed` | CH-01 | 反例 | （CR-004）转账接口列出了这笔，但回执 `status` 为 `0x0`，不算 | Mock 响应 |
| `ch-chainid-ok` | CH-02 | 正例 | `0x2105` 即 8453 | 适配器解析 |
| `ch-chainid-wrong` | CH-02 | 反例 | 链编号不对，拒绝 | 适配器解析 |
| `ch-not-finalized` | CH-03 | 降级 | 区块还没到最终确认：显示"已看到，等待确认"，不计入（CR-005） | Mock 响应 |
| `ch-provider-error` | CH-04 | 反例 | （CR-004）服务商报错，返回"不可用"，不计入；超时同样处理 | Mock 响应 |
| `ch-usdc-not-circle` | CH-05 | 反例 | 配置的合约不是 Circle 的原生 USDC，这条链不开放 | 单元测试 |
| `ch-payout-exact` | CH-06 | 正例 | 正好等于应付，已付 | Mock 响应 |
| `ch-payout-short` | CH-06 | 反例 | 少 0.01，金额不符，生成补付单 | Mock 响应 |
| `ch-payout-before-sheet` | CH-06 | 反例 | 转账早于付款单生成，不核销 | Mock 响应 |

```json
{
  "ch-logs-one-match": {"chainId": "0x2105", "finalized": "0x20", "logs": [{"address": "0x00000000000000000000000000000000000000a1", "topics": ["<Transfer 事件签名>", "<交易所热钱包，填充成 32 字节>", "<收款地址 0x...b0，填充成 32 字节>"], "data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "blockNumber": "0x10", "blockTimestamp": "0x6b2c0000", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d001", "logIndex": "0x0"}]},
  "ch-logs-two-same": {"chainId": "0x2105", "finalized": "0x20", "logs": [{"address": "0x00000000000000000000000000000000000000a1", "data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "blockNumber": "0x10", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d002", "logIndex": "0x0"}, {"address": "0x00000000000000000000000000000000000000a1", "data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "blockNumber": "0x11", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d003", "logIndex": "0x0"}]},
  "ch-logs-wrong-token": {"chainId": "0x2105", "finalized": "0x20", "logs": [{"address": "0x00000000000000000000000000000000000000ff", "data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "blockNumber": "0x10", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d004", "logIndex": "0x0"}]},
  "ch-logs-value-hex": {"data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "expectUsdc": "500.000000"},
  "ch-transfers-one-page": {"result": {"transfers": [{"blockNum": "0x10", "hash": "0x000000000000000000000000000000000000000000000000000000000000d006", "uniqueId": "0x000000000000000000000000000000000000000000000000000000000000d006:log:0", "to": "0x00000000000000000000000000000000000000b0", "rawContract": {"address": "0x00000000000000000000000000000000000000a1", "value": "0x1dcd6500", "decimal": "0x6"}, "metadata": {"blockTimestamp": "2027-01-05T15:00:00.000Z"}}]}, "expectUsdc": "500.000000"},
  "ch-transfers-paged": {"pages": [{"result": {"transfers": [{"blockNum": "0x10", "hash": "0x000000000000000000000000000000000000000000000000000000000000d007", "uniqueId": "0x000000000000000000000000000000000000000000000000000000000000d007:log:0", "rawContract": {"address": "0x00000000000000000000000000000000000000a1", "value": "0x1dcd6500", "decimal": "0x6"}}, {"blockNum": "0x11", "hash": "0x000000000000000000000000000000000000000000000000000000000000d008", "uniqueId": "0x000000000000000000000000000000000000000000000000000000000000d008:log:0", "rawContract": {"address": "0x00000000000000000000000000000000000000a1", "value": "0x1dcd6500", "decimal": "0x6"}}], "pageKey": "synthetic-page-2"}}, {"result": {"transfers": [{"blockNum": "0x12", "hash": "0x000000000000000000000000000000000000000000000000000000000000d009", "uniqueId": "0x000000000000000000000000000000000000000000000000000000000000d009:log:0", "rawContract": {"address": "0x00000000000000000000000000000000000000a1", "value": "0x1dcd6500", "decimal": "0x6"}}]}}], "expectCount": 3},
  "ch-receipt-failed": {"transfer": {"blockNum": "0x10", "hash": "0x000000000000000000000000000000000000000000000000000000000000d00a", "uniqueId": "0x000000000000000000000000000000000000000000000000000000000000d00a:log:0", "rawContract": {"address": "0x00000000000000000000000000000000000000a1", "value": "0x1dcd6500", "decimal": "0x6"}}, "receipt": {"status": "0x0", "blockNumber": "0x10", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d00a", "logs": []}},
  "ch-chainid-ok": {"result": "0x2105", "expect": 8453},
  "ch-chainid-wrong": {"result": "0x1", "expect": 8453},
  "ch-not-finalized": {"chainId": "0x2105", "finalized": "0x0f", "logs": [{"address": "0x00000000000000000000000000000000000000a1", "data": "0x000000000000000000000000000000000000000000000000000000001dcd6500", "blockNumber": "0x10", "transactionHash": "0x000000000000000000000000000000000000000000000000000000000000d005", "logIndex": "0x0"}]},
  "ch-provider-error": {"chainId": "0x2105", "finalized": "0x20", "getAssetTransfers": {"jsonrpc": "2.0", "id": 1, "error": {"code": -32603, "message": "synthetic internal error"}}},
  "ch-usdc-not-circle": {"config": {"chainId": 8453, "usdc": "0x00000000000000000000000000000000000000ff"}, "circle": {"8453": "0x00000000000000000000000000000000000000a1"}},
  "ch-payout-exact": {"payout": {"to": "0x00000000000000000000000000000000000000c3", "amount": "619.00", "createdAt": "2027-06-01T14:00:00Z"}, "transfer": {"to": "0x00000000000000000000000000000000000000c3", "value": "619000000", "blockTime": "2027-06-01T15:00:00Z", "txHash": "0x000000000000000000000000000000000000000000000000000000000000e001"}},
  "ch-payout-short": {"payout": {"to": "0x00000000000000000000000000000000000000c3", "amount": "619.00", "createdAt": "2027-06-01T14:00:00Z"}, "transfer": {"to": "0x00000000000000000000000000000000000000c3", "value": "618990000", "blockTime": "2027-06-01T15:00:00Z", "txHash": "0x000000000000000000000000000000000000000000000000000000000000e002"}},
  "ch-payout-before-sheet": {"payout": {"to": "0x00000000000000000000000000000000000000c3", "amount": "619.00", "createdAt": "2027-06-01T14:00:00Z"}, "transfer": {"to": "0x00000000000000000000000000000000000000c3", "value": "619000000", "blockTime": "2027-06-01T13:00:00Z", "txHash": "0x000000000000000000000000000000000000000000000000000000000000e003"}}
}
```
