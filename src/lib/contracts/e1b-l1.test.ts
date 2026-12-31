import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { CommandSubmission, needsCode } from "./command";
import { confirmPriceFloor, latestConfirmQuote } from "./confirm-quote";
import { decisionsInMonth, latestDecision } from "./decision";
import { readComplete, readCompleteWithBodies } from "./disclosure";
import { confirmedFacts, factsForRules } from "./fact";
import { claimCandidates, followerFunding, followerProjectionTx, isCandidate } from "./follow";
import { factsVersion, recordCompletion } from "./completion";
import { latestScan, latestScanCovering } from "./scan-receipt";
import { createProposal, ProposalRejected, reminderCandidates, voidAndReask } from "./sell-proposal";

// E1b 返修（l1）：契约缺口审计 contract-gaps.md 里归 l1 的共享契约读取导出，每条先写出在旧代码上失败的用例（导出不存在或读不到），再补。
// 场景数据照锁定场景的形状写（同样的列、同样的合成值），不依赖场景文件本身。

describe("E1b l1：共享契约追加的读取导出（真实表结构）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);

  // G-g6-01 到 G-g6-09、G-g7-03：facts.extract 要逐字核对引用，W-06 原来只给附件元数据。
  it("G-g6-01/G-g7-03 readCompleteWithBodies：读全的披露连正文原样返回；没读全、缺正文、别的运行范围、别的编号都不返回", async () => {
    await w(async (q) => {
      const s = "e2e-l1-bodies";
      const other = "e2e-l1-bodies-other";
      const body = "As of September 30, 2026, total current assets were US$1,200.0 million\n\n  (unaudited)";
      await q.query(
        `insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values
          ($1, 'disclosures.scan', '0001899123-27-000021', '6-K', '2027-01-05T13:00:00Z', true),
          ($1, 'disclosures.scan', '0001899123-27-000022', '6-K', '2027-01-05T14:00:00Z', false),
          ($1, 'disclosures.scan', '0001899123-27-000023', '424B5', '2027-01-05T15:00:00Z', true),
          ($2, 'disclosures.scan', '0001899123-27-000021', '6-K', '2027-01-05T13:00:00Z', true)`,
        [s, other],
      );
      await q.query(
        `insert into disclosure_documents (scope, produced_by, accession, name, content_type, bytes, sha256, body, complete) values
          ($1, 'disclosures.scan', '0001899123-27-000021', 'ex99-1.htm', 'text/html', 80, 'aa', $3, true),
          ($1, 'disclosures.scan', '0001899123-27-000021', 'main.htm', 'text/html', 10, 'bb', 'cover page', true),
          ($1, 'disclosures.scan', '0001899123-27-000022', 'ex99-1.htm', 'text/html', 10, 'cc', 'partial', false),
          ($1, 'disclosures.scan', '0001899123-27-000023', 'main.htm', 'text/html', 10, 'dd', null, true),
          ($2, 'disclosures.scan', '0001899123-27-000021', 'ex99-1.htm', 'text/html', 10, 'ee', 'other run', true)`,
        [s, other, body],
      );
      const all = await readCompleteWithBodies(q, s);
      expect(all.map((d) => d.accession)).toEqual(["0001899123-27-000021"]);
      expect(all[0]?.documents.map((d) => [d.name, d.body])).toEqual([["ex99-1.htm", body], ["main.htm", "cover page"]]);
      // 缺正文的那份（000023）readComplete 照旧当作读全（只看元数据），新入口不给：核对不了引用。
      expect((await readComplete(q, s)).map((d) => d.accession)).toEqual(["0001899123-27-000021", "0001899123-27-000023"]);
      expect(await readCompleteWithBodies(q, s, "0001899123-27-000023")).toEqual([]);
      expect(await readCompleteWithBodies(q, s, "0001899123-27-000022")).toEqual([]);
      expect((await readCompleteWithBodies(q, other))[0]?.documents.map((d) => d.body)).toEqual(["other run"]);
    });
  });

  // G-g4-03、G-g4-04：rules 要分清"缺项"和"待核实"，还要按披露发布时间截止。
  it("G-g4-03 factsForRules：返回全部状态与依据，待核实能和缺项区分；confirmedFacts 不变", async () => {
    await w(async (q) => {
      const s = "e2e-l1-rule-facts";
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'fixture', 'acc-1', '6-K', '2027-01-04T13:00:00Z', true)", [s]);
      await q.query(
        `insert into facts (scope, produced_by, fact_key, value, unit, period, accession, quote, method, status, reason) values
          ($1, 'fixture', 'phase1_delivered', 'true', 'bool', '2026-Q4', 'acc-1', 'Phase 1 delivered', 'llm', 'confirmed', null),
          ($1, 'fixture', 'large_low_offering', null, 'bool', '2026-Q4', 'acc-1', null, 'llm', 'pending', '两家模型不一致')`,
        [s],
      );
      const facts = await factsForRules(q, s);
      expect(facts.map((f) => [f.key, f.status, f.reason, f.accession, f.filedAt])).toEqual([
        ["large_low_offering", "pending", "两家模型不一致", "acc-1", "2027-01-04T13:00:00.000Z"],
        ["phase1_delivered", "confirmed", null, "acc-1", "2027-01-04T13:00:00.000Z"],
      ]);
      // 缺项：键根本读不到；待核实：读到了、状态 pending。旧入口两者都读不到，分不出来。
      expect(facts.some((f) => f.key === "financing_effective_rate_pct")).toBe(false);
      expect((await confirmedFacts(q, s)).map((f) => f.key)).toEqual(["phase1_delivered"]);
      expect((await factsForRules(q, s, { keys: ["large_low_offering"] })).map((f) => f.status)).toEqual(["pending"]);
    });
  });

  it("G-g4-04 factsForRules 的 cutoff：同一期间两份披露，只读到截止前已公布的；发布时间不明的在截止时不读；cutoff 写法不对抛错", async () => {
    await w(async (q) => {
      const s = "e2e-l1-rule-cutoff";
      await q.query(
        `insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values
          ($1, 'fixture', 'acc-early', '6-K', '2027-01-04T13:00:00Z', true), ($1, 'fixture', 'acc-late', '6-K/A', '2027-01-06T13:00:00Z', true)`,
        [s],
      );
      await q.query(
        `insert into facts (scope, produced_by, fact_key, value, unit, period, accession, method, status) values
          ($1, 'fixture', 'current_ratio', '0.85', 'ratio', '2026-Q3', 'acc-early', 'code', 'confirmed'),
          ($1, 'fixture', 'current_ratio', '0.8165', 'ratio', '2026-Q3', 'acc-late', 'code', 'confirmed'),
          ($1, 'fixture', 'shares_outstanding', '230000000', 'shares', '2026-Q3', 'acc-no-header', 'code', 'confirmed')`,
        [s],
      );
      const before = await factsForRules(q, s, { cutoff: "2027-01-05T21:00:00Z" });
      expect(before.map((f) => [f.key, f.value, f.accession])).toEqual([["current_ratio", "0.85", "acc-early"]]);
      const after = await factsForRules(q, s, { cutoff: "2027-01-06T21:00:00Z", keys: ["current_ratio"] });
      expect(after.map((f) => [f.value, f.filedAt])).toEqual([["0.85", "2027-01-04T13:00:00.000Z"], ["0.8165", "2027-01-06T13:00:00.000Z"]]);
      // 恰好在发布时刻截止：算已公布。
      expect((await factsForRules(q, s, { cutoff: "2027-01-06T13:00:00Z", keys: ["current_ratio"] })).map((f) => f.accession)).toEqual(["acc-early", "acc-late"]);
      // 不传 cutoff：发布时间不明的也返回，filedAt 为 null。
      expect((await factsForRules(q, s, { keys: ["shares_outstanding"] })).map((f) => f.filedAt)).toEqual([null]);
      await expect(factsForRules(q, s, { cutoff: "2027-02-30T00:00:00Z" })).rejects.toThrow("cutoff");
    });
  });

  // G-g1-02：trading:stale-evidence 的 new-disclosure 变体，回执 10 分钟前、标成已判断，之后又来了一份新披露。
  it("G-g1-02 latestScanCovering：回执在有效期内但之后出现新披露（正文没读全也算）时不可用；没有新披露时与 latestScan 相同", async () => {
    await w(async (q) => {
      const now = new Date("2027-01-06T15:00:00Z");
      const s = "e2e-l1-scan-new";
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, '0001899123-27-000021', true)", [s]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', '0001899123-27-000021', '6-K', '2027-01-05T13:00:00Z', true, $2)", [s, "2".repeat(64)]);
      // 地基修订（F1 首批卡点）：回执覆盖的披露还要有取数、判断凭据（completion.test.ts 另有完整回归）；没有凭据时拒绝，写齐两张之后这里只看"之后有没有新披露"。
      expect(await latestScanCovering(q, s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
      for (const [stage, producedBy, at] of [["extract", "facts.extract", "2027-01-05T14:00:00Z"], ["judge", "rules.decide", "2027-01-06T01:30:00Z"]] as const) {
        // 返修第 2 轮 F1：判断凭据带上所依据的事实版本。
        const factsHash = stage === "judge" ? { factsHash: await factsVersion(q, s, "0001899123-27-000021") } : {};
        expect(await recordCompletion(q, { scope: s, stage, accession: "0001899123-27-000021", sourceHash: "2".repeat(64), done: true, at: new Date(at), producedBy, ...factsHash })).toEqual({ recorded: true });
      }
      // 旧入口只看回执：照样可用（这就是缺口）。
      expect(await latestScan(q, s, now)).toMatchObject({ allJudged: true });
      expect(await latestScanCovering(q, s, now)).toMatchObject({ allJudged: true, latestAccession: "0001899123-27-000021" });
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'fixture', '0001899123-27-000099', '6-K', '2027-01-06T14:59:00Z', true)", [s]);
      expect(await latestScan(q, s, now)).toMatchObject({ allJudged: true });
      expect(await latestScanCovering(q, s, now)).toEqual({ status: "unavailable", reason: "new-disclosure" });
      // 正文没读全的新披露同样拦下（W-06 readComplete 会把它滤掉，所以不能经它看）。
      const t = "e2e-l1-scan-unread";
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, null, true)", [t]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'fixture', '0001899123-27-000098', '6-K', '2027-01-06T14:55:00Z', false)", [t]);
      expect(await latestScanCovering(q, t, now)).toEqual({ status: "unavailable", reason: "new-disclosure" });
      // 扫描之前发布、却还没读全的；没有发布时间、也不是回执记下的那一份的：都不可用。
      const u = "e2e-l1-scan-old-unread";
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, null, true)", [u]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'fixture', '0001899123-27-000097', '6-K', '2027-01-06T10:00:00Z', false)", [u]);
      expect(await latestScanCovering(q, u, now)).toEqual({ status: "unavailable", reason: "disclosure-unread" });
      const v = "e2e-l1-scan-undated";
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, null, true)", [v]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, complete) values ($1, 'fixture', '0001899123-27-000096', '6-K', true)", [v]);
      expect(await latestScanCovering(q, v, now)).toEqual({ status: "unavailable", reason: "disclosure-undated" });
      // 回执本身不合格时沿用 latestScan 的原因。
      expect(await latestScanCovering(q, "e2e-l1-scan-none", now)).toEqual({ status: "unavailable", reason: "no-scan" });
    });
  });

  // G-g1-03：trading:sell-denied below-98：作废旧确认并重新询问。
  it("G-g1-03 voidAndReask：已确认的建议改为 void，同档同股数同理由写一条 open（由调用方任务写入）；不是已确认的拒绝、什么都不改；新建议被拒时整笔撤回", async () => {
    await w(async (q) => {
      const s = "e2e-l1-reask";
      const now = new Date("2027-01-06T15:00:00Z");
      const o = (await q.query<{ id: string }>("insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-0000000000000000000000000', 'BUY', 'buy', 3.06, 32, 'filled') returning id", [s])).rows[0]?.id;
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'exec-1', $2, 'x', 32, 3.05, '2027-01-05T15:30:00Z')", [s, o]);
      const old = (await q.query<{ id: string }>(
        "insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status) values ($1, 'fixture', 'rules', 'scout-1', 32, 'R4', 'R4:x', 2.94, 3.00, '2027-01-06T21:00:00Z', 'confirmed') returning id",
        [s],
      )).rows[0]?.id as string;
      const { voided, reasked } = await voidAndReask(q, { scope: s, proposalId: old, producedBy: "trading.sell", validUntil: "2027-01-07T21:00:00Z" }, now);
      expect(voided).toMatchObject({ id: old, status: "void" });
      expect(reasked).toMatchObject({ status: "open", tier: "scout-1", shares: "32.00000000", reasonKey: "R4:x", priceFloor: null });
      const rows = (await q.query<{ id: string; status: string; produced_by: string; tier: string }>("select id, status, produced_by, tier from sell_proposals where scope = $1 order by created_at, id", [s])).rows;
      expect(rows.filter((r) => r.id !== old).map((r) => [r.status, r.produced_by, r.tier])).toEqual([["open", "trading.sell", "scout-1"]]);
      expect(rows.find((r) => r.id === old)).toMatchObject({ status: "void", produced_by: "fixture" });
      // 再来一次：原建议已经不是 confirmed，拒绝，不再多写一条。
      await expect(voidAndReask(q, { scope: s, proposalId: old, producedBy: "trading.sell", validUntil: "2027-01-07T21:00:00Z" }, now)).rejects.toBeInstanceOf(ProposalRejected);
      expect((await q.query("select 1 from sell_proposals where scope = $1", [s])).rows).toHaveLength(2);
      // 新建议被拒（有效期已过）：整笔撤回，原建议仍是 confirmed。
      const t = "e2e-l1-reask-expired";
      const o2 = (await q.query<{ id: string }>("insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-1111111111111111111111111', 'BUY', 'buy', 3.06, 32, 'filled') returning id", [t])).rows[0]?.id;
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'exec-1', $2, 'x', 32, 3.05, '2027-01-05T15:30:00Z')", [t, o2]);
      const old2 = (await q.query<{ id: string }>(
        "insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status) values ($1, 'fixture', 'rules', 'scout-1', 32, 'R4', 'R4:x', 2.94, 3.00, '2027-01-06T21:00:00Z', 'confirmed') returning id",
        [t],
      )).rows[0]?.id as string;
      await expect(voidAndReask(q, { scope: t, proposalId: old2, producedBy: "trading.sell", validUntil: "2027-01-06T14:00:00Z" }, now)).rejects.toMatchObject({ code: "expired" });
      expect((await q.query<{ status: string }>("select status from sell_proposals where scope = $1", [t])).rows).toEqual([{ status: "confirmed" }]);
    });
  });

  // G-g3-01、G-g5-01：不买的决策 activeDecision 读不到。
  it("G-g3-01/G-g5-01 latestDecision、decisionsInMonth：不论结论读最近一条，带逐条依据；按日期上限、报告月份筛；别的运行和月份不混进来", async () => {
    await w(async (q) => {
      const s = "e2e-l1-decision";
      const results = (n: number, basis: string) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ tier: i < 3 ? "scout-1" : i < 7 ? "confirm" : "upgrade", key: `k${i}`, state: "unmet", basis: `${basis}-${i}` })));
      const ins = (scope: string, date: string, conclusion: string, res: string) =>
        q.query("insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion) values ($1, 'fixture', $2, 'rules.v1', $3::jsonb, '[]', $4)", [scope, date, res, conclusion]);
      await ins(s, "2027-01-29", "no-buy", results(12, "jan29"));
      await ins(s, "2027-01-31", "no-buy", results(12, "jan31"));
      await ins(s, "2027-02-01", "no-buy", results(12, "feb01"));
      await ins("e2e-l1-decision-other", "2027-01-31", "no-buy", results(1, "other"));
      const latest = await latestDecision(q, s);
      expect(latest).toMatchObject({ decisionDate: "2027-02-01", conclusion: "no-buy" });
      expect(latest?.results).toHaveLength(12);
      expect((await latestDecision(q, s, { onOrBefore: "2027-01-30" }))?.decisionDate).toBe("2027-01-29");
      const jan = await latestDecision(q, s, { month: "2027-01" });
      expect(jan?.decisionDate).toBe("2027-01-31");
      expect(jan?.results.every((r) => r.basis.startsWith("jan31-") && r.state === "unmet")).toBe(true);
      expect((await decisionsInMonth(q, s, "2027-01")).map((d) => d.decisionDate)).toEqual(["2027-01-29", "2027-01-31"]);
      expect(await latestDecision(q, s, { month: "2026-12" })).toBeNull();
      expect(await latestDecision(q, "e2e-l1-decision-none")).toBeNull();
      await expect(latestDecision(q, s, { month: "2027-13" })).rejects.toThrow();
    });
  });

  // G-g5-02：提醒任务要按范围发现建议并读计时字段。
  it("G-g5-02 reminderCandidates：列出 open、later 且没过期的建议，带生成时间、暂缓截止；拒绝的不列", async () => {
    await w(async (q) => {
      const s = "e2e-l1-reminders";
      await q.query(
        `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status, created_at, remind_after) values
          ($1, 'fixture', 'rules', 'scout-1', 32, 'R4', 'R4:open', 2.94, '2027-03-01T21:00:00Z', 'open', '2027-01-05T14:00:00Z', null),
          ($1, 'fixture', 'rules', 'confirm', 10, 'MA', 'MA:later', null, '2027-03-01T21:00:00Z', 'later', '2027-01-05T14:00:00Z', '2027-01-12T14:00:00Z'),
          ($1, 'fixture', 'rules', 'upgrade', 5, 'R1', 'R1:rejected', null, '2027-03-01T21:00:00Z', 'rejected', '2027-01-05T14:00:00Z', null),
          ($1, 'fixture', 'rules', 'scout-2', 5, 'R2', 'R2:expired', null, '2027-01-06T21:00:00Z', 'open', '2027-01-05T14:00:00Z', null)`,
        [s],
      );
      const at = (t: string) => reminderCandidates(q, s, new Date(t));
      const day9 = await at("2027-01-09T14:00:00Z");
      const byKey = [...day9].sort((x, y) => x.reasonKey.localeCompare(y.reasonKey));
      expect(byKey.map((c) => [c.reasonKey, c.status, c.paused, c.createdAt, c.remindAfter])).toEqual([
        ["MA:later", "later", true, "2027-01-05T14:00:00.000Z", "2027-01-12T14:00:00.000Z"],
        ["R4:open", "open", false, "2027-01-05T14:00:00.000Z", null],
      ]);
      expect((await at("2027-01-12T14:00:00Z")).find((c) => c.reasonKey === "MA:later")?.paused).toBe(false);
      expect((await at("2027-01-05T15:00:00Z")).map((c) => c.reasonKey).sort()).toEqual(["MA:later", "R2:expired", "R4:open"]);
    });
  });

  // G-g3-02：稍后、拒绝、暂停免动态码。
  it("G-g3-02 CommandSubmission：later、reject、pause 不带码才合格（带了拒绝）；其余种类缺码拒绝", () => {
    for (const kind of ["later", "reject", "pause"] as const) {
      expect(needsCode(kind), kind).toBe(false);
      expect(CommandSubmission.safeParse({ kind, target: null, payload: {} }).success, kind).toBe(true);
      expect(CommandSubmission.safeParse({ kind, target: null, payload: {}, code: "123456" }).success, kind).toBe(false);
    }
    expect(CommandSubmission.safeParse({ kind: "moved-in", target: "c", payload: { claimId: "c", binanceTxId: "0x1" } }).success).toBe(false);
    expect(CommandSubmission.safeParse({ kind: "moved-in", target: "c", payload: {}, code: "12345" }).success).toBe(false);
    expect(CommandSubmission.safeParse({ kind: "resume", target: null, payload: {}, code: "123456" }).success).toBe(true);
    expect(CommandSubmission.safeParse({ kind: "pause", target: null, payload: {}, extra: 1 }).success).toBe(false);
  });

  // G-g3-03：主动卖出的确认价由 runner 保存、网页只读。
  it("G-g3-03 latestConfirmQuote：读同范围最近一条成功任务记录里的确认报价，按采集时刻判新鲜；价格下限 = 确认价 × 0.98 向上到分", async () => {
    await w(async (q) => {
      const s = "e2e-l1-quote";
      const now = new Date("2027-01-06T15:00:00Z");
      expect(await latestConfirmQuote(q, s, now)).toEqual({ status: "unavailable", reason: "no-confirm-quote" });
      const job = (cycle: string, status: string, quote: unknown, finished: string, scope = s) =>
        q.query("insert into job_runs (scope, produced_by, cycle_id, job, status, details, finished_at) values ($1, 'fixture', $2, 'trading.reconcile', $3, $4::jsonb, $5)", [scope, cycle, status, JSON.stringify({ confirmQuote: quote }), finished]);
      await job("c1", "ok", { price: "3.00", capturedAt: "2027-01-06T14:59:30Z", source: "iex+binance" }, "2027-01-06T14:59:31Z");
      expect(await latestConfirmQuote(q, s, now)).toMatchObject({ price: "3.00", priceFloor: "2.94", capturedAt: "2027-01-06T14:59:30.000Z", source: "iex+binance", producedBy: "fixture" });
      // 失败的任务记录不算；别的运行的不算。
      await job("c2", "failed", { price: "9.99", capturedAt: "2027-01-06T14:59:50Z", source: "x" }, "2027-01-06T14:59:51Z");
      await job("c3", "ok", { price: "8.88", capturedAt: "2027-01-06T14:59:55Z", source: "x" }, "2027-01-06T14:59:56Z", "e2e-l1-quote-other");
      expect(await latestConfirmQuote(q, s, now)).toMatchObject({ price: "3.00" });
      // 过了 2 分钟就不新鲜；晚于现在、价格不是正数也不可用。
      expect(await latestConfirmQuote(q, s, new Date("2027-01-06T15:01:31Z"))).toEqual({ status: "unavailable", reason: "quote-stale" });
      expect(await latestConfirmQuote(q, s, new Date("2027-01-06T14:59:00Z"))).toEqual({ status: "unavailable", reason: "quote-future" });
      await job("c4", "ok", { price: "0", capturedAt: "2027-01-06T14:59:58Z", source: "x" }, "2027-01-06T14:59:59Z");
      expect(await latestConfirmQuote(q, s, now)).toEqual({ status: "unavailable", reason: "quote-price-unreadable" });
      expect(confirmPriceFloor("3.01")).toBe("2.95");
      expect(confirmPriceFloor("3.00")).toBe("2.94");
    });
  });

  // G-g2-03：跟投人会话读不到 follow_locks；投影只交出本人的。
  it("G-g2-03 followerProjectionTx：跟投人会话直接读 follow_locks 读不到；投影只给本人的本金与份额、锁状态，没有别人的", async () => {
    const s = "e2e-l1-projection";
    const a = "00000000-0000-4000-8000-00000000000a";
    const b = "00000000-0000-4000-8000-00000000000b";
    await w(async (q) => {
      await q.query(
        "insert into follow_locks (scope, produced_by, version, is_current, state, frozen_at, owner_principal, total_principal, shares) values ($1, 'fixture', 1, true, 'frozen', '2027-02-01T21:00:00Z', 1000, 1700, $2::jsonb)",
        [s, JSON.stringify([
          { holder: "owner", principal: "1000", numerator: "1000", denominator: "1700", share: "0.588235294118" },
          { holder: a, principal: "500", numerator: "500", denominator: "1700", share: "0.294117647059" },
          { holder: b, principal: "200", numerator: "200", denominator: "1700", share: "0.117647058824" },
        ])],
      );
      await q.query("insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, status) values ($1, 'fixture', gen_random_uuid(), $2, 'dep-a', 500, 'credited'), ($1, 'fixture', gen_random_uuid(), $3, 'dep-b', 200, 'credited')", [s, a, b]);
    });
    const direct = await db.as("test_web", (q) => q.query("select * from follow_locks where scope = $1", [s]), { followerId: a });
    expect(direct.rows).toEqual([]);
    const mine = await db.as("test_web", (q) => followerProjectionTx(q, s, a), { viewer: "system" });
    expect(mine).toEqual({ scope: s, followerId: a, lockState: "frozen", closedAt: null, frozenAt: "2027-02-01T21:00:00.000Z", lockVersion: 1, principal: "500", shareNumerator: "500", shareDenominator: "1700", creditedPrincipal: "500.00" });
    expect(JSON.stringify(mine)).not.toContain(b);
    expect(JSON.stringify(mine)).not.toContain("200");
    // 开放时：没有快照份额，锁状态照样给（页面据此决定显示收款信息和"已跟投"）。
    const open = "e2e-l1-projection-open";
    await w((q) => q.query("insert into follow_locks (scope, produced_by, version, is_current, state) values ($1, 'fixture', 1, true, 'open')", [open]));
    expect(await db.as("test_web", (q) => followerProjectionTx(q, open, a), { viewer: "system" })).toMatchObject({ lockState: "open", principal: null, creditedPrincipal: "0.00" });
    expect(await db.as("test_web", (q) => followerProjectionTx(q, "e2e-l1-projection-none", a), { viewer: "system" })).toMatchObject({ lockState: null, lockVersion: null });
  });

  // G-g3-04（读取导出那一半）：可不可以撤销看"登记过跟投没有"。
  it("G-g3-04 followerFunding：已计入本金和是否登记过；从未登记的可撤销，登记过但还没计入本金的不可撤销", async () => {
    const s = "e2e-l1-funding";
    const ids = { a: "00000000-0000-4000-8000-0000000000a1", b: "00000000-0000-4000-8000-0000000000b1", c: "00000000-0000-4000-8000-0000000000c1" };
    await w(async (q) => {
      await q.query(
        `insert into followers (scope, produced_by, id, privy_user_id, signer_address, email, approved_at, status) values
          ($1, 'fixture', $2, 'did:privy:mockfollowera000000000000', '0x00000000000000000000000000000000000000f1', 'a@example.com', '2027-01-01T00:00:00Z', 'approved'),
          ($1, 'fixture', $3, 'did:privy:mockfollowerb000000000000', '0x00000000000000000000000000000000000000f2', 'b@example.com', '2027-01-02T00:00:00Z', 'approved'),
          ($1, 'fixture', $4, 'did:privy:mockfollowerc000000000000', '0x00000000000000000000000000000000000000f3', 'c@example.com', '2027-01-03T00:00:00Z', 'approved')`,
        [s, ids.a, ids.b, ids.c],
      );
      const claim = (await q.query<{ id: string }>("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'fixture', $2, 8453, 500, '0xc3', 'moved_in') returning id", [s, ids.a])).rows[0]?.id;
      await q.query("insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, status) values ($1, 'fixture', $2, $3, 'dep-a', 500, 'credited')", [s, claim, ids.a]);
      await q.query("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'fixture', $2, 8453, 300, '0xc4', 'pending_review')", [s, ids.c]);
    });
    const rows = await db.as("test_web", (q) => followerFunding(q, s), { viewer: "owner" });
    expect(rows.map((r) => [r.followerId, r.creditedPrincipal, r.everRegistered, r.revocable])).toEqual([
      [ids.a, "500.00", true, false],
      [ids.b, "0.00", false, true],
      [ids.c, "0.00", true, false],
    ]);
  });

  // G-g3-05：openClaims 丢了候选。
  it("G-g3-05 claimCandidates：读出待核实登记的两笔候选（按区块时间排）；不是待核实、候选读不出、别的范围都不可用；isCandidate 只认这条登记的候选", async () => {
    const s = "e2e-l1-candidates";
    const tx1 = "0x" + "a1".repeat(32);
    const tx2 = "0x" + "a2".repeat(32);
    const ids = await w(async (q) => {
      const ins = (status: string, candidates: unknown) =>
        q.query<{ id: string }>("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status, candidates) values ($1, 'fixture', gen_random_uuid(), 8453, 300, '0xc4', $2, $3::jsonb) returning id", [s, status, JSON.stringify(candidates)]);
      const review = (await ins("pending_review", [{ txHash: tx2, amount: "300.000000", blockTime: "2027-02-03T13:00:00Z" }, { txHash: tx1, amount: "300.000000", blockTime: "2027-02-03T12:00:00Z" }])).rows[0]?.id as string;
      const confirmed = (await ins("confirmed", [{ txHash: tx1, amount: "300.000000", blockTime: "2027-02-03T12:00:00Z" }])).rows[0]?.id as string;
      const broken = (await ins("pending_review", [{ txHash: tx1, amount: "300.000000", blockTime: "2027-02-03T12:00:00Z" }, { txHash: "0x12", amount: "300", blockTime: "x" }])).rows[0]?.id as string;
      return { review, confirmed, broken };
    });
    const found = await db.as("test_web", (q) => claimCandidates(q, s, ids.review), { viewer: "owner" });
    expect(found).toMatchObject({ claimId: ids.review, chainId: 8453, amount: "300.000000", candidates: [{ txHash: tx1 }, { txHash: tx2 }] });
    expect(isCandidate(found, tx2.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(isCandidate(found, "0x" + "b1".repeat(32))).toBe(false);
    expect(await db.as("test_web", (q) => claimCandidates(q, s, ids.confirmed), { viewer: "owner" })).toEqual({ status: "unavailable", reason: "not-pending-review" });
    expect(await db.as("test_web", (q) => claimCandidates(q, s, ids.broken), { viewer: "owner" })).toEqual({ status: "unavailable", reason: "candidates-unreadable" });
    expect(await db.as("test_web", (q) => claimCandidates(q, "e2e-l1-candidates-other", ids.review), { viewer: "owner" })).toEqual({ status: "unavailable", reason: "no-claim" });
    // 跟投人会话读不到别人的登记（行级权限），同样是"没有"。
    expect(await db.as("test_web", (q) => claimCandidates(q, s, ids.review), { followerId: "00000000-0000-4000-8000-000000000099" })).toEqual({ status: "unavailable", reason: "no-claim" });
  });

  it("createProposal 原有行为不变（回归）：规则建议照常写 open", async () => {
    await w(async (q) => {
      const s = "e2e-l1-regress";
      const o = (await q.query<{ id: string }>("insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-2222222222222222222222222', 'BUY', 'buy', 3.06, 32, 'filled') returning id", [s])).rows[0]?.id;
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'exec-1', $2, 'x', 32, 3.05, '2027-01-05T15:30:00Z')", [s, o]);
      expect(await createProposal(q, { scope: s, producedBy: "rules.decide", source: "rules", tier: "scout-1", shares: "32", reason: "R4", reasonKey: "R4:y", priceFloor: null, validUntil: "2027-01-07T21:00:00Z" }, new Date("2027-01-06T15:00:00Z"))).toMatchObject({ status: "open" });
    });
  });
});
