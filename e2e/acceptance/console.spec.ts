import { skipUnlessDelivered } from "../support/delivered";
import type { Locator } from "@playwright/test";
import { expect, expectHealthyPage, test } from "../support/fixtures";
import type { Run } from "../support/run";
import { fillSecret } from "../support/secret";
import { code, totpSequence, wrongCode } from "../support/totp";
import type { LabelKey } from "../support/labels";
import { easternMinute, nextSessionEnd } from "../support/time";
import { nameOf, ui } from "../support/ui";
import { manualSellProblems } from "../support/manual-sell";
import { clickAndAwaitCommand } from "../support/web-submit";

skipUnlessDelivered("console");

// console 的锁定验收（docs/plan.md 4.6）。网页只写指令（commands，produced_by 为 console.web），动态码另存 command_secrets；
// 由任务 console.commands 按数据库生成的提交时间核验（前后各容许一个 30 秒周期）。e2e 范围的动态码密钥是场景里的合成值（e2e/support/totp.ts）。
// 核验途中的中断点叫 console.commands.after-claim（领到指令后、核验前）和 console.commands.after-verify-writes（核验事务里写完、提交前）。页面都在 console 自己的路由里：/、/sell、/sell/<建议编号>、/controls、/followers、/payouts、/api/commands。
type Row = Record<string, unknown>;
const commandsFor = async (r: Run, target: string) => (await r.rows("commands")).filter((c) => c.target === target);
/** 状态页的一块：包住名称表里这块标题的最内层 section（docs/wiring.md 场景约定"状态页的块"）。 */
const block = (root: Locator, key: LabelKey) => root.locator("section").filter({ has: ui(root.page(), key) }).last();

/**
 * E1b 第三轮返修（G3-b-04，发起人照推荐答复，推翻已有答案：否）：动态码输入框可以一开始就能填，也可以选中候选后才启用（或才出现，
 * plan 4.6 只要求"选一笔、输动态码点提交"的顺序和"不选转账不能提交"）。能填时填进 value 并返回 true；没出现或没启用时什么都不填、返回 false。
 * 两种表单之后都照样断言提交按钮是灰的。
 */
async function fillIfEnabled(box: Locator, value: string): Promise<boolean> {
  if ((await box.count()) === 0 || !(await box.isEnabled())) return false;
  await fillSecret(box, value);
  return true;
}

async function openProposal(page: import("@playwright/test").Page, r: Run, ref: string): Promise<string> {
  const id = (await r.read()).refs[ref] ?? "";
  expect(id).not.toBe("");
  const res = await page.goto(`/sell/${id}`);
  expect(res?.status()).toBe(200);
  return id;
}

test("console:auth 没登录打开各页都转到登录页；其他人或跟投人看到没有权限，提交指令返回 403 且没有写入", async ({ page, run }) => {
  await run.scenario("sessions-console");
  for (const path of ["/", "/sell", "/controls", "/followers", "/payouts"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/login/);
  }
  for (const identity of ["other", "follower"] as const) {
    await page.context().clearCookies();
    await run.login(identity);
    for (const path of ["/", "/sell", "/controls", "/followers", "/payouts"]) {
      await page.goto(path);
      await expect(ui(page.locator("main"), "login.denied"), `${identity} ${path}`).toBeVisible();
    }
    const denied = await page.request.post("/api/commands", { data: { kind: "pause" }, failOnStatusCode: false });
    expect(denied.status(), identity).toBe(403);
  }
  expect(await run.rows("commands")).toEqual([]);
});

test("console:status 首页看到模式、暂停状态、三档逐条条件（满足、不满足、待核实、无法判断）、持仓、最近结论和异常；经 W-04 预置一条心跳送达失败的状态级通知时，异常里显示送达失败", async ({ page, run }) => {
  await run.scenario("console-status");
  await run.login("owner");
  await page.goto("/");
  const main = page.locator("main");
  for (const key of ["status.mode", "status.tiers", "status.positions", "status.latest", "status.issues"] as const) await expect(ui(main, key), key).toBeVisible();
  for (const key of ["condition.met", "condition.unmet", "condition.pending", "condition.unknown"] as const) await expect(ui(main, key).first(), key).toBeVisible();
  await expect(main).toContainText("live");
  await expect(main).toContainText("32");
  // 追加（发起人 2026-12-29 定，报告第 8 条，CR-010）：运行模式那一块显示当前暂停级别，名称取计划第 14 节的 status.pause*；场景是停买。
  const mode = block(main, "status.mode");
  await expect(ui(mode, "status.pauseBuy")).toBeVisible();
  for (const key of ["status.pauseNone", "status.pauseAll"] as const) await expect(ui(mode, key), key).toHaveCount(0);
  // 地基返修 a5 F20：三档逐条状态在"三档条件"那一块里，按场景预置的四条结果各一条，并带着各自的依据（静态图例不会有这些依据）。
  const tiers = block(main, "status.tiers");
  // 收尾返修（a7 F20 与 a5 F20 统一）：场景改为按规则文件列全三档的全部 12 条条件（先锋仓 3、确认仓 4、升级仓 5），
  // a5 写的"四种状态各恰好一条"是按改前只有 4 条结果的场景写的。改正为按场景预置的条数逐种精确核对（满足 3、不满足 4、待核实 2、无法判断 3），同样精确。
  const expectedStates = { "condition.met": 3, "condition.unmet": 4, "condition.pending": 2, "condition.unknown": 3 } as const;
  for (const [key, count] of Object.entries(expectedStates) as Array<[keyof typeof expectedStates, number]>) await expect(ui(tiers, key), key).toHaveCount(count);
  for (const basis of ["0001899123-27-000021", "V-13 未完成", "两家模型不一致"]) await expect(tiers, basis).toContainText(basis);
  // 按档核对（a7 F20）：每档的逐条状态出现在这一档自己的容器里（docs/wiring.md 场景约定"状态页的块"：三档条件块里每档一个带 data-tier 的容器）。
  // 升级仓那一档四种状态都有；只把某一档的条件画对的实现过不了。
  const perTier: Record<string, Record<keyof typeof expectedStates, number>> = {
    "scout-1": { "condition.met": 1, "condition.unmet": 2, "condition.pending": 0, "condition.unknown": 0 },
    confirm: { "condition.met": 1, "condition.unmet": 1, "condition.pending": 1, "condition.unknown": 1 },
    upgrade: { "condition.met": 1, "condition.unmet": 1, "condition.pending": 1, "condition.unknown": 2 },
  };
  for (const [tier, counts] of Object.entries(perTier)) {
    const box = tiers.locator(`[data-tier="${tier}"]`);
    await expect(box, tier).toHaveCount(1);
    for (const [key, count] of Object.entries(counts) as Array<[keyof typeof expectedStates, number]>) await expect(ui(box, key), `${tier} ${key}`).toHaveCount(count);
  }
  await expect(tiers.locator('[data-tier="upgrade"]')).toContainText("披露没读全");
  // CR-008：心跳失败"在状态页可见"由这里证明（notify:heartbeat-body 只证明记为失败并写入通知）。
  // 地基返修 a5 F20：要在"异常"那一块里，而且确实来自场景预置的那条通知：换一个没有这条通知的场景，异常里就没有"送达失败"。
  await expect(ui(block(main, "status.issues"), "status.deliveryFailed")).toBeVisible();
  const quiet = await run.child("quiet");
  await quiet.scenario("console-base");
  await page.context().clearCookies();
  await quiet.login("owner");
  await page.goto("/");
  await expect(ui(block(main, "status.issues"), "status.issues")).toBeVisible();
  await expect(ui(main, "status.deliveryFailed")).toHaveCount(0);
  // 追加（报告第 8 条）：没有暂停的场景（console-base），运行模式那一块显示"正常"，不显示停买、全停。
  const quietMode = block(main, "status.mode");
  await expect(ui(quietMode, "status.pauseNone")).toBeVisible();
  for (const key of ["status.pauseBuy", "status.pauseAll"] as const) await expect(ui(quietMode, key), key).toHaveCount(0);
});

test("console:sell-confirm 打开一条卖出建议看到档、股数、理由、价格下限、有效期；输入正确动态码点同意卖出，显示已提交等待核验，处理后显示已核验", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const id = await openProposal(page, run, "@proposal-1");
  const main = page.locator("main");
  for (const text of ["scout-1", "32", "R4：新的可转债公告", "2.94"]) await expect(main).toContainText(text);
  // 第三次审查 F16：有效期也要显示，按 docs/wiring.md"场景约定"的写法（美东时间 YYYY-MM-DD HH:mm）。
  const proposal = (await run.rows("sell_proposals")).find((p) => p.id === id);
  expect(proposal?.valid_until).toBeTruthy();
  await expect(main).toContainText(easternMinute(String(proposal?.valid_until)));
  await fillSecret(ui(page, "sell.code"), code());
  await ui(page, "sell.approve").click();
  await expect(ui(main, "sell.submitted")).toBeVisible();
  const [cmd] = await commandsFor(run, id);
  expect(cmd).toMatchObject({ kind: "sell", verify_status: "pending", produced_by: "console.web" });
  await run.scenario("console-sell", { step: "verify", attempt: 2 });
  await page.reload();
  await expect(ui(main, "sell.verified")).toBeVisible();
  expect((await commandsFor(run, id))[0]).toMatchObject({ verify_status: "verified" });
});

test("console:totp-late 指令在 50 分钟后才被处理，提交时正确的动态码仍有效；提交时就过期的无效", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const good = await openProposal(page, run, "@proposal-1");
  await fillSecret(ui(page, "sell.code"), code());
  await ui(page, "sell.approve").click();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  const stale = await openProposal(page, run, "@proposal-2");
  await fillSecret(ui(page, "sell.code"), code(-120));
  await ui(page, "sell.approve").click();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  await run.scenario("console-sell", { step: "late" });
  const [goodCmd] = await commandsFor(run, good);
  expect(goodCmd).toMatchObject({ verify_status: "verified" });
  // 第七轮审查 F3：原来只断言"提交时就过期的码没核验通过"——指令还在待核验、或者根本没落库也能过。
  // 改为要明确拒绝的证据（plan 4.6"提交时就过期的无效"、"成功、失败、过期、锁定，都要删码"）：
  // 这条指令落了库、只有一条、核验状态是拒绝（failed）或过期（expired）之一（plan 没规定是哪一个，两个都认）并写明原因，没有核验时间；
  // 没有占用任何周期（totp_uses 里没有它）；存下的码已删；那条建议没被确认。
  const staleCmds = await commandsFor(run, stale);
  expect(staleCmds).toHaveLength(1);
  const [staleCmd] = staleCmds;
  expect(staleCmd).toMatchObject({ kind: "sell", produced_by: "console.web", verified_at: null });
  expect(staleCmd?.verify_status, "提交时就过期的码被明确拒绝").toBe(staleCmd?.verify_status === "expired" ? "expired" : "failed");
  expect(String(staleCmd?.reason ?? "")).not.toBe("");
  const uses = await run.rows("totp_uses");
  expect(uses.map((u) => u.command_id)).toEqual([goodCmd?.id]);
  expect((await run.rows("command_secrets")).filter((c) => c.command_id === staleCmd?.id)).toEqual([]);
  expect((await run.rows("sell_proposals")).find((p) => p.id === stale)?.status).toBe("open");
  // 页面上：有效的那条显示"已核验"；过期的那条不再显示"已提交，等待核验"，也不显示"已核验"。
  // 名称表（plan 第 14 节）没有"核验没通过"这一项，页面上能断言的只有这两样；缺的名称记在 docs/decisions/foundation.md 第七轮 F3。
  await openProposal(page, run, "@proposal-1");
  await expect(ui(page.locator("main"), "sell.verified")).toBeVisible();
  await openProposal(page, run, "@proposal-2");
  await expect(ui(page.locator("main"), "sell.submitted")).toHaveCount(0);
  await expect(ui(page.locator("main"), "sell.verified")).toHaveCount(0);
});

test("console:totp-replay 同一个动态码再用一次被拒；两条指令同时用同一个码只有一条有效；核验途中中断再跑结果不变；处理完后数据库里没有码", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const same = code();
  const first = await openProposal(page, run, "@proposal-1");
  await fillSecret(ui(page, "sell.code"), same);
  await ui(page, "sell.approve").click();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  const second = await openProposal(page, run, "@proposal-2");
  await fillSecret(ui(page, "sell.code"), same);
  await ui(page, "sell.approve").click();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  await run.scenario("console-sell", { step: "crash" });
  expect((await run.jobIn("crash", "console.commands")).status).toBe("crashed");
  // 地基返修 a5 F22：核验在一个事务里完成，中断就整体回滚（plan 4.6）：两条都还没核验，周期没被占用，存下的码都还在。
  const both = async () => [(await commandsFor(run, first))[0], (await commandsFor(run, second))[0]];
  expect((await both()).map((c) => c?.verify_status)).toEqual(["pending", "pending"]);
  expect(await run.rows("totp_uses")).toEqual([]);
  expect(await run.rows("command_secrets")).toHaveLength(2);
  // 收尾返修（a7 F22）：再在核验事务里、写完之后提交之前中断一次（已占用周期、改了连错次数和指令状态、删了码，还没提交）：
  // 同样整体回滚，结果和没跑过一样（plan 4.6"核验途中中断再跑结果不变"）。
  await run.scenario("console-sell", { step: "crash-in-verify" });
  expect((await run.jobIn("crash-in-verify", "console.commands")).status).toBe("crashed");
  expect((await both()).map((c) => c?.verify_status)).toEqual(["pending", "pending"]);
  expect(await run.rows("totp_uses")).toEqual([]);
  expect(await run.rows("command_secrets")).toHaveLength(2);
  expect((await run.rows("totp_locks")).filter((l) => Number(l.failures) > 0)).toEqual([]);
  // 两轮核验同时跑、抢同一个周期：只有一条有效，另一条明确被拒并写明原因；占用记录指向有效的那条。
  await Promise.all([run.scenario("console-sell", { step: "rerun" }), run.scenario("console-sell", { step: "rerun", attempt: 2 })]);
  const after = await both();
  const statuses = after.map((c) => c?.verify_status);
  expect(statuses.filter((s) => s === "verified")).toHaveLength(1);
  expect([...statuses].sort()).toEqual(["failed", "verified"]);
  expect(String(after.find((c) => c?.verify_status === "failed")?.reason ?? "")).not.toBe("");
  const uses = await run.rows("totp_uses");
  expect(uses).toHaveLength(1);
  expect(uses[0]?.command_id).toBe(after.find((c) => c?.verify_status === "verified")?.id);
  expect(await run.rows("command_secrets")).toEqual([]);
});

test("console:totp-lock 连错 5 次后，正确的码 1 小时内也被拒，并通知", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const id = await openProposal(page, run, "@proposal-1");
  for (let i = 0; i < 5; i++) {
    await fillSecret(ui(page, "sell.code"), wrongCode());
    await ui(page, "sell.approve").click();
    await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
    await run.scenario("console-sell", { step: "verify", attempt: i + 2 });
    await page.reload();
  }
  await fillSecret(ui(page, "sell.code"), code());
  // E1b 第二轮返修（l2，G2-g3-05）：等这一次 W-36 的成功响应再跑核验任务，不让任务抢在指令落库之前。
  await clickAndAwaitCommand(page, ui(page, "sell.approve"));
  await run.scenario("console-sell", { step: "verify", attempt: 10 });
  const cmds = await commandsFor(run, id);
  expect(cmds.filter((c) => c.verify_status === "verified")).toEqual([]);
  expect(cmds.some((c) => c.verify_status === "locked")).toBe(true);
  expect((await run.rows("totp_locks"))[0]).toMatchObject({ failures: 5 });
  expect((await run.rows("notifications")).filter((n) => n.template === "totp-locked")).toHaveLength(1);
  // 第七轮审查 F3 举一反三：上面只证明了"没有核验通过""有一条是锁定"。追加明确拒绝的证据（plan 4.6）：
  // 六条指令都落了库；前四条错码是拒绝（failed），第五条错码是拒绝或锁定（触发锁定的那一次，plan 没规定记哪一个）；
  // 锁定之后提交的正确码那一条是锁定（locked），也就是被锁拒绝，而不是还在待核验；它提交时锁还没到期；没有占用任何周期，码都已删。
  const ordered = [...cmds].sort((a, b) => new Date(String(a.submitted_at)).getTime() - new Date(String(b.submitted_at)).getTime());
  expect(ordered).toHaveLength(6);
  expect(ordered.slice(0, 4).map((c) => c.verify_status)).toEqual(["failed", "failed", "failed", "failed"]);
  expect(ordered[4]?.verify_status).toBe(ordered[4]?.verify_status === "locked" ? "locked" : "failed");
  expect(ordered[5]).toMatchObject({ verify_status: "locked", verified_at: null });
  const [lock] = await run.rows("totp_locks");
  expect(new Date(String(lock?.locked_until)).getTime()).toBeGreaterThan(new Date(String(ordered[5]?.submitted_at)).getTime());
  expect(await run.rows("totp_uses")).toEqual([]);
  expect(await run.rows("command_secrets")).toEqual([]);
});

test("console:double-submit 连点两次同意卖出，只有一条有效确认", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const id = await openProposal(page, run, "@proposal-1");
  await fillSecret(ui(page, "sell.code"), code());
  await ui(page, "sell.approve").dblclick();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  await run.scenario("console-sell", { step: "verify", attempt: 2 });
  expect((await commandsFor(run, id)).filter((c) => c.verify_status === "verified")).toHaveLength(1);
  // 第七轮审查 F3 举一反三：上面只证明了"核验通过的只有一条"，第二次点击写出的指令停在待核验也能过。
  // 追加：这条建议的每条指令都已处理——一条核验通过，其余（如果页面发了第二条）同一个码再用被拒（failed，plan 4.6"同一个动态码再用一次被拒"）；
  // 只占用了一个周期，指向核验通过的那条；码都已删。
  const cmds = await commandsFor(run, id);
  expect(cmds.filter((c) => c.verify_status !== "verified").map((c) => c.verify_status)).toEqual(cmds.slice(1).map(() => "failed"));
  const uses = await run.rows("totp_uses");
  expect(uses).toHaveLength(1);
  expect(uses[0]?.command_id).toBe(cmds.find((c) => c.verify_status === "verified")?.id);
  expect(await run.rows("command_secrets")).toEqual([]);
});

test("console:bound 确认只对那一条建议有效，绑定股数、价格下限和有效期（到下一个常规时段结束）；过期或已用的显示已失效", async ({ page, run }) => {
  await run.scenario("console-bound");
  await run.login("owner");
  const id = await openProposal(page, run, "@proposal-1");
  await fillSecret(ui(page, "sell.code"), code());
  // E1b 第二轮返修（l2，G2-g3-01 的场景一半）：等这一次 W-36 的成功响应再读指令。
  await clickAndAwaitCommand(page, ui(page, "sell.approve"));
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  const [cmd] = await commandsFor(run, id);
  const payload = (cmd?.payload ?? {}) as Row;
  expect(payload).toMatchObject({ proposalId: id, shares: "32", priceFloor: "2.94" });
  // E1b 第二轮返修（l2，G2-g3-01）：确认规则建议也要带确认时价格（W-11 answerProposal 要 payload.confirmedPrice 为正）。
  // console-bound 和 console-sell 一样预置一条 120 秒内的合成确认报价（3.00，trading.reconcile 那一行），页面经 latestConfirmQuote 读到它。
  expect(Number(payload.confirmedPrice)).toBe(3);
  const expires = new Date(String(payload.expiresAt));
  expect(expires.getTime()).toBeGreaterThan(Date.now());
  expect(["20:00", "21:00", "17:00", "18:00"]).toContain(expires.toISOString().slice(11, 16));
  // 地基返修 a5 F21：不只是"未来某天的收盘时刻"：正好是数据库记下的提交时间之后的下一个常规时段结束（跨周末、休市、半日市按内置日历）。
  expect(expires.toISOString()).toBe(nextSessionEnd(new Date(String(cmd?.submitted_at))).toISOString());
  // E1b 第二轮返修（l2，G2-g3-01）：核验之后这条建议记下担保它的指令、确认时价格和价格下限（W-11 answerProposal），只对这一条有效。
  await run.scenario("console-bound", { attempt: 2 });
  const bound = (await run.rows("sell_proposals")).filter((p) => p.command_id === cmd?.id);
  expect(bound.map((p) => p.id)).toEqual([id]);
  expect(bound[0]).toMatchObject({ status: "confirmed" });
  expect(Number(bound[0]?.confirmed_price)).toBe(3);
  expect(Number(bound[0]?.price_floor)).toBe(2.94);
  for (const ref of ["@expired", "@used"]) {
    await openProposal(page, run, ref);
    await expect(ui(page.locator("main"), "sell.invalid"), ref).toBeVisible();
    await expect(ui(page, "sell.approve"), ref).toHaveCount(0);
  }
});

test("console:later-reject 点稍后或拒绝，不要动态码，建议状态随之改变", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const later = await openProposal(page, run, "@proposal-1");
  // E1b 第二轮返修（l2，G2-g3-05）：两次点击都等到 W-36 的成功响应（免码指令同样 202），再跳到下一页、跑核验任务。
  await clickAndAwaitCommand(page, ui(page, "sell.later"));
  const reject = await openProposal(page, run, "@proposal-2");
  await clickAndAwaitCommand(page, ui(page, "sell.reject"));
  await run.scenario("console-sell", { step: "verify", attempt: 2 });
  const proposals = await run.rows("sell_proposals");
  expect(proposals.find((p) => p.id === later)?.status).toBe("later");
  expect(proposals.find((p) => p.id === reject)?.status).toBe("rejected");
  expect(await run.rows("command_secrets")).toEqual([]);
});

test("console:manual-sell 在主动卖出选档、填股数、输动态码，生成一条已核验的确认；股数超过持仓时提示超过持仓，不能提交", async ({ page, run }) => {
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  await page.goto("/sell");
  const main = page.locator("main");
  await expect(ui(main, "manualSell.title")).toBeVisible();
  await ui(page, "manualSell.tier").selectOption("scout-1");
  await ui(page, "manualSell.shares").fill("33");
  await expect(ui(main, "manualSell.tooMany")).toBeVisible();
  await expect(ui(page, "manualSell.submit")).toBeDisabled();
  await ui(page, "manualSell.shares").fill("10");
  await fillSecret(ui(page, "sell.code"), code());
  // E1b 第二轮返修（l2，G2-g3-05）：等这一次 W-36 的成功响应再读表、跑核验任务。
  await clickAndAwaitCommand(page, ui(page, "manualSell.submit"));
  const tablesNow = async () => {
    const t = (await run.read()).tables;
    return { sell_proposals: t.sell_proposals ?? [], commands: t.commands ?? [] };
  };
  const before = await tablesNow();
  await run.scenario("console-sell", { step: "verify", attempt: 2 });
  const manual = (await run.rows("sell_proposals")).filter((p) => p.source === "manual");
  expect(manual).toHaveLength(1);
  expect(manual[0]).toMatchObject({ tier: "scout-1", status: "confirmed" });
  expect(Number(manual[0]?.shares)).toBe(10);
  // E1b 第二轮返修（l2，G2-g3-06，RK-030，发起人照推荐批准追加）：核验任务之前没有主动卖出确认；之后那一条由 console.commands 写入，
  // command_id 指向这次提交、已核验的 manual-sell 指令，确认价、价格下限、有效期与指令 payload 一致（docs/wiring.md"契约补充·W-21"）。
  // 只预置一条相同的建议、跳过核验任务的实现在这里失败（e2e/support/scenarios-e1b2-l2.test.ts 的反例）。
  expect(manualSellProblems({ before, after: await tablesNow() })).toEqual([]);
});

test("console:pause 点暂停全部交易，不要动态码；后台还没处理时，页面已显示暂停已生效", async ({ page, run }) => {
  await run.scenario("console-pause");
  await run.login("owner");
  await page.goto("/controls");
  await ui(page, "controls.pause").click();
  await expect(ui(page.locator("main"), "controls.paused")).toBeVisible();
  const cmds = (await run.rows("commands")).filter((c) => c.kind === "pause");
  expect(cmds).toHaveLength(1);
  expect(cmds[0]).toMatchObject({ exec_status: "pending", produced_by: "console.web" });
  expect(await run.rows("command_secrets")).toEqual([]);
});

test("console:resume 恢复要动态码；页面先列出暂停原因和红线，确认后才恢复，并记下已知晓的红线", async ({ page, run }) => {
  await run.scenario("console-controls");
  await run.login("owner");
  await page.goto("/controls");
  const main = page.locator("main");
  await expect(main).toContainText("R4 新的可转债公告");
  await expect(main).toContainText("余额与账本不符");
  await expect(main).toContainText("0001899123-27-000022");
  await fillSecret(ui(page, "controls.code"), code());
  // E1b 第二轮返修（l2，G2-g3-05）：等这一次 W-36 的成功响应再跑核验与执行任务。
  await clickAndAwaitCommand(page, ui(page, "controls.resume"));
  await run.scenario("console-controls", { attempt: 2 });
  const [state] = await run.rows("system_state");
  expect(state).toMatchObject({ pause_level: "none" });
  expect(JSON.stringify(state?.acknowledged_flags)).toContain("0001899123-27-000022");
  expect((await run.rows("commands")).find((c) => c.kind === "resume")).toMatchObject({ verify_status: "verified" });
});

test("console:follower-approve 填 Privy 账号（格式不对显示格式不对，不能提交）、输动态码点批准跟投：已提交等待核验，核验后已核验；名单显示钱包和本金，没存钱的人才有撤销批准", async ({ page, run }) => {
  // E1b 返修（l2，G-g3-04，发起人按推荐答复）：改用专用场景 console-follower-approve（继承 console-followers，追加从未登记的跟投人 C）。
  // plan 2.9"还没登记跟投的人，发起人可以撤销批准"：B 已有三条跟投登记、其中一条已确认到账但还没计入本金，照计划不能撤销；
  // 原来要求 B 有撤销按钮与计划冲突，改为由 C 验证撤销（按钮、动态码、指令、核验的断言照旧），B 留作"已登记但尚未计入本金"的拒绝对照。
  await run.scenario("console-follower-approve");
  await run.login("owner");
  await page.goto("/followers");
  const main = page.locator("main");
  await ui(page, "followers.account").fill("did:privy:NOT-VALID");
  await expect(ui(main, "followers.badFormat")).toBeVisible();
  await expect(ui(page, "followers.approve")).toBeDisabled();
  await ui(page, "followers.account").fill("did:privy:newfollower00000000000000");
  // 第 10 轮审查 F1（改正，不放松断言）：这条用例批准、撤销两条指令都要核验通过；plan 4.6 核验时"占用这个周期（唯一约束）"，
  // 两次都用 code() 落在同一个 30 秒周期时，照计划实现的核验会拒掉撤销那条。改为从同一个序列取码：周期不同、递增，都在提交时刻前后一个周期内。
  const codes = totpSequence();
  await fillSecret(ui(page, "followers.code"), await codes.next());
  await ui(page, "followers.approve").click();
  await expect(ui(main, "followers.submitted")).toBeVisible();
  await run.scenario("console-follower-approve", { attempt: 2 });
  await page.reload();
  await expect(ui(main, "sell.verified").first()).toBeVisible();
  expect((await run.rows("commands")).find((c) => c.kind === "approve-follower")).toMatchObject({ verify_status: "verified", target: "did:privy:newfollower00000000000000" });
  const rowA = main.locator("tr, li").filter({ hasText: "0x00000000000000000000000000000000000000f1" });
  const rowB = main.locator("tr, li").filter({ hasText: "0x00000000000000000000000000000000000000f2" });
  const rowC = main.locator("tr, li").filter({ hasText: "0x00000000000000000000000000000000000000f3" });
  await expect(rowA).toContainText("500.00");
  await expect(ui(rowA, "followers.revoke")).toHaveCount(0);
  // 已登记、还没计入本金的 B：名单里有他，但没有撤销按钮；绕过页面直接提交撤销也被拒（409），commands、command_secrets 都不写。
  await expect(rowB).toBeVisible();
  await expect(ui(rowB, "followers.revoke")).toHaveCount(0);
  const beforeDenied = await run.read();
  const bId = beforeDenied.refs["@follower-b"] ?? "";
  expect(bId).not.toBe("");
  const denied = await page.request.post("/api/commands", {
    data: { kind: "revoke-follower", target: bId, payload: { followerId: bId, privyUserId: "did:privy:mockfollowerb000000000000" }, code: code() },
    failOnStatusCode: false,
  });
  expect(denied.status()).toBe(409);
  const afterDenied = await run.read();
  expect((afterDenied.tables.commands ?? []).filter((c) => c.kind === "revoke-follower")).toEqual([]);
  expect(afterDenied.tables.commands ?? []).toHaveLength((beforeDenied.tables.commands ?? []).length);
  expect(afterDenied.tables.command_secrets ?? []).toHaveLength((beforeDenied.tables.command_secrets ?? []).length);
  // 从未登记的 C 才有撤销批准。
  await expect(ui(rowC, "followers.revoke")).toBeVisible();
  // 地基返修 a5 F23：撤销批准真的能提交，而且同样要动态码：没填码不能提交；填码提交后是一条 revoke-follower 指令，核验后已核验。
  await expect(ui(rowC, "followers.revoke")).toBeDisabled();
  await fillSecret(ui(rowC, "followers.code"), await codes.next());
  await ui(rowC, "followers.revoke").click();
  await expect(ui(main, "followers.submitted").first()).toBeVisible();
  const revoke = (await run.rows("commands")).filter((c) => c.kind === "revoke-follower");
  expect(revoke).toHaveLength(1);
  expect(revoke[0]).toMatchObject({ verify_status: "pending", produced_by: "console.web" });
  expect(JSON.stringify([revoke[0]?.target, revoke[0]?.payload])).toMatch(new RegExp(`did:privy:mockfollowerc000000000000|${(await run.read()).refs["@follower-c"] ?? "@follower-c"}`));
  expect(JSON.stringify([revoke[0]?.target, revoke[0]?.payload])).not.toMatch(new RegExp(`did:privy:mockfollowerb000000000000|${bId}`));
  await run.scenario("console-follower-approve", { attempt: 3 });
  expect((await run.rows("commands")).find((c) => c.kind === "revoke-follower")).toMatchObject({ verify_status: "verified" });
});

test("console:assign-transfer 跟投人页列出待核实的跟投登记和候选转账；选一笔、输动态码点指定给这位跟投人：已提交等待核验，核验后已核验；不选不能提交", async ({ page, run }) => {
  await run.scenario("console-followers");
  await run.login("owner");
  await page.goto("/followers");
  const tx = "0x" + "a2".repeat(32);
  const row = page.locator("main").locator("tr, li, section, article").filter({ hasText: "300.00" }).filter({ has: ui(page, "followers.assign") }).first();
  await expect(ui(row, "followers.assign")).toBeDisabled();
  // E1b 第二轮收尾（E1c console 变异 M-18 没被抓到）：上面那条在填码之前断言，按钮因为没填码也是灰的，分不出"不选候选也能提交"。
  // 先填好 6 位动态码、仍不选候选：按钮照样是灰的（这条登记有候选，按 W-31 只认候选，G2-g2-01）。原有的步骤与断言照旧。
  // 用 wrongCode()：按钮灰不灰只看填没填、选没选，不看码对不对；这样不占用现在这个周期的码（每条用例最多一次 code()）。
  // E1b 第三轮返修（G3-b-04）：选候选前输入框已启用就先填错码（原来的写法），没启用或没出现就不填；两种表单都要求按钮仍是灰的。
  await fillIfEnabled(ui(row, "followers.code"), wrongCode());
  await expect(ui(row, "followers.assign")).toBeDisabled();
  await row.getByLabel(tx).check();
  await fillSecret(ui(row, "followers.code"), code());
  await ui(row, "followers.assign").click();
  await expect(ui(page.locator("main"), "followers.submitted")).toBeVisible();
  await run.scenario("console-followers", { attempt: 2 });
  const cmd = (await run.rows("commands")).find((c) => c.kind === "assign-transfer");
  expect(cmd).toMatchObject({ verify_status: "verified" });
  expect(JSON.stringify(cmd?.payload)).toContain(tx);
});

test("console:moved-in 已到账等发起人转入子账户的登记有已转入子账户按钮；填子账户充值交易编号、输动态码提交：已提交等待核验，核验后已核验；不填编号不能提交；其他状态没有这个按钮", async ({ page, run }) => {
  await run.scenario("console-followers");
  await run.login("owner");
  await page.goto("/followers");
  const main = page.locator("main");
  await expect(ui(main, "followers.movedIn")).toHaveCount(1);
  const row = main.locator("tr, li, section, article").filter({ hasText: "200.00" }).filter({ has: ui(page, "followers.movedIn") }).first();
  await fillSecret(ui(row, "followers.code"), code());
  await expect(ui(row, "followers.movedIn")).toBeDisabled();
  await ui(row, "followers.binanceTx").fill("binance-deposit-0001");
  await ui(row, "followers.movedIn").click();
  await expect(ui(main, "followers.submitted")).toBeVisible();
  await run.scenario("console-followers", { attempt: 2 });
  expect((await run.rows("commands")).find((c) => c.kind === "moved-in")).toMatchObject({ verify_status: "verified" });
});

test("console:end-follow 点结束跟投，页面列出受影响的跟投人数和提醒；输动态码确认后指令显示已核验；没输动态码不能提交", async ({ page, run }) => {
  await run.scenario("console-followers");
  await run.login("owner");
  await page.goto("/followers");
  const main = page.locator("main");
  await ui(page, "followers.end").click();
  await expect(ui(main, "followers.endWarning")).toBeVisible();
  await expect(main).toContainText("2");
  const confirm = ui(page, "followers.end").last();
  await expect(confirm).toBeDisabled();
  await fillSecret(ui(page, "followers.code").last(), code());
  // E1b 第二轮返修（l2，G2-g3-05）：等这一次 W-36 的成功响应再跑核验任务。
  await clickAndAwaitCommand(page, confirm);
  await run.scenario("console-followers", { attempt: 2 });
  await page.reload();
  expect((await run.rows("commands")).find((c) => c.kind === "end-follow")).toMatchObject({ verify_status: "verified" });
});

test("console:payout-mark 付款单页列出待付款单；填交易编号、输动态码点提交付款凭证后显示等待链上核对；历史里已付、金额不符、多付都能显示；多付的有人工结清；历史里的交易编号再提交被拒", async ({ page, run }) => {
  await run.scenario("console-payouts");
  await run.login("owner");
  await page.goto("/payouts");
  const main = page.locator("main");
  for (const text of ["0x00000000000000000000000000000000000000c3", "8453", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "619.00"]) await expect(main).toContainText(text);
  for (const key of ["payouts.paid", "payouts.mismatch", "payouts.overpaid"] as const) await expect(ui(main, key).first(), key).toBeVisible();
  await expect(ui(main, "payouts.settleManually")).toHaveCount(1);
  const open = main.locator("tr, li, section, article").filter({ hasText: "619.00" }).filter({ has: ui(page, "payouts.markPaid") }).first();
  await ui(open, "payouts.txid").fill("0x" + "c1".repeat(32));
  await fillSecret(ui(open, "payouts.code"), code());
  await ui(open, "payouts.markPaid").click();
  expect((await run.rows("commands")).filter((c) => c.kind === "payout-proof")).toEqual([]);
  await ui(open, "payouts.txid").fill("0x" + "d9".repeat(32));
  // 第 10 轮审查 F1 举一反三（改正，不放松断言）：提交付款凭证、人工结清两条指令都要核验，用同一个周期的码时后一条按 plan 4.6 会被拒；
  // 改为从同一个序列取码（上面历史交易编号那一次由页面直接拒绝、不落指令，不占周期，照旧用 code()）。
  const codes = totpSequence();
  await fillSecret(ui(open, "payouts.code"), await codes.next());
  await ui(open, "payouts.markPaid").click();
  await expect(ui(main, "payouts.waitingChain").first()).toBeVisible();
  expect((await run.rows("commands")).filter((c) => c.kind === "payout-proof")).toHaveLength(1);
  // 地基返修 a5 F23：多付那张的"人工结清"真的能提交，而且要动态码：没填码不能提交；填码提交后是一条 settle-manually 指令，指向这张付款单，核验后已核验。
  const over = main.locator("tr, li, section, article").filter({ has: ui(page, "payouts.settleManually") }).last();
  await expect(ui(over, "payouts.settleManually")).toBeDisabled();
  // 地基修订（F1 首批卡点，console 审查 C7、C12）：plan 2.9"人工结清……写明原因"——原因由发起人自己写，不预填。
  // 返修第 2 轮 F2：两样必填各自独立断言——先只填原因、不填动态码，不能提交（动态码必填）；再清空原因、只填动态码，
  // 不能提交（原因必填）；两样都填才提交，指令里保存的就是所填原因。
  await expect(ui(over, "payouts.settleReason")).toHaveValue("");
  const settleReason = "合成原因：e2e 人工结清核对";
  await ui(over, "payouts.settleReason").fill(settleReason);
  await expect(ui(over, "payouts.settleManually")).toBeDisabled();
  await ui(over, "payouts.settleReason").fill("");
  await fillSecret(ui(over, "payouts.code"), await codes.next());
  await expect(ui(over, "payouts.settleReason")).toHaveValue("");
  await expect(ui(over, "payouts.settleManually")).toBeDisabled();
  await ui(over, "payouts.settleReason").fill(settleReason);
  // E1b 第二轮返修（l2，G2-g3-05）：等这一次 W-36 的成功响应再读表。
  await clickAndAwaitCommand(page, ui(over, "payouts.settleManually"));
  const settle = (await run.rows("commands")).filter((c) => c.kind === "settle-manually");
  expect(settle).toHaveLength(1);
  expect(settle[0]).toMatchObject({ verify_status: "pending", produced_by: "console.web" });
  expect(JSON.stringify([settle[0]?.target, settle[0]?.payload])).toContain((await run.read()).refs["@payout-over"] ?? "@payout-over");
  expect(JSON.stringify(settle[0]?.payload)).toContain(settleReason);
  await run.scenario("console-payouts", { attempt: 2 });
  expect((await run.rows("commands")).find((c) => c.kind === "settle-manually")).toMatchObject({ verify_status: "verified" });
});

test("console:payout-readdress 冻结的付款单可以登记新收款地址，要动态码；提交后已提交等待核验，核验后已核验；没有冻结的付款单看不到这个按钮", async ({ page, run }) => {
  await run.scenario("console-payouts");
  await run.login("owner");
  await page.goto("/payouts");
  const main = page.locator("main");
  await expect(ui(main, "payouts.readdress")).toHaveCount(1);
  const frozen = main.locator("tr, li, section, article").filter({ hasText: "120.00" }).filter({ has: ui(page, "payouts.readdress") }).first();
  // 这一行里先是新收款地址的输入框，再是动态码（名称表没有给新地址单列名称）。
  await frozen.getByRole("textbox").first().fill("0x00000000000000000000000000000000000000c9");
  await fillSecret(ui(frozen, "payouts.code"), code());
  await ui(frozen, "payouts.readdress").click();
  await expect(ui(main, "sell.submitted").first()).toBeVisible();
  await run.scenario("console-payouts", { attempt: 2 });
  expect((await run.rows("commands")).find((c) => c.kind === "payout-readdress")).toMatchObject({ verify_status: "verified" });
});

test("console:mobile 手机宽度下完成一次卖出确认，没有横向滚动，没有严重的无障碍问题", async ({ page, run, pageErrors }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await run.scenario("console-sell", { step: "verify" });
  await run.login("owner");
  const id = await openProposal(page, run, "@proposal-1");
  await fillSecret(ui(page, "sell.code"), code());
  await ui(page, "sell.approve").click();
  await expect(ui(page.locator("main"), "sell.submitted")).toBeVisible();
  await expectHealthyPage(page, info, pageErrors);
  expect(await commandsFor(run, id)).toHaveLength(1);
  expect(nameOf("sell.approve")).toBe("同意卖出");
});
