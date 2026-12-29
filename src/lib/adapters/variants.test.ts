import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { orderWindow } from "@/lib/calendar";
import { runTransaction } from "@/lib/db/core";
import { classifyDbError, DatabaseUnavailableError } from "@/lib/db/types";
import { redeemTypedData, verifyRedeem } from "@/lib/follow/eip712";
import { clientOrderId } from "@/lib/money";
import { CIRCLE_NATIVE_USDC, judgeChains } from "@/lib/policy/receive";
import { lockUrlProblem } from "@/lib/runner/lock";
import { cspDirectives } from "@/lib/security/csp";
import { createChain } from "./chain";
import { hexToUsdc, judgePayout, judgePayoutDetail, parseChainId, parseTransfersPage, receiptConfirms, TRANSFER_TOPIC } from "./chain/parse";
import { createEdgar } from "./edgar";
import { expectJson, isDisclosureForm, parseColumns, parseSubmissions, pickShareCount, planDocuments, secHeaders } from "./edgar/parse";
import { createExchange, signQuery } from "./exchange";
import { testGate } from "./exchange/test-gate";
import {
  collectTrades, parseBalances, parseBinance, parseDepositConfig, parseDepositHistory, parseExchangeInfo, parseOrderDetail, parsePermissions, parsePlace, parseQuote, validateOrderRequest, KNOWN_STATUSES,
} from "./exchange/parse";
import { checkHealthy, createHeartbeat, heartbeatDelivered, heartbeatUrl, validCheckConfig } from "./heartbeat";
import type { HttpResponse } from "./http";
import { classifyMessage, validImapConfig } from "./inbox";
import { createLlm, mockCodexRunner } from "./llm";
import { claudeRequest, codexArgs, codexCostRecord, codexUsage, mayCall, parseClaudeMessage, parseCodexRun, quoteInSource, type CodexRun } from "./llm/parse";
import { classifySmtp, createMockMailer, validSmtpConfig, withinDailyCap } from "./mailer";
import { createMarket } from "./market";
import { alpacaBarsQuery, alpacaHeaders, parseAlpacaBarsPage, parseAlpacaCalendar, parseAlpacaQuote, parseTiingoDaily, tiingoHeaders } from "./market/parse";
import { admitByCount, antibotOn, judgeUser, noDelegatedSigners, parseUser, validAllowedOrigins, validCookieConfig } from "./privy";
import { loadVerificationKey, verifyAccessToken } from "./privy/token";
import { mockTransport, type Script } from "./transport";
import { readVariantsDoc } from "./variants-doc";

// docs/provider-variants.md 的每一行都有一条离线测试，测试名以行编号开头（plan 3.1）。
// 标了"弃用"的小节和行（Telegram、Neon Auth、PV-04 到 PV-07、BD-01）跳过。样例取自文档本身的合成样例。
const doc = readVariantsDoc();
const used = new Set<string>();
type J = Record<string, unknown>;
function S<T = J>(name: string): T {
  if (!(name in doc.samples)) throw new Error("文档里没有这个样例：" + name);
  used.add(name);
  return structuredClone(doc.samples[name]) as T;
}
const res = (x: { http?: number; body?: unknown; rawBody?: string; contentType?: string; headers?: Record<string, string> }): HttpResponse => ({
  status: x.http ?? 200,
  headers: { "content-type": x.contentType ?? (x.rawBody !== undefined ? "text/plain" : "application/json"), ...(x.headers ?? {}) },
  text: x.rawBody !== undefined ? x.rawBody : JSON.stringify(x.body ?? null),
});
const ok = (body: unknown): HttpResponse => res({ body });
const at = (iso: string) => () => new Date(iso);
const mockExchange = (script: Script, calls: Array<{ key: string; body?: string }> = []) => createExchange(mockTransport(script, at("2027-01-05T15:00:00Z"), calls), { real: false });
const pad = (addr: string) => "0x" + addr.slice(2).toLowerCase().padStart(64, "0");
const Rate = z.object({ rate: z.string().nullable(), quote: z.string().nullable() });
const Company = z.object({ company: z.object({ value: z.string().nullable(), quote: z.string().nullable() }), rate: z.object({ value: z.string().nullable(), quote: z.string().nullable() }) });

const cases: Array<[string, string, () => unknown]> = [
  // ---- 币安美股 ----
  ["BN-01", "HTTP 200 但带 code 也算失败", () => {
    const r = parseBinance(res(S("bn-error-486410")));
    expect(r.ok).toBe(false);
  }],
  ["BN-02", "签名带 recvWindow 5000；被拒就停，不换写法重试", async () => {
    expect(signQuery({ a: "1" }, "s", 1798000000000)).toMatch(/recvWindow=5000&timestamp=1798000000000&signature=[0-9a-f]{64}$/);
    const calls: Array<{ key: string }> = [];
    const ex = mockExchange({ "GET /sapi/v1/account/apiRestrictions": S("bn-sign-rejected") }, calls);
    expect(await ex.permissions()).toEqual({ ok: false, failure: { kind: "signature-rejected" } });
    expect(calls).toHaveLength(1);
  }],
  ["BN-03", "ipRestrict 为真、其余五项为假才可交易；缺字段也拒绝", () => {
    expect(parsePermissions(S("bn-key-ok")).tradeable).toBe(true);
    const missing = parsePermissions(S("bn-key-field-missing"));
    expect(missing.tradeable).toBe(false);
    expect(missing.problems).toContain("permitsUniversalTransfer-missing");
  }],
  ["BN-04", "没签免责声明 486410：停买，不代签", () => {
    expect(parseBinance(ok(S("bn-disclaimer-missing")))).toEqual({ ok: false, failure: { kind: "disclaimer-required" } });
  }],
  ["BN-05", "只有 BUY_SELL 才买；SELL 只卖；空数组不下单", () => {
    expect(parseExchangeInfo(S("bn-rule-buy-sell"))).toMatchObject({ canBuy: true, canSell: true, stepSize: "1" });
    expect(parseExchangeInfo(S("bn-rule-sell-only"))).toMatchObject({ canBuy: false, canSell: true });
    expect(parseExchangeInfo(S("bn-rule-empty"))).toBeNull();
  }],
  ["BN-06", "报价中间价 3.00；空内容不下单", async () => {
    expect(parseQuote(ok(S("bn-quote-ok")))?.mid).toBe("3.00");
    const empty = S<{ http: number; rawBody: string }>("bn-quote-empty-body");
    expect(parseQuote(res(empty))).toBeNull();
    expect(await mockExchange({ "GET /sapi/v1/equity/market/quote": empty }).quote()).toEqual({ ok: true, value: null });
    expect(parseQuote(ok({ ...S<J>("bn-quote-ok"), bidPrice: "3.02" }))).toBeNull();
  }],
  ["BN-07", "限价单的固定组合；带 notional 发出前就拦下", async () => {
    const order = S<J>("bn-order-limit");
    expect(validateOrderRequest(order)).toEqual([]);
    expect(validateOrderRequest(S("bn-order-with-notional"))).toContain("notional-not-allowed");
    const calls: Array<{ key: string; body?: string }> = [];
    const ex = mockExchange({ "POST /sapi/v1/equity/order/place": { body: S("bn-place-accepted") } }, calls);
    await ex.placeOrder({ side: "BUY", price: "3.06", quantity: "32", clientOrderId: String(order.clientOrderId) }, testGate({ mode: "live" }));
    const sent = Object.fromEntries(new URLSearchParams(calls[0]?.body ?? ""));
    expect(sent).toEqual(Object.fromEntries(Object.entries(order).map(([k, v]) => [k, String(v)])));
  }],
  ["BN-08", "漏写 tokenize 在发出前拦下", () => {
    expect(validateOrderRequest(S("bn-tokenize-omitted"))).toContain("tokenize-must-be-false");
  }],
  ["BN-09", "重复编号 486449：去查那一单；编号由唯一键和尝试号推导", () => {
    expect(parseBinance(ok(S("bn-duplicate-id")))).toEqual({ ok: false, failure: { kind: "duplicate-client-id" } });
    expect(clientOrderId("live", "scout-1", 1)).toBe(clientOrderId("live", "scout-1", 1));
  }],
  ["BN-10", "S 只当作已受理；F 没有编号也按自己的编号查单", () => {
    expect(parsePlace(S("bn-place-accepted"))).toEqual({ status: "accepted", orderId: "order_0001" });
    expect(parsePlace(S("bn-place-f-no-id"))).toEqual({ status: "check", orderId: null });
  }],
  ["BN-11", "-1006、-1007、超时都标不明", () => {
    expect(parseBinance(ok(S("bn-unknown-1006")))).toMatchObject({ ok: false, failure: { kind: "unknown" } });
    expect(parseBinance(ok(S("bn-unknown-1007")))).toMatchObject({ ok: false, failure: { kind: "unknown" } });
    expect(parseBinance({ status: 0, headers: {}, text: "", timedOut: true })).toMatchObject({ ok: false, failure: { kind: "unknown", reason: "timeout" } });
  }],
  ["BN-12", "七种状态都认，后四种是终态；没见过的标不明", () => {
    const all = S<string[]>("bn-status-all-known");
    expect(all).toEqual([...KNOWN_STATUSES]);
    expect(all.map((status) => parseOrderDetail({ status }).terminal)).toEqual([false, false, false, true, true, true, true]);
    expect(parseOrderDetail(S("bn-status-unknown")).status).toBe("UNKNOWN");
  }],
  ["BN-13", "按十进制算成交额 97.60；均价为空不当 0", () => {
    expect(parseOrderDetail(S("bn-fill-strings"))).toMatchObject({ filledValue: "97.60", fee: "0.17" });
    expect(parseOrderDetail(S("bn-fill-null-price"))).toMatchObject({ avgPrice: null, fee: null, filledValue: null });
  }],
  ["BN-14", "撤单途中仍可能成交：以再次查单为准", () => {
    const s = S<{ cancel: unknown; thenDetail: unknown }>("bn-cancel-race");
    expect(parseBinance(ok(s.cancel))).toEqual({ ok: false, failure: { kind: "cancel-in-progress" } });
    expect(parseOrderDetail(s.thenDetail)).toMatchObject({ status: "FILLED", filledQty: "32" });
  }],
  ["BN-15", "成交分页取满 3 笔共 32 股；只读第一页不算完整", async () => {
    const s = S<{ page1: unknown; page2: unknown }>("bn-trades-two-pages");
    expect(collectTrades([s.page1]).complete).toBe(false);
    const all = collectTrades([s.page1, s.page2]);
    expect(all.complete).toBe(true);
    expect(all.trades.reduce((n, t) => n + Number(t.qty), 0)).toBe(32);
    // 按发出的页号应答（第四次审查 F29）：不带 page=2 就拿不到第二页，删掉页号的实现过不了。
    const sent: string[] = [];
    const t = mockTransport({ "GET /sapi/v1/equity/trade/history": [{ match: "page=1&", body: s.page1 }, { match: "page=2&", body: s.page2 }] }, at("2027-01-05T15:00:00Z"));
    const ex = createExchange((r) => { sent.push(new URL(r.url).searchParams.get("page") ?? ""); return t(r); }, { real: false });
    expect(await ex.tradeHistory(0, 1)).toMatchObject({ ok: true, value: { complete: true } });
    expect(sent).toEqual(["1", "2"]);
    const stripped = createExchange((r) => t({ ...r, url: r.url.replace(/page=\d+&/, "") }), { real: false });
    // 删掉页号：Mock 不应答（抛错）或拿不全，都不能是"完整"。
    const r2 = await stripped.tradeHistory(0, 1).catch(() => null);
    expect(r2?.ok === true && r2.value.complete).toBe(false);
  }],
  ["BN-16", "余额 USDC 902.23、持仓 32 股；读不到持仓不当 0 股", () => {
    expect(parseBalances(S("bn-balance-with-shares"))).toMatchObject({ usdcFree: "902.23", shares: "32", tokens: [] });
    expect(parseBalances(S("bn-balance-no-shares")).shares).toBeNull();
  }],
  ["BN-17", "公司行动按 nextTime、nextId 翻页", async () => {
    // 第二页只回应带上一页 nextTime、nextId 的请求（第四次审查 F29），并核对发出的游标。
    const first = S<{ nextTime: number; nextId: string }>("bn-corp-action-next-page");
    const sent: Array<string | null> = [];
    const t = mockTransport({ "GET /sapi/v1/equity/corp-action/history": [{ body: first }, { match: `nextTime=${first.nextTime}&nextId=${first.nextId}`, body: { rows: [{ symbol: "BTDR", type: "SYNTHETIC_DIVIDEND" }] } }] }, at("2027-01-05T15:00:00Z"));
    const ex = createExchange((r) => { const q = new URL(r.url).searchParams; sent.push(q.get("nextId") === null ? null : `${q.get("nextTime")}/${q.get("nextId")}`); return t(r); }, { real: false });
    const r = await ex.corpActions();
    expect(r.ok && r.value).toHaveLength(2);
    expect(sent).toEqual([null, `${first.nextTime}/${first.nextId}`]);
  }],
  ["BN-18", "451 立即停，正文不是 JSON 也认得", () => {
    expect(parseBinance(res(S("bn-region-451")))).toEqual({ ok: false, failure: { kind: "region-restricted" } });
  }],
  ["BN-19", "-1003 限频：按推迟处理", () => {
    expect(parseBinance(ok(S("bn-rate-limited")))).toEqual({ ok: false, failure: { kind: "rate-limited" } });
  }],
  // ---- SEC EDGAR ----
  ["SEC-01", "每个请求都带身份声明；没配邮箱就不发请求", async () => {
    expect(S<J>("sec-headers")["User-Agent"]).toMatch(/@/);
    expect(secHeaders("admin@example.com")?.["User-Agent"]).toContain("admin@example.com");
    expect(secHeaders(undefined)).toBeNull();
    let called = 0;
    const edgar = createEdgar(async () => { called += 1; return ok({}); }, { real: true });
    await expect(edgar.submissions()).rejects.toThrow(/SEC_CONTACT_EMAIL/);
    expect(called).toBe(0);
  }],
  ["SEC-02", "返回网页而不是 JSON 都算读取失败", () => {
    expect(expectJson(res(S("sec-blocked-html")))).toMatchObject({ ok: false });
    expect(expectJson(res(S("sec-blocked-html-200")))).toEqual({ ok: false, reason: "html-instead-of-json" });
  }],
  ["SEC-03", "按列的数组得到 2 份；长度不一致整份拒绝", () => {
    expect(parseSubmissions(S("sec-columns-ok"))?.filings).toHaveLength(2);
    expect(parseSubmissions(S("sec-columns-uneven"))).toBeNull();
  }],
  ["SEC-04", "files 不为空照常读 recent；一年前股数去较早清单里找，晚于目标日的不用", async () => {
    expect(parseSubmissions(S("sec-older-files"))).toMatchObject({ filings: [{ accession: "0000000000-26-000003" }], olderFiles: ["synthetic-submissions-001.json"] });
    const s = S<{ needAsOf: string; filings: unknown; older: Record<string, unknown>; candidates: Array<{ asOf: string; shares: number; expectUse: boolean }>; expectRead: string[]; expectAsOf: string }>("sec-older-lookup");
    const sub = parseSubmissions({ filings: s.filings });
    expect(sub && sub.filings.every((f) => f.filingDate > s.needAsOf)).toBe(true);
    const name = sub?.olderFiles[0] ?? "";
    expect([name]).toEqual(s.expectRead);
    const edgar = createEdgar(mockTransport({ [`GET /submissions/${name}`]: { body: s.older[name] } }, at("2027-01-05T00:00:00Z")), { real: false });
    expect(await edgar.olderFilings(name)).toMatchObject({ ok: true, value: [{ form: "424B5" }] });
    expect(pickShareCount(s.candidates, s.needAsOf)?.asOf).toBe(s.expectAsOf);
  }],
  ["SEC-05", "受理时间带 Z 照常；没时区的收下并注明时区未知", () => {
    const withZ = S<J>("sec-time-with-z");
    const noZone = S<J>("sec-time-no-zone");
    const rows = parseColumns({ accessionNumber: [withZ.accessionNumber, noZone.accessionNumber], acceptanceDateTime: [withZ.acceptanceDateTime, noZone.acceptanceDateTime] });
    expect(rows?.map((r) => r.zone)).toEqual(["utc", "unknown"]);
  }],
  ["SEC-06", "6-K/A 和 6-K 一样读；没见过的类型记下来", () => {
    expect(isDisclosureForm(S<J>("sec-form-amended").form as string)).toBe(true);
    expect(parseColumns({ accessionNumber: ["0000000000-27-000001"], form: [S<J>("sec-form-unknown").form] })?.[0]?.knownForm).toBe(false);
  }],
  ["SEC-07", "三个 htm 都读；有读不了的附件就标没读全", () => {
    expect(planDocuments(S("sec-index-two-exhibits"))).toEqual({ read: ["synthetic6k.htm", "ex99-1.htm", "ex99-2.htm"], unreadable: [], complete: true });
    expect(planDocuments(S("sec-index-pdf-exhibit")).complete).toBe(false);
  }],
  ["SEC-08", "晚交的文件第二天 09:30 的扫描才发现", async () => {
    const s = S<{ scanAt2000: string[]; scanNextDay0930: string[] }>("sec-late-filing");
    const page = (acc: string[]) => ({ filings: { recent: { accessionNumber: acc, form: acc.map(() => "6-K"), filingDate: acc.map(() => "2027-01-05") }, files: [] } });
    const script: Script = { "GET /submissions": [{ from: "2027-01-06T01:00:00Z", body: page(s.scanAt2000) }, { from: "2027-01-06T14:30:00Z", body: page(s.scanNextDay0930) }] };
    let now = new Date("2027-01-06T01:00:00Z");
    const edgar = createEdgar(mockTransport(script, () => now), { real: false });
    expect(await edgar.submissions()).toMatchObject({ ok: true, value: { filings: [] } });
    now = new Date("2027-01-06T14:30:00Z");
    expect(await edgar.submissions()).toMatchObject({ ok: true, value: { filings: [{ accession: "0000000000-26-000006" }] } });
  }],
  // ---- Gmail ----
  ["GM-01", "登录失败是明确失败", async () => {
    expect(classifySmtp(S("gm-auth-failed"))).toBe("failed");
    const mailer = createMockMailer([{ outcome: classifySmtp(S("gm-auth-failed")), detail: "535" }]);
    expect((await mailer.send({ to: "owner@example.com", subject: "s", text: "t" })).outcome).toBe("failed");
  }],
  ["GM-02", "只用 465 直接加密", () => {
    expect(validSmtpConfig(S("gm-smtp-465"))).toBe(true);
    expect(validSmtpConfig(S("gm-smtp-plain"))).toBe(false);
  }],
  ["GM-03", "每天 20 封到了就不再单独发", () => {
    const s = S<{ sentToday: number; pending: number }>("gm-over-20");
    expect(withinDailyCap(s.sentToday)).toBe(false);
    expect(withinDailyCap(19)).toBe(true);
  }],
  ["GM-04", "250 只记已发出；收到退信后改记失败", () => {
    const s = S<{ smtpCode: number; laterInbox: { from: string; subject: string } }>("gm-accepted-then-bounced");
    expect(classifySmtp({ smtpCode: s.smtpCode })).toBe("sent");
    expect(classifyMessage({ messageId: "<b@x>", ...s.laterInbox }).kind).toBe("bounce");
  }],
  ["GM-05", "IMAP 只用 993，用完断开", () => {
    expect(validImapConfig(S("gm-imap-993"))).toBe(true);
    expect(validImapConfig({ host: "imap.gmail.com", port: 143, secure: false, logoutAfterRead: true })).toBe(false);
  }],
  ["GM-06", "IR 邮件只提醒可能有新披露；伪造的也只是提醒", () => {
    expect(classifyMessage(S("gm-ir-mail"))).toMatchObject({ kind: "ir-hint" });
    expect(classifyMessage(S("gm-ir-mail-forged"))).toMatchObject({ kind: "ir-hint", subject: "BUY NOW" });
  }],
  // ---- Tiingo ----
  ["TI-01", "令牌只放请求头，网址里没有", async () => {
    const s = S<{ headers: Record<string, string>; url: string }>("ti-header-auth");
    expect(tiingoHeaders("synthetic")).toMatchObject(s.headers);
    expect(s.url).not.toContain("token");
    const calls: Array<{ key: string }> = [];
    const urls: string[] = [];
    const t = mockTransport({ "GET tiingo /daily/prices": { body: [] }, "GET alpaca /v2/stocks/bars": { body: { bars: { BTDR: [] }, next_page_token: null } } }, at("2027-01-05T00:00:00Z"), calls);
    await createMarket(async (r) => { urls.push(r.url); return t(r); }, { real: false }).readDailyBars("BTDR", "2027-01-01", "2027-01-05");
    expect(urls.every((u) => !/token=/i.test(u))).toBe(true);
  }],
  ["TI-02", "日线按数组解析；不是数组就拒绝", () => {
    expect(parseTiingoDaily(ok(S("ti-daily-array")))).toMatchObject({ ok: true, value: [{ close: "3" }] });
    expect(parseTiingoDaily(ok(S("ti-daily-object")))).toEqual({ ok: false, reason: "not-array" });
  }],
  ["TI-03", "交易所到 20:00 还会更正：只用 20:30 的 3.02", async () => {
    const s = S<{ at1730: unknown; at2030: unknown }>("ti-corrected-close");
    const script: Script = { "GET tiingo /daily/prices": [{ from: "2027-01-05T22:30:00Z", body: s.at1730 }, { from: "2027-01-06T01:30:00Z", body: s.at2030 }], "GET alpaca /v2/stocks/bars": { body: { bars: { BTDR: [] }, next_page_token: null } } };
    const m = createMarket(mockTransport(script, at("2027-01-06T01:30:00Z")), { real: false });
    expect((await m.readDailyBars("BTDR", "2027-01-05", "2027-01-05")).primary).toMatchObject({ ok: true, value: [{ close: "3.02" }] });
  }],
  ["TI-04", "缺数或收盘价为 0 不给值，不用昨天的顶替", () => {
    expect(parseTiingoDaily(ok(S("ti-missing-day")))).toEqual({ ok: true, value: [] });
    expect(parseTiingoDaily(ok(S("ti-zero-close")))).toEqual({ ok: true, value: [] });
  }],
  ["TI-05", "非 200 的文字错误当失败", () => {
    expect(parseTiingoDaily(res(S("ti-rate-limited-text")))).toEqual({ ok: false, reason: "http-429" });
  }],
  // ---- Alpaca ----
  ["AL-01", "两个请求头都有，网址里没有密钥", () => {
    expect(Object.keys(alpacaHeaders("k", "s")).sort()).toEqual(Object.keys(S("al-headers")).sort());
  }],
  ["AL-02", "只认多代码形状；两页合并成 2 根", async () => {
    expect(parseAlpacaBarsPage(ok(S("al-bars-by-symbol")))).toMatchObject({ ok: true, value: { bars: [{ close: "3" }] } });
    expect(parseAlpacaBarsPage(ok(S("al-bars-array")))).toEqual({ ok: false, reason: "single-symbol-shape" });
    const s = S<{ page1: unknown; page2: unknown }>("al-bars-next-page");
    // 第二页只回应带 page_token=page_2 的请求（第四次审查 F29）：删掉游标的实现拿不到第二页。
    const token = (s.page1 as { next_page_token: string }).next_page_token;
    const sent: Array<string | null> = [];
    const t = mockTransport({ "GET tiingo /daily/prices": { body: [] }, "GET alpaca /v2/stocks/bars": [{ body: s.page1 }, { match: `page_token=${token}`, body: s.page2 }] }, at("2027-01-06T01:30:00Z"));
    const m = createMarket((r) => { if (r.key.includes("alpaca")) sent.push(new URL(r.url).searchParams.get("page_token")); return t(r); }, { real: false });
    expect((await m.readDailyBars("BTDR", "2027-01-01", "2027-01-05")).secondary).toMatchObject({ ok: true, value: [{ close: "2.9" }, { close: "3" }] });
    expect(sent).toEqual([null, token]);
    const stripped = createMarket((r) => t({ ...r, url: r.url.split("&page_token=")[0] as string }), { real: false });
    const r2 = (await stripped.readDailyBars("BTDR", "2027-01-01", "2027-01-05")).secondary;
    expect(!r2.ok || r2.value.length !== 2).toBe(true);
  }],
  ["AL-03", "每次都写明 feed", () => {
    expect(alpacaBarsQuery(S<{ query: Record<string, string> }>("al-feed-explicit").query)).toMatchObject({ ok: true });
    expect(alpacaBarsQuery({ symbols: "BTDR", timeframe: "1Day", adjustment: "all" })).toEqual({ ok: false, reason: "feed-must-be-explicit" });
  }],
  ["AL-04", "缺 adjustment 发出前拦下", () => {
    expect(alpacaBarsQuery(S<{ query: Record<string, string> }>("al-adjustment-omitted").query)).toEqual({ ok: false, reason: "adjustment-must-be-all" });
  }],
  ["AL-05", "离现在不到 15 分钟报 42210000：当失败", () => {
    expect(parseAlpacaBarsPage(res(S("al-too-recent")))).toEqual({ ok: false, reason: "too-recent" });
  }],
  ["AL-06", "中间价 3.00，时间按纳秒解析；卖价为 0 不下单", () => {
    expect(parseAlpacaQuote(ok(S("al-quote-ok")))).toMatchObject({ ok: true, value: { mid: "3.00", at: "2026-01-05T15:00:00.123Z" } });
    expect(parseAlpacaQuote(ok(S("al-quote-zero-ask")))).toEqual({ ok: false, reason: "zero-side" });
  }],
  ["AL-07", "半日市 12:30 后不下单；休市不下单", () => {
    expect(parseAlpacaCalendar(S("al-half-day"))).toEqual([{ date: "2026-11-27", open: "09:30", close: "13:00", halfDay: true }]);
    expect(orderWindow("2026-11-27")?.end.toISOString()).toBe("2026-11-27T17:30:00.000Z");
    expect(parseAlpacaCalendar(S("al-holiday-empty"))).toEqual([]);
  }],
  // ---- Claude ----
  ["CL-01", "只有 end_turn 才读结果", () => {
    expect(parseClaudeMessage(ok(S("cl-end-turn")), Rate)).toMatchObject({ ok: true, data: { rate: "8.5" } });
    for (const stop of S<string[]>("cl-other-stops")) {
      expect(parseClaudeMessage(ok({ ...S<J>("cl-end-turn"), stop_reason: stop }), Rate).ok, stop).toBe(false);
    }
  }],
  ["CL-02", "格式不对、缺引用：自己校验后算没读成", () => {
    expect(parseClaudeMessage(ok(S("cl-format-broken")), Rate)).toMatchObject({ ok: false, reason: "format" });
  }],
  ["CL-03", "允许 null；原文里找不到引用就作废", () => {
    expect(Rate.safeParse(S("cl-null-field")).success).toBe(true);
    const s = S<{ source: string; result: { quote: string } }>("cl-made-up-quote");
    expect(quoteInSource(s.result.quote, s.source)).toBe(false);
    expect(quoteInSource("loan was   signed", s.source)).toBe(true);
  }],
  ["CL-04", "请求里不带自带引用；400 当程序错误不重试", () => {
    expect(JSON.stringify(claudeRequest({ system: "s", user: "u" }, {}))).not.toMatch(/citation/i);
    expect(parseClaudeMessage(res(S("cl-citations-conflict")), Rate)).toMatchObject({ ok: false, reason: "request-error", retryable: false });
  }],
  ["CL-05", "拒答算没读成；请求里没有换模型的配置", () => {
    expect(parseClaudeMessage(ok(S("cl-refusal-no-switch")), Rate)).toMatchObject({ ok: false, reason: "refusal" });
    expect(Object.keys(claudeRequest({ system: "s", user: "u" }, {})).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
  }],
  ["CL-06", "错误形状：能认出过载，details 可以没有", () => {
    expect(parseClaudeMessage(res(S("cl-error-shape")), Rate)).toMatchObject({ ok: false, reason: "overloaded", retryable: true });
  }],
  ["CL-07", "花费到上限：不重试，通知发起人", () => {
    expect(parseClaudeMessage(res(S("cl-spend-limit")), Rate)).toEqual({ ok: false, reason: "spend-limit", retryable: false, notifyOwner: true });
  }],
  ["CL-08", "要求数据保留：不重试，通知发起人", () => {
    expect(parseClaudeMessage(res(S("cl-retention-required")), Rate)).toEqual({ ok: false, reason: "retention-required", retryable: false, notifyOwner: true });
  }],
  // ---- Codex（CR-006） ----
  ["OA-01", "启动参数正好是这一串；型号不支持算没读成并提醒", () => {
    const s = S<{ args: string[]; promptVia: string }>("oa-args");
    expect(codexArgs("<格式文件>", "<结果文件>")).toEqual(s.args);
    expect(s.promptVia).toBe("stdin");
    expect(parseCodexRun(S<CodexRun>("oa-model-unsupported"), Company)).toMatchObject({ ok: false, reason: "model-unsupported", notifyOwner: true });
  }],
  ["OA-02", "退出码 0、有 turn.completed、没有 error 才读结果；超时结束子进程", async () => {
    expect(parseCodexRun(S<CodexRun>("oa-completed"), Company)).toMatchObject({ ok: true, data: { company: { value: "Synthetic Corp" } } });
    expect(parseCodexRun(S<CodexRun>("oa-exit-nonzero"), Company)).toMatchObject({ ok: false, reason: "exit-nonzero" });
    expect(parseCodexRun(S<CodexRun>("oa-error-event"), Company)).toMatchObject({ ok: false, reason: "error-event" });
    const t = S<{ elapsedMs: number; limitMs: number; events: CodexRun["events"] }>("oa-timeout");
    const llm = createLlm({ real: false, claude: mockTransport({}, at("2027-01-05T00:00:00Z")), codex: mockCodexRunner([{ exitCode: null, events: t.events, lastMessage: null, elapsedMs: t.elapsedMs }]) });
    expect(await llm.extract({ provider: "codex", accession: "a", prompt: { system: "s", user: "u" }, schema: Company, callsSoFar: 0 })).toMatchObject({ ok: false, reason: "timeout" });
  }],
  ["OA-03", "结果是一段话不是 JSON：没读成", () => {
    expect(parseCodexRun(S<CodexRun>("oa-refusal-text"), Company)).toMatchObject({ ok: false, reason: "not-json" });
  }],
  ["OA-04", "结果只有半截：没读成", () => {
    expect(parseCodexRun(S<CodexRun>("oa-schema-broken"), Company)).toMatchObject({ ok: false });
  }],
  ["OA-05", "记下五个用量数；没有用量记用量不明", () => {
    expect(Object.keys(codexUsage([S("oa-usage")]) ?? {})).toHaveLength(5);
    expect(codexUsage([S("oa-usage-missing")])).toBeNull();
    const run = S<CodexRun>("oa-completed");
    run.events = run.events.map((e) => (e.type === "turn.completed" ? { type: "turn.completed" } : e));
    expect(parseCodexRun(run, Company)).toMatchObject({ ok: true, usageKnown: false });
  }],
  ["OA-06", "每次都带 --ephemeral 和 -s read-only，提示词不进参数", () => {
    const args = codexArgs("/tmp/s.json", "/tmp/o.json");
    expect(args).toContain("--ephemeral");
    expect(args.slice(args.indexOf("-s"), args.indexOf("-s") + 2)).toEqual(["-s", "read-only"]);
    expect(args.at(-1)).toBe("-");
  }],
  ["OA-07", "同一份披露已经调用 3 次，第 4 次不启动子进程", async () => {
    const s = S<{ callsThisDisclosure: number; maxCalls: number; expectSpawn: boolean }>("oa-no-retry");
    expect(mayCall(s.callsThisDisclosure, s.maxCalls)).toBe(s.expectSpawn);
    const spawned: string[][] = [];
    const llm = createLlm({ real: false, claude: mockTransport({}, at("2027-01-05T00:00:00Z")), codex: mockCodexRunner([S<CodexRun>("oa-completed")], spawned) });
    expect(await llm.extract({ provider: "codex", accession: "a", prompt: { system: "s", user: "u" }, schema: Company, callsSoFar: 3 })).toMatchObject({ ok: false, reason: "call-limit" });
    expect(spawned).toHaveLength(0);
  }],
  ["OA-08", "Codex 一方不按费用预留，费用记不适用", () => {
    expect(codexCostRecord()).toEqual(S("oa-no-spend-cap"));
  }],
  // ---- Neon（数据库） ----
  ["NE-01", "旧连接被终止：只读查询重连一次；写账本的事务不重做", async () => {
    const s = S<{ sqlstate: string; message: string }>("ne-stale-connection");
    expect(classifyDbError({ code: s.sqlstate, message: s.message })).toBe("unreachable");
    const fakePool = (counter: { n: number }) => ({
      connect: async () => {
        counter.n += 1;
        return { query: async (sql: string) => { if (!/^(begin|rollback|set local)/.test(sql)) throw Object.assign(new Error(s.message), { code: s.sqlstate }); return { rows: [], rowCount: 0 }; }, release: () => undefined };
      },
    });
    const reads = { n: 0 };
    await expect(runTransaction(fakePool(reads) as never, undefined, "web", async (db) => db.query("select 1"), { readOnly: true })).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(reads.n).toBe(2);
    const writes = { n: 0 };
    await expect(runTransaction(fakePool(writes) as never, undefined, "worker", async (db) => db.query("insert"), {})).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(writes.n).toBe(1);
  }],
  ["NE-02", "取锁用直连；主机名带 -pooler 启动时拒绝", () => {
    const direct = S<{ lockHost: string }>("ne-lock-direct");
    expect(lockUrlProblem(`postgresql://u:p@${direct.lockHost}/db`)).toBeNull();
    expect(lockUrlProblem(`postgresql://u:p@${S<{ lockHost: string }>("ne-lock-pooled").lockHost}/db`)).toMatch(/直连/);
  }],
  ["NE-03", "额度用完 53000：读不到库，不下单、不发成功心跳", () => {
    const s = S<{ sqlstate: string; message: string }>("ne-quota-53000");
    expect(classifyDbError({ code: s.sqlstate, message: s.message })).toBe("quota");
  }],
  // ---- Healthchecks ----
  ["HC-01", "正文必须正好是 OK", () => {
    const good = S<{ http: number; rawBody: string }>("hc-ok");
    const bad = S<{ http: number; rawBody: string }>("hc-not-found");
    expect(heartbeatDelivered(good.http, good.rawBody)).toBe(true);
    expect(heartbeatDelivered(bad.http, bad.rawBody)).toBe(false);
  }],
  ["HC-02", "限频时同样 200，正文不是 OK 就没送到", () => {
    const s = S<{ http: number; rawBody: string }>("hc-rate-limited");
    expect(heartbeatDelivered(s.http, s.rawBody)).toBe(false);
  }],
  ["HC-03", "任务失败时发到 /fail", async () => {
    const s = S<{ path: string; http: number; rawBody: string }>("hc-fail-ping");
    expect(heartbeatUrl("https://hc.example.invalid/synthetic-check", "fail").endsWith(s.path)).toBe(true);
    const hb = createHeartbeat(mockTransport({ "GET heartbeat fail": { http: s.http, rawBody: s.rawBody } }, at("2027-01-05T00:00:00Z")), { real: false });
    expect(await hb.ping("fail")).toEqual({ delivered: true, reason: null });
  }],
  ["HC-04", "时区写 America/New_York、宽限 90 分钟；UTC 不通过", () => {
    expect(validCheckConfig(S("hc-schedule"))).toBe(true);
    expect(validCheckConfig(S("hc-schedule-utc"))).toBe(false);
  }],
  ["HC-05", "还没收到过心跳不算正常", () => {
    expect(checkHealthy(S("hc-never-pinged"))).toBe(false);
    expect(checkHealthy({ status: "up", lastPing: "2027-01-05T00:00:00Z" })).toBe(true);
  }],
  ["HC-06", "有邮件渠道就算齐备", () => {
    expect(validCheckConfig({ ...S<{ schedule: string; tz: string; graceSeconds: number }>("hc-schedule"), ...S<{ channels: string[] }>("hc-channel-email") })).toBe(true);
  }],
  // ---- Privy ----
  ["PV-01", "只认 ES256：签发方、应用编号、过期时间任一不对就拒绝；公钥类型对不上不回落", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const key = loadVerificationKey(pem);
    if (!key.ok) throw new Error("测试公钥载入失败");
    const mint = (s: { header: J; claims: J }) => {
      const head = Buffer.from(JSON.stringify(s.header)).toString("base64url");
      const body = Buffer.from(JSON.stringify(s.claims)).toString("base64url");
      const sig = s.header.alg === "ES256" ? nodeSign("sha256", Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") : "";
      return `${head}.${body}.${sig}`;
    };
    const now = 1798000100;
    expect(verifyAccessToken(mint(S("privy-token-ok")), { key: key.key, appId: "app_test_0001", nowSeconds: now })).toMatchObject({ ok: true, claims: { userId: "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa" } });
    expect(verifyAccessToken(mint(S("privy-token-wrong-aud")), { key: key.key, appId: "app_test_0001", nowSeconds: now })).toEqual({ ok: false, reason: "wrong-audience" });
    const expired = S<{ header: J; claims: J; now: number }>("privy-token-expired");
    expect(verifyAccessToken(mint(expired), { key: key.key, appId: "app_test_0001", nowSeconds: expired.now })).toEqual({ ok: false, reason: "expired" });
    expect(verifyAccessToken(mint(S("privy-token-alg-none")), { key: key.key, appId: "app_test_0001", nowSeconds: now })).toEqual({ ok: false, reason: "alg-not-es256" });
    expect(S<J>("privy-key-ed25519").verificationKeyType).toBe("Ed25519");
    const ed = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    expect(loadVerificationKey(ed)).toEqual({ ok: false, reason: "key-alg-mismatch" });
  }],
  ["PV-02", "钱包在 linked_accounts 里；没建好签名钱包或没有邮箱不批准", () => {
    expect(parseUser(S("privy-user-wallet-in-linked"))?.signerAddress).toBe("0x00000000000000000000000000000000000000f2");
    expect(judgeUser(parseUser(S("privy-user-no-wallet")))).toMatchObject({ ok: false, reason: "no-signer-wallet" });
    expect(judgeUser(parseUser(S("privy-user-no-email")))).toMatchObject({ ok: false, reason: "no-email" });
    expect(judgeUser(parseUser(S("privy-user-ok")))).toMatchObject({ ok: true, user: { email: "follower_0001@example.com" } });
  }],
  ["PV-03", "恢复出的地址等于登记地址才收下；链编号不对、太久、包装过的签名都拒绝", async () => {
    const account = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const check = async (name: string, signatureOverride?: (s: string) => string) => {
      const s = S<{ domain: { chainId: number }; message: { appId: string; signer: string; nonce: string; signedAt: string }; submittedAt: string }>(name);
      const message = { ...s.message, signer: account.address, nonce: s.message.nonce.replace("_", "-") + "-sample" };
      const signature = await account.signTypedData(redeemTypedData(s.domain.chainId, message));
      return verifyRedeem({ chainId: s.domain.chainId, message, signature: signatureOverride ? signatureOverride(signature) : signature, submittedAt: new Date(s.submittedAt), expected: { appId: "app_test_0001", chainIds: [8453], signer: account.address } });
    };
    expect(await check("privy-sig-ok")).toMatchObject({ ok: true });
    expect(await check("privy-sig-wrong-chain")).toEqual({ ok: false, reason: "wrong-chain" });
    expect(await check("privy-sig-stale")).toEqual({ ok: false, reason: "stale" });
    expect(S<{ signatureBytes: number }>("privy-sig-wrapped").signatureBytes).toBeGreaterThan(65);
    expect(await check("privy-sig-ok", (sig) => sig + "00".repeat(65))).toEqual({ ok: false, reason: "signature-not-65-bytes" });
  }],
  ["PV-08", "只开了短信验证不批准；通行密钥可以", () => {
    expect(judgeUser(parseUser(S("privy-user-sms-only")))).toMatchObject({ ok: false, reason: "sms-only" });
    expect(parseUser(S("privy-user-ok"))?.mfa).toEqual(["passkey"]);
  }],
  ["PV-09", "生产应用只有正式域名；通配或空列表不通过", () => {
    expect(validAllowedOrigins(S<{ allowedOrigins: string[] }>("privy-domains-ok").allowedOrigins)).toBe(true);
    expect(validAllowedOrigins(S<{ allowedOrigins: string[] }>("privy-domains-wildcard").allowedOrigins)).toBe(false);
    expect(validAllowedOrigins([])).toBe(false);
  }],
  ["PV-10", "内容安全策略只放行这几个来源", () => {
    const s = S<Record<string, string[]>>("privy-csp-ok");
    const d = cspDirectives({ dev: false });
    expect(d["frame-src"]).toEqual(s["frame-src"]);
    expect(d["connect-src"]).toEqual(s["connect-src"]);
  }],
  ["PV-11", "没开 HttpOnly 不通过", () => {
    expect(validCookieConfig(S("privy-cookie-off"))).toBe(false);
  }],
  ["PV-12", "配了代签不通过", () => {
    expect(noDelegatedSigners(S("privy-signers-on"))).toBe(false);
  }],
  ["PV-13", "防机器人都打开才通过", () => {
    expect(antibotOn(S("privy-antibot-ok"))).toBe(true);
  }],
  ["PV-14", "到 400 个账号拒绝新账号，老账号照常", () => {
    const s = S<{ accountsSeen: number }>("privy-accounts-400");
    expect(admitByCount(s.accountsSeen, false)).toBe(false);
    expect(admitByCount(s.accountsSeen, true)).toBe(true);
    expect(admitByCount(399, false)).toBe(true);
  }],
  ["PV-15", "条款没有可解析的数据：文档写明由发起人在 D1 人工核对，不写样例", () => {
    expect(Object.keys(doc.samples).some((k) => k.startsWith("privy-terms"))).toBe(false);
    expect(doc.rows).toContain("PV-15");
  }],
  // ---- 币安充值（CR-003） ----
  ["BD-02", "合约与配置一致才可充值；关闭、繁忙、缺合约都不能存", () => {
    expect(parseDepositConfig(S("bd-config-ok"))[0]).toMatchObject({ depositable: true, contractAddress: "0x00000000000000000000000000000000000000a1", withdrawMultiple: "0.000001" });
    expect(parseDepositConfig(S("bd-config-disabled"))[0]?.reason).toBe("deposit-disabled");
    expect(parseDepositConfig(S("bd-config-busy"))[0]?.reason).toBe("busy");
    expect(parseDepositConfig(S("bd-config-no-contract"))[0]?.reason).toBe("no-contract");
  }],
  ["BD-03", "只认状态 1；金额是数字记待核实；0 和 6 先等；7 不计入", () => {
    expect(parseDepositHistory(S("bd-history-ok"))[0]).toMatchObject({ verdict: "credit", amount: "499.5" });
    expect(parseDepositHistory(S("bd-history-amount-number"))[0]).toMatchObject({ verdict: "review", reason: "amount-not-string" });
    expect(parseDepositHistory(S("bd-history-pending"))[0]?.verdict).toBe("wait");
    expect(parseDepositHistory(S("bd-history-credited-locked"))[0]?.verdict).toBe("wait");
    expect(parseDepositHistory(S("bd-history-wrong"))[0]?.verdict).toBe("review");
  }],
  ["BD-04", "有 sourceAddress 也不拿来判断归属", () => {
    // 文档样例已补上充值地址（BD-03 要求地址也要核对，缺地址记待核实，第四次审查 F6；地基返修收尾改文档样例），直接用原样例。
    const sample = S<J[]>("bd-history-source")[0] as J;
    expect(sample.address).toBe("0x00000000000000000000000000000000000000b2");
    const d = parseDepositHistory([sample])[0];
    expect(d?.verdict).toBe("credit");
    expect(Object.keys(d ?? {})).not.toContain("sourceAddress");
    const noSource: J = { ...sample };
    delete noSource.sourceAddress;
    expect(parseDepositHistory([noSource])[0]).toEqual(d);
    // 缺充值地址：同一条记录记待核实（BD-03 期望一栏）。
    const noAddress: J = { ...sample };
    delete noAddress.address;
    expect(parseDepositHistory([noAddress])[0]?.verdict).toBe("review");
  }],
  ["BD-05", "要补填汇款人信息：不计入并通知", () => {
    expect(parseDepositHistory(S("bd-history-travel-rule"))[0]).toMatchObject({ verdict: "review", reason: "travel-rule" });
  }],
  ["BD-06", "站内转账不计入", () => {
    expect(parseDepositHistory(S("bd-history-offchain"))[0]).toMatchObject({ verdict: "ignore", reason: "off-chain" });
  }],
  ["BD-07", "读到 USDC 可用余额；读不到不买", () => {
    expect(parseBalances(S("bd-balance-usdc")).usdcFree).toBe("1499.5");
    expect(parseBalances(S("bd-balance-missing")).usdcFree).toBeNull();
  }],
  // ---- 公链（CR-004、CR-005） ----
  ["CH-01", "转账接口翻到最后一页、按 uniqueId 去重，逐笔核回执；金额按十六进制", async () => {
    const usdc = "0x00000000000000000000000000000000000000a1";
    const to = "0x00000000000000000000000000000000000000b0";
    const one = S<{ logs: Array<J> }>("ch-logs-one-match");
    const log: J & { topics: string[] } = { ...(one.logs[0] as J), topics: [TRANSFER_TOPIC, pad("0x00000000000000000000000000000000000000e9"), pad(to)] };
    expect(receiptConfirms({ status: "0x1", logs: [log] }, { usdc, to, value: "500.000000" })).toBe(true);
    expect(hexToUsdc(S<{ data: string; expectUsdc: string }>("ch-logs-value-hex").data)).toBe("500.000000");
    const wrong = S<{ logs: Array<J> }>("ch-logs-wrong-token").logs[0];
    expect(receiptConfirms({ status: "0x1", logs: [{ ...wrong, topics: log.topics }] }, { usdc, to, value: "500.000000" })).toBe(false);
    const page = parseTransfersPage(S("ch-transfers-one-page"));
    expect(page).toMatchObject({ ok: true, transfers: [{ value: "500.000000", hash: "0x000000000000000000000000000000000000000000000000000000000000d006", blockTime: "2027-01-05T15:00:00.000Z" }] });
    const paged = S<{ pages: Array<{ result: { transfers: Array<J> } }>; expectCount: number }>("ch-transfers-paged");
    for (const p of paged.pages) for (const t of p.result.transfers) Object.assign(t, { metadata: { blockTimestamp: "2027-01-05T15:00:00.000Z" } });
    const hashes = paged.pages.flatMap((p) => p.result.transfers.map((t) => String(t.hash)));
    // 回执按真实形状写：带交易编号、区块号，日志带序号（a2 返修 F26 之后 Mock 也按严格规则核，地基返修收尾）。
    const blockOf = new Map(paged.pages.flatMap((p) => p.result.transfers.map((t) => [String(t.hash), String(t.blockNum)] as const)));
    const receipt = (h: string) => ({ body: { jsonrpc: "2.0", id: 1, result: { status: "0x1", transactionHash: h, blockNumber: blockOf.get(h), logs: [{ address: usdc, topics: log.topics, data: log.data, transactionHash: h, logIndex: "0x0" }] } } });
    const two = S<{ logs: Array<J> }>("ch-logs-two-same").logs;
    expect(two).toHaveLength(2);
    const failed = S<{ transfer: J; receipt: J }>("ch-receipt-failed");
    Object.assign(failed.transfer, { metadata: { blockTimestamp: "2027-01-05T15:00:00.000Z" } });
    paged.pages[1]?.result.transfers.push(failed.transfer);
    const script: Script = {
      "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
      // 第 n 页只回应带上一页 pageKey 的请求（第四次审查 F29）：不带游标就一直拿到第一页。
      "rpc alchemy_getAssetTransfers": paged.pages.map((p, i) => {
        const prev = (paged.pages[i - 1]?.result as { pageKey?: string } | undefined)?.pageKey;
        return { ...(prev ? { match: `"pageKey":"${prev}"` } : {}), body: { jsonrpc: "2.0", id: 1, ...p } };
      }),
      "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x20" } } },
      ...Object.fromEntries(hashes.map((h) => [`rpc eth_getTransactionReceipt:${h}`, receipt(h)])),
      [`rpc eth_getTransactionReceipt:${String(failed.transfer.hash)}`]: { body: { jsonrpc: "2.0", id: 1, result: failed.receipt } },
    };
    const sentKeys: Array<string | null> = [];
    const base = mockTransport(script, at("2027-01-05T16:00:00Z"));
    const chain = createChain(() => (req) => {
      if (req.key === "rpc alchemy_getAssetTransfers") sentKeys.push(((JSON.parse(req.body ?? "{}") as { params: Array<{ pageKey?: string }> }).params[0]?.pageKey) ?? null);
      return base(req);
    }, { real: false });
    const r = await chain.usdcTransfersTo({ chainId: 8453, to, usdc, windowStart: "2027-01-05T14:40:00Z", windowEnd: "2027-01-05T16:00:00Z", amount: "500.000000" });
    expect(r.ok && r.value.transfers.map((t) => t.txHash)).toEqual(hashes);
    expect(r.ok && r.value.transfers.length).toBe(paged.expectCount);
    expect(sentKeys).toEqual([null, ...paged.pages.slice(0, -1).map((p) => (p.result as { pageKey?: string }).pageKey ?? null)]);
  }],
  ["CH-02", "链编号 0x2105 即 8453；不对就拒绝", async () => {
    expect(parseChainId(S<{ result: string }>("ch-chainid-ok").result)).toBe(8453);
    const wrong = S<{ result: string; expect: number }>("ch-chainid-wrong");
    const chain = createChain(() => mockTransport({ "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: wrong.result } } }, at("2027-01-05T00:00:00Z")), { real: false });
    expect(await chain.chainId(wrong.expect)).toEqual({ ok: false, reason: "wrong-chain" });
  }],
  ["CH-03", "区块还没到最终确认：标明没确认（显示已看到，等待确认）", async () => {
    const s = S<{ finalized: string; logs: Array<J> }>("ch-not-finalized");
    const usdc = "0x00000000000000000000000000000000000000a1";
    const to = "0x00000000000000000000000000000000000000b0";
    const l = s.logs[0] as J;
    const transfer = { blockNum: l.blockNumber, hash: l.transactionHash, uniqueId: `${String(l.transactionHash)}:log:0`, rawContract: { address: usdc, value: "0x1dcd6500", decimal: "0x6" }, metadata: { blockTimestamp: "2027-01-05T15:00:00.000Z" } };
    const script: Script = {
      "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
      "rpc alchemy_getAssetTransfers": { body: { jsonrpc: "2.0", id: 1, result: { transfers: [transfer] } } },
      "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: s.finalized } } },
      [`rpc eth_getTransactionReceipt:${String(l.transactionHash)}`]: { body: { jsonrpc: "2.0", id: 1, result: { status: "0x1", transactionHash: l.transactionHash, blockNumber: l.blockNumber, logs: [{ address: usdc, topics: [TRANSFER_TOPIC, pad(to), pad(to)], data: l.data, logIndex: "0x0" }] } } },
    };
    const chain = createChain(() => mockTransport(script, at("2027-01-05T16:00:00Z")), { real: false });
    const r = await chain.usdcTransfersTo({ chainId: 8453, to, usdc, windowStart: "2027-01-05T14:40:00Z", windowEnd: "2027-01-05T16:00:00Z" });
    expect(r).toMatchObject({ ok: true, value: { transfers: [{ finalized: false }], windowFinalized: false } });
  }],
  ["CH-04", "服务商报错或超时：返回不可用，不计入", async () => {
    const s = S<{ getAssetTransfers: unknown }>("ch-provider-error");
    const base: Script = { "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } }, "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x20" } } } };
    const q = { chainId: 8453, to: "0x00000000000000000000000000000000000000b0", usdc: "0x00000000000000000000000000000000000000a1", windowStart: "2027-01-05T00:00:00Z", windowEnd: "2027-01-06T00:00:00Z" };
    const err = createChain(() => mockTransport({ ...base, "rpc alchemy_getAssetTransfers": { body: s.getAssetTransfers } }, at("2027-01-05T00:00:00Z")), { real: false });
    expect(await err.usdcTransfersTo(q)).toEqual({ ok: false, reason: "unavailable" });
    const timeout = createChain(() => mockTransport({ ...base, "rpc alchemy_getAssetTransfers": { timeout: true } }, at("2027-01-05T00:00:00Z")), { real: false });
    expect(await timeout.usdcTransfersTo(q)).toEqual({ ok: false, reason: "unavailable" });
  }],
  ["CH-05", "配置的合约不是 Circle 的原生 USDC：这条链不开放", () => {
    const s = S<{ config: { chainId: number; usdc: string }; circle: Record<string, string> }>("ch-usdc-not-circle");
    const config = { version: "receive-addresses.v1", chains: [{ name: "Base", chainId: s.config.chainId, usdc: s.config.usdc, receiveAddress: "0x00000000000000000000000000000000000000b0", open: true, finalityMinutes: 30 }] };
    const circle = Object.fromEntries(Object.entries(s.circle).map(([k, v]) => [Number(k), v]));
    expect(judgeChains(config, [{ chainId: 8453, available: true }], circle)[0]?.reason).toBe("usdc-not-circle-native");
    expect(CIRCLE_NATIVE_USDC[8453]).toMatch(/^0x833589/i);
  }],
  ["CH-06", "付款正好等于应付才算已付；少付金额不符并补付差额；早于付款单、地址或链不对也是金额不符、不核销；缺任何一项核实不了、不核销", () => {
    // 样例里的 value 是链上的原始整数；先像适配器一样换成 6 位小数的 USDC 金额再核对（审查返修 R1-F5）。
    // 第七轮审查 F2：链编号与 USDC 合约是核对的必填项（计划 2.9 Q8），样例没有这两项，按付款单的链（Base 原生 USDC）补上，两边相同；
    // 原来不补也判"已付"，正是这次修的缺口。
    type Sample = { payout: { to: string; amount: string; createdAt: string }; transfer: { to: string; value: string; blockTime: string } };
    const base = { chainId: 8453, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" };
    const asAdapter = (x: Sample) => ({ payout: { ...x.payout, ...base }, transfer: { ...x.transfer, ...base, value: hexToUsdc("0x" + BigInt(x.transfer.value).toString(16)) ?? "" } });
    const exact = asAdapter(S<Sample>("ch-payout-exact"));
    expect(exact.transfer.value).toBe("619.000000");
    expect(judgePayout(exact.payout, exact.transfer)).toBe("paid");
    const short = asAdapter(S<Sample>("ch-payout-short"));
    expect(judgePayout(short.payout, short.transfer)).toBe("mismatch");
    // 第六轮审查 F1 改正（协调者按"计划为准"定，计划 4.8 follow:payout-verify、docs/provider-variants.md CH-06"不满足就显示'金额不符'"）：
    // 第五轮把早于付款单、地址或链或币种不符、金额或时间读不出改成 rejected（回到 pending），与计划相反；改回 mismatch，
    // 并用 judgePayoutDetail 区分：少付（short）核销、生成补付单；其余 mismatch 不核销（applies: false）、不生成补付单。
    const before = asAdapter(S<Sample>("ch-payout-before-sheet"));
    expect(judgePayout(before.payout, before.transfer)).toBe("mismatch");
    expect(judgePayoutDetail(before.payout, before.transfer)).toEqual({ verdict: "mismatch", reason: "before-sheet", applies: false, topup: null });
    expect(judgePayout(exact.payout, { ...exact.transfer, value: "619.010000" })).toBe("overpaid");
    expect(judgePayoutDetail(exact.payout, { ...exact.transfer, value: "619.010000" })).toEqual({ verdict: "overpaid", reason: null, applies: true, topup: null });
    expect(judgePayoutDetail(exact.payout, exact.transfer)).toEqual({ verdict: "paid", reason: null, applies: true, topup: null });
    expect(judgePayoutDetail(short.payout, short.transfer)).toEqual({ verdict: "mismatch", reason: "short", applies: true, topup: "0.01" });
    // 原始整数不当作金额；时间读不出不当作晚于付款单（审查返修 R1-F5、R2-F11）：金额不符，都不核销。
    for (const [payout, transfer] of [
      [exact.payout, { ...exact.transfer, value: "619000000" }],
      [exact.payout, { ...exact.transfer, value: "619" }],
      [exact.payout, { ...exact.transfer, blockTime: "invalid" }],
      [{ ...exact.payout, createdAt: "invalid" }, exact.transfer],
    ] as const) {
      expect(judgePayout(payout, transfer)).toBe("mismatch");
      expect(judgePayoutDetail(payout, transfer)).toEqual({ verdict: "mismatch", reason: "unreadable", applies: false, topup: null });
    }
    // 收款地址不对、链不对、币种不对：金额不符，不核销。
    const wrongTo = { ...exact.transfer, to: "0x00000000000000000000000000000000000000cf" };
    expect(judgePayout(exact.payout, wrongTo)).toBe("mismatch");
    expect(judgePayoutDetail(exact.payout, wrongTo)).toMatchObject({ reason: "wrong-address", applies: false, topup: null });
    expect(judgePayout(exact.payout, { ...exact.transfer, usdc: base.usdc.toLowerCase() })).toBe("paid");
    expect(judgePayout(exact.payout, { ...exact.transfer, chainId: 42161 })).toBe("mismatch");
    expect(judgePayoutDetail(exact.payout, { ...exact.transfer, chainId: 42161 })).toMatchObject({ reason: "wrong-chain", applies: false });
    expect(judgePayout(exact.payout, { ...exact.transfer, usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" })).toBe("mismatch");
    expect(judgePayoutDetail(exact.payout, { ...exact.transfer, usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" })).toMatchObject({ reason: "wrong-token", applies: false });
    // 审查给的复现：付款单在 Base、转账在 Arbitrum，金额与地址都对、晚于付款单——金额不符。
    const to = "0x" + "1".repeat(40);
    expect(judgePayout({ to, chainId: 8453, usdc: base.usdc, amount: "1.00", createdAt: "2027-01-01T00:00:00Z" }, { to, chainId: 42161, usdc: base.usdc, value: "1.000000", blockTime: "2027-01-01T01:00:00Z" })).toBe("mismatch");
    // 少付仍是 mismatch（金额读得清、地址链币种都对、晚于付款单），而且核销、补付差额。
    expect(judgePayoutDetail(short.payout, short.transfer)).toMatchObject({ reason: "short", applies: true, topup: "0.01" });

    // 第七轮审查 F2：付款单或转账缺链编号、USDC 合约、收款地址、金额、时间里任何一项（或写法读不出），都核实不了——
    // 判 unreadable（金额不符、不核销、不生成补付单），不判已付、多付或少付。
    const unverifiable = { verdict: "mismatch", reason: "unreadable", applies: false, topup: null };
    // 审查给的复现：两边都没有链编号和 USDC 合约，其余都对。原来判已付并核销。
    const loose = (x: Record<string, unknown>) => x as never;
    expect(judgePayoutDetail(loose({ to, amount: "1.00", createdAt: "2027-01-01T00:00:00Z" }), loose({ to, value: "1.000000", blockTime: "2027-01-01T00:01:00Z" }))).toEqual(unverifiable);
    // 原来"一边有、一边没有"判 wrong-chain、wrong-token（第六轮），现在缺就是核实不了，不当作链或币种不对。
    const drop = (x: Record<string, unknown>, key: string) => loose(Object.fromEntries(Object.entries(x).filter(([k]) => k !== key)));
    for (const key of ["to", "chainId", "usdc", "amount", "createdAt"]) {
      expect(judgePayoutDetail(drop(exact.payout, key), exact.transfer), `付款单缺 ${key}`).toEqual(unverifiable);
      expect(judgePayoutDetail(drop(short.payout, key), short.transfer), `少付时付款单缺 ${key}`).toEqual(unverifiable);
    }
    for (const key of ["to", "chainId", "usdc", "value", "blockTime"]) {
      expect(judgePayoutDetail(exact.payout, drop(exact.transfer, key)), `转账缺 ${key}`).toEqual(unverifiable);
      expect(judgePayoutDetail(exact.payout, drop({ ...exact.transfer, value: "619.010000" }, key)), `多付时转账缺 ${key}`).toEqual(unverifiable);
    }
    // 在但读不出：空串、null、不是地址、链编号不是正整数、应付金额不是正的十进制数。
    for (const [label, payout, transfer] of [
      ["付款单收款地址空串", { ...exact.payout, to: "" }, exact.transfer],
      ["转账收款地址 null", exact.payout, { ...exact.transfer, to: null }],
      ["转账合约不是地址", exact.payout, { ...exact.transfer, usdc: "usdc" }],
      ["付款单链编号是字符串", { ...exact.payout, chainId: "8453" }, exact.transfer],
      ["转账链编号是 0", exact.payout, { ...exact.transfer, chainId: 0 }],
      ["转账链编号是小数", exact.payout, { ...exact.transfer, chainId: 8453.5 }],
      ["应付金额空串", { ...exact.payout, amount: "" }, exact.transfer],
      ["应付金额是 0", { ...exact.payout, amount: "0" }, exact.transfer],
      ["应付金额是负数", { ...exact.payout, amount: "-619" }, exact.transfer],
      ["应付金额是数字", { ...exact.payout, amount: 619 }, exact.transfer],
      ["付款单不是对象", null, exact.transfer],
    ] as const) {
      expect(judgePayoutDetail(loose(payout as never), loose(transfer as never)), label).toEqual(unverifiable);
      expect(judgePayout(loose(payout as never), loose(transfer as never)), label).toBe("mismatch");
    }
  }],
];

describe("docs/provider-variants.md 逐行离线测试", () => {
  for (const [id, title, fn] of cases) it(`${id} ${title}`, async () => { await fn(); });

  it("每一个没弃用的行都有测试，弃用的行没有测试", () => {
    const covered = cases.map(([id]) => id);
    expect([...new Set(covered)].sort()).toEqual([...doc.rows].sort());
    for (const d of doc.deprecated) expect(covered).not.toContain(d);
  });
});

afterAll(() => {
  const missing = doc.mustBreakOld.filter((n) => !used.has(n));
  if (missing.length) throw new Error('标明"旧解析会失败"的样例没进测试：' + missing.join("、"));
});
