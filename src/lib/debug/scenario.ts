import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// 场景文件 e2e/fixtures/scenarios/<名字>.json（plan 3.1"诊断与测试入口"）：时钟、各 Mock 的返回、预置的上游数据、要跑的任务。
// 写法：
//   "@<名字>"            → 这次运行里固定的 UUID（按范围推导：并行的运行各用各的，互不冲突）；
//   "~clock"、"~clock+90m"、"~clock-25m"、"~clock+2d" → 相对场景时钟的 UTC 时刻；
//   "~ref:<前缀>@<名字>" → <前缀> 接上 "@<名字>" 推导出的 UUID（E1b 第二轮收尾，G2-g2-03：账本流水的关联单号
//                         redemption-settlement:<赎回编号> 这类"固定前缀 + 本次运行的编号"）。只认 "~ref:" 开头的写法，
//                         原有的 "R4:@proposal-1" 之类照旧是字面值，不会被改写；"@名字" 只能在末尾、只有一个；
//   extends：继承另一个场景（种子按表追加，mocks、data 深合并，steps 有就覆盖）。
const NAME = /^[a-z0-9][a-z0-9-]{1,60}$/;
const Step = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  clock: z.string().optional(),
  jobs: z.array(z.string().regex(/^[a-z]+\.[a-z0-9-]+$/)).default([]),
  mocks: z.record(z.string(), z.unknown()).optional(),
  seed: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  crashAt: z.string().optional(),
  /**
   * 这一步跑任务之前真的切换模式（地基返修收尾，a6 F30）：按顺序经 system-state.ts#transition 以 operator 身份切，
   * 与 set-mode.sh 走同一个入口；at 是这次切换记在状态事件里的时刻（场景值，默认这一步的时钟）。同一个运行里每步只切一次。
   */
  transitions: z.array(z.object({ kind: z.literal("mode").default("mode"), to: z.enum(["watch", "shadow", "trial", "live"]), at: z.string().optional() })).optional(),
  /**
   * 这一步代表进程重启（E1b 第二轮 G2-g5-03，notify:fallback 的 restart 步）：之前各步留在进程内存、模块变量里的东西都不能带进这一步，
   * 只有数据库和已登记的运行范围沿用。单元测试经 src/lib/testing/restart.ts#runStepsWithRestart 执行：跑这一步之前换一套新的模块
   * （vi.resetModules 后重新导入调试入口与全部任务），同一个测试库、同一个范围。调试入口（POST /api/debug/run）每次请求本来就重建
   * 适配器、时钟、规则和引用，但起不了新进程，所以部署上的锁定用例证明不了这一点，见 docs/wiring.md"任务名"一节。
   */
  restart: z.boolean().optional(),
});
const Variant = z.object({
  seed: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  mocks: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(Step).optional(),
  clock: z.string().optional(),
});
export const ScenarioSchema = z.object({
  name: z.string().regex(NAME),
  label: z.string().min(1),
  module: z.string(),
  extends: z.string().regex(NAME).optional(),
  clock: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  seed: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))).default({}),
  mocks: z.record(z.string(), z.unknown()).default({}),
  steps: z.array(Step).default([]),
  /** 同一个场景的几种变体（逐条缺一项之类）：运行时点名一个，种子追加、data 与 mocks 合并、steps 有就替换。每个变体用自己的运行编号跑。 */
  variants: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,40}$/), Variant).default({}),
});
/**
 * clockIsNow：场景（或点名的变体、继承来的父场景）的时钟写的是 "now"。第五轮审查 F2：只有固定时钟的场景，
 * e2e- 范围的网页写入才取步骤时钟（src/lib/contracts/web-clock.ts#webSubmittedAt）；"now" 的场景照旧由数据库 now() 写，动态码按真实时间核验。
 */
export type Scenario = z.infer<typeof ScenarioSchema> & { clock: string; clockIsNow?: boolean };
export type ScenarioStep = z.infer<typeof Step>;

export const SCENARIO_DIR = join(process.cwd(), "e2e/fixtures/scenarios");

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out as T;
}

/** 步骤的 Mock 覆盖到"请求键"这一层：同一个请求键的响应整条替换，不和场景里的那条合并。公链按链编号再分一层。 */
export function mergeMocks(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [adapter, scripts] of Object.entries(over)) {
    const prev = (out[adapter] ?? {}) as Record<string, unknown>;
    if (adapter === "chain" && scripts && typeof scripts === "object" && !Array.isArray(scripts)) {
      const merged: Record<string, unknown> = { ...prev };
      for (const [chainId, script] of Object.entries(scripts as Record<string, unknown>)) merged[chainId] = { ...((prev[chainId] ?? {}) as object), ...(script as object) };
      out[adapter] = merged;
    } else if (Array.isArray(scripts) || !scripts || typeof scripts !== "object") out[adapter] = scripts;
    else out[adapter] = { ...prev, ...(scripts as object) };
  }
  return out;
}

function readRaw(name: string): unknown {
  if (!NAME.test(name)) throw new ScenarioError("场景名不合规");
  try {
    return JSON.parse(readFileSync(join(SCENARIO_DIR, `${name}.json`), "utf8"));
  } catch {
    throw new ScenarioError(`没有这个场景：${name}`);
  }
}

export class ScenarioError extends Error {}

/** 场景时钟写 "now" 时取服务器当前时刻（到秒）：动态码按数据库生成的提交时间核验，这类场景要和真实时间对齐。 */
export function resolveClock(clock: string): string {
  if (clock !== "now") return clock;
  const d = new Date();
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

type Seed = Record<string, Array<Record<string, unknown>>>;

/**
 * 场景预置的行若写了 id，只许写 "@名字"（按范围推导成 UUID，见 scopedId）：表的主键只有 id，
 * 两个并行运行写同一个字面编号会互相冲突（plan 3.1"唯一键都包含 scope"，a4 审计 F5）。
 */
export function assertScopedIds(seed: Seed | undefined, where: string): void {
  for (const [table, rows] of Object.entries(seed ?? {})) {
    for (const row of rows) {
      if ("id" in row && !(typeof row.id === "string" && REF.test(row.id))) throw new ScenarioError(`${where}：${table} 的 id 要写成 "@名字"（按运行范围推导），不能写固定值`);
    }
  }
}

function assertScenarioIds(s: z.infer<typeof ScenarioSchema>): void {
  assertScopedIds(s.seed, s.name);
  for (const step of s.steps) assertScopedIds(step.seed, `${s.name}#${step.name}`);
  for (const [name, v] of Object.entries(s.variants)) {
    assertScopedIds(v.seed, `${s.name}@${name}`);
    for (const step of v.steps ?? []) assertScopedIds(step.seed, `${s.name}@${name}#${step.name}`);
  }
}

export function loadScenario(name: string, depth = 0): Scenario {
  if (depth > 3) throw new ScenarioError("场景继承太深");
  const parsed = ScenarioSchema.safeParse(readRaw(name));
  if (!parsed.success) throw new ScenarioError(`场景 ${name} 的格式不对：${parsed.error.issues[0]?.message ?? ""}`);
  const own = parsed.data;
  assertScenarioIds(own);
  if (own.name !== name) throw new ScenarioError(`场景文件名与 name 不一致：${name}`);
  if (!own.extends) {
    if (!own.clock) throw new ScenarioError(`场景 ${name} 没有时钟`);
    return { ...own, clock: resolveClock(own.clock), clockIsNow: own.clock === "now" };
  }
  const parent = loadScenario(own.extends, depth + 1);
  const seed: Scenario["seed"] = { ...parent.seed };
  for (const [table, rows] of Object.entries(own.seed)) seed[table] = [...(seed[table] ?? []), ...rows];
  return {
    ...own,
    clock: own.clock ? resolveClock(own.clock) : parent.clock,
    clockIsNow: own.clock ? own.clock === "now" : parent.clockIsNow === true,
    data: deepMerge(parent.data, own.data),
    seed,
    mocks: mergeMocks(parent.mocks, own.mocks),
    steps: own.steps.length ? own.steps : parent.steps,
    variants: { ...parent.variants, ...own.variants },
  };
}

/** 套用一个变体。 */
export function applyVariant(s: Scenario, variant: string | undefined): Scenario {
  if (!variant) return s;
  const v = s.variants[variant];
  if (!v) throw new ScenarioError(`场景 ${s.name} 没有变体 ${variant}`);
  const seed: Scenario["seed"] = { ...s.seed };
  for (const [table, rows] of Object.entries(v.seed ?? {})) seed[table] = [...(seed[table] ?? []), ...rows];
  return { ...s, clock: v.clock ? resolveClock(v.clock) : s.clock, clockIsNow: v.clock ? v.clock === "now" : s.clockIsNow === true, seed, data: deepMerge(s.data, v.data ?? {}), mocks: mergeMocks(s.mocks, v.mocks ?? {}), steps: v.steps ?? s.steps };
}

/** 按范围推导的稳定 UUID：同一次运行里同一个名字永远得到同一个编号。 */
export function scopedId(scope: string, ref: string): string {
  const h = createHash("sha256").update(`${scope}|${ref}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const REF = /^@[a-z0-9][a-z0-9-]{0,60}$/;
const PREFIXED_REF = /^~ref:([A-Za-z0-9_.:-]{1,80}?)(@[a-z0-9][a-z0-9-]{0,60})$/;
const CLOCK = /^~clock(?:([+-])(\d+)([smhd]))?$/;
const UNIT = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** 把场景里的 "@名字"、"~clock±n单位" 换成这次运行的值；refs 记下用到的名字。 */
export function resolveValues<T>(value: T, ctx: { scope: string; clock: string; refs: Record<string, string>; data?: Record<string, unknown> }): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const d = /^\$data:([A-Za-z0-9_]+)$/.exec(v);
      if (d && ctx.data && d[1] && d[1] in ctx.data) return ctx.data[d[1]];
      if (REF.test(v)) {
        const id = scopedId(ctx.scope, v);
        ctx.refs[v] = id;
        return id;
      }
      const p = PREFIXED_REF.exec(v);
      if (p && p[1] && p[2]) {
        const id = scopedId(ctx.scope, p[2]);
        ctx.refs[p[2]] = id;
        return `${p[1]}${id}`;
      }
      const m = CLOCK.exec(v);
      if (m) {
        const base = new Date(ctx.clock).getTime();
        const delta = m[1] ? (m[1] === "+" ? 1 : -1) * Number(m[2]) * UNIT[m[3] as keyof typeof UNIT] : 0;
        return new Date(base + delta).toISOString();
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/** 场景下拉框：名字与中文名。 */
export function listScenarios(names: string[]): Array<{ name: string; label: string }> {
  return names.flatMap((n) => {
    try {
      const s = loadScenario(n);
      return [{ name: s.name, label: s.label }];
    } catch {
      return [];
    }
  });
}
