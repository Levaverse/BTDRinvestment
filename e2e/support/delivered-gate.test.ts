import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { ALWAYS_RUN, alwaysRunOf, caseIdOf, SEGMENTS, segmentGrep, segmentsOf, shouldSkip } from "./delivered-gate";

// 第七轮审查 F4：地基的 spec 也受交付开关管（更严清单 S3），只有首页健康始终运行（附录 B.4）。
describe("交付开关的判定", () => {
  it("开关打开：哪条都不跳过", () => {
    for (const m of ["foundation", "console", "prices"]) expect(shouldSkip(m, true, `${m}:x 标题`)).toBe(false);
  });
  it("地基开关关着：首页健康照跑，其余地基用例跳过", () => {
    expect(shouldSkip("foundation", false, "foundation:home-health 以发起人身份登录后打开预览首页")).toBe(false);
    expect(shouldSkip("foundation", false, "foundation:login-owner 预览登录页三种身份")).toBe(true);
    expect(shouldSkip("foundation", false, "foundation:home-health-extra 不是同一个编号")).toBe(true);
  });
  it("业务板块开关关着：整份跳过，没有例外；也借不到地基的例外", () => {
    expect(shouldSkip("console", false, "console:auth 没登录")).toBe(true);
    expect(shouldSkip("console", false, "foundation:home-health 写在别的 spec 里")).toBe(true);
  });
  it("名单只有地基的首页健康，而且改不了", () => {
    expect(ALWAYS_RUN).toEqual({ foundation: ["foundation:home-health"] });
    expect(Object.isFrozen(ALWAYS_RUN) && Object.isFrozen(ALWAYS_RUN.foundation)).toBe(true);
  });
  it("编号取标题第一个空白之前的部分", () => {
    expect(caseIdOf("  foundation:home-health  以发起人")).toBe("foundation:home-health");
  });
});

// 第 9 轮审查 F1：计划第 7 节"分段做的板块（trading、follow、console），每段 PR 用 pnpm e2e --grep <这一段的编号> 跑这一段的锁定用例并贴出结果，
// 交付开关保持 false"。原来开关为 false 时整份跳过，连 --grep 显式选中的 console:bound 也跳过，分段 PR 贴不出结果。
const runner = (...args: string[]) => ["/usr/bin/node", "/repo/node_modules/@playwright/test/cli.js", "test", ...args];

describe("分段板块：开关关着时，命令行显式 --grep 选中的用例照跑（第 9 轮审查 F1）", () => {
  it("F1 console、follow、trading 用 --grep 选中本段编号时不跳过", () => {
    expect(shouldSkip("console", false, "console:bound 确认只对那一条建议有效", runner("--grep", "console:bound"))).toBe(false);
    expect(shouldSkip("follow", false, "follow:claim 认领", runner("--grep=follow:(claim|claim-once)"))).toBe(false);
    expect(shouldSkip("trading", false, "trading:buy 正常买入", runner("-g", "trading:(buy|cap)"))).toBe(false);
    expect(shouldSkip("trading", false, "trading:buy 正常买入", runner("-gtrading:buy"))).toBe(false);
  });
  it("F1 没有 --grep（CI 的全量 e2e、本机直接跑）时照旧整份跳过", () => {
    for (const m of ["console", "follow", "trading"]) {
      expect(shouldSkip(m, false, `${m}:auth 标题`, runner())).toBe(true);
      expect(shouldSkip(m, false, `${m}:auth 标题`)).toBe(true);
      expect(shouldSkip(m, false, `${m}:auth 标题`, runner("--project", "desktop", `e2e/acceptance/${m}.spec.ts`))).toBe(true);
    }
  });
  it("F1 只有 --grep-invert、空的 --grep、或 -- 之后的 --grep 不算显式选中", () => {
    expect(shouldSkip("console", false, "console:bound x", runner("--grep-invert", "console:auth"))).toBe(true);
    expect(shouldSkip("console", false, "console:bound x", runner("--grep-invert=console:auth"))).toBe(true);
    expect(shouldSkip("console", false, "console:bound x", runner("--grep", ""))).toBe(true);
    expect(shouldSkip("console", false, "console:bound x", runner("--grep="))).toBe(true);
    expect(shouldSkip("console", false, "console:bound x", runner("--grep"))).toBe(true);
    expect(shouldSkip("console", false, "console:bound x", runner("--", "--grep", "console:bound"))).toBe(true);
  });
  it("F1 例外只给计划第 7 节点名的三个分段板块：其余业务板块开关关着时加 --grep 也整份跳过，地基名单不变", () => {
    expect(Object.keys(SEGMENTS).sort()).toEqual(["console", "follow", "trading"]);
    for (const m of ["prices", "disclosures", "facts", "rules", "notify"]) {
      expect(shouldSkip(m, false, `${m}:x 标题`, runner("--grep", `${m}:x`))).toBe(true);
    }
    expect(shouldSkip("foundation", false, "foundation:login-owner x", runner("--grep", "foundation:login-owner"))).toBe(true);
    expect(shouldSkip("foundation", false, "foundation:home-health x", runner())).toBe(false);
    // 原型上的名字不算分段板块（板块 ID 的格式 ^[a-z][a-z0-9-]*$ 放得进 constructor）。
    expect(segmentsOf("constructor")).toBeUndefined();
    expect(alwaysRunOf("constructor")).toBeUndefined();
    expect(alwaysRunOf("foundation")).toEqual(["foundation:home-health"]);
    expect(shouldSkip("constructor", false, "constructor:x 标题", runner("--grep", "x"))).toBe(true);
  });
  it("F1 分段表照计划 4.5、4.6、console 节逐段抄写：段数、每段条数与计划一致", () => {
    expect(SEGMENTS.trading.map((s) => s.length)).toEqual([8, 9, 11]);
    expect(SEGMENTS.follow.map((s) => s.length)).toEqual([7, 5, 7]);
    expect(SEGMENTS.console.map((s) => s.length)).toEqual([13, 6]);
    expect(SEGMENTS.console[1]).toEqual(["follower-approve", "assign-transfer", "moved-in", "end-follow", "payout-mark", "payout-readdress"].map((x) => `console:${x}`));
    expect(SEGMENTS.trading[0]).toEqual(["buy", "cap", "guards", "stale-evidence", "partial", "shadow", "expiry", "paused"].map((x) => `trading:${x}`));
    expect(SEGMENTS.follow[1]).toEqual(["receive-page", "claim", "claim-once", "moved-in", "lock"].map((x) => `follow:${x}`));
    expect(Object.isFrozen(SEGMENTS) && Object.values(SEGMENTS).every((v) => Object.isFrozen(v) && v.every((s) => Object.isFrozen(s)))).toBe(true);
  });
  it("F1 分段表覆盖登记里这三个板块的每一条锁定用例，各段不重叠，没有登记外的编号", () => {
    const registry = JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Array<{ id: string; module: string }> };
    for (const [m, segments] of Object.entries(SEGMENTS)) {
      const flat = segments.flat();
      expect(new Set(flat).size).toBe(flat.length);
      expect([...flat].sort()).toEqual(registry.cases.filter((c) => c.module === m).map((c) => c.id).sort());
    }
  });
  it("F1 segmentGrep 给出能直接贴进 --grep 的本段正则：只选中本段，不误选同前缀的别段编号", () => {
    for (const [m, segments] of Object.entries(SEGMENTS)) {
      const all = segments.flat();
      segments.forEach((segment, index) => {
        const re = new RegExp(segmentGrep(m, index + 1));
        for (const id of all) expect(re.test(`${id} 标题`)).toBe(segment.includes(id));
      });
    }
    // 同前缀：trading:trial 与 trading:trial-partial、follow:claim 与 follow:claim-once 分在同一段或不同段都不能互相带上。
    expect(new RegExp(segmentGrep("trading", 3)).test("trading:trial-gate x")).toBe(true);
    expect(() => segmentGrep("prices", 1)).toThrow();
    expect(() => segmentGrep("trading", 4)).toThrow();
  });
});

/** 让 ./delivered 读到的交付开关由测试指定（只换 e2e/acceptance/delivered/<板块>.json 这几份，别的文件照常读）。 */
function flags(values: Record<string, boolean>): void {
  vi.doMock("node:fs", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs")>();
    const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
      const m = /[\\/]e2e[\\/]acceptance[\\/]delivered[\\/]([a-z][a-z0-9-]*)\.json$/.exec(String(path));
      if (m && m[1] && m[1] in values) return JSON.stringify({ delivered: values[m[1]] });
      return (fs.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync;
    return { ...fs, default: { ...fs, readFileSync }, readFileSync };
  });
}

describe("skipUnlessDelivered 对分段板块的接线（第 9 轮审查 F1）", () => {
  it("F1 开关关着时登记一个回调式跳过：在用例里读运行器的命令行，--grep 选中就照跑，没有就跳过；不会在加载时一律跳过", async () => {
    vi.resetModules();
    const calls: unknown[][] = [];
    let argv: string[] = [];
    vi.doMock("./fixtures", () => ({
      test: {
        skip: (...args: unknown[]) => calls.push(args),
        beforeEach: () => {
          throw new Error("分段板块不该用 beforeEach（会让本 spec 的 beforeAll 先跑）");
        },
        info: () => ({ title: "console:bound 确认只对那一条建议有效", config: { argv } }),
      },
    }));
    // E1b 第二轮收尾：开关的值由测试自己给（console 关着），不读仓库里的 console.json，console 交付后这条照样成立。
    flags({ console: false });
    const { skipUnlessDelivered } = await import("./delivered");
    skipUnlessDelivered("console");
    expect(calls).toHaveLength(1);
    const [condition, reason] = calls[0] as [unknown, string];
    expect(condition).not.toBe(true);
    expect(typeof condition).toBe("function");
    expect(reason).toContain("console");
    argv = runner("--grep", "console:bound");
    expect((condition as () => boolean)()).toBe(false);
    argv = runner();
    expect((condition as () => boolean)()).toBe(true);
    vi.doUnmock("./fixtures");
    vi.doUnmock("node:fs");
  });
  it("F1 不分段的业务板块照旧在加载时整份跳过（布尔条件）", async () => {
    vi.resetModules();
    const calls: unknown[][] = [];
    vi.doMock("./fixtures", () => ({ test: { skip: (...args: unknown[]) => calls.push(args) } }));
    flags({ prices: false });
    const { skipUnlessDelivered } = await import("./delivered");
    skipUnlessDelivered("prices");
    expect(calls).toEqual([[true, expect.stringContaining("prices")]]);
    vi.doUnmock("./fixtures");
    vi.doUnmock("node:fs");
  });
  it("开关打开时：分段板块什么都不登记，不分段的板块登记的跳过条件为 false（E1b 第二轮收尾，与仓库里的开关值无关）", async () => {
    vi.resetModules();
    const calls: unknown[][] = [];
    vi.doMock("./fixtures", () => ({ test: { skip: (...args: unknown[]) => calls.push(args) } }));
    flags({ console: true, prices: true });
    const { skipUnlessDelivered } = await import("./delivered");
    skipUnlessDelivered("console");
    expect(calls).toEqual([]);
    skipUnlessDelivered("prices");
    expect(calls).toEqual([[false, expect.stringContaining("prices")]]);
    vi.doUnmock("./fixtures");
    vi.doUnmock("node:fs");
  });
});
