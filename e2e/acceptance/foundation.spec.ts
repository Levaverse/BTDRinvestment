import { skipUnlessDelivered } from "../support/delivered";
import { debugToken } from "../support/env";
import { expect, expectHealthyPage, test } from "../support/fixtures";
import { Run } from "../support/run";
import { fillSecret } from "../support/secret";
import { nameOf, ui } from "../support/ui";

skipUnlessDelivered("foundation");

// 地基的锁定验收（docs/plan.md 3.3）。和每份锁定 spec 一样在顶层调用一次 skipUnlessDelivered（更严清单 S3 初次地基，第七轮审查 F4），
// 读 e2e/acceptance/delivered/foundation.json。首页健康（foundation:home-health）不受这道开关影响、始终运行（附录 B.4）：
// 例外名单在 e2e/support/delivered-gate.ts，只有地基能列、只列这一条；放在那里而不是另开 spec 的理由也写在那里。
// 数据都按运行编号写在 e2e- 范围里，用例结束后按编号清理。

test("foundation:home-health 以发起人身份登录后打开预览首页，状态 200，看得到导航，没有页面错误，手机宽度不横向滚动", async ({ page, run, pageErrors }, info) => {
  await run.login("owner");
  const res = await page.goto("/");
  expect(res?.status()).toBe(200);
  const nav = page.locator("header nav");
  for (const key of ["nav.home", "nav.sell", "nav.controls", "nav.followers", "nav.payouts", "nav.strategy", "nav.invest"] as const) await expect(ui(nav, key)).toBeVisible();
  await expect(ui(page.locator("main"), "login.denied")).toHaveCount(0);
  await expectHealthyPage(page, info, pageErrors);
});

test("foundation:login-owner 预览登录页三种身份：发起人进首页；其他人首页没有权限、展示页正常；跟投人跟投页正常、首页没有权限", async ({ page, run }) => {
  await run.scenario("sessions");
  const login = async (key: "login.owner" | "login.other" | "login.follower") => {
    await page.context().clearCookies();
    await page.goto(`/login?run=${run.scope}`);
    await ui(page, key).click();
    await page.waitForURL((url) => url.pathname === "/");
  };
  await login("login.owner");
  await expect(page.locator("main h1")).toHaveText(nameOf("nav.home"));
  await expect(ui(page.locator("main"), "login.denied")).toHaveCount(0);

  await login("login.other");
  await expect(ui(page.locator("main"), "login.denied")).toBeVisible();
  const strategy = await page.goto("/strategy");
  expect(strategy?.status()).toBe(200);
  await expect(ui(page.locator("main"), "strategy.about")).toBeVisible();

  await login("login.follower");
  await expect(ui(page.locator("main"), "login.denied")).toBeVisible();
  const invest = await page.goto("/invest");
  expect(invest?.status()).toBe(200);
  await expect(page.locator("main h1")).toHaveText(nameOf("nav.invest"));
  await expect(page.locator("main")).not.toContainText(nameOf("invest.apply"));
  await expect(ui(page.locator("main"), "login.denied")).toHaveCount(0);

  // W-34 的证明（地基返修收尾，a5 F7）：Privy 样板真的调用 verifyAccessToken 和 lookupUser——过期的令牌、签名钱包没建好、
  // 只开了短信验证都返回拒绝和原因；合格的账号可以批准、未过期的令牌通过（对照，证明不是一律拒绝）。
  const privy = await run.child("privy");
  await privy.scenario("privy-sample", { step: "sample" });
  const sample = await privy.job("foundation.privy-sample");
  expect(sample.status).toBe("ok");
  expect(sample.details).toEqual({ tokens: { valid: "ok", expired: "expired" }, lookups: { approvable: "approvable", noSignerWallet: "no-signer-wallet", smsOnly: "sms-only" } });
});

test("foundation:debug-guard 不带令牌访问 /debug 和 /api/debug/run 都是 404；调试口令留空或填错 /debug 仍是 404；填对后能打开", async ({ page, run }) => {
  expect((await page.request.get("/debug")).status()).toBe(404);
  expect((await page.request.get(`/api/debug/run?scope=${run.scope}`)).status()).toBe(404);
  expect((await page.request.post("/api/debug/run", { data: { action: "register", scope: run.scope } })).status()).toBe(404);
  expect((await page.request.delete(`/api/debug/run?scope=${run.scope}`)).status()).toBe(404);

  const loginWith = async (code: string) => {
    await page.context().clearCookies();
    await page.goto(`/login?run=${run.scope}`);
    await fillSecret(ui(page, "login.debugToken"), code);
    await ui(page, "login.owner").click();
    await page.waitForURL((url) => url.pathname === "/");
  };
  await loginWith("");
  expect((await page.goto("/debug"))?.status()).toBe(404);
  await loginWith("wrong-debug-token-000000");
  expect((await page.goto("/debug"))?.status()).toBe(404);
  await loginWith(debugToken());
  expect((await page.goto("/debug"))?.status()).toBe(200);
  await expect(ui(page, "debug.run")).toBeVisible();
});

test("foundation:run-scenario 在 /debug 选场景地基自检并运行，任务状态为完成；刷新后仍在", async ({ page, run }) => {
  await page.goto(`/login?run=${run.scope}`);
  await fillSecret(ui(page, "login.debugToken"), debugToken());
  await ui(page, "login.owner").click();
  await page.waitForURL((url) => url.pathname === "/");
  await page.goto("/debug");
  await ui(page, "debug.scenario").selectOption("foundation-self-check");
  await ui(page, "debug.run").click();
  const row = page.locator('tr[data-job="foundation.self-check"]');
  await expect(ui(row, "debug.done")).toBeVisible();
  await page.reload();
  await expect(ui(row, "debug.done")).toBeVisible();
  const job = await run.job("foundation.self-check");
  expect(job.status).toBe("ok");
  expect(job.produced_by).toBe("foundation.run-cycle");
  // W-19 的证明（第一轮审查返修 R1-F17/R2-F19）：expectedVersusActual 把应跑却停在 pending 的、连记录都没有的都判为漏跑，这一轮不健康；
  // 漏跑的那一行仍以 pending 留在 job_runs 里。
  const missed = await run.child("missed");
  await missed.scenario("jobs-missed");
  const check = await missed.job("foundation.jobs-sample");
  expect(check.status).toBe("ok");
  expect(check.details).toEqual({
    cycleId: "jobs-missed:main:2027-01-05T15:00:00.000Z:1",
    runs: [
      { job: "prices.daily", status: "missed", reason: null },
      { job: "rules.decide", status: "missed", reason: "no-record" },
    ],
    healthy: false,
  });
  expect((await missed.rows("job_runs")).find((r) => r.job === "prices.daily")).toMatchObject({ status: "pending", expected: true });
  // E1b 收尾补修（chk3 G3-c-02）：场景里 restart: true 的步骤在部署上换新的执行单元。普通步骤在函数的主线程里跑（thread 为 0）；
  // restart 步在新的工作线程里跑（thread 大于 0），那份模块实例里是第一次运行（calls 为 1），任务照样由 runner 记下、成功。
  const restart = await run.child("restart");
  const plain = await restart.scenario("foundation-restart", { step: "main" });
  expect(plain.isolation).toBeUndefined();
  expect(plain.instance.thread).toBe(0);
  const fresh = await restart.scenario("foundation-restart", { step: "restart" });
  expect(fresh.isolation?.map((x) => x.steps)).toEqual([["restart"]]);
  expect(fresh.isolation?.[0]?.instance.thread).toBeGreaterThan(0);
  expect(fresh.isolation?.[0]?.instance.calls).toBe(1);
  expect(fresh.cycles.map((c) => c.cycleId.split(":")[1])).toEqual(["restart"]);
  const restartJob = await restart.jobIn("restart", "foundation.self-check");
  expect(restartJob.status).toBe("ok");
  expect(restartJob.produced_by).toBe("foundation.run-cycle");
});

test("foundation:run-scope-denied 用调试接口请求 live 范围返回 400，不写入任何数据", async ({ run }) => {
  const before = await run.liveCounts();
  expect((await run.post({ action: "run", scope: "live", scenario: "foundation-self-check" })).status()).toBe(400);
  expect((await run.post({ action: "register", scope: "live" })).status()).toBe(400);
  expect((await run.post({ action: "session", scope: "live", identity: "owner" })).status()).toBe(400);
  expect((await run.post({ action: "run", scope: "prod", scenario: "foundation-self-check" })).status()).toBe(400);
  expect(await run.liveCounts()).toEqual(before);
});

// plan 3.1 的地基表（不含 e2e_runs 登记表本身）：读回必须逐张列出，空的 tables 对象不能让"读回为空"白过（地基返修 a5 F6）。
const FOUNDATION_TABLES = [
  "disclosures", "disclosure_documents", "facts", "model_calls", "decisions", "buy_rounds", "red_flags", "sell_proposals", "commands", "order_intents",
  "fills", "account_snapshots", "corp_actions", "system_state", "state_events", "notifications", "delivery_attempts", "command_secrets", "totp_uses", "totp_locks",
  "job_runs", "scan_receipts", "trial_runs", "trade_reviews", "real_chain_records", "followers", "follow_deposits", "follow_locks", "follow_allocations", "redemptions",
  "redeem_nonces", "payouts", "chain_checks", "follow_claims", "holder_ledger", "holder_ledger_moves", "privy_accounts",
];
const expectAllEmpty = (tables: Record<string, unknown[]>, label: string) => {
  expect(Object.keys(tables), `${label}：读回要列出每张地基表`).toEqual(expect.arrayContaining(FOUNDATION_TABLES));
  for (const [table, rows] of Object.entries(tables)) expect(rows, `${label} ${table}`).toEqual([]);
};

test("foundation:cleanup 两个运行同时存在，清理其中一个：它读回为空，另一个还在；清理到一半失败再清理能续完；没登记的编号被拒", async ({ page, run }) => {
  const other = new Run(page, `${run.scope}-b`);
  await other.register();
  // E1b 返修（l2，G-g7-05，发起人批准的追加）：第二个运行登记成功就纳入公共夹具的清理清单（RK-034）；
  // 用例在显式续清前失败时，夹具照样清它并读回 cleaned、各表为空。正常走完时它已清过，夹具再清一遍返回 200、读回仍为空。
  run.children.push(other);
  await run.scenario("foundation-self-check");
  await other.scenario("foundation-self-check");
  // 清理前两个运行都真有数据，清理后的"为空"才有意义。
  expect(await run.rows("job_runs")).toHaveLength(1);
  const cleanedRes = await run.cleanup();
  expect(cleanedRes.status()).toBe(200);
  expect(((await cleanedRes.json()) as { tables: number }).tables).toBeGreaterThanOrEqual(FOUNDATION_TABLES.length);
  const cleaned = await run.read();
  expect(cleaned.status).toBe("cleaned");
  expectAllEmpty(cleaned.tables, "清理后");
  expect(await other.rows("job_runs")).toHaveLength(1);

  const interrupted = await other.cleanup({ failAfter: 2 });
  expect(interrupted.status()).toBe(500);
  expect(((await interrupted.json()) as { error: string }).error).toBe("cleanup-interrupted");
  expect((await other.read()).status).toBe("cleaning");
  expect((await other.cleanup()).status()).toBe(200);
  const resumed = await other.read();
  expect(resumed.status).toBe("cleaned");
  expectAllEmpty(resumed.tables, "续清后");
  expect((await run.cleanup()).status()).toBe(200);
  expect((await new Run(page, `${run.scope}-ghost`).cleanup()).status()).toBe(400);
});

test("foundation:web-role-limits 以网页角色写改删 live 的账本和暂停状态、读 live 的动态码、写不认识的范围、提交自填时间的 live 指令，都被数据库拒绝，没有残留", async ({ run }) => {
  await run.scenario("web-role-limits");
  const job = await run.job("foundation.web-role-probe");
  expect(["test_web", "preview_web"]).toContain(job.details.role);
  expect(job.details.attempts).toEqual({
    "insert-live-ledger": "rejected", "update-live-ledger": "rejected", "delete-live-ledger": "rejected",
    "insert-live-state": "rejected", "update-live-state": "rejected", "delete-live-state": "rejected",
    "unknown-scope": "rejected", "live-command-own-time": "rejected", "read-live-codes": "rejected",
  });
  expect(job.details.residue).toBe(0);
  expect(job.status).toBe("ok");
});

test("foundation:state-transitions 停买可以升级为全停；自动任务不能把暂停解除；带核验过的恢复指令才能解除", async ({ run }) => {
  await run.scenario("state");
  const job = await run.job("foundation.state-sample");
  // 追加 pendingPause（地基返修收尾，a5 F7，W-22）：样板经 hasPendingPause 和 effectivePause 读，有一条未处理的暂停指令时按有暂停、全停；
  // 读不到数据库两者也都按有暂停。原有五项不变。
  expect(job.details).toEqual({
    afterBuy: "buy", afterAll: "all", autoResume: "auto-cannot-resume", unverifiedResume: "resume-needs-verified-command", verifiedResume: "none",
    pendingPause: { pendingCommand: { hasPendingPause: true, effectivePause: "all" }, databaseUnreadable: { hasPendingPause: true, effectivePause: "all" } },
  });
  const state = await run.rows("system_state");
  expect(state).toHaveLength(1);
  expect(state[0]).toMatchObject({ pause_level: "none", produced_by: "foundation.state-sample" });
  const events = await run.rows("state_events");
  expect(events.map((e) => e.kind).sort()).toEqual(["pause", "pause", "resume"]);
  const back = await run.read();
  const commands = back.tables.commands ?? [];
  expect(commands.find((c) => c.id === back.refs["@resume-ok"])).toMatchObject({ exec_status: "done" });
  expect(commands.find((c) => c.id === back.refs["@resume-pending"])).toMatchObject({ exec_status: "pending" });
});

test("foundation:outbox 同一事件键写入两次，只有一条待发通知", async ({ run }) => {
  await run.scenario("outbox");
  const job = await run.job("foundation.outbox-sample");
  expect(job.details).toEqual({ first: true, second: false, invalid: "rejected" });
  const notes = await run.rows("notifications");
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ event_key: "sample:fill:1", status: "pending", recipient: "owner", produced_by: "foundation.outbox-sample" });
});

test("foundation:tables-roundtrip 对地基的每张表写入、读回、删除一条合成数据，与契约一致", async ({ run }) => {
  await run.scenario("tables-roundtrip");
  const job = await run.job("foundation.tables-roundtrip");
  const results = job.details as Record<string, string>;
  expect(Object.keys(results)).toHaveLength(38);
  expect(Object.entries(results).filter(([, v]) => v !== "ok")).toEqual([]);
  expect(job.status).toBe("ok");
  const left = await run.read();
  const leftovers = Object.entries(left.tables).filter(([table]) => table !== "job_runs").flatMap(([table, rows]) => rows.filter((r) => r.produced_by === "foundation.tables-roundtrip").map(() => table));
  expect(leftovers).toEqual([]);

  // S-05 起的拒绝路径（地基返修收尾，a5 F8）：同一批表，每张都试两次不合契约的写入（范围不合规、写不存在的列），数据库都拒绝，没写进任何一行。
  const reject = await run.job("foundation.tables-reject");
  const rejections = reject.details.rejections as Record<string, string>;
  expect(Object.keys(rejections).sort()).toEqual(Object.keys(results).sort());
  expect(Object.entries(rejections).filter(([, v]) => v !== "rejected")).toEqual([]);
  expect(reject.status).toBe("ok");
  expect(Object.entries(left.tables).flatMap(([table, rows]) => rows.filter((r) => r.produced_by === "foundation.tables-reject").map(() => table))).toEqual([]);

  // W-21 的证明（a5 F7）：经 createProposal 新建卖出建议——超过持仓被拒、不写入；按持仓能建；同一理由再建被拒，未处理的只有一条。
  const proposals = await run.child("proposal");
  await proposals.scenario("sell-create", { step: "sample" });
  const proposal = await proposals.job("foundation.proposal-sample");
  expect(proposal.details).toEqual({ overHoldings: "exceeds-position", writtenAfterReject: 0, created: "open", duplicate: "duplicate-reason", openForReason: 1 });
  expect((await proposals.rows("sell_proposals")).filter((p) => p.produced_by === "foundation.proposal-sample").map((p) => [Number(p.shares), p.status])).toEqual([[32, "open"]]);

  // W-32 的证明（a5 F7）：经 showcase 读展示投影，返回的字段里没有金额、股数、地址，视图里也没有这些列；预置依据里的金额和地址不带出去。
  const shown = await run.child("showcase");
  await shown.scenario("showcase", { step: "sample" });
  const show = await shown.job("foundation.showcase-sample");
  expect(show.details).toMatchObject({ latest: { decisionDate: "2027-01-04", conclusion: "no-buy", ruleVersion: "rules.v1" }, conditions: 1 });
  expect(show.details.forbiddenFields).toEqual([]);
  expect(show.details.forbiddenColumns).toEqual([]);
  expect(JSON.stringify(show.details)).not.toContain("1,210.0");
});

test("foundation:edgar-chain 运行场景 EDGAR 样板，/debug 显示最新一份披露的编号，刷新后仍在；记录由样板任务写入", async ({ page, run }) => {
  await run.login("owner", { debug: true });
  await page.goto("/debug");
  await ui(page, "debug.scenario").selectOption("edgar-sample");
  await ui(page, "debug.run").click();
  await expect(page.getByTestId("latest-accession")).toHaveText("0001899123-27-000004");
  await page.reload();
  await expect(page.getByTestId("latest-accession")).toHaveText("0001899123-27-000004");
  const records = await run.rows("real_chain_records");
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ kind: "external", status: "ok", external_ref: "0001899123-27-000004", produced_by: "foundation.edgar-sample" });
  // W-16 的其余入口（地基返修收尾，a5 F7）：样板还读了最新一份的正文；被拦截时返回的网页、要 JSON 却来了网页都算读取失败；
  // 收信适配器走过一次，只算 24 小时内的那封。
  const sample = await run.job("foundation.edgar-sample");
  expect(sample.details.documents).toEqual({ main: "read", blockedPage: "blocked-page", lengthMismatch: "length-mismatch", htmlIndex: "html-instead-of-json" });
  expect(sample.details.inbox).toBe(1);
});

test("foundation:market-adapter 运行场景行情样板，读到两源日线和一次参考价；一源返回错误形状时标无法判断", async ({ run }) => {
  await run.scenario("market-sample");
  const normal = await run.jobIn("normal", "foundation.market-sample");
  expect(normal.details).toMatchObject({ primary: "ok", primaryBars: 2, secondary: "ok", secondaryBars: 2, reference: "3.00" });
  expect(normal.details.calendar).toEqual({ today: "2027-01-05", isTradingDay: true, next: "2027-01-06", tenth: "2027-01-19" });
  const bad = await run.jobIn("bad-shape", "foundation.market-sample");
  expect(bad.details).toMatchObject({ primary: "ok", secondary: "unknown" });
});

test("foundation:exchange-contract 运行场景交易所样板，读到密钥权限、交易规则、报价、余额和公司行动；权限缺一个字段就判为不可交易", async ({ run }) => {
  await run.scenario("exchange-sample");
  const normal = await run.jobIn("normal", "foundation.exchange-sample");
  expect(normal.details).toEqual({ tradeable: true, permissionProblems: [], canBuy: true, quoteMid: "3.00", usdcFree: "1000.00", corpActions: 0 });
  const missing = await run.jobIn("missing-field", "foundation.exchange-sample");
  expect(missing.details.tradeable).toBe(false);
  expect(missing.details.permissionProblems).toEqual(["permitsUniversalTransfer-missing"]);
});

test("foundation:receive-config 运行场景收款配置样板：合规时列出开放的链；收款地址不同、不是 Circle 原生 USDC、chain_checks 判为不可用时不在列表里", async ({ run }) => {
  await run.scenario("receive-sample");
  const job = await run.job("foundation.receive-sample");
  const enabled = (name: string) => (job.details[name] as { enabled: number[] }).enabled;
  expect(enabled("compliant")).toEqual([8453, 42161]);
  expect(enabled("addressDiffers")).toEqual([]);
  expect(enabled("notCircle")).toEqual([42161]);
  expect(enabled("uncheckedChain")).toEqual([8453]);
  // W-25 的另一个入口（地基返修收尾，a5 F7）：样板经 depositHistory 读充值记录，字段齐全的一条计入，缺网络的一条按"待核实"。
  expect(job.details.deposits).toEqual([{ id: "dep_0001", verdict: "credit", reason: null }, { id: "dep_0009", verdict: "review", reason: "missing-network" }]);
});

test("foundation:chain-adapter 运行场景链上样板：找到时间窗里金额正好相等的原生 USDC 转账；分页不重不漏；回执对不上的不返回；服务商出错、链编号不对时不可用", async ({ run }) => {
  await run.scenario("chain-sample");
  const job = await run.job("foundation.chain-sample");
  const results = job.details.results as Array<{ name: string; ok: boolean; reason: string | null; transfers: Array<{ txHash: string; blockTime: string; value: string; finalized: boolean }> }>;
  const by = (name: string) => results.find((r) => r.name === name);
  expect(by("exact")).toEqual({
    name: "exact", ok: true, reason: null,
    transfers: [{ txHash: "0x000000000000000000000000000000000000000000000000000000000000d101", blockTime: "2027-01-05T15:00:00.000Z", value: "500.000000", finalized: true }],
  });
  expect(by("unconfirmed")?.transfers).toEqual([expect.objectContaining({ value: "250.000000", finalized: false })]);
  expect(by("provider-error")).toMatchObject({ ok: false, reason: "unavailable" });
  expect(by("wrong-chain")).toMatchObject({ ok: false, reason: "wrong-chain" });
  expect(by("timeout")).toMatchObject({ ok: false, reason: "unavailable" });
  const pages = (await run.requests("chain:8453")).filter((r) => r.key === "rpc alchemy_getAssetTransfers");
  expect(pages[0]?.body).not.toContain("pageKey");
  expect(pages[1]?.body).toContain('"pageKey":"page-2"');
  // 第二次审查 F7、F8：按区块范围查（不再从创世块 0x0 查起）；返回整个窗口是否已结束并全部最终确认——
  // 窗口里有还没确认的块（0x30）时不算，换一个已结束、块都已确认的窗口才算。
  expect(pages.every((r) => !String(r.body).includes('"fromBlock":"0x0"'))).toBe(true);
  expect(by("closed-window")?.transfers.map((t) => t.txHash)).toEqual(["0x000000000000000000000000000000000000000000000000000000000000d101"]);
  expect(job.details.windows).toEqual({ exact: false, unconfirmed: false, "closed-window": true, "provider-error": null, "wrong-chain": null, timeout: null });
});

test("foundation:signature 运行场景签名样板：正确的赎回签名通过；改了任一项都被拒；不是登记的签名钱包也被拒", async ({ run }) => {
  await run.scenario("signature-sample");
  const job = await run.job("foundation.signature-sample");
  expect(job.details).toEqual({ valid: "accepted", app: "rejected", chain: "rejected", address: "rejected", nonce: "rejected", signedAt: "rejected", unregistered: "rejected" });
});

test("foundation:holder-ledger 运行场景账本样板：两笔预留抢同一笔现金只有一笔成功；扣到负数被拒；中断再跑不会预留两次；每次变动记下快照版本", async ({ run }) => {
  await run.scenario("ledger-sample");
  expect((await run.jobIn("interrupted", "foundation.ledger-sample")).status).toBe("crashed");
  const rerun = await run.jobIn("rerun", "foundation.ledger-sample");
  expect(rerun.details).toMatchObject({ negative: "rejected", rerunApplied: false, available: "20.000000", reserved: "80.000000", lockVersions: [1] });
  // 两笔预留抢同一笔现金，恰好一笔拿到成功返回（第一轮审查返修 R1-F19）。
  expect(rerun.details.raceWinners).toBe(1);
  const moves = await run.rows("holder_ledger_moves");
  expect(moves.map((m) => m.kind).sort()).toEqual(["credit", "reserve"]);
  expect(moves.every((m) => m.produced_by === "foundation.ledger-sample" && m.lock_version === 1)).toBe(true);
});

test("foundation:no-egress 跑完全部样板场景，真实外呼次数为 0，也没有启动过 Codex 子进程", async ({ run }) => {
  await run.scenario("no-egress");
  const job = await run.job("foundation.no-egress");
  expect(job.details).toMatchObject({ real: 0, blocked: 0, spawns: 0 });
  expect(job.details.ran).toEqual(expect.arrayContaining(["selfCheck", "edgarSample", "marketSample", "exchangeSample", "receiveSample", "chainSample", "signatureSample", "outboxSample", "codex-mock"]));
  expect(job.status).toBe("ok");
  // W-18 的证明（第三次审查 F13）：邮件和心跳两个渠道真的走过一遍，样板都没有抛错；邮件分得出已发出、明确失败、结果不明，
  // 心跳正文 "OK (not found)" 不算送到。
  expect(job.details.ran).toEqual(expect.arrayContaining(["mailer", "heartbeat"]));
  // 地基返修收尾（a5 F7、F8）新增的样板也在"全部样板"里，且都跑成了。
  expect(job.details.ran).toEqual(expect.arrayContaining(["tablesReject", "proposalSample", "showcaseSample", "privySample"]));
  expect(job.details.errors).toEqual({});
  expect(job.details.mailer).toEqual(["sent", "failed", "unknown"]);
  expect(job.details.heartbeat).toEqual({ ok: true, fail: false });
});
