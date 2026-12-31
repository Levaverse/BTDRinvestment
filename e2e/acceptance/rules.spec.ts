import { skipUnlessDelivered } from "../support/delivered";
import { expect, test } from "../support/fixtures";
import type { Run } from "../support/run";
import { onceADayAgainProblems } from "../support/rules-once";

skipUnlessDelivered("rules");

// rules 的锁定验收（docs/plan.md 4.4、2.2 到 2.5）。决策写进 decisions（逐条结果在 results：{tier, key, state, basis}），由任务 rules.decide 写入。
// 条件键与它读的事实键在 src/lib/policy/rules.v1.json 的 conditions；红线写进 red_flags（basis 是依据的披露编号），停买经 transition 记进 state_events。
// 只输出"哪一档该买、比例多少"，不输出金额（CR-002）。
type Row = Record<string, unknown>;
type Result = { tier: string; key: string; state: string; basis: string };
const day = (v: unknown) => String(v ?? "").slice(0, 10);
async function decisionOn(r: Run, date: string): Promise<Row & { results: Result[] }> {
  const rows = (await r.rows("decisions")).filter((d) => day(d.decision_date) === date);
  expect(rows, `${date} 的决策`).toHaveLength(1);
  const d = rows[0] as Row & { results: Result[] };
  expect(d.produced_by).toBe("rules.decide");
  expect(d.rule_version).toBe("rules.v1");
  return d;
}
const result = (d: { results: Result[] }, tier: string, key: string) => d.results.find((x) => x.tier === tier && x.key === key);
/**
 * E1b 第二轮返修（l2，G2-g4-08，RK-030，发起人照推荐批准追加）：Run.scenario 只核对 HTTP 200，某一步的任务抛错也照样 200。
 * 这一步里这个任务的记录由 runner 写（produced_by 为 foundation.run-cycle）、成功跑完（status ok、有结束时刻）；
 * 重复运行的第二轮、只看"没有建议""没有红线"的反例都先核对这一条，任务失败时空结果不能算通过。
 */
async function ranOk(r: Run, step: string, job = "rules.decide"): Promise<void> {
  const j = await r.jobIn(step, job);
  expect(j.status, `${step} ${job}`).toBe("ok");
  expect(j.produced_by, `${step} ${job}`).toBe("foundation.run-cycle");
  expect(j.finished_at, `${step} ${job}`).toBeTruthy();
}

test("rules:scout-buy 场景先锋仓齐备：结论为买先锋仓第一笔，比例 10%，逐条列出依据；去掉 V-13 记录则不买，依据写 V-13 未完成", async ({ run }) => {
  const withV13 = await run.child("v13");
  await withV13.scenario("rules-scout", { variant: "with-v13" });
  const d = await decisionOn(withV13, "2027-01-05");
  expect(d).toMatchObject({ conclusion: "buy", tier: "scout-1", tranche: 1 });
  expect(Number(d.ratio)).toBeCloseTo(0.1, 6);
  expect(day(d.valid_until)).toBe("2027-01-19");
  // 防追高上限 = 事件前收盘价 × 1.30：最后一个条件 2027-01-04 公布，前一个交易日 2026-12-31 收盘 2.90 → 3.77。
  expect(Number(d.chase_cap)).toBeCloseTo(3.77, 2);
  for (const key of ["phase1-delivered", "financing-rate", "no-large-low-offering"]) {
    expect(result(d, "scout-1", key), key).toMatchObject({ state: "met" });
    expect(result(d, "scout-1", key)?.basis, key).toBeTruthy();
  }
  await run.scenario("rules-scout");
  const without = await decisionOn(run, "2027-01-05");
  expect(without.conclusion).toBe("no-buy");
  expect(result(without, "scout-1", "financing-rate")?.state).toBe("unmet");
  expect(result(without, "scout-1", "financing-rate")?.basis).toContain("V-13 未完成");
});

test("rules:confirm-buy 场景确认仓齐备：结论为买确认仓，比例 40%", async ({ run }) => {
  await run.scenario("rules-confirm");
  const d = await decisionOn(run, "2027-01-05");
  expect(d).toMatchObject({ conclusion: "buy", tier: "confirm" });
  expect(Number(d.ratio)).toBeCloseTo(0.4, 6);
  expect(Number(d.chase_cap)).toBeCloseTo(3.45, 2);
});

test("rules:upgrade-buy 场景升级仓齐备：结论为买升级仓，比例 40%", async ({ run }) => {
  await run.scenario("rules-upgrade");
  const d = await decisionOn(run, "2027-01-05");
  expect(d).toMatchObject({ conclusion: "buy", tier: "upgrade" });
  expect(Number(d.ratio)).toBeCloseTo(0.4, 6);
});

async function eachMissing(run: Run, scenario: string, tier: string, keys: string[]): Promise<number> {
  let checked = 0;
  for (const key of keys) {
    for (const variant of key === "trend-confirmed" ? [key] : [key, `${key}-pending`]) {
      const r = await run.child(variant);
      await r.scenario(scenario, { variant });
      const d = await decisionOn(r, "2027-01-05");
      expect(d.conclusion, variant).toBe("no-buy");
      const res = result(d, tier, key);
      expect(res?.state, variant).toBe(variant.endsWith("-pending") ? "pending" : res?.state === "unknown" ? "unknown" : "unmet");
      expect(res?.basis, variant).toBeTruthy();
      checked += 1;
    }
  }
  return checked;
}

test("rules:scout-each-missing 先锋仓条件逐条缺一项，或状态为待核实，都不买，并指出缺哪条", async ({ run }) => {
  expect(await eachMissing(run, "rules-scout-missing", "scout-1", ["phase1-delivered", "financing-rate", "no-large-low-offering"])).toBe(6);
});

test("rules:confirm-each-missing 确认仓条件逐条缺一项，或状态为待核实，都不买，并指出缺哪条", async ({ run }) => {
  expect(await eachMissing(run, "rules-confirm-missing", "confirm", ["rent-collected", "ai-cloud-margin-2q", "operating-cash-improved", "trend-confirmed"])).toBe(7);
});

test("rules:upgrade-each-missing 升级仓条件逐条缺一项，或状态为待核实，都不买，并指出缺哪条", async ({ run }) => {
  expect(await eachMissing(run, "rules-upgrade-missing", "upgrade", ["current-ratio", "share-growth", "cash-runway", "revenue-or-margin", "trend-confirmed"])).toBe(9);
});

test("rules:red-flags R1 到 R4 各一个场景，都停买，不会自动恢复；2026-08 已有的 10 亿美元计划不触发", async ({ run }) => {
  for (const code of ["R1", "R2", "R3", "R4"]) {
    const r = await run.child(code.toLowerCase());
    await r.scenario("rules-red-flags", { variant: code, step: "day-1" });
    await r.scenario("rules-red-flags", { variant: code, step: "day-2" });
    expect((await r.rows("red_flags")).filter((f) => f.code === code && f.produced_by === "rules.decide"), code).toHaveLength(1);
    expect((await r.rows("system_state"))[0], code).toMatchObject({ pause_level: "buy" });
    expect((await r.rows("state_events")).filter((e) => e.kind === "resume"), code).toEqual([]);
  }
  // E1b 返修（l2，G-g4-10，RK-030）：原 R3 变体的随市增发净筹 1.5 亿美元同时触发 R4，第二天更正现金流后 R4 仍在，证明不了"R3 消失也不自动恢复"。
  // 追加只触发 R3 的变体：随市增发净筹 0.4 亿美元（不到 R4 的 1 亿）、没有新申报或扩大额度，"其他增发"满足 R3；第二天的更正披露让 R3 的现金流条件不再成立。
  const r3 = await run.child("r3-only");
  await r3.scenario("rules-red-flags", { variant: "R3-only", step: "day-1" });
  const r3Flags = (await r3.rows("red_flags")).filter((f) => f.produced_by === "rules.decide");
  expect(r3Flags.map((f) => f.code)).toEqual(["R3"]);
  expect((await r3.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  await r3.scenario("rules-red-flags", { variant: "R3-only", step: "day-2" });
  // E1b 第二轮返修（l2，G2-g4-03，RK-030，发起人照推荐批准追加）：第二天真的重算过——rules.decide 成功跑完，
  // 当天决策的红线里已经没有 R3（更正后的现金流让 R3 不再成立）；第一天的决策里有 R3。跳过第二天、或沿用更正前现金流的实现在这里失败。
  await ranOk(r3, "day-1");
  await ranOk(r3, "day-2");
  expect(((await decisionOn(r3, "2027-01-05")).red_flags as string[]).filter((f) => /R3/.test(String(f)))).not.toEqual([]);
  expect(((await decisionOn(r3, "2027-01-06")).red_flags as string[]).filter((f) => /R3/.test(String(f)))).toEqual([]);
  expect((await r3.rows("red_flags")).filter((f) => f.produced_by === "rules.decide").map((f) => f.code)).toEqual(["R3"]);
  expect((await r3.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  expect((await r3.rows("state_events")).filter((e) => e.kind === "resume")).toEqual([]);
  const exempt = await run.child("exempt");
  await exempt.scenario("rules-red-flags", { variant: "exempt" });
  // E1b 第二轮返修（l2，G2-g4-08 举一反三）："没有红线"的反例先核对两天的 rules.decide 都成功跑完。
  for (const step of ["day-1", "day-2"]) await ranOk(exempt, step);
  expect(await exempt.rows("red_flags")).toEqual([]);
  expect((await exempt.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
});

test("rules:red-flag-ack 恢复后，同一依据第二天不再触发；出现新依据再次停买", async ({ run }) => {
  await run.scenario("rules-red-flag-ack");
  // E1b 第二轮返修（l2，G2-g4-08 举一反三）："同一依据不再触发"是空结果，先核对 rules.decide 成功跑完。
  await ranOk(run, "main");
  expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
  expect((await run.rows("red_flags")).filter((f) => f.produced_by === "rules.decide")).toEqual([]);
  const fresh = await run.child("new-basis");
  await fresh.scenario("rules-red-flag-ack", { variant: "new-basis" });
  expect((await fresh.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  expect((await fresh.rows("red_flags")).filter((f) => f.produced_by === "rules.decide" && f.basis === "0001899123-27-000031")).toHaveLength(1);

  // E1b 返修（l2，G-g4-09）：同一场景链从停买开始证明一遍（plan 2.4"恢复时记下已知晓的红线"，W-10 → W-03）：
  // 场景只预置停买状态和一条已核验、未执行的恢复指令（W-10 无上游时"场景预置已核验指令"），由 rules.decide 读到它、经 transition 执行；
  // 执行后原依据进入已知晓，重遇原依据不再写停买事件；另一个运行出现新依据，由 rules.decide 写停买事件。
  const resumed = await run.child("resume");
  await resumed.scenario("rules-red-flag-ack-resume");
  const commandId = (await resumed.read()).refs["@resume-verified"];
  expect((await resumed.rows("commands")).find((c) => c.id === commandId)).toMatchObject({ kind: "resume", verify_status: "verified", exec_status: "done" });
  const [state] = await resumed.rows("system_state");
  expect(state).toMatchObject({ pause_level: "none" });
  expect(state?.acknowledged_flags).toEqual(expect.arrayContaining([expect.objectContaining({ flag: "R4", basis: "0001899123-27-000022" })]));
  const events = (await resumed.rows("state_events")).filter((e) => e.produced_by !== "fixture");
  expect(events.filter((e) => e.kind === "resume" && e.command_id === commandId && e.to_value === "none")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "pause")).toEqual([]);
  expect((await resumed.rows("red_flags")).filter((f) => f.produced_by === "rules.decide")).toEqual([]);
  const resumedFresh = await run.child("resume-new-basis");
  await resumedFresh.scenario("rules-red-flag-ack-resume", { variant: "new-basis" });
  expect((await resumedFresh.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  const freshEvents = (await resumedFresh.rows("state_events")).filter((e) => e.produced_by !== "fixture");
  expect(freshEvents.filter((e) => e.kind === "resume" && e.to_value === "none")).toHaveLength(1);
  expect(freshEvents.filter((e) => e.kind === "pause" && e.to_value === "buy" && e.produced_by === "rules.decide")).toHaveLength(1);
  expect((await resumedFresh.rows("red_flags")).filter((f) => f.produced_by === "rules.decide" && f.basis === "0001899123-27-000031")).toHaveLength(1);

  // E1b 第二轮返修（l2，G2-g4-04，发起人照推荐批准追加）：上面的 new-basis 把新披露预置在恢复之前，恢复和再停买在同一步。
  // 追加两步证明（plan 2.4"恢复时记下已知晓的红线……有新依据才重新触发"）：第一步只有原依据和已核验的恢复指令，恢复后正常；
  // 第二步才灌入发布时刻晚于恢复的新披露和事实（0001899123-27-000032），由 rules.decide 以新依据写停买事件。
  const later = await run.child("resume-then-new");
  await later.scenario("rules-red-flag-ack-resume", { variant: "resume-then-new-basis", step: "resume" });
  await ranOk(later, "resume");
  const laterCommand = (await later.read()).refs["@resume-verified"];
  expect((await later.rows("commands")).find((c) => c.id === laterCommand)).toMatchObject({ kind: "resume", verify_status: "verified", exec_status: "done" });
  const [resumedState] = await later.rows("system_state");
  expect(resumedState).toMatchObject({ pause_level: "none" });
  expect(resumedState?.acknowledged_flags).toEqual(expect.arrayContaining([expect.objectContaining({ flag: "R4", basis: "0001899123-27-000022" })]));
  expect((await later.rows("state_events")).filter((e) => e.produced_by !== "fixture" && e.kind === "pause")).toEqual([]);
  expect((await later.rows("red_flags")).filter((f) => f.produced_by === "rules.decide")).toEqual([]);
  await later.scenario("rules-red-flag-ack-resume", { variant: "resume-then-new-basis", step: "new-disclosure" });
  await ranOk(later, "new-disclosure");
  expect((await later.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  const laterEvents = (await later.rows("state_events")).filter((e) => e.produced_by !== "fixture");
  const laterResume = laterEvents.filter((e) => e.kind === "resume" && e.command_id === laterCommand && e.to_value === "none");
  const laterPause = laterEvents.filter((e) => e.kind === "pause" && e.to_value === "buy" && e.produced_by === "rules.decide");
  expect(laterResume).toHaveLength(1);
  expect(laterPause).toHaveLength(1);
  expect(new Date(String(laterPause[0]?.at)).getTime()).toBeGreaterThan(new Date(String(laterResume[0]?.at)).getTime());
  expect((await later.rows("red_flags")).filter((f) => f.produced_by === "rules.decide").map((f) => f.basis)).toEqual(["0001899123-27-000032"]);
});

test("rules:once-a-day 同一天重复运行只有一条结论", async ({ run }) => {
  await run.scenario("rules-once-a-day");
  // E1b 第二轮返修（l2，G2-g4-08）：两轮都真的跑过且成功；第二轮失败时第一轮的决策照样满足唯一性，不能算通过。
  // E1b 第三轮返修（G3-b-02，发起人照推荐答复，推翻已有答案：否；改正卡得过死的一处，不是放松）：第一轮照旧要 ok；第二轮查到当天已有
  // 决策后以 skipped 结束也对（runner 的"查过、这一轮没有要做的事"，src/lib/runner/job-runs.ts），但 reason 要写出已有决策的那一天。
  // 来源（foundation.run-cycle）、结束时刻、当天唯一的一条结论都照旧核对；第二轮失败、中断、推迟都不算通过。
  await ranOk(run, "first");
  const again = await run.jobIn("again", "rules.decide");
  expect(["ok", "skipped"], "again rules.decide").toContain(again.status);
  // E1b 收尾补修（chk3 G3-b-02）：只看 reason 含当天日期挡不住别的跳过原因。skipped 要确因当天已有决策：reason 恰好是
  // decision-exists:2027-01-05、details.decisionId 指向当天那一条决策、那条决策写在第一轮登记之后第二轮登记之前（e2e/support/rules-once.ts）。
  const first = await run.jobIn("first", "rules.decide");
  expect(onceADayAgainProblems({ date: "2027-01-05", first, again, decisions: await run.rows("decisions") }), "again rules.decide").toEqual([]);
  expect(again.produced_by, "again rules.decide").toBe("foundation.run-cycle");
  expect(again.finished_at, "again rules.decide").toBeTruthy();
  expect((await run.rows("decisions")).filter((d) => day(d.decision_date) === "2027-01-05")).toHaveLength(1);
  // 地基返修 a5 F30：这唯一的一条结论由 rules.decide 写入（decisionOn 同时核对 produced_by 和规则版本）。
  await decisionOn(run, "2027-01-05");
});

test("rules:current-no-buy 场景 2026-12 真实读数：结论不买，逐条列出原因", async ({ run }) => {
  await run.scenario("rules-current");
  const d = await decisionOn(run, "2026-12-22");
  expect(d.conclusion).toBe("no-buy");
  for (const tier of ["scout-1", "confirm", "upgrade"]) {
    const unmet = d.results.filter((x) => x.tier === tier && x.state !== "met");
    expect(unmet.length, tier).toBeGreaterThan(0);
    expect(unmet.every((x) => x.basis !== ""), tier).toBe(true);
  }
  // E1b 返修（l2，G-g4-08）：场景读数按 CR-007 登记的 V-6 实测值（docs/changes.md CR-007 第 5 条：流动比率 0.8165、总股本同比 +24.56%、
  // 剔除预付款后的经营现金流约 −2.58 亿美元）；三档各按自己的原因不满足，旧读数 0.85、21.00% 不再能代替。
  const facts = await run.rows("facts");
  const fact = (key: string) => facts.filter((f) => f.fact_key === key && f.status === "confirmed").map((f) => String(f.value));
  expect(fact("current_ratio")).toEqual(["0.8165"]);
  expect(fact("share_growth_yoy_pct")).toEqual(["24.56"]);
  expect(fact("operating_cash_ex_prepayments_usd")).toEqual(["-257887000"]);
  for (const [tier, key] of [["scout-1", "phase1-delivered"], ["confirm", "operating-cash-improved"], ["upgrade", "current-ratio"], ["upgrade", "share-growth"]] as const) {
    expect(result(d, tier, key), `${tier} ${key}`).toMatchObject({ state: "unmet" });
    expect(result(d, tier, key)?.basis, `${tier} ${key}`).toBeTruthy();
  }
  // E1b 第二轮返修（l2，G2-g4-06，发起人照推荐：保留 CR-007 数值，追加期间与来源）：三项读数出自同一份 V-6 记录——
  // 2026 年第三季度（CR-007 第 3 条"2026 年第三季度经营现金流"），数据截止 2026-09-30，同一个披露编号；
  // 升级仓的流动比率、股本同比两条依据指向这份披露。
  const V6 = "0001899123-26-000090";
  for (const key of ["current_ratio", "share_growth_yoy_pct", "operating_cash_ex_prepayments_usd"]) {
    const rows = facts.filter((f) => f.fact_key === key && f.status === "confirmed");
    expect(rows.map((f) => [f.period, day(f.as_of), f.accession]), key).toEqual([["2026-Q3", "2026-09-30", V6]]);
  }
  for (const key of ["current-ratio", "share-growth"]) expect(String(result(d, "upgrade", key)?.basis), key).toContain(V6);
  await ranOk(run, "main");
});

test("rules:scout-second 第一笔成交满 28 天前不买，之后 10 个交易日内买，再之后不买；期间有红线、低价增发、价格超过上限或条款撤回都不买", async ({ run }) => {
  const normal = await run.child("normal");
  await normal.scenario("rules-scout-second", { variant: "normal" });
  expect((await decisionOn(normal, "2027-02-01")).conclusion).toBe("no-buy");
  expect(await decisionOn(normal, "2027-02-02")).toMatchObject({ conclusion: "buy", tier: "scout-2" });
  expect(await decisionOn(normal, "2027-02-16")).toMatchObject({ conclusion: "buy", tier: "scout-2" });
  expect((await decisionOn(normal, "2027-02-17")).conclusion).toBe("no-buy");
  for (const variant of ["red-flag", "offering", "terms-withdrawn"]) {
    const r = await run.child(variant);
    await r.scenario("rules-scout-second", { variant });
    expect((await decisionOn(r, "2027-02-02")).conclusion, variant).toBe("no-buy");
  }
  // E1b 第二轮返修（l2，G2-g4-07，发起人照推荐批准追加）：上面两个否决变体引用的是第一笔成交（2027-01-05）之前就公布的披露。
  // 追加成交之后、第二笔判断之前才公布的低价增发和条款撤回（plan 2.2"期间有……低价增发……或条款撤回都不买"），各自只引入对应的否决事实。
  for (const [variant, key, accession] of [["offering-after-fill", "no-large-low-offering", "0001899123-27-000035"], ["terms-withdrawn-after-fill", "terms-unchanged", "0001899123-27-000036"]] as const) {
    const r = await run.child(variant);
    await r.scenario("rules-scout-second", { variant });
    const d = await decisionOn(r, "2027-02-02");
    expect(d.conclusion, variant).toBe("no-buy");
    expect(result(d, "scout-2", key), variant).toMatchObject({ state: "unmet" });
    expect(String(result(d, "scout-2", key)?.basis), variant).toContain(accession);
  }
  const cap = await run.child("cap");
  await cap.scenario("rules-scout-second-cap");
  expect((await decisionOn(cap, "2027-02-02")).conclusion).toBe("no-buy");
});

test("rules:window 齐备后第 10 个交易日仍可买，第 11 个不买；条件中断后重新满足才开新一轮", async ({ run }) => {
  await run.scenario("rules-window");
  expect(await decisionOn(run, "2027-01-05")).toMatchObject({ conclusion: "buy", tier: "confirm" });
  expect(await decisionOn(run, "2027-01-19")).toMatchObject({ conclusion: "buy", tier: "confirm" });
  expect((await decisionOn(run, "2027-01-20")).conclusion).toBe("no-buy");
  expect((await decisionOn(run, "2027-01-21")).conclusion).toBe("no-buy");
  expect(await decisionOn(run, "2027-01-22")).toMatchObject({ conclusion: "buy", tier: "confirm" });
  const rounds = (await run.rows("buy_rounds")).filter((b) => b.tier === "confirm" && b.produced_by === "rules.decide");
  expect(rounds.map((b) => day(b.opened_on)).sort()).toEqual(["2027-01-05", "2027-01-22"]);
});

test("rules:tier-gap 上一档成交后不满 28 天，下一档不买", async ({ run }) => {
  await run.scenario("rules-tier-gap");
  expect((await decisionOn(run, "2027-01-25")).conclusion).toBe("no-buy");
  expect(await decisionOn(run, "2027-02-02")).toMatchObject({ conclusion: "buy", tier: "confirm" });
});

test("rules:chase-cap 收盘价恰好等于上限可以买，高出 0.01 不买", async ({ run }) => {
  // 确认仓上限 = 突破点 3.00 × 1.15 = 3.45。
  await run.scenario("rules-chase-cap");
  expect(await decisionOn(run, "2027-01-05")).toMatchObject({ conclusion: "buy", tier: "confirm" });
  const over = await run.child("over");
  await over.scenario("rules-chase-cap-over");
  expect((await decisionOn(over, "2027-01-05")).conclusion).toBe("no-buy");
});

test("rules:sell-scout 浮亏 49.9% 不建议，50% 建议；红线出现建议；跌破均线不建议", async ({ run }) => {
  // 先锋仓 32 股、每股成本 3.05：收 1.528 浮亏 49.90%，收 1.525 恰好 50.00%（收尾返修 a7 F16：场景改成边界值，原注释的 1.53 / 1.52 已过时）。
  const proposals = async (variant: string) => {
    const r = await run.child(variant);
    await r.scenario("rules-sell-scout", { variant });
    // E1b 第二轮返修（l2，G2-g4-08）：先核对这一轮 rules.decide 成功跑完，任务失败时"没有建议"不算通过。
    await ranOk(r, "main");
    return (await r.rows("sell_proposals")).filter((p) => p.produced_by === "rules.decide");
  };
  expect(await proposals("loss-49-9")).toEqual([]);
  const at50 = await proposals("loss-50");
  expect(at50).toHaveLength(1);
  expect(at50[0]).toMatchObject({ source: "rules", tier: "scout-1", status: "open" });
  expect(Number(at50[0]?.shares)).toBe(32);
  expect(await proposals("red-flag")).toHaveLength(1);
  expect(await proposals("below-ma")).toEqual([]);
});

test("rules:sell-others 从未站上 10 周均线的不因均线建议卖；站上后连续两周跌破才建议；买入时满足的条件被破坏则建议", async ({ run }) => {
  const proposals = async (variant: string) => {
    const r = await run.child(variant);
    await r.scenario("rules-sell-others", { variant });
    // E1b 第二轮返修（l2，G2-g4-08）：同上。
    await ranOk(r, "main");
    return (await r.rows("sell_proposals")).filter((p) => p.produced_by === "rules.decide" && p.tier === "confirm");
  };
  expect(await proposals("never-above")).toEqual([]);
  expect(await proposals("above-then-one-below")).toEqual([]);
  expect(await proposals("above-then-two-below")).toHaveLength(1);
  expect(await proposals("condition-broken")).toHaveLength(1);
});

test("rules:expiry 2030-01-01 之后条件齐备也不买，卖出建议照常", async ({ run }) => {
  await run.scenario("rules-expiry");
  const d = await decisionOn(run, "2030-01-02");
  expect(d.conclusion).not.toBe("buy");
  expect((await run.rows("sell_proposals")).filter((p) => p.produced_by === "rules.decide" && p.tier === "scout-1")).toHaveLength(1);
  // 收尾返修（a7 F15）：上面这个场景同时有 R4 增发这条独立的禁买理由，证明不了"只因到期而不买"。
  // rules-expiry-ready 没有持仓、没有增发，先锋仓第一笔三条齐备：2030-01-02 不买；同样的输入在 2029-12-28（最后一个可买日之前）就买（plan 2.2、4.4）。
  const ready = await run.child("ready");
  await ready.scenario("rules-expiry-ready");
  expect((await decisionOn(ready, "2030-01-02")).conclusion).not.toBe("buy");
  const before = await run.child("before-expiry");
  await before.scenario("rules-expiry-ready", { variant: "before-expiry" });
  expect(await decisionOn(before, "2029-12-28")).toMatchObject({ conclusion: "buy", tier: "scout-1" });
  // E1b 第二轮收尾（E1c rules spec-suspect 第 1 条）：场景补了二期、信用证两项事实；两天都没有红线，2030-01-02 的不买只因授权到期。
  for (const [r, day] of [[ready, "2030-01-02"], [before, "2029-12-28"]] as const) {
    expect(((await decisionOn(r, day)).red_flags as string[] | null) ?? [], day).toEqual([]);
  }
});

test("rules:replay 历史回放输出每个触发日；同样输入两次结果完全一致", async ({ run }) => {
  await run.scenario("rules-replay");
  const first = await run.jobIn("first", "rules.replay");
  const second = await run.jobIn("second", "rules.replay");
  expect(first.status).toBe("ok");
  const triggers = first.details.triggers as Array<{ date: string; tier: string }>;
  expect(triggers.length).toBeGreaterThan(0);
  expect(triggers.map((t) => t.date)).toContain("2027-01-11");
  expect(second.details.triggers).toEqual(first.details.triggers);
  // E1b 返修（l2，G-g4-11，发起人批准的追加，RK-030）：第二轮也要成功；两轮的任务记录都由 runner 写（不是场景预置的任务结果）；
  // 只把趋势确认延后到 2027-01-19 的对照场景里，触发日随之移动——固定返回原日期、第二轮失败、只预置任务结果的实现都过不了。
  expect(second.status).toBe("ok");
  for (const job of [first, second]) {
    expect(job.produced_by).toBe("foundation.run-cycle");
    expect(job.finished_at).toBeTruthy();
  }
  expect((await run.rows("job_runs")).filter((j) => j.produced_by === "fixture")).toEqual([]);
  const late = await run.child("late-trend");
  await late.scenario("rules-replay-late-trend");
  const lateFirst = await late.jobIn("first", "rules.replay");
  const lateSecond = await late.jobIn("second", "rules.replay");
  expect([lateFirst.status, lateSecond.status]).toEqual(["ok", "ok"]);
  const lateDates = (lateFirst.details.triggers as Array<{ date: string; tier: string }>).map((t) => t.date);
  expect(lateDates).toContain("2027-01-19");
  for (const early of ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15"]) expect(lateDates, early).not.toContain(early);
  expect(lateSecond.details.triggers).toEqual(lateFirst.details.triggers);
  expect(lateFirst.details.triggers).not.toEqual(first.details.triggers);
  // E1b 第二轮返修（l2，G2-g4-05，RK-030，发起人照推荐批准追加）：上面两个场景的必需事实都早于第一个趋势确认日，
  // 按整段结束时刻读事实的回放照样能过。追加只把一项必需事实（经营现金流实质改善）的发布时间延后到 2027-01-23（周六）的对照，
  // 行情沿用 rules-replay：发布之前（2027-01-11 到 01-22）没有触发，发布后的第一个交易日 2027-01-25 才有；两轮一致（W-07 factsForRules 按 cutoff 截止）。
  const lateFact = await run.child("late-fact");
  await lateFact.scenario("rules-replay-late-fact");
  const factFirst = await lateFact.jobIn("first", "rules.replay");
  const factSecond = await lateFact.jobIn("second", "rules.replay");
  expect([factFirst.status, factSecond.status]).toEqual(["ok", "ok"]);
  for (const job of [factFirst, factSecond]) expect(job.produced_by).toBe("foundation.run-cycle");
  const factDates = (factFirst.details.triggers as Array<{ date: string; tier: string }>).map((t) => t.date);
  expect(factDates).toContain("2027-01-25");
  for (const early of ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15", "2027-01-19", "2027-01-20", "2027-01-21", "2027-01-22"]) expect(factDates, early).not.toContain(early);
  expect(factSecond.details.triggers).toEqual(factFirst.details.triggers);
});
