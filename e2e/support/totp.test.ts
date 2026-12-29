import { readdirSync, readFileSync } from "node:fs";
import { Secret, TOTP } from "otpauth";
import { describe, expect, it } from "vitest";
import { code, E2E_TOTP_SECRET, periodOf, TOTP_PERIOD_MS, totpSequence } from "./totp";

// 第 10 轮审查 F1：同一条锁定用例里两条要核验通过的指令不能用同一个周期的码（plan 4.6"占用这个周期（唯一约束）"，totp_uses unique (scope, period)）。
const verifier = new TOTP({ secret: Secret.fromBase32(E2E_TOTP_SECRET), digits: 6, period: 30, algorithm: "SHA1" });
/** 按 plan 4.6 的口径核验：提交时刻前后各容许一个周期；返回码所在的周期，不通过返回 null。 */
const matchedPeriod = (token: string, submittedAt: number): number | null => {
  const delta = verifier.validate({ token, timestamp: submittedAt, window: 1 });
  return delta === null ? null : periodOf(submittedAt) + delta;
};
const at = (iso: string) => Date.parse(iso);

describe("totpSequence", () => {
  it("回执里的时刻（2027-01-05 15:00:10Z）连取两个码：周期不同、递增，按提交时刻都能核验通过（旧写法两次 code() 是同一个码）", async () => {
    const t = at("2027-01-05T15:00:10Z");
    const realNow = Date.now;
    Date.now = () => t;
    try {
      expect(code()).toBe(code());
    } finally {
      Date.now = realNow;
    }
    const seq = totpSequence({ now: () => t, sleep: async () => {} });
    const a = await seq.next();
    const b = await seq.next();
    expect(a).not.toBe(b);
    const [pa, pb] = seq.periods();
    expect(pb).toBeGreaterThan(pa ?? Infinity);
    expect(matchedPeriod(a, t)).toBe(pa);
    expect(matchedPeriod(b, t)).toBe(pb);
  });

  it("跨过周期边界取码：第二个取新周期的码，不往回取；离提交不到一个周期都能核验", async () => {
    let t = at("2027-01-05T15:00:29.990Z");
    const seq = totpSequence({ now: () => t, sleep: async () => {} });
    const a = await seq.next();
    t = at("2027-01-05T15:00:30.010Z");
    const b = await seq.next();
    expect(seq.periods()).toEqual([periodOf(at("2027-01-05T15:00:29.990Z")), periodOf(t)]);
    expect(matchedPeriod(a, t + 5_000)).toBe(seq.periods()[0]);
    expect(matchedPeriod(b, t + 5_000)).toBe(seq.periods()[1]);
  });

  it("现在和下一个周期都用过了：等到下一个周期开始再取，不发已占用的周期", async () => {
    let t = at("2027-01-05T15:00:10Z");
    const waits: number[] = [];
    const seq = totpSequence({
      now: () => t,
      sleep: async (ms) => {
        waits.push(ms);
        t += ms;
      },
    });
    await seq.next();
    await seq.next();
    const c = await seq.next();
    expect(waits).toHaveLength(1);
    const ps = seq.periods();
    expect(new Set(ps).size).toBe(3);
    expect(ps).toEqual([...ps].sort((x, y) => x - y));
    expect(matchedPeriod(c, t)).toBe(ps[2]);
    expect(t).toBeGreaterThanOrEqual(((ps[0] ?? 0) + 1) * TOTP_PERIOD_MS);
  });
});

/**
 * 一条用例里直接取"现在这个周期"的码 code() 的次数（注释行不算；wrongCode()、codes.next() 不算；
 * code(-120) 这类带偏移的是故意过期或按场景时钟取的码，不占用现在的周期，也不算）。
 */
function bareCodeCalls(block: string): number {
  const code = block
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  return [...code.matchAll(/(?<![A-Za-z0-9_.$])code\(\s*\)/g)].length;
}

describe("锁定用例里的动态码（第 10 轮审查 F1 举一反三）", () => {
  const dir = new URL("../acceptance/", import.meta.url);
  const blocks = readdirSync(dir)
    .filter((f) => f.endsWith(".spec.ts"))
    .flatMap((f) =>
      readFileSync(new URL(f, dir), "utf8")
        .split(/\ntest\(/)
        .slice(1)
        .map((b) => ({ file: f, name: b.slice(1, b.indexOf(" ")), body: b })),
    );

  it("守卫本身认得出旧写法：follower-approve 旧版本批准、撤销各一次 code()", () => {
    const old = `"console:follower-approve x", async () => {\n  await fillSecret(a, code());\n  await fillSecret(b, code());\n  expect(wrongCode()).toBeTruthy();\n  await fillSecret(c, await codes.next());\n});`;
    expect(bareCodeCalls(old)).toBe(2);
  });

  it("每条用例最多直接调用一次 code()；要提交几条核验通过的指令时改用 totpSequence", () => {
    expect(blocks.length).toBeGreaterThan(0);
    const offenders = blocks.filter((b) => bareCodeCalls(b.body) > 1).map((b) => `${b.file} ${b.name}`);
    expect(offenders).toEqual([]);
  });

  it("follower-approve（批准、撤销）和 payout-mark（提交付款凭证、人工结清）两条指令的码都从同一个序列取", () => {
    for (const name of ["console:follower-approve", "console:payout-mark"]) {
      const b = blocks.find((x) => x.name === name);
      expect(b, name).toBeDefined();
      expect(b?.body).toContain("totpSequence()");
      expect([...(b?.body ?? "").matchAll(/await codes\.next\(\)/g)].length, name).toBe(2);
    }
  });
});
