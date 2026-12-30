import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadScenario } from "@/lib/debug/scenario";

// E1b 第三轮返修（docs/contract-gaps.md"第三轮（被审 09ba67e，只复核第二轮改动）"）：登记、场景、锁定用例文本与交付门禁这几类条目，
// 每条一组检查，补之前都会失败。代码出口的条目在 src/lib/contracts/e1b3.test.ts、src/lib/debug/e1b3-readback.test.ts、
// src/lib/db/rls.test.ts（G3-c-01）、scripts/w05-compat.test.ts（G3-c-03）。
type Link = { id: string; provider: string; consumers: string[]; consumerCases: string[]; entry: string };
type Lib = { parseWiring(text: string): { links: Link[] } };
type Route = { extra?: string; kind?: string; method?: string; call?: number; url?: string };
type Case = { id: string; module: string; contracts: string[]; routes: Route[] };

const LIB = "../../.ai/bin/acceptance-lib.mjs";
let lib: Lib;
beforeAll(async () => {
  lib = (await import(/* @vite-ignore */ LIB)) as Lib;
});
const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const registry = () => JSON.parse(read("e2e/support/required-tests.json")) as { cases: Case[] };
const links = () => lib.parseWiring(read("docs/wiring.md")).links;
const caseOf = (id: string) => registry().cases.find((c) => c.id === id);
/** 两边互指：W 行的消费者有这条用例的板块、消费者用例列出它，登记的 contracts 引用这一行。 */
const both = (w: string, id: string) => {
  const l = links().find((x) => x.id === w);
  const c = caseOf(id);
  return { consumer: l?.consumers.includes(c?.module ?? "") === true, listed: l?.consumerCases.includes(id) === true, cited: c?.contracts.includes(w) === true };
};
const BOTH = { consumer: true, listed: true, cited: true };
/** 锁定用例里一条 test(...) 的正文（到下一条 test( 为止）。 */
function testBody(file: string, id: string): string {
  const src = read(`e2e/acceptance/${file}.spec.ts`);
  const start = src.indexOf(`test("${id} `);
  expect(start, `${file}.spec.ts 里没有 ${id}`).toBeGreaterThanOrEqual(0);
  const next = src.indexOf("\ntest(", start + 1);
  return src.slice(start, next < 0 ? undefined : next);
}
/** 第三轮新开的契约补充一段（到文件末尾）。 */
const supplement = () => {
  const text = read("docs/wiring.md");
  const at = text.indexOf("- **E1b 第三轮返修（2026-12-30）**");
  expect(at).toBeGreaterThan(0);
  return text.slice(at);
};

describe("G3-a-01 trading:follow-chain 的 settle 步先交割入账，再结算、出付款单", () => {
  it("settle 步依次跑 trading.reconcile、follow.redemptions、follow.payouts；rerun 在 follow.redemptions 之前也跑 trading.reconcile；W-33 写明这一步的交接", () => {
    const s = loadScenario("trading-follow-chain");
    const settle = s.steps.find((x) => x.name === "settle");
    expect(settle?.jobs).toEqual(["trading.reconcile", "follow.redemptions", "follow.payouts"]);
    const rerun = s.steps.find((x) => x.name === "rerun")?.jobs ?? [];
    expect(rerun).toContain("trading.reconcile");
    expect(rerun.indexOf("trading.reconcile")).toBeLessThan(rerun.indexOf("follow.redemptions"));
    // 原有的任务一个没少、次序不变（只插入了 trading.reconcile）。
    expect(rerun.filter((j) => j !== "trading.reconcile")).toEqual(["follow.claims", "follow.commands", "rules.decide", "follow.lock", "trading.recover", "trading.buy", "follow.redemptions", "trading.redeem-sell", "follow.payouts"]);
    // trading.reconcile 是任务名表里登记过的名字；settle 步的 Mock 给的是交割后的资金余额。
    expect(read("docs/wiring.md")).toContain("| `trading` | `trading.reconcile` |");
    expect(JSON.stringify(settle?.mocks ?? {})).toContain("1448.18");
    const note = supplement();
    for (const needle of ["W-33 赎回卖出的交割交接", "creditSaleProceeds", "redemptionId", "settleRedemptionLedger", "redemptionSettlement", "只生成一张付款单"]) expect(note, needle).toContain(needle);
    expect(both("W-33", "trading:follow-chain")).toEqual(BOTH);
  });
});

describe("登记两边互指（G3-a-02、G3-a-03、G3-b-01、G3-a-06、G3-a-07）", () => {
  it("G3-a-02 follow:claim ↔ W-31、W-25", () => {
    expect(both("W-31", "follow:claim")).toEqual(BOTH);
    expect(both("W-25", "follow:claim")).toEqual(BOTH);
  });
  it("G3-a-03、G3-b-01 follow:payout-verify ↔ W-29（W-33 原来就有）", () => {
    expect(both("W-29", "follow:payout-verify")).toEqual(BOTH);
    expect(both("W-33", "follow:payout-verify")).toEqual(BOTH);
  });
  it("G3-a-06 trading:follow-chain：三个 POST 是字面地址（契约矩阵直接识别，routes 不重复补录）；W-13、W-23（以及 W-35 到 W-37）两边互指", () => {
    const body = testBody("trading", "trading:follow-chain");
    const posted = [...body.matchAll(/page\.request\.post\("([^"]+)"/g)].map((m) => m[1]);
    expect(posted.sort()).toEqual(["/api/commands", "/api/follow/claims", "/api/follow/redemptions"]);
    // routes 的 extra 只给经辅助函数发的请求（contract-matrix.mjs 的 no-access 提示），字面请求再写一遍会被数成两次访问。
    const extras = (caseOf("trading:follow-chain")?.routes ?? []).map((r) => r.extra);
    for (const p of posted) expect(extras, p).not.toContain(p);
    for (const w of ["W-13", "W-23", "W-35", "W-36", "W-37"]) expect(both(w, "trading:follow-chain"), w).toEqual(BOTH);
  });
  it("G3-a-06 契约矩阵对 trading:follow-chain 的三个 POST 逐条认到 W-35、W-36、W-37，没有缺口", () => {
    const out = spawnSync(process.execPath, [".ai/bin/contract-matrix.mjs", "--all"], { cwd: ROOT, encoding: "utf8" });
    const rows = out.stdout.split("\n").filter((l) => l.startsWith("trading:follow-chain "));
    for (const [url, w] of [["/api/follow/claims", "W-35"], ["/api/commands", "W-36"], ["/api/follow/redemptions", "W-37"]]) {
      expect(rows.some((l) => l.includes(` ${url} `) && l.includes(`via:${w}`)), url).toBe(true);
    }
    expect(out.stdout).toMatch(/CONTRACT-MATRIX cases=\d+ accesses=\d+ gaps=0 todo=0 unresolved=0/);
  });
  it("G3-a-07、G3-b-03 prices:split ↔ W-05；两步场景约定里的\"暂只核对 price_readings\"已注明被 price_bars 契约覆盖；锁定用例两步都读 price_bars", () => {
    expect(both("W-05", "prices:split")).toEqual(BOTH);
    const text = read("docs/wiring.md");
    const conv = text.slice(text.indexOf("- **拆合股的两步**"), text.indexOf("\n", text.indexOf("- **拆合股的两步**")));
    expect(conv).toContain("G3-a-07、G3-b-03 勘误");
    expect(conv).toContain("两步都要读回 `price_readings` 和 `price_bars` 两张表");
    const body = testBody("prices", "prices:split");
    expect(body.split('two.rows("price_bars")').length - 1).toBeGreaterThanOrEqual(2);
  });
});

describe("文档与出口对得上（G3-a-05、G3-a-08、G3-a-09）", () => {
  it("G3-a-05 W-30 的网页签名经 W-37 由 eip712.ts#verifyRedeem 核验；文中不再把 verifyRedeemSignature 当入口", () => {
    const text = read("docs/wiring.md");
    const line = text.slice(text.indexOf("- **W-30 网页正例的签名**"), text.indexOf("\n", text.indexOf("- **W-30 网页正例的签名**")));
    expect(line).toContain("由 `src/lib/follow/eip712.ts#verifyRedeem` 核验");
    expect(line.replace("原写 `verifyRedeemSignature`", "")).not.toContain("verifyRedeemSignature");
    expect(read("src/lib/follow/eip712.ts")).toMatch(/export async function verifyRedeem\(/);
    expect(read("src/lib/follow/eip712.ts")).not.toContain("verifyRedeemSignature");
  });
  it("G3-a-08 W-04 补登 notificationTime；G3-a-09 W-33 写明读回字段 settledAt；G3-a-04 写明按链核销出口", () => {
    const note = supplement();
    expect(note).toContain("W-04 `src/lib/notify/outbox.ts#notificationTime(at)`");
    expect(note).toContain("`settledAt`");
    expect(note).toContain("#payOutForPayoutOnChain(db, { scope, holder, payoutId, chainId, txHash");
    expect(read("src/lib/notify/outbox.ts")).toMatch(/export function notificationTime\(/);
    expect(read("src/lib/ledger/holder-ledger.ts")).toMatch(/export async function payOutForPayoutOnChain\(/);
  });
});

describe("锁定用例的两处改正（G3-b-02、G3-b-04，发起人照推荐答复，推翻已有答案：否）", () => {
  it("G3-b-02 rules:once-a-day：第一轮照旧 ranOk；第二轮允许 ok 或带当天日期原因的 skipped；来源、结束时刻、当天唯一一条结论、写入来源都照旧核对", () => {
    const b = testBody("rules", "rules:once-a-day");
    expect(b).toContain('await ranOk(run, "first");');
    expect(b).toContain('const again = await run.jobIn("again", "rules.decide");');
    expect(b).toContain('expect(["ok", "skipped"], "again rules.decide").toContain(again.status);');
    expect(b).toContain('again.status === "ok" || String(again.reason ?? "").includes("2027-01-05")');
    expect(b).toContain('expect(again.produced_by, "again rules.decide").toBe("foundation.run-cycle");');
    expect(b).toContain('expect(again.finished_at, "again rules.decide").toBeTruthy();');
    expect(b).toContain('expect((await run.rows("decisions")).filter((d) => day(d.decision_date) === "2027-01-05")).toHaveLength(1);');
    expect(b).toContain('await decisionOn(run, "2027-01-05");');
    const steps = loadScenario("rules-once-a-day").steps.map((s) => s.name);
    expect(steps).toEqual(expect.arrayContaining(["first", "again"]));
    expect(supplement()).toContain("`skipped` 时 `reason` 要写出已有决策的那一天");
  });
  it("G3-b-04 console:assign-transfer：选候选前经 fillIfEnabled 填错码（没启用或没出现就不填），两种表单都断言按钮是灰的；之后选候选、填码、提交、核验照旧", () => {
    const spec = read("e2e/acceptance/console.spec.ts");
    const helper = spec.slice(spec.indexOf("async function fillIfEnabled("), spec.indexOf("\n}\n", spec.indexOf("async function fillIfEnabled(")));
    expect(helper).toContain("(await box.count()) === 0 || !(await box.isEnabled())");
    expect(helper).toContain("await fillSecret(box, value);");
    const b = testBody("console", "console:assign-transfer");
    const order = ['await expect(ui(row, "followers.assign")).toBeDisabled();', 'await fillIfEnabled(ui(row, "followers.code"), wrongCode());', 'await expect(ui(row, "followers.assign")).toBeDisabled();', "await row.getByLabel(tx).check();", 'await fillSecret(ui(row, "followers.code"), code());', 'await ui(row, "followers.assign").click();', 'toMatchObject({ verify_status: "verified" })'];
    let at = -1;
    for (const step of order) {
      const next = b.indexOf(step, at + 1);
      expect(next, step).toBeGreaterThan(at);
      at = next;
    }
    expect(supplement()).toContain("`console:assign-transfer` 的两种表单");
  });
});

// G3-c-02：部署上换不了进程，"重启后计数不丢"由 notify 的单元测试经 runStepsWithRestart 证明。原来只写"notify 交付时补"，这里改成门禁。
/** notify 交付了却没有重启证明时返回问题；files 是 src/features/notify 下单元测试的 [路径, 正文]。 */
export function restartProofProblems(delivered: boolean, files: Array<[string, string]>): string[] {
  if (!delivered) return [];
  const ok = files.some(([, text]) => text.includes("runStepsWithRestart") && text.includes('"notify-fallback"') && text.includes('"restart"'));
  return ok ? [] : ["notify 已交付，但 src/features/notify/ 下没有经 runStepsWithRestart 跑 notify-fallback 的 restart 步的单元测试（plan 4.7：第 3 次失败后重启，计数不丢）"];
}
function testFiles(dir: string): Array<[string, string]> {
  if (!existsSync(join(ROOT, dir))) return [];
  const out: Array<[string, string]> = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const p = `${dir}/${name}`;
    if (statSync(join(ROOT, p)).isDirectory()) out.push(...testFiles(p));
    else if (name.endsWith(".test.ts")) out.push([p, read(p)]);
  }
  return out;
}
describe("G3-c-02 notify:fallback 重启证明的交付门禁", () => {
  it("判定函数：没交付不要求；交付了要有经 runStepsWithRestart 跑 notify-fallback restart 步的测试", () => {
    expect(restartProofProblems(false, [])).toEqual([]);
    expect(restartProofProblems(true, [])).toHaveLength(1);
    expect(restartProofProblems(true, [["src/features/notify/a.test.ts", 'await runScenario({ scenario: "notify-fallback", step: "restart" })']])).toHaveLength(1);
    expect(restartProofProblems(true, [["src/features/notify/a.test.ts", 'await runStepsWithRestart({ scope, scenario: "notify-fallback" }, ["s1", "s2", "restart"])']])).toEqual([]);
  });
  it("按 delivered/notify.json 的实际值核对 src/features/notify/ 下的单元测试", () => {
    const delivered = (JSON.parse(read("e2e/acceptance/delivered/notify.json")) as { delivered?: unknown }).delivered === true;
    expect(restartProofProblems(delivered, testFiles("src/features/notify"))).toEqual([]);
    // 门禁写进了接线说明（任务名一节的 restart 一段与第三轮契约补充）。
    expect(read("docs/wiring.md")).toContain("E1b 第三轮 G3-c-02");
    expect(supplement()).toContain("`notify:fallback` 重启证明的交付门禁");
  });
});
