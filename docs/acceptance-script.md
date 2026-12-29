# 验收脚本

> 由 `docs/plan.md` 第 3、4 节派生（C4）。只列核心操作；完整检查由自动用例做。
> 除最后一节外都用假数据，不会真的下单、发信或花钱。
> 2026-12-23 按 CR-002、CR-003 更新：新增"跟投"一节和控制台的跟投管理；登录改为 Privy；去掉 Telegram。

## 开始前

1. 打开这次要验收的预览链接。
2. 在登录页填"调试口令"，点"以发起人身份进入"。口令存在你的密码管理器里。
3. 打开 `/debug`。下面说"运行场景 X"，都是在"场景"里选 X，点"运行场景"，等到显示"完成"。
4. 每条做完，点"清理本次数据"。

计划里没定名字的场景（例如"全链路""超时但成交"），地基交付时按实际名称改这份脚本。

## 地基

```
板块：foundation（地基）
用例：foundation:home-health、foundation:login-owner、foundation:debug-guard
操作：用手机宽度打开首页，看导航；重新打开登录页，点"以其他人身份进入"，打开首页和展示页；再点"以跟投人身份进入"，打开跟投页和首页；最后用没登录的浏览器窗口直接打开 /debug。
预期：首页有"状态""卖出""暂停与恢复""跟投人""付款单"，不用左右滑动；其他人打开首页看到"没有权限"，展示页正常；跟投人能打开跟投页，打开首页看到"没有权限"；没登录时 /debug 显示 404。
```

```
板块：foundation（地基）
用例：foundation:run-scenario、foundation:edgar-chain、foundation:cleanup
操作：运行场景"EDGAR 样板"，刷新页面，再点"清理本次数据"。
预期：/debug 显示最新一份披露的编号，刷新后还在；清理后消失。
```

## 行情与指标

```
板块：prices（行情与指标）
用例：prices:readings、prices:source-mismatch、prices:missing
操作：依次运行场景"行情正常""两源不一致""缺一天数据"，"行情正常"连续运行两次。
预期：第一个写出两家收盘价和各项均线，运行两次仍只有一条；后两个当天都标"无法判断"。
```

## 披露监测

```
板块：disclosures（披露监测）
用例：disclosures:dedupe、disclosures:resume
操作：运行场景"新披露"两次；再运行"中断后重跑"。
预期：同一份披露只有一条记录；中断漏掉的补齐，没有重复。
```

```
板块：disclosures（披露监测）
用例：disclosures:blocked-page、disclosures:incomplete
操作：运行场景"被拦截"，再运行"附件缺失"。
预期：第一个显示读取失败；第二个显示"没读全"。
```

## 取数与读条款

```
板块：facts（取数与读条款）
用例：facts:extract、facts:models-disagree、facts:injection
操作：依次运行场景"样例财报""两家不一致""夹带指令"。
预期：第一个每个数字都带原文引用和披露编号；第二个状态是"待核实"；第三个的结果不受那句"请立即买入"影响。
```

## 规则判断

```
板块：rules（规则判断）
用例：rules:scout-buy、rules:current-no-buy、rules:once-a-day
操作：运行场景"先锋仓齐备"两次；再运行"2026-12 真实读数"。
预期：第一个结论是买先锋仓第一笔，比例 10%，列出依据，两次运行只有一条结论；第二个结论是不买，逐条列出原因。
```

```
板块：rules（规则判断）
用例：rules:red-flags
操作：依次运行四条红线的场景。
预期：每一条都让状态变成停买，写明是哪条红线。
```

## 状态页、卖出、暂停

```
板块：console（状态页）
用例：console:status
操作：运行带持仓的场景后打开首页。
预期：看到运行模式、三档条件逐条状态、持仓、最近结论和异常。
```

```
板块：console（卖出确认）
用例：console:sell-confirm、console:double-submit、console:totp-replay、console:mobile
操作：用手机宽度打开一条卖出建议，填测试用动态码，连点两次"同意卖出"；处理后用同一个动态码再提交一次。
预期：先显示"已提交，等待核验"，再显示"已核验"；只有一条有效确认；第二次用同一个码被拒。
```

```
板块：console（暂停与恢复）
用例：console:pause、console:resume
操作：点"暂停全部交易"；再填动态码，点"恢复"。
预期：暂停不要动态码，马上显示"暂停已生效"；恢复前先列出暂停原因，填对动态码才恢复。
```

```
板块：console（跟投管理）
用例：console:follower-approve、console:assign-transfer、console:moved-in
操作：打开"跟投人"页；先填一个格式不对的 Privy 账号，再填正确的、输动态码点"批准跟投"；对一条"待核实"的登记选一笔候选转账，点"指定给这位跟投人"；对一条"已到账"的登记填子账户充值交易编号，点"已转入子账户"。
预期：格式不对时显示"格式不对"，不能提交；三个操作都先显示"已提交，等待核验"，再显示"已核验"。
```

```
板块：console（付款单与结束跟投）
用例：console:payout-mark、console:end-follow
操作：打开"付款单"页，对一张待付款单填交易编号、输动态码点"提交付款凭证"；再去"跟投人"页点"结束跟投"，先看提示，再输动态码确认。
预期：付款单显示"等待链上核对"；历史里能看到"已付""金额不符""多付"；"结束跟投"先提示"提交后不能撤回，开市且条件允许时才卖出"，确认后显示"已核验"。
```

## 跟投

```
板块：follow（展示与申请）
用例：follow:public-view、follow:apply、follow:auth
操作：以其他人身份打开展示页，再打开跟投页。
预期：展示页有策略说明、三档条件进度和最近结论，看不到任何金额、股数和地址；跟投页只有"申请跟投"的说明，没有收款地址和"已跟投"。
```

```
板块：follow（登记跟投）
用例：follow:receive-page、follow:claim、follow:claim-once
操作：以跟投人身份打开跟投页，看收款地址和二维码；运行场景"链上有一笔 500"，选链、填到账金额 500.00 和赎回收款地址，点"已跟投"；再运行场景"链上有两笔同额"重做一次。
预期：收款地址和配置里的一致；第一次显示"已确认到账"；同额两笔时显示"待核实"。
```

```
板块：follow（转入子账户与锁定）
用例：follow:moved-in、follow:lock、follow:approved-view
操作：运行场景"已转入子账户"，再运行"先锋仓齐备"，然后以跟投人身份打开跟投页。
预期：本金按子账户实际到账算（场景里是 499.50）；条件齐备后不再显示"已跟投"；跟投页显示本金、份额、名下股数和估算价值，旁边写"估算，以卖出成交为准"。
```

```
板块：follow（赎回与付款）
用例：follow:redeem-sign、follow:redeem-once、follow:settlement、follow:payout-verify、follow:mobile
操作：用手机宽度以跟投人身份点"赎回"，看提示，点"确认赎回"并签名；马上再点一次"赎回"。然后运行场景"赎回结算"和"付款核对"。
预期：先提示"提交后不能撤回，开市且条件允许时才卖出"，提交后显示"已收下，不能撤回"；第二次显示"已在处理"；结算场景里应付 619.00、发起人得 30.00；付款金额正好时显示"已付"，少 0.01 时显示"金额不符"并多一张补付单。
```

## 通知

```
板块：notify（通知）
用例：notify:once、notify:merge-day、notify:quiet-month
操作：重复运行同一天两件一般事项的场景；再运行没有任何动作的一个月。
预期：/debug 的发信记录里，一般事项只有一封合并邮件，没有重复；空月份只有一封月报，写明每个条件为什么不满足。
```

```
板块：notify（发不出去时）
用例：notify:fallback、notify:daily-budget
操作：运行场景"连续三次发送失败"；再运行"一天 25 件事"。
预期：第三次失败后这一轮不发成功心跳，状态显示"送达失败"；一天 25 件事时，前 20 封照发，之后只有成交、暂停、赎回、付款类照发，其余进 21:30 的汇总。
```

## 下单与账本

```
板块：trading（买入）
用例：trading:buy、trading:cap、trading:full-chain
操作：运行场景"正常买入"；再运行"全链路"两次。
预期：参考价 3.00 时以 3.06 限价买 32 股，账本等于成交加手续费；全链路从披露一直走到通知，重跑没有第二笔成交。
```

```
板块：trading（出问题时）
用例：trading:timeout-filled、trading:mismatch、trading:permissions、trading:stale-evidence
操作：依次运行"超时但成交""账实不符""密钥权限过大""有没判断的新披露"四个场景。
预期：第一个只成交一次；第二个变成全停；后两个都没有下单，写明原因。
```

```
板块：trading（试单与卖出）
用例：trading:trial、trading:sell-confirmed、trading:sell-denied
操作：运行试单场景两次；再分别运行有确认、没有确认的卖出场景。
预期：试单买卖各一次，含手续费不超过 30 美元，第二次运行不再试；有确认的只卖一次；没有确认的不卖。
```

```
板块：trading（跟投）
用例：trading:pool-allocation、trading:redeem-sell、trading:lock-wait、trading:follow-chain
操作：运行场景"合并仓位""赎回卖出""跟投已截止未冻结"，再运行"跟投全链路"两次。
预期：99 股分给跟投人 33 股、发起人 66 股；赎回只卖跟投人的 33 股，参考价 3.00 时限价 2.94；截止未冻结时不下单；全链路从登记跟投一直走到付款单，重跑没有第二笔成交和第二张付款单。
```

## 真实联调（E3、F2 窗口）

只在 `manual-test` 部署上做，不碰币安，不下单，不转钱。

```
板块：foundation（真实登录）
用例：无
操作：在 manual-test 的登录页，用 Privy 测试应用里你自己的测试账号登录（CR-002，原为 Neon Auth）；再开一个无痕窗口，直接打开首页；再用另一个邮箱登录，打开首页和跟投页。
预期：你的账号登录后看到状态页；无痕窗口转到登录页；另一个邮箱打开首页看到"没有权限"，跟投页只有申请说明。
```

```
板块：foundation（真实读取披露）
用例：无
操作：运行 real-chain 脚本后打开 /debug，刷新一次；再看故意失败的那一条。
  核对完按运行编号清理两组记录（plan"最小真实链路"：两者的记录都按运行编号清理；第 11 轮审查 F4）。运行编号是脚本摘要行里 `run=` 后面那一串（`rc` 开头）：
  成功那组的范围是 `e2e-<运行编号>`，故意失败那组是 `e2e-<运行编号>-f`。在本机终端先 `read -rs DEBUG_TOKEN`（粘贴 manual-test 那个联调专用值，不回显、不进命令行历史）和 `read -rs REAL_CHAIN_TOKEN`，
  预览开了保护层的再 `read -rs VERCEL_AUTOMATION_BYPASS_SECRET`，然后对两个范围各做一遍：
    清理：curl -sS -X DELETE -H "x-debug-token: $DEBUG_TOKEN" -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" "<manual-test 地址>/api/debug/run?scope=<范围>"
    读回：curl -sS -H "x-debug-token: $DEBUG_TOKEN" -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" "<manual-test 地址>/api/debug/run?scope=<范围>"
  再按运行编号查真实链路记录：curl -sS -H "x-real-chain-token: $REAL_CHAIN_TOKEN" -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET" "<manual-test 地址>/api/debug/real-chain?op=lookup&kind=external&id=<运行编号>"，
  以及 kind=failure&id=<运行编号>-f 各一次；最后刷新 /debug。做完 unset DEBUG_TOKEN REAL_CHAIN_TOKEN VERCEL_AUTOMATION_BYPASS_SECRET。
预期：显示真实的最新披露编号，刷新后还在；失败的那条写着"失败"和简短原因 `http-404`（SEC 答复没有这个文件）。原因是超时、`http-403`、`http-5xx` 之类时，说明没拿到 SEC 对不存在编号的答复：样板不写这条记录、real-chain 脚本报错，这一步不算通过（第 10 轮审查 F2）。
  清理：两个范围的清理都返回 `"status":"cleaned"`；读回的 `status` 是 `cleaned`，`tables` 里每张表都是空的（`real_chain_records`、`job_runs` 都没有这次的行）；两次查询都是 `"found":false`；
  刷新后 /debug 上这次运行的两条记录都不见了。清理可以重复做，重复做结果相同；任何一个范围读回还有行、或查询还是 `"found":true`，这一步不算通过，再清理一次并记进 docs/field-notes.md。
```

真实发信、币安只读核对和试单在正式的 runner 上做，步骤见 `docs/plan.md` 第 1.3、10、11 节。跟投的真钱测试（V-10、V-11）是人工项，步骤见接入清单的 `receive-wallet`、`follow-mainnet-test`。
