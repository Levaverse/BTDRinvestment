# C2 调研：下单渠道、信息源、托管服务（2026-12-21 快照）

> 供 `docs/plan-draft.md` 引用。"实测"指本次直接请求公开接口看到的返回；"文档"指读到官方页面（经网页工具摘要，上线前要对照原文）；"未核实"指没有证据。
> 全部是匿名、只读请求，没有登录任何账号，没有下单。

## 1. Bitget `rBTDR/USDT`（已弃用，2026-12-22 换成币安，见第 7 节）

| 事实 | 依据 |
|---|---|
| 交易对在线；最小下单 20 USDT；价格 2 位小数；数量 4 位小数；挂单、吃单费率都是 0.1% | 实测：V2 `spot/public/symbols`、V3 `market/instruments` |
| V2 盘口接口拒绝这个标的，返回 `40502 Please upgrade to access the V3 API`；V3 盘口可用 | 实测 |
| 盘口只有一档。快照时买一 3.12（160 股）、卖一 3.18（50 股），价差约 1.9% | 实测；文档也写 REST 盘口只返回一档 |
| 接口里 24 小时成交额约 2705 万 USDT，但 `platformTurnover24h` 只有约 702 USDT。前者应是美股本身的成交，不能当作平台内流动性 | 实测；"应是美股成交"是推断 |
| 下单走统一账户接口 `POST /api/v3/trade/place-order`，2026-08-11 起不需要白名单 | 文档 [1][2] |
| 部分 rToken 行情接口仍需白名单；公开成交明细不提供 | 文档 [3]；实测成交明细返回空 |
| 碎股只能在美股常规时段成交 | 文档 [3] |
| 常规时段订单可路由到美股盘口；其他时段流动性薄，非常规时段的价格保护放宽到参考价的 20% | 文档 [3][4] |
| 对 rToken，`timeInForce`（含 `ioc`、`fok`）被忽略，改用 `rTokenTimeInForce`：`gtd`（当前时段有效）或 `gtc`（90 天）。不支持改单 | 文档 [1][3] |
| `clientOid` 可自定（1 到 32 位），可用它查单。返回码 40010、40725、45001 表示结果未知，应按 `clientOid` 查询 | 文档 [1][5] |
| **API 下的单，取消后只保留 2 小时可查；** 成交和历史订单可查 90 天 | 文档 [5] |
| 市价单默认滑点：下单接口写 2%，交易指南写 1%，两处不一致。本项目不用市价单 | 文档 [1][3] |
| 子账户 API 创建接口面向统一账户主账户，要求绑定 IP（仅 IPv4）；子账户的"API 管理"权限默认关闭。文档没有提到仅限机构 | 文档摘要 [6]；**账号里是否真能开，未核实** |
| 权限项：`uta_mgt`、`uta_trade`、`withdraw` 等；一把密钥的读写类型是整把统一的。没看到"只许交易某个标的"的限制 | 文档 [6]；"没看到"不等于没有 |
| 模拟盘用请求头 `paptrading: 1` 加模拟盘密钥。是否支持 rToken 未核实 | 文档 [7] |
| 标的证券由 Alpaca Securities 托管；现金分红先扣 30% 预扣税；拆合股自动调整数量 | 文档 [4] |
| 可用地区由条款决定，rToken 另有限制，官方页没有列全 | 文档 [4][8]；以账号内实际显示和条款为准 |

## 2. 公司披露

| 来源 | 结果 |
|---|---|
| `data.sec.gov` 提交清单（JSON） | 实测可用。最近一份 6-K 是 2026-11-16；2026-08-10 有 424B5 和 F-3ASR。7 月底到 11 月底约 4 个月有 15 份 6-K、424B5、F-3 类文件 |
| `www.sec.gov` 文件正文 | 实测返回 403："Undeclared Automated Tool"。SEC 要求请求头写明机构名和联系邮箱，上限每秒 10 次 [9]。**没有项目专用邮箱之前读不到正文，本次没有绕过** |
| 公司 IR 网站、GlobeNewswire 订阅源 | 实测 403，拒绝自动访问。不绕过，改用公司 IR 的邮件订阅（是否提供、延迟多少，未核实） |
| SEC XBRL 接口 | C1 已知滞后，只作事后核对 |

## 3. 行情

| 来源 | 结果 |
|---|---|
| Yahoo（C1 用过） | 实测 429；非官方接口。不作正式来源 |
| Stooq | 实测返回浏览器验证页。不用 |
| Tiingo 免费档 | 每小时 50 次、每天 1000 次、每月 500 个代码；许可是个人内部使用 [10]。有复权日线 |
| Alpaca 免费档 | 历史日线可取全市场（SIP），结束时间须早于当前 15 分钟；实时只有 IEX [11]。只为行情开户对哪些地区开放，未核实 |

注意：Tiingo 和 Alpaca 的免费实时价都来自 IEX，两家互相核对没有意义。日线收盘价的来源口径不同，可以互相核对。

## 4. 托管与监控

| 服务 | 结果 |
|---|---|
| Neon 免费档 | 每项目每月 100 CU-小时（0.25 CU 约 400 小时）；空闲 5 分钟自动休眠、不能关；存储 1 GB；时间点恢复只有 6 小时 [12] |
| Neon 常开的代价 | 0.25 CU 全月常开是 182.5 CU-小时，超出免费额度；按量计费档 0.106 美元每 CU-小时，约 19 美元每月 |
| Neon 免费与付费并存 | 2026-12-22 核对官方文档：套餐按组织计，可以随时另建组织 [19]；免费额度按项目算，用完该项目停机到下个计费周期，数据不删 [12]。一个账号能否同时有付费和免费组织，文档没有明写，D1 建的时候确认 |
| Neon Auth（现名 Managed Better Auth） | 2026-12-22 核对：官方路线图已列为正式版 [17]；所有套餐都含，免费档 6 万月活；不支持开了 IP 白名单的项目；还没有多因素验证 |
| Vercel Hobby | 只限个人非商业用途 [13]。用自己的钱做投资算不算，官方没有明说 |
| Healthchecks.io | 免费 20 个检查 [14]；Telegram 告警渠道来自第三方文章，未核实 |

## 5. 大模型

| 模型 | 价格（每百万 token，输入 / 输出） | 依据 |
|---|---|---|
| Claude Opus 5.6（`claude-opus-5-6`） | 4 / 20 美元；支持结构化输出；要求 30 天数据保留（只送公开披露，可接受） | Anthropic 资料，2026-12-10 |
| OpenAI 旗舰档 | 检索到 `gpt-5.6-sol` 为 4 / 20 美元，但那是截至 2026-11 下旬的促销价，现价未核实 | 检索摘要 [15] |

2026-12-22 核对官方价格页：旗舰是 `gpt-6.3-astra`，每百万 token 输入 8、输出 40 美元；`gpt-6.2-sol` 为 2 / 10 美元。上表的 `gpt-5.6-sol` 已过时。各服务的接口细节见 `docs/provider-variants.md`。

**利益关联提示：** 有一篇行业媒体称 Tydal 项目背后的最终用户是 Anthropic [16]；公司公告只写"一家领先的 AI 实验室"。Claude 由 Anthropic 提供，所以读 Tydal 相关条款不能只靠 Claude。

## 6. 算术核对

- 首年项目净营业收入 2.10 亿美元，按 8%、10 年等额本息（年金系数 6.7101），借款本金达到约 14.09 亿美元时首年结余为 0。研报写 14.08 亿，差异来自 2.10 亿的舍入。
- 10 亿美元、8%、16 年等额本息，第 10 年末未偿本金 5.22 亿美元，与研报一致。

## 7. 币安美股 `BTDR`（2026-12-22，换渠道调研，取代第 1 节）

> "SDK"指币安官方 npm 包 `@binance/stocks` 1.2.2 的类型定义，只读了文件，没有运行。"文档"经网页工具摘要。没有登录账号，没有下单。

| 事实 | 依据 |
|---|---|
| "Stock trading is currently available for both Parent and Sub-accounts."；但错误码 486216 是"子账户不支持股票交易" | 官方 FAQ（2026-12-11 更新）[20]；错误码页 [23]。以子账户内实测为准 |
| 普通用户完成实名和双重验证可建最多 5 个子账户；划转只能由主账户操作 | 官方 FAQ（2026-11-20 更新）[21] |
| 通过 Alpaca Securities LLC 提供，成交、清算、托管都由合作券商负责 | 文档 [20] |
| **`BTDR` 是否在列：未核实。** 新闻引用过"币安行情"里的 BTDR 价格；发起人说可以交易 | 检索摘要；发起人 |
| 用其他币买会先换成 USDC；卖出回到资金账户，也是 USDC，可能不能马上动用 | 文档 [20] |
| 零佣金，另收平台费：每单最低 0.17 美元，或 0.01% 到 0.05%，看 VIP 等级；最低买 5 美元 | 文档 [20] |
| 限价不能偏离全美最优报价 10% 以上 | 文档 [20] |
| 下单：`POST /sapi/v1/equity/order/place`。限价单必填 `price`（最多 2 位小数）、`quantity`、`tradingSession`；`timeInForce` 只有 `DAY`、`GTC` | SDK、文档 [22] 一致 |
| `tokenize` 默认 `true`，标的支持代币化时会把买到的股票转成代币；不支持时忽略 | SDK、文档 [22] 一致 |
| `clientOrderId` 要 32 到 36 位；重复会被拒（486449）；可用它查单 | SDK、文档 [22][23] |
| `-1006`、`-1007` 表示是否执行未知 | 文档 [23] |
| 下单前要签一次免责声明，否则报 486410 | SDK、文档 [23] |
| 碎股规则互相矛盾：下单页允许限价碎股，错误码 486442 说碎股只能用市价单 | 文档 [22][23]。本项目只买整股，不受影响 |
| **没找到查持仓的接口。** 资金账户接口写着支持 "Stock Token"，是否包含股票本身没写 | 文档 [24] |
| 密钥权限接口有提现、内部划转、万向划转、杠杆、合约、IP 限制等开关，**没有单独的股票权限** | 文档 [25] |
| 没看到测试环境；订单和成交保留多久没写 | 文档 [22][23] |
| 地区：官方 FAQ 只说部分国家或地区不能用。条款正文和受限国家名单没能读到。币安 2026-07-22 有一条帖子列出美国、英国、欧洲经济区、香港、新加坡等受限，**它说的是哪个产品没能核实** | 文档 [20]；检索摘要 |
| 公开接口能不能访问按访问 IP 判断，所以要在生产服务器上单独测；不绕过限制 | 实测 |

## 来源

1. https://www.bitget.com/api-doc/uta/trade/Place-Reality-Order
2. https://www.bitget.com/support/articles/12560603891600
3. https://www.bitget.com/docs/uta/reality-trading-guide
4. https://www.bitget.com/academy/bitget-rtoken-faq
5. https://www.bitget.com/api-doc/uta/trade/Get-Order-Details
6. https://www.bitget.com/api-doc/uta/account/sub-account/SubAccount-API-Create
7. https://www.bitget.com/docs/uta/quick-start
8. https://www.bitget.com/campaigns/bitget-rtoken
9. https://www.sec.gov/os/accessing-edgar-data
10. https://www.tiingo.com/about/pricing
11. https://docs.alpaca.markets/us/docs/market-data-faq.md
12. https://neon.com/docs/introduction/plans.md
13. https://vercel.com/docs/limits/fair-use-guidelines
14. https://healthchecks.io/pricing
15. https://developers.openai.com/api/docs/pricing
16. https://www.theenergymag.com/news/market-news/bitdeer-announces-4-7-billion-16-year-ai-hpc-data-center-lease-for-tydal-norway-campus
17. https://neon.com/docs/auth/roadmap
18. https://bitget.com/api-doc/uta/best-practices （"仅现货"模式标为 coming soon）
19. https://neon.com/docs/manage/organizations
20. https://www.binance.com/en/support/faq/detail/7ae9ef8636e74e8b9c3b625677b83310
21. https://www.binance.com/en/support/faq/detail/360020632811
22. https://developers.binance.com/en/docs/catalog/advanced-trading-stocks-trading/api/rest-api/trade
23. https://developers.binance.com/en/docs/products/stocks/error-code
24. https://developers.binance.com/docs/wallet/asset/funding-wallet
25. https://developers.binance.com/docs/wallet/account/api-key-permission
