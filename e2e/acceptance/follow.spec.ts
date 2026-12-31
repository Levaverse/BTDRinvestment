import { privateKeyToAccount } from "viem/accounts";
import { redeemTypedData } from "../../src/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID } from "../../src/lib/follow/mock-wallet";
import { skipUnlessDelivered } from "../support/delivered";
import { expect, expectHealthyPage, test } from "../support/fixtures";
import { expectedEta } from "../support/follow";
import type { JobRow, Run } from "../support/run";
import { nameOf, ui } from "../support/ui";

skipUnlessDelivered("follow");

// follow 的锁定验收（docs/plan.md 4.8、2.9，CR-002 到 CR-005）。任务：follow.commands、follow.claims、follow.lock、follow.redemptions、follow.payouts。
// 页面与接口都在 follow 自己的路由里：/strategy、/invest、/api/follow/**（读自己的数据 GET /api/follow/me；读某位跟投人 GET /api/follow/followers/<编号>；
// 提交赎回 POST /api/follow/redemptions，正文 {chainId, message:{appId, signer, nonce, signedAt}, signature}；改付款单 PUT /api/follow/payouts/<编号>）。
// Mock 登录的跟投人 A、B 的签名专用钱包见 src/lib/follow/mock-wallet.ts；e2e 范围的收款配置见 src/lib/policy/receive-addresses.e2e.json。
type Row = Record<string, unknown>;
const RECEIVER = "0x00000000000000000000000000000000000000B0";
const KEY_A = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ref = async (r: Run, name: string) => (await r.read()).refs[name] ?? "";
/** 场景 follow-claim 的时钟：2027-02-03（周三）美东 10:00，常规时段（报告第 6 条）。 */
const CLAIM_AT = new Date("2027-02-03T15:00:00Z");

test("follow:auth 没登录打开展示页和跟投页都转到登录页；没批准的人只看到申请说明，接口返回 403；跟投人 A 读 B 的数据返回 403", async ({ page, run }) => {
  await run.scenario("follow-base");
  for (const path of ["/strategy", "/invest"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/login/);
  }
  await run.login("other");
  await page.goto("/invest");
  await expect(ui(page.locator("main"), "invest.apply")).toBeVisible();
  expect((await page.request.get("/api/follow/me", { failOnStatusCode: false })).status()).toBe(403);
  await page.context().clearCookies();
  await run.login("follower");
  const other = await page.request.get(`/api/follow/followers/${await ref(run, "@follower-b")}`, { failOnStatusCode: false });
  expect(other.status()).toBe(403);
  expect(await other.text()).not.toContain("follower_b@example.com");
  expect((await page.request.get("/api/follow/me", { failOnStatusCode: false })).status()).toBe(200);
});

test("follow:public-view 其他人打开展示页，看到策略说明、三档条件进度和最近结论（已过期也显示）；页面上不出现任何金额、股数和钱包地址", async ({ page, run }) => {
  await run.scenario("follow-showcase");
  await run.login("other");
  await page.goto("/strategy");
  const main = page.locator("main");
  for (const key of ["strategy.about", "strategy.tiers", "strategy.latest"] as const) await expect(ui(main, key), key).toBeVisible();
  await expect(main).toContainText("2027-01-04");
  const html = await page.content();
  for (const secret of ["512.34", "4321", "0x70997970", "follower_a@example.com"]) expect(html, secret).not.toContain(secret);

  // E1b 返修（l2，G-g2-09，RK-030 反例）：最近一条是已明确过期的买入决策（有效期 2027-01-27、轮次已过期，场景时钟 2027-02-01），
  // 访客照样看到它的日期（plan 4.8"已过期也显示"、W-32 showcase 不按有效期过滤）；按有效期滤掉过期买入决策、退回更早那条不买的实现在这里失败。
  const expired = await run.child("expired-buy");
  await expired.scenario("follow-showcase", { variant: "expired-buy" });
  await page.context().clearCookies();
  await expired.login("other");
  await page.goto("/strategy");
  const latest = page.locator("main");
  await expect(ui(latest, "strategy.latest")).toBeVisible();
  await expect(latest).toContainText("2027-01-20");
  const expiredHtml = await page.content();
  for (const secret of ["3.4567", "2468", "512.34", "4321", "0x70997970", "follower_a@example.com"]) expect(expiredHtml, secret).not.toContain(secret);
});

test("follow:apply 已登录但没批准的人打开跟投页，看到申请跟投的说明，没有收款地址、已跟投和赎回", async ({ page, run }) => {
  await run.scenario("follow-base");
  await run.login("other");
  await page.goto("/invest");
  const main = page.locator("main");
  await expect(ui(main, "invest.apply")).toBeVisible();
  for (const key of ["invest.receiveAddress", "invest.claim", "invest.redeem"] as const) await expect(ui(main, key), key).toHaveCount(0);
  await expect(main).not.toContainText(RECEIVER);
});

test("follow:approve 预置一条已核验的批准跟投指令：签名钱包已建好、开通了通行密钥，进入批准名单带钱包地址和登录邮箱，并写一封给发起人的核对信息；没建好、只开短信、没有邮箱都不进名单，写一条原因通知", async ({ run }) => {
  await run.scenario("follow-approve");
  const [f] = await run.rows("followers");
  expect(f).toMatchObject({ privy_user_id: "did:privy:candidate0000000000000000", signer_address: "0x00000000000000000000000000000000000000d1", email: "candidate@example.com", status: "approved", produced_by: "follow.commands" });
  expect((await run.rows("notifications")).filter((n) => n.template === "follower-approved-info" && n.recipient === "owner" && n.status === "pending")).toHaveLength(1);
  // E1b 第二轮返修（l2，G2-g2-05）：plan 2.9"批准后给发起人发一封……核对信息：开放的链和发起人的收款地址"。
  // 场景的 chain_checks 判 Base（8453）可用、Arbitrum（42161）不可用（W-25 没有可用记录的链按关闭），
  // 这封待发的核对信息带配置里的收款地址（e2e 合成配置 0x…B0）和 Base，不列 Arbitrum；空的核对信息不算通过。
  const info = (await run.rows("notifications")).find((n) => n.template === "follower-approved-info");
  const infoText = JSON.stringify(info?.params ?? {}).toLowerCase();
  expect(infoText).toContain("0x00000000000000000000000000000000000000b0");
  expect(infoText).toContain("8453");
  expect(infoText).not.toContain("42161");
  for (const variant of ["no-wallet", "sms-only", "no-email"]) {
    const r = await run.child(variant);
    await r.scenario("follow-approve", { variant });
    expect(await r.rows("followers"), variant).toEqual([]);
    const notes = (await r.rows("notifications")).filter((n) => n.template === "follower-not-approved");
    expect(notes, variant).toHaveLength(1);
    expect(JSON.stringify(notes[0]?.params), variant).not.toBe("{}");
  }
});

test("follow:approved-view 跟投人 A 看到本金 500.00、份额、名下股数和按最近收盘价算的估算价值，旁边写估算以卖出成交为准；只看得到自己名下的数", async ({ page, run }) => {
  // A 名下 33 股 × 最近收盘 3.00 = 估算 99.00；份额 = 500 ÷ 1800。
  await run.scenario("follow-view");
  await run.login("follower");
  await page.goto("/invest");
  const main = page.locator("main");
  await expect(ui(main, "invest.principal")).toBeVisible();
  await expect(main).toContainText("500.00");
  await expect(main).toContainText("33");
  await expect(main).toContainText("99.00");
  await expect(ui(main, "invest.estimate")).toBeVisible();
  await expect(main).not.toContainText("300.00");
  // 最终审查 r14 F2：计划 4.8 要看到份额。夹具 follow-view 当前快照里 A 的份额分子 500、分母 1800（计划 2.9"份额按本金原值存，分子分母都存"），
  // 页面按"分子 / 分母"写出（小数位、全角斜杠、千分位不限）。
  // 最终审查 r15 F3（改正上一条的写法，不放松）：计划 2.9 规定的是份额怎么存，4.8 没有规定页面怎么写；正确写出 27.78% 的页面不该被拒。
  // 份额 500 ÷ 1800 的这几种写法都算：分子 / 分母（可约成 5/18，小数位、全角斜杠、千分位不限）；百分数 27.8%、27.78%、27.7%、27.77%……
  // （四舍五入或截断，至少一位小数，全角百分号也行）；小数 0.278、0.2778、0.2777……。前后紧挨着别的数字的不算（1500 / 18000、127.78% 都不算）。
  // 最终审查 r16 F4（改正上一条的做法，不放松）：逐个写法扩正则总漏掉等值写法（27.7800% 被拒）。改为先等页面出现份额样子的数，
  // 再从页面文字里解析出百分数、小数、分数，按数值与 500 ÷ 1800 比较：差不超过 0.0008（约 0.08 个百分点；27.7%、27.8% 都在内，27.6%、27.9% 不在）。
  // 百分数仍要至少一位小数（28% 不算），小数只认 0. 开头的，分数认任意等值写法（500 / 1800、5/18、1,000 / 3,600，小数位、全角斜杠不限）。
  // 前后紧挨着别的数字的不拆开认（1500 / 18000 算 1500 ÷ 18000，127.78% 算 127.78%）。
  // 最终审查 r17 F3：份额是正数 500 ÷ 1800。数前（中间可隔空白）带正负号、减号、连字符或破折号的不算（-27.78%、−27.78%、+27.78%、－ 0.2778、-500 / 1800 都不算）；
  // 分母前带符号的分数同样不算（500 / -1800：分母认不出，整条不算分数，1800 也因前面的符号不单独算）。
  await expect(main).toContainText(
    /\d\s*[/／]\s*\d|\d\.\d+\s*[%％]|0\.\d/,
  );
  // 审查 r1 F2（地基修订 r17 之后，换做法，不再从整页文字里抠数；r17 F3 里"正号、破折号也不算"那半条一并改正）：
  // 按标签找"份额"那一项，只看标签后面紧跟着的那个数。labels.md 没有份额这一项，锁定用例又不能拿字面名称去定位（spec-lint literal-name），
  // 按计划 4.8"看到……份额"在断言里写明要找的标签文字"份额"：页面文字里第一个后面隔不超过 4 个非数字字符就是数的"份额"就是那一项
  // （<p>份额：27.78%</p>、<li>份额 — 5/18</li>、<dt>份额</dt><dd>500 / 1800</dd> 都是；块级元素之间的换行也算分隔）。
  // 去掉它前面的文字、"份额"和它后面的分隔（空白、冒号、破折号 — ―、左括号、"约"、≈），紧接着的必须就是份额，按数值和 500 ÷ 1800 比：
  // 百分数（至少一位小数）、0. 开头的小数、分数（分子 / 分母，可约分，小数位、全角斜杠、千分位不限），可带正号 + ＋；
  // 差不超过 0.0008（容差同 r16 F4；计划没有规定页面上写几位，存的是分子分母，见 2.9）。
  // 带负号或别的符号（- − － ﹣ ‐ ‑ ‒ – ± ∓）、分母带符号、后面还接着 / % ‰ 或数字、紧跟标签的不是份额而是别的数、页面别处的数，都不算。
  await expect(main).toContainText(/份额\D{0,4}\d/);
  const shown = await main.innerText();
  const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
  const value = shown.replace(/^[\s\S]*?份额(?=\D{0,4}\d)/, "");
  const head = new RegExp(String.raw`^[\s:：—―(（约≈]*[+＋]?(${NUM})(?:\s*([%％])|\s*[/／]\s*[+＋]?(${NUM}))?(?![.,]?\d|\s*[/／%％‰])`).exec(value);
  const shares = [head].flatMap((m) => {
    if (!m) return [];
    const a = Number((m[1] ?? "").replace(/,/g, ""));
    if (m[2]) return (m[1] ?? "").includes(".") ? [a / 100] : [];
    if (m[3]) return [a / Number(m[3].replace(/,/g, ""))];
    return /^0\.\d+$/.test(m[1] ?? "") ? [a] : [];
  });
  expect(shares.some((v) => Math.abs(v - 500 / 1800) <= 0.0008), `份额 500 ÷ 1800 没写对（份额那一项：${value.slice(0, 40)}）`).toBe(true);
});

test("follow:switch-off 跟投开关关闭时没有收款地址和已跟投；已有本金的跟投人仍能看账和赎回；开关为 test 时只有测试账号看得到收款地址", async ({ page, run }) => {
  const off = await run.child("off");
  await off.scenario("follow-switch", { variant: "off" });
  await off.login("follower");
  await page.goto("/invest");
  const main = page.locator("main");
  await expect(main).not.toContainText(RECEIVER);
  await expect(ui(main, "invest.claim")).toHaveCount(0);
  await expect(ui(main, "invest.principal")).toBeVisible();
  await expect(ui(main, "invest.redeem")).toBeVisible();
  const testRun = await run.child("test");
  await testRun.scenario("follow-switch-test");
  await page.context().clearCookies();
  await testRun.login("followerB");
  await page.goto("/invest");
  await expect(ui(main, "invest.receiveAddress")).toBeVisible();
  await expect(main).toContainText(RECEIVER);
  await page.context().clearCookies();
  await testRun.login("follower");
  await page.goto("/invest");
  await expect(main).not.toContainText(RECEIVER);
});

/** 用跟投人 A 的签名专用钱包（公开的测试私钥）签一条赎回；返回接口要的正文。 */
async function signed(nonce: string, signedAt = new Date()) {
  const account = privateKeyToAccount(KEY_A);
  const message = { appId: MOCK_PRIVY_APP_ID, signer: account.address as string, nonce, signedAt: signedAt.toISOString().replace(/\.\d{3}Z$/, "Z") };
  const signature = await account.signTypedData(redeemTypedData(8453, message));
  return { chainId: 8453, message, signature };
}

test("follow:mobile 手机宽度下完成一次赎回提交，没有横向滚动，没有严重的无障碍问题", async ({ page, run, pageErrors }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await run.scenario("follow-redeem");
  await run.login("follower");
  await page.goto("/invest");
  await ui(page, "invest.redeem").click();
  await expect(ui(page.locator("main"), "invest.confirmHint")).toBeVisible();
  await ui(page, "invest.confirmRedeem").click();
  await expect(ui(page.locator("main"), "invest.accepted")).toBeVisible();
  await expectHealthyPage(page, info, pageErrors);
  expect((await run.rows("redemptions")).filter((x) => x.trigger_kind === "self")).toHaveLength(1);
});

test("follow:receive-page 开关打开、锁定为开放时，已批准的跟投人看到发起人的收款地址、二维码和开放的链；不可用的链不列；已截止或已冻结时不显示", async ({ page, run }) => {
  const open = await run.child("open");
  await open.scenario("follow-receive", { variant: "open" });
  await open.login("follower");
  await page.goto("/invest");
  const main = page.locator("main");
  await expect(ui(main, "invest.receiveAddress")).toBeVisible();
  await expect(main).toContainText(RECEIVER);
  await expect(ui(main, "invest.qr")).toBeVisible();
  await expect(ui(main, "invest.chain").locator("option[value='8453']")).toHaveCount(1);
  await expect(ui(main, "invest.chain").locator("option[value='42161']")).toHaveCount(1);
  const arb = await run.child("arb");
  await arb.scenario("follow-receive", { variant: "arb-unavailable" });
  await page.context().clearCookies();
  await arb.login("follower");
  await page.goto("/invest");
  await expect(ui(main, "invest.chain").locator("option[value='42161']")).toHaveCount(0);
  for (const variant of ["closed", "frozen"]) {
    const r = await run.child(variant);
    await r.scenario("follow-receive", { variant });
    await page.context().clearCookies();
    await r.login("follower");
    await page.goto("/invest");
    await expect(main, variant).not.toContainText(RECEIVER);
  }
});

test("follow:claim 常规时段登记 Base、500.00：显示正在查找和预计时间；窗口里正好一笔：没最终确认时已看到，最终确认后已确认到账并写给跟投人的到账邮件；窗口外、非原生 USDC、转到别的地址都不算；没有或有两笔时待核实，指定归属后变已确认到账，只变一次", async ({ page, run }) => {
  const register = async (r: Run, variant?: string) => {
    await r.scenario("follow-claim", { step: "seed", ...(variant ? { variant } : {}) });
    await page.context().clearCookies();
    await r.login("follower");
    await page.goto("/invest");
    await ui(page, "invest.chain").selectOption("8453");
    await ui(page, "invest.amount").fill("500.00");
    await ui(page, "invest.payoutAddress").fill("0x00000000000000000000000000000000000000c3");
    await ui(page, "invest.claim").click();
    const main = page.locator("main");
    await expect(ui(main, "invest.claimSearching")).toBeVisible();
    // 改正（发起人 2026-12-29 定，报告第 6 条、a6 F25）：场景 follow-claim 的时钟固定在常规时段 CLAIM_AT，
    // e2e- 范围的登记时间取场景时钟，预计时间按这一刻算，不再取决于 CI 什么时候跑。
    await expect(main).toContainText(expectedEta(30, CLAIM_AT));
    await expect(ui(main, "invest.mailNotice")).toBeVisible();
    const claims = await r.rows("follow_claims");
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ status: "searching", amount: "500.000000" });
    expect(new Date(String(claims[0]?.registered_at)).toISOString()).toBe(CLAIM_AT.toISOString());
    return String(claims[0]?.id);
  };
  const good = await run.child("good");
  const goodClaim = await register(good);
  await good.scenario("follow-claim", { step: "seen" });
  await page.reload();
  await expect(ui(page.locator("main"), "invest.claimSeen")).toBeVisible();
  expect((await good.rows("notifications")).filter((n) => n.template === "follow-deposit-confirmed")).toEqual([]);
  await good.scenario("follow-claim", { step: "final" });
  await page.reload();
  await expect(ui(page.locator("main"), "invest.claimConfirmed")).toBeVisible();
  const claim = (await good.rows("follow_claims")).find((c) => c.id === goodClaim);
  expect(claim).toMatchObject({ status: "confirmed", tx_hash: "0x" + "e1ff".padStart(64, "0") });
  const notes = await good.rows("notifications");
  expect(notes.filter((n) => n.template === "follow-deposit-confirmed" && n.recipient === "follower_a@example.com")).toHaveLength(1);
  expect(notes.filter((n) => n.recipient === "owner" && n.produced_by === "follow.claims").length).toBeGreaterThan(0);

  const none = await run.child("none");
  const noneClaim = await register(none, "none");
  await none.scenario("follow-claim", { variant: "none", step: "after-window" });
  await none.scenario("follow-claim", { variant: "none", step: "after-window-2" });
  await page.reload();
  await expect(ui(page.locator("main"), "invest.claimPending")).toBeVisible();
  await expect(ui(page.locator("main"), "invest.manualCheck")).toBeVisible();
  expect((await none.rows("notifications")).filter((n) => n.template === "deposit-pending-review")).toHaveLength(1);
  await none.scenario("follow-claim", { variant: "none", step: "assigned", data: { claimId: noneClaim } });
  await none.scenario("follow-claim", { variant: "none", step: "assigned-again", data: { claimId: noneClaim } });
  expect((await none.rows("follow_claims")).find((c) => c.id === noneClaim)).toMatchObject({ status: "confirmed" });
  expect((await none.rows("notifications")).filter((n) => n.template === "follow-deposit-confirmed")).toHaveLength(1);

  const two = await run.child("two");
  await register(two, "two");
  await two.scenario("follow-claim", { variant: "two", step: "after-window" });
  expect((await two.rows("follow_claims"))[0]).toMatchObject({ status: "pending_review" });
});

test("follow:claim-once 同一笔链上转账两条跟投登记都来认领：只有先到的那条认领成功，后一条记待核实", async ({ run }) => {
  await run.scenario("follow-claim-once");
  const claims = await run.rows("follow_claims");
  const a = claims.find((c) => c.payout_address === "0x00000000000000000000000000000000000000c3");
  const b = claims.find((c) => c.payout_address === "0x00000000000000000000000000000000000000c4");
  expect(a).toMatchObject({ status: "confirmed" });
  expect(b).toMatchObject({ status: "pending_review" });
});

test("follow:lock 先锋仓条件首次满足的决策写入后改为已截止；截止前 1 秒到达并在 1 个交易日内转入的算进快照；截止后才到的、等待期满没转入的都不算并各生成退款付款单；等待期间重启接着等；冻结后快照为发起人 1000.00、A 500.00", async ({ run }) => {
  await run.scenario("follow-lock", { step: "close" });
  // 地基返修 a5 F24：截止要和"先锋仓条件第一次全部满足的决策"在同一个事务里写（plan 2.9）：这一步只跑 rules.decide、不跑 follow.lock，
  // 决策由 rules.decide 当场写出（不是场景预置），锁定状态随之改为已截止，指向这条决策，截止时间就是它的写入时间。
  const closeJobs = ((await run.rows("job_runs")) as JobRow[]).filter((j) => j.cycle_id.split(":")[1] === "close").map((j) => j.job);
  expect(closeJobs).toContain("rules.decide");
  expect(closeJobs).not.toContain("follow.lock");
  const decided = (await run.rows("decisions")).filter((d) => d.produced_by === "rules.decide");
  expect(decided.map((d) => [d.conclusion, d.tier])).toEqual([["buy", "scout-1"]]);
  const closed = (await run.rows("follow_locks")).find((l) => l.is_current === true);
  expect(closed).toMatchObject({ state: "closed", decision_id: decided[0]?.id });
  expect(new Date(String(closed?.closed_at)).toISOString()).toBe("2027-02-02T01:30:00.000Z");
  expect(new Date(String(closed?.closed_at)).toISOString()).toBe(new Date(String(decided[0]?.created_at)).toISOString());
  for (const step of ["waiting", "restart"]) await run.scenario("follow-lock", { step });
  expect((await run.rows("follow_locks")).filter((l) => l.state === "frozen")).toEqual([]);
  await run.scenario("follow-lock", { step: "freeze" });
  await run.scenario("follow-lock", { step: "again" });
  const frozen = (await run.rows("follow_locks")).filter((l) => l.state === "frozen");
  expect(frozen).toHaveLength(1);
  expect(frozen[0]).toMatchObject({ produced_by: "follow.lock", is_current: true });
  expect(Number(frozen[0]?.owner_principal)).toBe(1000);
  expect(Number(frozen[0]?.total_principal)).toBe(1500);
  const shares = frozen[0]?.shares as Array<{ holder: string; principal: string; numerator: string; denominator: string }>;
  expect(shares).toHaveLength(2);
  expect(shares.map((x) => Number(x.principal)).sort((x, y) => x - y)).toEqual([500, 1000]);
  expect(shares.every((x) => Number(x.denominator) === 1500 && x.numerator === x.principal)).toBe(true);
  const refunds = (await run.rows("payouts")).filter((p) => p.kind === "refund" && p.produced_by === "follow.lock");
  expect(refunds.map((p) => Number(p.amount)).sort((x, y) => x - y)).toEqual([200, 300]);
});

test("follow:moved-in 预置一条已核验的已转入子账户指令：充值记录成功、不用补填汇款人、没被用过，到账 499.50：本金按 499.50 计入；待确认、已被别的登记用过、金额大于登记金额记待核实并通知；到账超过 24 小时没转入只提醒一次", async ({ run }) => {
  await run.scenario("follow-moved-in");
  const [dep] = await run.rows("follow_deposits");
  expect(dep).toMatchObject({ binance_deposit_id: "dep_0101", status: "credited", produced_by: "follow.commands" });
  expect(Number(dep?.credited_amount)).toBe(499.5);
  expect((await run.rows("holder_ledger_moves")).filter((m) => m.kind === "credit" && m.produced_by === "follow.commands").map((m) => Number(m.amount))).toEqual([499.5]);
  for (const variant of ["pending", "larger"]) {
    const r = await run.child(variant);
    await r.scenario("follow-moved-in", { variant });
    const mine = (await r.rows("follow_deposits")).filter((d) => d.produced_by === "follow.commands");
    // 第三次审查 F15：待核实要真的落了记录，空数组不算。
    expect(mine.length, variant).toBeGreaterThan(0);
    expect(mine.every((d) => d.status === "pending_review"), variant).toBe(true);
    expect((await r.rows("holder_ledger_moves")).filter((m) => m.kind === "credit"), variant).toEqual([]);
    expect((await r.rows("notifications")).filter((n) => n.produced_by === "follow.commands").length, variant).toBeGreaterThan(0);
  }
  // 改正（发起人 2026-12-29 定，报告第 5 条、a6 F23）：dep_0101 已经由别人的登记入账，follow_deposits 的
  // unique (scope, binance_deposit_id) 不许再写一行，所以"待核实"落在登记 @claim-a 上，原有入账行一字不动。
  const used = await run.child("used");
  await used.scenario("follow-moved-in", { variant: "used" });
  const claimA = await ref(used, "@claim-a");
  expect((await used.rows("follow_claims")).find((c) => c.id === claimA)?.status).toBe("pending_review");
  const deps = (await used.rows("follow_deposits")).filter((d) => d.binance_deposit_id === "dep_0101");
  expect(deps).toHaveLength(1);
  expect(deps[0]).toMatchObject({ claim_id: await ref(used, "@other-claim"), follower_id: await ref(used, "@follower-b"), status: "credited", produced_by: "fixture" });
  expect(Number(deps[0]?.credited_amount)).toBe(100);
  expect((await used.rows("holder_ledger_moves")).filter((m) => m.kind === "credit")).toEqual([]);
  expect((await used.rows("notifications")).filter((n) => n.produced_by === "follow.commands")).toHaveLength(1);
  const reminder = await run.child("reminder");
  // 第 8 轮审查 F3 举一反三：原来只看场景跑完后有一条提醒——不到 24 小时就提醒也能过。
  // 追加 early 一步（时钟 −3h：到账 22 小时、登记 23 小时，都不满 24 小时），这时必须没有提醒；之后 first（满 24 小时）提醒一次，again 不再提醒。
  const moveIn = async () => (await reminder.rows("notifications")).filter((n) => n.template === "deposit-move-in");
  await reminder.scenario("follow-move-in-reminder", { step: "early" });
  expect(await moveIn()).toHaveLength(0);
  await reminder.scenario("follow-move-in-reminder", { step: "first" });
  expect(await moveIn()).toHaveLength(1);
  await reminder.scenario("follow-move-in-reminder", { step: "again" });
  expect(await moveIn()).toHaveLength(1);
});

test("follow:redeem-sign 跟投人点赎回、确认赎回并签名：显示已收下不能撤回；改了链编号、地址或一次性编号，签名时间早于提交时间 5 分钟以上，或重复用同一个一次性编号，都被拒并写明原因，没有新的赎回", async ({ page, run }) => {
  await run.scenario("follow-redeem");
  await run.login("follower");
  await page.goto("/invest");
  // 地基返修（审查欠账一轮，E1c follow 实跑提出，反例 M-08）：还没有处理中的赎回时先发一个签名时间早 6 分钟的申请。
  // 后面那组被拒的申请发出时已有一条处理中的赎回，过期校验放宽的实现也只会因"已在处理"得到 409，抓不到"过期申请被收下"；
  // 这里没有那道门禁挡着，必须是 400，而且赎回和一次性编号都没有新行。
  const redemptionsBefore = (await run.rows("redemptions")).length;
  const noncesBefore = (await run.rows("redeem_nonces")).length;
  const staleFirst = await page.request.post("/api/follow/redemptions", { data: await signed("nonce-stale-first-0001", new Date(Date.now() - 6 * 60_000)), failOnStatusCode: false });
  expect(staleFirst.status()).toBe(400);
  expect(String(((await staleFirst.json()) as Row).reason ?? "")).not.toBe("");
  expect(await run.rows("redemptions")).toHaveLength(redemptionsBefore);
  expect(await run.rows("redeem_nonces")).toHaveLength(noncesBefore);
  await ui(page, "invest.redeem").click();
  await expect(ui(page.locator("main"), "invest.confirmHint")).toBeVisible();
  await ui(page, "invest.confirmRedeem").click();
  await expect(ui(page.locator("main"), "invest.accepted")).toBeVisible();
  expect(await run.rows("redemptions")).toHaveLength(1);
  const post = (body: unknown) => page.request.post("/api/follow/redemptions", { data: body, failOnStatusCode: false });
  const chain = await signed("nonce-tamper-chain-0001");
  const address = await signed("nonce-tamper-addr-0001");
  const nonce = await signed("nonce-original-0001");
  const bad = [
    { ...chain, chainId: 1 },
    { ...address, message: { ...address.message, signer: "0x00000000000000000000000000000000000000f9" } },
    { ...nonce, message: { ...nonce.message, nonce: "nonce-swapped-0001" } },
    await signed("nonce-stale-0001", new Date(Date.now() - 6 * 60_000)),
  ];
  for (const body of bad) {
    const res = await post(body);
    expect(res.status()).toBe(400);
    expect(String(((await res.json()) as Row).reason ?? "")).not.toBe("");
  }
  const reused = (await run.rows("redeem_nonces"))[0]?.nonce;
  expect(typeof reused).toBe("string");
  // 地基返修 a5 F25：这时已有一条处理中的赎回，"已在处理"那道门禁本身就会拒。先用一个没用过的一次性编号做对照，记下这道门禁的原因；
  // 重放那个用过的编号必须另有自己的拒绝原因（是 4xx、不是服务端出错），证明一次性编号确实被核对过，而不是靠"已在处理"顺带挡下。
  const reasonOf = async (res: Awaited<ReturnType<typeof post>>) => String(((await res.json()) as Row).reason ?? "");
  const control = await post(await signed("nonce-fresh-control-0001"));
  expect(control.status()).toBeGreaterThanOrEqual(400);
  expect(control.status()).toBeLessThan(500);
  const busy = await reasonOf(control);
  const replay = await post(await signed(String(reused)));
  expect(replay.status()).toBeGreaterThanOrEqual(400);
  expect(replay.status()).toBeLessThan(500);
  const replayReason = await reasonOf(replay);
  expect(replayReason).not.toBe("");
  expect(replayReason).not.toBe(busy);
  expect(await run.rows("redemptions")).toHaveLength(1);
  expect((await run.rows("redeem_nonces")).map((x) => x.nonce)).toEqual([reused]);
});

test("follow:redeem-once 已有一条处理中的赎回，再提交显示已在处理，仍只有一条", async ({ page, run }) => {
  await run.scenario("follow-redeem");
  await run.login("follower");
  await page.goto("/invest");
  await ui(page, "invest.redeem").click();
  await ui(page, "invest.confirmRedeem").click();
  await expect(ui(page.locator("main"), "invest.accepted")).toBeVisible();
  await page.goto("/invest");
  await ui(page, "invest.redeem").click();
  await ui(page, "invest.confirmRedeem").click();
  await expect(ui(page.locator("main"), "invest.processing")).toBeVisible();
  expect(await run.rows("redemptions")).toHaveLength(1);
});

test("follow:redeem-cash 只买了先锋仓时 A 赎回：A 名下没投出去的现金转为赎回应付；之后确认仓按剩余锁定总本金算（1000.00 × 40% = 400.00，不是 600.00）；快照写了新版本，旧版本还在", async ({ run }) => {
  await run.scenario("follow-redeem-cash");
  const a = await ref(run, "@follower-a");
  const ledger = (await run.rows("holder_ledger")).find((h) => h.holder === a);
  // 500.00 − 33 股 × 3.05 − A 分摊的手续费 0.17（0.50 按 1/3、2/3 用最大余数法分，plan 2.9"舍入"）= 399.18。
  expect(Number(ledger?.payable)).toBeCloseTo(399.18, 6);
  expect(Number(ledger?.available)).toBe(0);
  const locks = await run.rows("follow_locks");
  expect(locks).toHaveLength(2);
  const current = locks.find((l) => l.is_current === true);
  expect(current).toMatchObject({ version: 2, produced_by: "follow.redemptions" });
  expect(Number(current?.total_principal) * 0.4).toBeCloseTo(400, 6);
  expect(locks.find((l) => l.version === 1)).toMatchObject({ is_current: false });
});

test("follow:passive 三个场景各生成一条被动赎回：名下股数为 0 且锁定后买过；日期到 2030-01-01；结束跟投的指令已核验。锁定后还没买过的不算已清仓", async ({ run }) => {
  const expected: Record<string, string> = { cleared: "cleared", expiry: "expiry", "end-follow": "end_follow" };
  for (const [variant, kind] of Object.entries(expected)) {
    const r = await run.child(variant);
    await r.scenario("follow-passive", { variant });
    const red = (await r.rows("redemptions")).filter((x) => x.produced_by === "follow.redemptions");
    expect(red, variant).toHaveLength(1);
    expect(red[0]?.trigger_kind, variant).toBe(kind);
  }
  const never = await run.child("never");
  await never.scenario("follow-passive-never-bought");
  expect(await never.rows("redemptions")).toEqual([]);
});

test("follow:settlement A 本金 500.00、所得 650.00、提现费 1.00：盈利 150.00，发起人得 30.00，应付 619.00；所得 450.00 时应付 449.00、发起人得 0；算出 619.005 时应付 619.00，零头归 A", async ({ run }) => {
  const payable = async (variant: string) => {
    const r = await run.child(variant);
    await r.scenario("follow-settlement", { variant });
    const p = (await r.rows("payouts")).filter((x) => x.kind === "redemption" && x.produced_by === "follow.payouts");
    expect(p, variant).toHaveLength(1);
    const ownerTake = (await r.rows("holder_ledger_moves")).filter((m) => m.holder === "owner" && m.produced_by === "follow.redemptions").reduce((s, m) => s + Number(m.amount), 0);
    // 第一轮审查返修 R2-F16：按 USDC 的 6 位小数比原始值（先 toFixed(2) 会让存成 619.005 的也过），发起人的账本余额也要核对。
    const micro = (v: unknown) => Math.round(Number(v) * 1_000_000);
    const ledgerRows = await r.rows("holder_ledger");
    const owner = ledgerRows.find((h) => h.holder === "owner");
    // 地基返修 a5 F26：A 名下 6 位账本的合计（可用、预留、应付、待核实、已付出）：分成从这里转给发起人，零头留在这里，不能凭空少掉。
    const aId = await ref(r, "@follower-a");
    const a = ledgerRows.find((h) => h.holder === aId);
    const aTotalMicro = ["available", "reserved", "payable", "pending_review", "paid_out"].reduce((sum, k) => sum + micro(a?.[k] ?? 0), 0);
    return { amount: Number(p[0]?.amount).toFixed(2), ownerTake: ownerTake.toFixed(2), amountMicro: micro(p[0]?.amount), ownerTakeMicro: micro(ownerTake), ownerAvailableMicro: micro(owner?.available), aTotalMicro, aFound: a !== undefined };
  };
  // 盈利：A 名下 650.00，发起人得 30.00，账本上真的到了发起人名下（1000.00 → 1030.00），A 名下剩 620.00（应付 619.00 加提现费 1.00）。
  expect(await payable("profit")).toMatchObject({ amount: "619.00", ownerTake: "30.00", amountMicro: 619_000_000, ownerTakeMicro: 30_000_000, ownerAvailableMicro: 1_030_000_000, aTotalMicro: 620_000_000, aFound: true });
  expect(await payable("loss")).toMatchObject({ amount: "449.00", ownerTake: "0.00", amountMicro: 449_000_000, ownerTakeMicro: 0, ownerAvailableMicro: 1_000_000_000, aTotalMicro: 450_000_000, aFound: true });
  const rounding = await payable("rounding");
  expect(rounding.amount).toBe("619.00");
  // 619.005 只付 619.00；零头 0.005 归 A：发起人一分不得、账本余额不变；A 名下按 6 位仍是 620.005000（应付 619.00 + 提现费 1.00 + 零头 0.005），零头没被丢掉。
  expect(rounding).toMatchObject({ amountMicro: 619_000_000, ownerTakeMicro: 0, ownerAvailableMicro: 1_000_000_000, aTotalMicro: 620_005_000, aFound: true });
});

test("follow:payout-sheet 卖出款还没交割、不能提现时没有付款单；能提现后生成，写明收款地址、链、USDC 合约、应付金额；用接口修改付款单返回 409，内容不变", async ({ page, run }) => {
  await run.scenario("follow-payout-sheet", { step: "unsettled" });
  expect(await run.rows("payouts")).toEqual([]);
  // E1b 收尾（G-g2-07，发起人照推荐：交割与可提现两个条件分别覆盖）：余额已经够了、这条链却不能提现（withdrawEnable 为 false），仍然没有付款单。
  await run.scenario("follow-payout-sheet", { step: "not-withdrawable" });
  expect(await run.rows("payouts")).toEqual([]);
  await run.scenario("follow-payout-sheet", { step: "settled" });
  const [p] = await run.rows("payouts");
  expect(p).toMatchObject({ payout_address: "0x00000000000000000000000000000000000000c3", chain_id: 8453, usdc_contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", status: "pending", produced_by: "follow.payouts" });
  expect(Number(p?.amount)).toBe(619);
  await run.login("owner");
  const put = await page.request.put(`/api/follow/payouts/${String(p?.id)}`, { data: { amount: "1.00", payoutAddress: "0x00000000000000000000000000000000000000ff" }, failOnStatusCode: false });
  expect(put.status()).toBe(409);
  expect((await run.rows("payouts"))[0]).toMatchObject({ amount: p?.amount, payout_address: p?.payout_address });
});

test("follow:payout-verify 链上转账正好等于应付、地址和链都对、晚于付款单生成：已付；少 0.01 金额不符并生成补付单；多 0.01 多付；地址不对、链不对或早于付款单：金额不符；同一个交易编号再核销被拒；登记新收款地址后旧版本作废，新版本用新地址", async ({ run }) => {
  await run.scenario("follow-payout-verify");
  const back = await run.read();
  const rows = back.tables.payouts ?? [];
  const byRef = (name: string) => rows.find((p) => p.id === back.refs[name]);
  expect(byRef("@exact")).toMatchObject({ status: "paid" });
  expect(byRef("@short")).toMatchObject({ status: "mismatch" });
  expect(rows.filter((p) => p.kind === "topup").map((p) => Number(p.amount))).toEqual([0.01]);
  expect(byRef("@over")).toMatchObject({ status: "overpaid" });
  // 第六轮审查 F1 改正（协调者按"计划为准"定）：第五轮照接线契约 W-29 把这三张改成"不核销、回到 pending"，与计划 4.8 原文
  // "收款地址或链不对、时间早于付款单生成，变'金额不符'"相反；改回 mismatch，原因写在 mismatch_reason（docs/wiring.md"契约补充·W-29"）。
  // 原有的"交易编号不记上、不被占用"照旧断言（计划 2.9 Q8：只有核销的转账才占交易编号）；补付单只有少付那一张（上面的 0.01）。
  const NOT_APPLIED: Record<string, [string, string]> = {
    "@wrong-address": ["0x000000000000000000000000000000000000000000000000000000000000f004", "wrong-address"],
    "@before-sheet": ["0x000000000000000000000000000000000000000000000000000000000000f005", "before-sheet"],
    "@wrong-chain": ["0x000000000000000000000000000000000000000000000000000000000000f008", "wrong-chain"],
  };
  for (const [ref, [tx, reason]] of Object.entries(NOT_APPLIED)) {
    expect(byRef(ref), ref).toMatchObject({ status: "mismatch", mismatch_reason: reason });
    expect(byRef(ref)?.tx_hash ?? null, ref).not.toBe(tx);
  }
  expect(byRef("@short")).toMatchObject({ mismatch_reason: "short", tx_hash: "0x000000000000000000000000000000000000000000000000000000000000f002" });
  expect(rows.filter((p) => p.kind === "topup").map((p) => p.redemption_id)).toEqual([byRef("@short")?.redemption_id]);
  expect(rows.filter((p) => p.status === "mismatch").map((p) => p.id).sort()).toEqual(["@short", ...Object.keys(NOT_APPLIED)].map((r) => back.refs[r]).sort());
  expect(byRef("@reused")?.status).not.toBe("paid");
  // 第一轮审查返修 R2-F17：链不对（付款单在 Base，转账在 Arbitrum）；复用的交易编号要真的被拒——
  // 付款单还在、没记上这个交易编号，那条付款凭证指令被处理成失败并写明原因（docs/wiring.md"场景约定"）。
  // 第六轮审查 F1 改正：第五轮改成的 pending 改回计划 4.8 的"金额不符"（原因 wrong-chain，见上面 NOT_APPLIED）。
  expect(byRef("@wrong-chain")).toMatchObject({ status: "mismatch" });
  expect(byRef("@reused")).toBeDefined();
  expect(byRef("@reused")?.tx_hash ?? null).not.toBe("0x000000000000000000000000000000000000000000000000000000000000f001");
  const reusedProof = (back.tables.commands ?? []).find((c) => c.id === back.refs["@reused-proof"]);
  expect(reusedProof).toMatchObject({ exec_status: "failed" });
  expect(String(reusedProof?.reason ?? "")).not.toBe("");
  expect(byRef("@frozen")).toMatchObject({ status: "void" });
  const replacement = rows.find((p) => p.previous_id === back.refs["@frozen"]);
  expect(replacement).toMatchObject({ version: 2, payout_address: "0x00000000000000000000000000000000000000c7", produced_by: "follow.commands" });
  // E1b 第二轮收尾（G2-g2-03，plan 2.8"已付出（付款和退款，含提现费）"）：核销的凭证在同一事务里经 W-33 payOutForPayout 过账，
  // 金额 = min(付款单金额, 实际转账) + 结算记录里的提现费 1.00（场景按赎回编号预置了结算记录）：精确 620.00，少付 619.99，多付只记 620.00。
  // 不核销的（错地址、早于付款单、错链）、被拒的复用凭证、作废的旧版本，都没有 pay_out 流水；重跑不重复。
  const follower = back.refs["@follower-a"];
  const payOuts = (back.tables.holder_ledger_moves ?? []).filter((m) => m.kind === "pay_out" && m.holder === follower);
  const TX = (n: number) => `0x${"0".repeat(60)}f00${n}`;
  expect(payOuts.map((m) => String(m.ref)).sort()).toEqual([["@exact", TX(1)], ["@short", TX(2)], ["@over", TX(3)]].map(([r, tx]) => `payout:${back.refs[r as string]}:${tx}`).sort());
  expect(payOuts.every((m) => typeof m.produced_by === "string" && m.produced_by.startsWith("follow."))).toBe(true);
  const byPayout = (r: string) => payOuts.find((m) => String(m.ref).startsWith(`payout:${back.refs[r]}:`));
  expect(Number(byPayout("@exact")?.amount)).toBe(620);
  expect(Number(byPayout("@short")?.amount)).toBe(619.99);
  expect(Number(byPayout("@over")?.amount)).toBe(620);
  for (const r of ["@wrong-address", "@before-sheet", "@wrong-chain", "@reused", "@frozen"]) expect(byPayout(r), r).toBeUndefined();
  const ledger = (back.tables.holder_ledger ?? []).find((h) => h.holder === follower);
  expect(Number(ledger?.paid_out)).toBe(1859.99);
  expect(Number(ledger?.payable)).toBe(2581.01);
  await run.scenario("follow-payout-verify");
  const again = await run.read();
  expect((again.tables.holder_ledger_moves ?? []).filter((m) => m.kind === "pay_out" && m.holder === follower)).toHaveLength(3);
  expect(Number((again.tables.holder_ledger ?? []).find((h) => h.holder === follower)?.paid_out)).toBe(1859.99);
  expect(nameOf("payouts.paid")).toBe("已付");
});
