import type { Queryable } from "./types";

// 预览 schema 槽位的三条规则（附录 B.4）：连接选择、每个事务绑定槽位、健康检查报告。
type Env = Record<string, string | undefined>;

export type ConnectionChoice = { source: "slot" | "shared"; url: string | undefined };

/** 规则 1：槽位模式下（integration 部署除外）只用 PREVIEW_SLOT_DATABASE_URL，没有就报错，不回落。 */
export function chooseWebConnection(env: Env = process.env): ConnectionChoice {
  if (slotsActive(env)) {
    if (!env.PREVIEW_SLOT_DATABASE_URL) throw new Error("PREVIEW_SCHEMA_MODE=slots 但没有 PREVIEW_SLOT_DATABASE_URL：不回落到共享测试库");
    return { source: "slot", url: env.PREVIEW_SLOT_DATABASE_URL };
  }
  return { source: "shared", url: env.DATABASE_URL };
}

export function slotsActive(env: Env = process.env): boolean {
  return env.PREVIEW_SCHEMA_MODE === "slots" && env.VERCEL_ENV === "preview" && env.VERCEL_GIT_COMMIT_REF !== "integration";
}

export function previewSchemaMode(env: Env = process.env): string {
  return env.PREVIEW_SCHEMA_MODE || "shared";
}

/** 规则 3：只列名称，不列值。 */
export function sharedDatabaseVars(env: Env = process.env): string[] {
  return ["DATABASE_URL", "WORKER_DATABASE_URL"].filter((name) => typeof env[name] === "string" && env[name] !== "");
}

const SLOT_NAME = /^pr_slot_\d{2}$/;
let cachedSlot: { sha: string; slot: string; generation: string } | null = null;

export type SlotBinding = { slot: string; generation: string };

/**
 * 规则 2：每个事务开头取共享咨询锁，在同一事务里重读登记行（恰好一行、ready），核对代际没变，再 set local search_path。
 * 读不到、不是 ready、代际变了一律抛错，不回落到共享测试库。
 */
export async function bindSlot(client: Queryable, sha: string | undefined): Promise<SlotBinding> {
  if (!sha) throw new Error("槽位模式需要 VERCEL_GIT_COMMIT_SHA");
  if (!cachedSlot || cachedSlot.sha !== sha) {
    const found = await client.query<{ slot: string; generation: string }>(
      "select slot, generation::text as generation from preview_slot_admin.slots where sha = $1",
      [sha],
    );
    const row = found.rows[0];
    if (found.rows.length !== 1 || !row || !SLOT_NAME.test(row.slot)) throw new Error("没有分配给这个提交的预览槽位");
    cachedSlot = { sha, slot: row.slot, generation: row.generation };
  }
  const { slot, generation } = cachedSlot;
  await client.query("select pg_advisory_xact_lock_shared(hashtextextended('preview-slot:' || $1, 0))", [slot]);
  const again = await client.query<{ state: string; generation: string }>(
    "select state, generation::text as generation from preview_slot_admin.slots where slot = $1 and sha = $2",
    [slot, sha],
  );
  const row = again.rows[0];
  if (again.rows.length !== 1 || !row) throw new Error("预览槽位已不属于这个提交");
  if (row.state !== "ready") throw new Error("预览槽位还没就绪");
  if (row.generation !== generation) throw new Error("预览槽位的代际变了");
  await client.query(`set local search_path to ${slot}, pg_catalog`);
  return { slot, generation };
}

/** 只给测试用：清掉缓存的槽位。 */
export function resetSlotCache(): void {
  cachedSlot = null;
}
