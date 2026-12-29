import { Secret, TOTP } from "otpauth";

// e2e 范围用的合成动态码密钥（只在测试场景里，与 e2e/fixtures/scenarios/console-*.json 的 data.totpSecret 相同；live 用 runner 上的 TOTP_SECRET）。
export const E2E_TOTP_SECRET = "KRUGS4ZANFZSAYJAONUW45DIMV2GSYZAONSWG4TFOQ";

const totp = new TOTP({ secret: Secret.fromBase32(E2E_TOTP_SECRET), digits: 6, period: 30, algorithm: "SHA1" });

/** 某一时刻的动态码（默认现在）；offsetSeconds 为负表示更早的时刻。 */
export function code(offsetSeconds = 0): string {
  return totp.generate({ timestamp: Date.now() + offsetSeconds * 1000 });
}

export const TOTP_PERIOD_MS = 30_000;

/** 某一时刻所在的 30 秒周期编号（与 totp_uses.period 同一口径：Unix 毫秒 ÷ 30000 取整）。 */
export function periodOf(at: number): number {
  return Math.floor(at / TOTP_PERIOD_MS);
}

type SequenceClock = { now?: () => number; sleep?: (ms: number) => Promise<void> };

/**
 * 同一条用例里要提交不止一条、每条都要核验通过的指令时用（第 10 轮审查 F1）。
 * plan 4.6：核验时"占用这个周期（唯一约束）"，totp_uses 是 unique (scope, period)；两条指令用同一周期的码，后一条必然被拒。
 * 所以每次只发一个这条用例还没用过、并且比用过的都晚的周期的码，候选只有"现在这个周期"和"下一个周期"
 * （plan 4.6 按提交时间前后各容许一个 30 秒周期，取码到提交之间不超过一个周期就都在容许范围里）；
 * 两个都不能用时等到下一个周期开始再取。周期严格递增，按"不接受不晚于上次的周期"实现的核验也照样通过。
 */
export function totpSequence(clock: SequenceClock = {}): { next(): Promise<string>; periods(): number[] } {
  const now = clock.now ?? (() => Date.now());
  const sleep = clock.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const used: number[] = [];
  return {
    async next() {
      for (;;) {
        const at = now();
        const current = periodOf(at);
        const last = used.length ? Math.max(...used) : -Infinity;
        const free = [current, current + 1].find((p) => p > last);
        if (free !== undefined) {
          used.push(free);
          return totp.generate({ timestamp: free * TOTP_PERIOD_MS });
        }
        await sleep((current + 1) * TOTP_PERIOD_MS - at + 50);
      }
    },
    periods: () => [...used],
  };
}

/** 一个肯定不对的码（与现在前后各两个周期的码都不同）。 */
export function wrongCode(): string {
  const near = new Set([-60, -30, 0, 30, 60].map((s) => code(s)));
  for (let i = 0; i < 1000; i++) {
    const c = String(100000 + ((i * 7919) % 900000));
    if (!near.has(c)) return c;
  }
  return "000000";
}
