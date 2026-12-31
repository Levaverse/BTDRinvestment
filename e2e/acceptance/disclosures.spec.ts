import { skipUnlessDelivered } from "../support/delivered";
import { fixtureDocument, sha256Hex } from "../support/fixture-docs";
import { expect, test } from "../support/fixtures";

skipUnlessDelivered("disclosures");

// disclosures 的锁定验收（docs/plan.md 4.2）。产物由任务 disclosures.scan、disclosures.inbox 写入（produced_by 必须等于它们）。
const A1 = "0001899123-27-000011";
const A2 = "0001899123-27-000012";
type Row = Record<string, unknown>;

test("disclosures:dedupe 场景新披露：同一份出现两次只记一条，正文和附件都保存，有原文哈希", async ({ run }) => {
  await run.scenario("disclosures-new");
  // 独立审查 r2 F2：同一份披露重复导入时原文哈希不变、只存一份。先记下第一次导入后的那一份，再导入第二次比。
  const firstImport = (await run.rows("disclosures")).filter((d) => d.accession === A1);
  expect(firstImport).toHaveLength(1);
  await run.scenario("disclosures-new", { attempt: 2 });
  const filings = (await run.rows("disclosures")).filter((d) => d.accession === A1);
  expect(filings).toHaveLength(1);
  expect(filings[0]).toMatchObject({ complete: true, form: "6-K", produced_by: "disclosures.scan" });
  // 最终审查 r16 F3：哈希不能是空串的 SHA-256（e3b0c442…b855）。只存了空串时哈希就是它，不算"有原文哈希"（计划 4.2）。
  // 最终审查 r17 F4（收紧上一条，不放松）：只排除空串哈希时，全零之类的占位哈希、任意非空正文也能过。改为核对就是夹具返回的那一份：
  // 原文哈希等于主文件（夹具 submissions 的 primaryDocument，synthetic6k.htm）原样内容的 SHA-256（这半条已由下面的独立审查 r2 F2 去掉）；
  // 每份文件的 sha256 等于夹具返回的原样内容的 SHA-256，正文长度（调试读回写成 [redacted:<长度>]）等于它的长度。
  // 下面是夹具 e2e/fixtures/scenarios/disclosures-new.json 给 A1 返回的两份文件（rawBody 原样）的 SHA-256 与长度；
  // 夹具改了这里跟着改，src/lib/testing/disclosures-dedupe-content.test.ts 核对两边一致。
  const fixtureDocs = new Map([
    ["synthetic6k.htm", { sha256: "01f4b3790510b2a1ee5b8521d400b7225825b50e2ff5960999e928a3e35fd208", length: 83 }],
    ["ex99-1.htm", { sha256: "47eb2b7cfe1d7bf216ac271222cc19546eb1698aad89a85c99a1fe32f6bfce1e", length: 96 }],
  ]);
  // 审查 r1 F3（地基修订 r17 之后，换做法，不放松）：只看 sha256 字段和正文长度时，存一份同长度的占位正文、sha256 字段照抄夹具的哈希也能过。
  // 改为在用例里按夹具原文（rawBody 原样）现算 SHA-256，和保存下来的正文本身的内容哈希比：调试读回把 disclosure_documents.body 写成
  // [redacted:<长度>:sha256=<库里存的正文按 UTF-8 算的 SHA-256>]（src/lib/debug/redact.ts），这个哈希由读回按存下的正文现算，不取 sha256 字段。
  // 每份文件的 sha256 字段也和现算的比；上面写死的值只作对照，现算的和它不一致就是夹具改了，用例跟着改。
  // 独立审查 r2 F2（改正 r17 F4 的一半，不放松正文与附件那一半）：计划 4.2 和 main 上的变更单都没规定原文哈希（Disclosure.sourceHash）按哪份内容算，
  // 去掉"等于主文件哈希"的断言；改为原文哈希是 64 位十六进制（仍排除空串的 SHA-256，r16 F3），同一份重复导入时不变、只存一份（上面两次读回）。
  expect(String(filings[0]?.source_hash)).toMatch(/^(?!e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855$)[0-9a-f]{64}$/);
  expect(filings[0]?.source_hash).toBe(firstImport[0]?.source_hash);
  const docs = (await run.rows("disclosure_documents")).filter((d) => d.accession === A1);
  expect(docs.map((d) => d.name).sort()).toEqual(["ex99-1.htm", "synthetic6k.htm"]);
  for (const d of docs) {
    expect(d).toMatchObject({ complete: true, produced_by: "disclosures.scan" });
    const want = fixtureDocs.get(String(d.name));
    expect(d.sha256, String(d.name)).toBe(want?.sha256);
    const raw = fixtureDocument("disclosures-new", A1, String(d.name));
    expect({ sha256: sha256Hex(raw), length: raw.length }, String(d.name)).toEqual(want);
    expect(d.sha256, String(d.name)).toBe(sha256Hex(raw));
    expect(d.body, String(d.name)).toBe(`[redacted:${raw.length}:sha256=${sha256Hex(raw)}]`);
  }
});

test("disclosures:ir-missing 场景邮件先到：IR 邮件有而 EDGAR 24 小时内没有，产生一条提醒，不影响买卖判断", async ({ run }) => {
  // 第 8 轮审查 F3：原来只跑完整个场景、看结束时有一条提醒——24 小时内就提醒了已补披露的邮件（<ir-0002>）、却漏掉真正超时的那封（<ir-0001>）也能过。
  // 场景本来就分两步：early（时钟 −70h）时 <ir-0002> 才到 10 小时、EDGAR 还没有对应的 6-K，不到 24 小时，必须没有提醒；
  // main 时 EDGAR 已有 <ir-0002> 到达后 18 小时的 6-K（24 小时内补上了，不提醒），<ir-0001> 到了 25 小时 EDGAR 仍没有，提醒它、只提醒一次。
  // 哪一封靠 params.messageId 认（docs/wiring.md"场景约定·漏读提醒"）。
  const missed = async () => (await run.rows("notifications")).filter((n) => n.template === "disclosure-missed");
  await run.scenario("disclosures-ir-first", { step: "early" });
  expect(await missed()).toHaveLength(0);
  expect((await run.jobIn("early", "disclosures.inbox")).status).not.toBe("crashed");
  await run.scenario("disclosures-ir-first", { step: "main" });
  const notes = await missed();
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ produced_by: "disclosures.inbox", recipient: "owner" });
  expect((notes[0]?.params as Record<string, unknown> | undefined)?.messageId).toBe("<ir-0001@example.com>");
  expect(notes.some((n) => (n.params as Record<string, unknown> | undefined)?.messageId === "<ir-0002@example.com>")).toBe(false);
  // 再跑一次 main 不重复提醒（同一事件键只有一条）。
  await run.scenario("disclosures-ir-first", { step: "main", attempt: 2 });
  expect(await missed()).toHaveLength(1);
  expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
  expect(await run.rows("state_events")).toEqual([]);
});

test("disclosures:unread-pause 场景连续读不到：第 3 个交易日停买并通知一次", async ({ run }) => {
  for (const step of ["day-1", "day-2"]) await run.scenario("disclosures-unreadable", { step });
  expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
  await run.scenario("disclosures-unreadable", { step: "day-3" });
  await run.scenario("disclosures-unreadable", { step: "day-3-again" });
  expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  expect((await run.rows("state_events")).filter((e) => e.to_value === "buy" && e.produced_by === "disclosures.scan")).toHaveLength(1);
  expect((await run.rows("notifications")).filter((n) => n.template === "data-unavailable" && n.produced_by === "disclosures.scan")).toHaveLength(1);
});

test("disclosures:resume 场景中断后重跑：补齐漏掉的，不重复", async ({ run }) => {
  await run.scenario("disclosures-resume", { step: "interrupted" });
  expect((await run.rows("disclosures")).find((d) => d.accession === A2)?.complete).not.toBe(true);
  await run.scenario("disclosures-resume", { step: "rerun" });
  const filings = await run.rows("disclosures");
  expect(filings.map((d) => d.accession).sort()).toEqual([A1, A2]);
  expect(filings.every((d) => d.complete === true && d.produced_by === "disclosures.scan")).toBe(true);
  const docs = await run.rows("disclosure_documents");
  expect(docs).toHaveLength(4);
  // 地基返修 a5 F30：四个附件产物都由 disclosures.scan 写入、都读全了。
  expect(docs.every((d) => d.produced_by === "disclosures.scan" && d.complete === true)).toBe(true);
  expect(new Set(docs.map((d) => `${String(d.accession)}/${String(d.name)}`)).size).toBe(4);
});

test("disclosures:scan-receipt 场景买入前扫描：写下扫描时间、是否完整、最新披露编号；有一份没读全，就记为不完整", async ({ run }) => {
  await run.scenario("disclosures-pre-buy-scan");
  const [receipt] = await run.rows("scan_receipts");
  expect(receipt).toMatchObject({ complete: true, latest_accession: A2, produced_by: "disclosures.scan" });
  expect(new Date(String(receipt?.scanned_at)).toISOString()).toBe("2027-01-06T14:30:00.000Z");

  const partial = await run.child("partial");
  await partial.scenario("disclosures-pre-buy-scan", { variant: "unreadable-exhibit" });
  expect((await partial.rows("scan_receipts"))[0]).toMatchObject({ complete: false, produced_by: "disclosures.scan" });
  expect((await partial.rows("disclosures")).find((d) => d.accession === A2)).toMatchObject({ complete: false });
});

test("disclosures:blocked-page 场景被拦截：返回网页而不是文件，算读取失败，不解析", async ({ run }) => {
  await run.scenario("disclosures-blocked");
  const filing = (await run.rows("disclosures")).find((d) => d.accession === A1);
  expect(filing).toMatchObject({ complete: false, produced_by: "disclosures.scan" });
  const primary = (await run.rows("disclosure_documents")).find((d: Row) => d.name === "synthetic6k.htm");
  expect(primary?.complete ?? false).toBe(false);
  expect(primary?.body ?? null).toBeNull();
  expect(await run.rows("facts")).toEqual([]);
});

test("disclosures:incomplete 场景附件缺失：标没读全，下一轮重试，读全之前不交给取数", async ({ run }) => {
  await run.scenario("disclosures-attachment-missing", { step: "first" });
  expect((await run.rows("disclosures")).find((d) => d.accession === A1)).toMatchObject({ complete: false });
  expect((await run.job("disclosures.scan")).status).not.toBe("crashed");
  // 收尾返修（a7 F4）：扫描回执是交给下游的门槛（plan 2.6 第 5 项、4.2），没读全的那一轮回执必须记 complete: false，读全之后才是 true。
  const latestReceipt = async () =>
    (await run.rows("scan_receipts"))
      .filter((r) => r.produced_by === "disclosures.scan")
      .sort((x, y) => Date.parse(String(x.scanned_at)) - Date.parse(String(y.scanned_at)) || Date.parse(String(x.created_at)) - Date.parse(String(y.created_at)))
      .at(-1);
  expect(await latestReceipt()).toMatchObject({ complete: false });
  await run.scenario("disclosures-attachment-missing", { step: "retry" });
  const filing = (await run.rows("disclosures")).find((d) => d.accession === A1);
  expect(filing).toMatchObject({ complete: true, produced_by: "disclosures.scan" });
  expect((await run.rows("disclosure_documents")).filter((d) => d.accession === A1 && d.complete === true)).toHaveLength(2);
  expect(await latestReceipt()).toMatchObject({ complete: true });
});
