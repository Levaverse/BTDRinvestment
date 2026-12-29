import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { cleanShadowDays, readDelivered, SHADOW_DAY_JOBS } from "./evidence";

describe("交付开关（审查返修 R1-F10/R2-F2）", () => {
  it("仓库里的开关是 {\"delivered\": …} 对象：foundation 判为已交付，其余为未交付", () => {
    const d = readDelivered(join(process.cwd(), "e2e/acceptance/delivered"));
    expect(d.foundation).toBe(true);
    expect(d.prices).toBe(false);
    expect(Object.keys(d).sort()).toHaveLength(9);
  });
  it("只认 delivered 正好为 true；裸 true、字符串、坏 JSON、未登记的板块名都不算", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivered-"));
    try {
      writeFileSync(join(dir, "prices.json"), "true");
      writeFileSync(join(dir, "facts.json"), '{"delivered": "true"}');
      writeFileSync(join(dir, "rules.json"), "{bad");
      writeFileSync(join(dir, "trading.json"), '{"delivered": true}');
      writeFileSync(join(dir, "other.json"), '{"delivered": true}');
      expect(readDelivered(dir)).toEqual({ prices: false, facts: false, rules: false, trading: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("连续正常的 shadow 交易日（审查返修 R1-F11/R2-F3）", () => {
  let db: TestDb;
  // 2027-01-04（周一）切到 shadow；"现在"是 2027-01-08（周五），可算的是 01-05、01-06、01-07 三个交易日。
  const SHADOW_AT = "2027-01-04T15:00:00Z";
  const NOW = new Date("2027-01-08T15:00:00Z");
  const DAYS = ["2027-01-05", "2027-01-06", "2027-01-07"];
  let n = 0;
  const scope = () => `e2e-shadow-${++n}`;
  const owner = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_migrator", fn);
  const shadowSince = (s: string) =>
    owner((q) => q.query("insert into state_events (scope, produced_by, kind, from_value, to_value, reason, actor, at) values ($1, 'fixture', 'mode', 'watch', 'shadow', 'x', 'operator', $2)", [s, SHADOW_AT]));
  const run = (s: string, day: string, job: string, status = "ok", expected = true) =>
    owner((q) =>
      q.query(
        "insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, finished_at) values ($1, 'fixture', $2, $3, $4, $5, $6, $7)",
        [s, `${day}T23:00:00Z`, `c-${day}-${job}`, job, expected, status, status === "pending" ? null : `${day}T23:05:00Z`],
      ),
    );
  const fullDay = async (s: string, day: string) => {
    for (const job of SHADOW_DAY_JOBS) await run(s, day, job);
  };

  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("停机三天、一条任务记录都没有：0 天（旧实现算作 3 天）", async () => {
    const s = scope();
    await shadowSince(s);
    expect(await owner((q) => cleanShadowDays(q, s, NOW))).toBe(0);
  });

  it("每天三个日常任务都成功：3 天", async () => {
    const s = scope();
    await shadowSince(s);
    for (const d of DAYS) await fullDay(s, d);
    expect(await owner((q) => cleanShadowDays(q, s, NOW))).toBe(3);
  });

  it("缺一个日常任务、有失败、有漏跑（应跑停在 pending）或有自动暂停的那天都会截断", async () => {
    const missing = scope();
    await shadowSince(missing);
    await fullDay(missing, DAYS[2] as string);
    await run(missing, DAYS[1] as string, "prices.daily");
    await run(missing, DAYS[1] as string, "rules.decide");
    expect(await owner((q) => cleanShadowDays(q, missing, NOW))).toBe(1);

    const pending = scope();
    await shadowSince(pending);
    for (const d of DAYS) await fullDay(pending, d);
    await run(pending, DAYS[2] as string, "notify.heartbeat", "pending");
    expect(await owner((q) => cleanShadowDays(q, pending, NOW))).toBe(0);

    const paused = scope();
    await shadowSince(paused);
    for (const d of DAYS) await fullDay(paused, d);
    await owner((q) => q.query("insert into state_events (scope, produced_by, kind, to_value, reason, actor, at) values ($1, 'fixture', 'pause', 'buy', 'x', 'auto', $2)", [paused, `${DAYS[1]}T20:00:00Z`]));
    expect(await owner((q) => cleanShadowDays(q, paused, NOW))).toBe(1);

    const failed = scope();
    await shadowSince(failed);
    for (const d of DAYS) await fullDay(failed, d);
    await run(failed, DAYS[2] as string, "disclosures.scan", "failed");
    expect(await owner((q) => cleanShadowDays(q, failed, NOW))).toBe(0);
  });

  it("没切过 shadow：0 天", async () => {
    expect(await owner((q) => cleanShadowDays(q, scope(), NOW))).toBe(0);
  });
});
