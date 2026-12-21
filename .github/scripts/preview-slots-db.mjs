// 预览 schema 槽位的数据库层（M5 3.2 第 2 步）：登记表读写、槽位重建与清空。生命周期决策在 preview-slots.mjs（纯函数），这里只落地。
// 导入无副作用：不读环境变量、不起子进程、不读写文件、不连库；pg 在 connectPreview 里才加载（可注入，测试用假客户端）。
//
// 身份与范围：本文件只用 preview_migrator 连接（connectPreview 不接受 target 或任何别的身份），它碰不到共享测试库与生产范围（assertPreviewIsolation 逐项核对）。
// 槽位 schema（pr_slot_NN）与登记 schema（preview_slot_admin）由维护者用管理员角色一次性建好（preview-slots-admin.sql）；这里只在槽位里建表、删表，读写登记表。
//
// 锁（取锁顺序固定，不会成环）：
//   登记表锁  pg_advisory_xact_lock(hashtextextended('preview-slots-registry', 0))      applyPlan 持有，串行化所有登记表改动；
//   槽位锁    pg_advisory_xact_lock(hashtextextended('preview-slot:' || slot, 0))       rebuildSlot、wipeSlot 排他持有；应用在每个事务里持共享锁（地基代码，B.4）；
//   登记行锁  select … for update                                                       rebuildSlot、wipeSlot 在槽位锁之后取。
// applyPlan 先取登记表锁，再改登记行；它从不等槽位锁。
import { PROVIDER_PUBLIC_ROLES, assertTables, checkSeed, databaseClientConfig, migrationTimeouts, safeMigration } from "./migrate-schema.mjs";

export const PREVIEW_MIGRATOR = "preview_migrator";
export const PREVIEW_RUNTIME_ROLES = Object.freeze(["preview_web", "preview_worker"]);
export const PREVIEW_ROLES = Object.freeze([PREVIEW_MIGRATOR, ...PREVIEW_RUNTIME_ROLES]);
export const REGISTRY_SCHEMA = "preview_slot_admin";
// 预览身份不得碰的范围：共享测试库、生产、两个备份 schema。
export const FORBIDDEN_SCHEMAS = Object.freeze(["business_test", "business_prod", "business_test_backup", "business_prod_backup"]);
export const SLOT_NAME = /^pr_slot_[0-9]{2,3}$/;
export const REGISTRY_LOCK = "preview-slots-registry";
export const slotLockKey = (slot) => "preview-slot:" + slot;

const SHA = /^[0-9a-f]{40}$/;
const SLOT_SCHEMA_PATTERN = "^pr_slot_[0-9]{2,3}$";

// 槽位被释放后的登记行内容（与 preview-slots.mjs 里的 FREED 一致）。
export const FREED_SET = Object.freeze({ state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null });

// 写进提交状态描述的文字：只留 [A-Za-z0-9:/#._=+ -]，截到 140 字（描述里不放 SQL、连接串或表里的内容）。
export function statusText(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/[^A-Za-z0-9:/#._=+ -]/g, "").trim().slice(0, 140);
}

// 并发修改登记表：调用方重新读状态、重新 plan 再试。
export class RegistryConflict extends Error {
  constructor(message = "Preview slot registry was modified concurrently") {
    super(message);
    this.name = "RegistryConflict";
    this.code = "registry-conflict";
  }
}

// 连接：只接受 PREVIEW_MIGRATOR_DATABASE_URL，主机与库名取自 EXPECTED_DATABASE_HOST 与 EXPECTED_DATABASE_NAME（M7 1.7b 第一段的 databaseClientConfig：
// 主机、库名、角色都要与配置完全相等，直连、默认端口、只许 sslmode 与 channel_binding）。没有 target、scope、role 之类的参数，所以这个入口拿不到测试或生产迁移身份。
// options 只有两个键：env（默认 process.env）与 loadPg（默认 import("pg")，测试注入假的）；别的键一律拒绝。返回尚未 connect() 的客户端。
export async function connectPreview(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some((key) => key !== "env" && key !== "loadPg")) {
    throw new Error("connectPreview takes no target or identity");
  }
  const env = options.env ?? process.env;
  const config = databaseClientConfig(env.PREVIEW_MIGRATOR_DATABASE_URL, { role: PREVIEW_MIGRATOR, host: env.EXPECTED_DATABASE_HOST, database: env.EXPECTED_DATABASE_NAME });
  // 配置核对在加载 pg 之前，配置错误时不需要数据库驱动。
  const { Client } = await (options.loadPg ?? (() => import("pg")))();
  return new Client(config);
}

// 预览身份的隔离核对。任何一项不满足就抛错（报错文字不含连接串）：
//   ① 当前角色是 preview_migrator，三个预览角色都存在；
//   ② 三个角色没有超级权限、建库、建角色、绕过行级安全、复制，没有数据库级 CREATE，对共享测试库、生产和两个备份 schema 没有 USAGE 或 CREATE（那些 schema 不存在时不查）；
//   ③ 三个角色没有任何成员关系；
//   ④ 槽位 schema 与登记 schema 的授权里没有 public 和 PROVIDER_PUBLIC_ROLES 里的角色；运行时角色对它们没有 CREATE；
//   ⑤ 运行时角色对登记表没有 INSERT、UPDATE、DELETE、TRUNCATE（登记表是迁移角色的账本，运行时只读 slots）。
export async function assertPreviewIsolation(client) {
  const who = (await client.query("select current_user as role")).rows[0];
  if (who?.role !== PREVIEW_MIGRATOR) throw new Error("Check effective preview migration role");
  const present = await client.query("select rolname from pg_roles where rolname = any($1)", [[...PREVIEW_ROLES]]);
  if (present.rowCount !== PREVIEW_ROLES.length) throw new Error("Create the preview roles first (preview-slots-admin.sql)");
  const restricted = await client.query(`
    select r.rolname from pg_roles r where r.rolname = any($1) and (
      r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolbypassrls or r.rolreplication
      or has_database_privilege(r.rolname, current_database(), 'CREATE')
      or exists (select 1 from pg_namespace n where n.nspname = any($2) and has_schema_privilege(r.rolname, n.nspname, 'USAGE, CREATE')))
  `, [[...PREVIEW_ROLES], [...FORBIDDEN_SCHEMAS]]);
  if (restricted.rowCount) throw new Error("Revoke database and shared-schema privileges from the preview roles");
  const memberships = await client.query(`
    select r.rolname from pg_roles r
    where r.rolname = any($1) and exists(
      select 1 from pg_roles other where other.oid <> r.oid and pg_has_role(r.oid, other.oid, 'MEMBER')
    )
  `, [[...PREVIEW_ROLES]]);
  if (memberships.rowCount) throw new Error("Remove preview role memberships");
  const grants = await client.query(`
    select n.nspname from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
    where (n.nspname ~ '${SLOT_SCHEMA_PATTERN}' or n.nspname = $1)
      and (a.grantee = 0 or a.grantee in (select oid from pg_roles where rolname = any($2)))
    union all
    select n.nspname from pg_roles r join pg_namespace n on (n.nspname ~ '${SLOT_SCHEMA_PATTERN}' or n.nspname = $1)
    where r.rolname = any($3) and has_schema_privilege(r.rolname, n.nspname, 'CREATE')
  `, [REGISTRY_SCHEMA, PROVIDER_PUBLIC_ROLES, [...PREVIEW_RUNTIME_ROLES]]);
  if (grants.rowCount) throw new Error("Revoke public, provider and runtime CREATE privileges on the preview schemas");
  const writable = await client.query(`
    select c.relname from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    cross join pg_roles r
    where n.nspname = $1 and c.relkind in ('r', 'p') and r.rolname = any($2)
      and has_table_privilege(r.rolname, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
  `, [REGISTRY_SCHEMA, [...PREVIEW_RUNTIME_ROLES]]);
  if (writable.rowCount) throw new Error("Make the preview slot registry read-only for the runtime roles");
}

const toMs = (value) => (value == null ? null : value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value));
const isoOf = (ms) => (ms == null ? null : new Date(ms).toISOString());

// 读登记表：{ slots, pending }，形状与 preview-slots.mjs 的 plan 输入一致（时间是毫秒数）。在一个可重复读的只读事务里读，两张表来自同一个快照。
export async function readState(client) {
  await client.query("begin transaction isolation level repeatable read read only");
  try {
    const slots = (await client.query(
      `select slot, state, pr, sha, generation, base_sha, lease_until, releasing_since from ${REGISTRY_SCHEMA}.slots order by slot`)).rows;
    const pending = (await client.query(`select pr, sha, requested_at from ${REGISTRY_SCHEMA}.pending order by requested_at, pr`)).rows;
    return {
      slots: slots.map((row) => ({
        slot: row.slot, state: row.state, pr: row.pr ?? null, sha: row.sha ?? null, generation: Number(row.generation), baseSha: row.base_sha ?? null,
        leaseUntil: toMs(row.lease_until), releasingSince: toMs(row.releasing_since),
      })),
      pending: pending.map((row) => ({ pr: row.pr, sha: row.sha, requestedAt: toMs(row.requested_at) })),
    };
  } finally {
    await client.query("rollback").catch(() => undefined);
  }
}

// 登记行里可以由 plan 改的列（键是 plan 的字段名）。不在表里的键一律拒绝，列名不从外部来。
const COLUMNS = Object.freeze({
  state: ["state", "text"], pr: ["pr", "integer"], sha: ["sha", "text"], generation: ["generation", "bigint"], baseSha: ["base_sha", "text"],
  leaseUntil: ["lease_until", "timestamptz"], releasingSince: ["releasing_since", "timestamptz"],
});

// 先腾位、再占位：登记表的唯一索引（每个 PR 至多一个 building/ready、一个 releasing，每个 sha 至多一个槽位）是即时检查，
// 同一次 plan 里"旧头让位、新头占位"必须先改成 free、releasing，最后才是 building、ready 与只改字段的行。
const applyRank = (update) => (update.set.state === "free" ? 0 : update.set.state === "releasing" ? 1 : 2);

async function rollbackQuietly(client) {
  await client.query("rollback").catch(() => undefined);
}

// 落地一份 plan 的结果（preview-slots.mjs 的返回值）。一个事务：登记表级咨询锁 → 核对待建头没有被别人改过（pendingBefore，给了才核对）→ 逐条条件更新槽位
// （where slot、state、generation 都要对上，影响行数不是 1 就回滚并抛 RegistryConflict）→ 待建头 → 容量事件（插入成功才算新事件）→ 提交。
// 提交之后，被改成 free 的槽位逐个清空（wipeSlot）；清空失败不算失败（槽位本来就是 free，下一次重建会先删表）。
// 返回 { newCapacityEvent, wiped: [{ slot, wiped }] }。
export async function applyPlan(client, result, { now, pendingBefore } = {}) {
  if (!Number.isFinite(now)) throw new Error("applyPlan needs a numeric now (milliseconds)");
  const updates = [...(result.updates ?? [])].sort((a, b) => applyRank(a) - applyRank(b));
  for (const update of updates) {
    if (!SLOT_NAME.test(update.slot) || Object.keys(update.set).some((key) => !Object.hasOwn(COLUMNS, key))) throw new Error("Refuse an unknown slot update");
  }
  let newCapacityEvent = false;
  await client.query("begin");
  try {
    await client.query("set local lock_timeout = '30s'; set local statement_timeout = '60s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [REGISTRY_LOCK]);
    if (pendingBefore) {
      const current = (await client.query(`select pr, sha from ${REGISTRY_SCHEMA}.pending order by pr`)).rows.map((row) => row.pr + ":" + row.sha);
      const expected = pendingBefore.map((row) => row.pr + ":" + row.sha).sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
      if (current.length !== expected.length || current.some((entry, index) => entry !== expected[index])) throw new RegistryConflict();
    }
    for (const { slot, expect, set } of updates) {
      const keys = Object.keys(set);
      const values = [slot, expect.state, expect.generation];
      const assignments = keys.map((key) => {
        const [column, type] = COLUMNS[key];
        const raw = set[key];
        values.push(type === "timestamptz" ? isoOf(raw) : raw === undefined ? null : raw);
        return column + " = $" + values.length + "::" + type;
      });
      const done = await client.query(
        `update ${REGISTRY_SCHEMA}.slots set ${assignments.join(", ")}${assignments.length ? ", " : ""}updated_at = now() where slot = $1 and state = $2 and generation = $3::bigint`, values);
      if (done.rowCount !== 1) throw new RegistryConflict();
    }
    for (const op of result.pending ?? []) {
      if (op.op === "upsert") {
        await client.query(
          `insert into ${REGISTRY_SCHEMA}.pending(pr, sha, requested_at) values ($1, $2, $3::timestamptz) on conflict (pr) do update set sha = excluded.sha, requested_at = excluded.requested_at`,
          [op.pr, op.sha, isoOf(now)]);
      } else if (op.op === "delete") {
        await client.query(`delete from ${REGISTRY_SCHEMA}.pending where pr = $1 and sha = $2`, [op.pr, op.sha]);
      } else {
        throw new Error("Refuse an unknown pending operation");
      }
    }
    if (result.capacityEvent) {
      const inserted = await client.query(
        `insert into ${REGISTRY_SCHEMA}.events(key, at) values ($1, $2::timestamptz) on conflict do nothing`, [result.capacityEvent.key, isoOf(now)]);
      newCapacityEvent = inserted.rowCount === 1;
      await client.query(`delete from ${REGISTRY_SCHEMA}.events where at < $1::timestamptz - interval '7 days'`, [isoOf(now)]);
    }
    await client.query("commit");
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  }
  const wiped = [];
  for (const { slot, expect, set } of updates) {
    if (set.state !== "free") continue;
    try {
      wiped.push({ slot, ...(await wipeSlot(client, slot, expect.generation)) });
    } catch {
      wiped.push({ slot, wiped: false, reason: "error" });
    }
  }
  return { newCapacityEvent, wiped };
}

// 删掉槽位 schema 里的全部对象：表（含分区、依赖它们的序列、索引、策略）、视图、序列、外部表、独立的复合类型，再删枚举、域、范围类型。
// 名字都由 PostgreSQL 用 %I 引用后给出，不在 JS 里拼标识符；slot 先过 SLOT_NAME。
async function dropSlotObjects(client, slot) {
  const objects = await client.query(`
    select format('drop %s if exists %I.%I cascade',
      case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' when 'c' then 'type' else 'table' end,
      n.nspname, c.relname) as statement
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = $1 and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f', 'c')
    order by case c.relkind when 'S' then 2 when 'c' then 3 else 1 end, c.relname
  `, [slot]);
  const types = await client.query(`
    select format('drop type if exists %I.%I cascade', n.nspname, t.typname) as statement
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = $1 and t.typtype in ('e', 'd', 'r')
    order by t.typname
  `, [slot]);
  for (const { statement } of [...objects.rows, ...types.rows]) await client.query(statement);
}

// 清空一个已经是 free 的槽位。同一把槽位排他锁下再核对登记行仍是同一代的 free，才删。
// 返回 { wiped: true } 或 { wiped: false, reason }。
export async function wipeSlot(client, slot, generation) {
  if (!SLOT_NAME.test(slot)) throw new Error("Refuse an unknown slot name");
  await client.query("begin");
  try {
    await client.query("set local lock_timeout = '60s'; set local statement_timeout = '120s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [slotLockKey(slot)]);
    const row = (await client.query(`select state, generation from ${REGISTRY_SCHEMA}.slots where slot = $1 for update`, [slot])).rows[0];
    if (!row || row.state !== "free" || Number(row.generation) !== Number(generation)) {
      await client.query("rollback");
      return { wiped: false, reason: "changed" };
    }
    await dropSlotObjects(client, slot);
    await client.query("commit");
    return { wiped: true };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  }
}

// 在槽位里按发布批次重放可信基线的全部迁移，再加本 PR 新增的迁移，灌种子，核对表，登记表里置 ready。
// args：{ slot, generation, pr, sha, baseSha, batches, prFiles, seed, now }。batches 是 collectBatches(可信前缀) 的结果（第 0 批是引导批），
// prFiles 是本 PR 新增的迁移 [{ name, source }]（按文件名顺序重放），seed 是引导批提交的种子文本（SEED_FILE 的内容）。
// 每个文件都经 safeMigration(源, 名, "preview", { bootstrap: 批次下标 === 0 })，PR 的文件一律 bootstrap: false；永不调 backupDeclared（预览槽位每次从空 schema 重放，只有合成数据，不备份）。
// 一个事务：槽位排他锁 → 锁登记行核对仍是 building 同一代同一个 sha（不符就回滚、返回 superseded）→ 删光槽位里的对象 → set local search_path → 重放 → 种子 → assertTables → 置 ready → 提交。
// 任一步失败：回滚（槽位里原来的内容不变），再经 applyPlan 把槽位置回 free（并清空），返回 failure 状态。返回 { ok, status?, superseded?, code?, freed? }。
export async function rebuildSlot(client, args) {
  const { slot, generation, pr, sha, baseSha, batches, prFiles, seed, now } = args;
  if (!SLOT_NAME.test(slot) || !Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(pr) || !SHA.test(sha ?? "") || !SHA.test(baseSha ?? "") ||
      !Array.isArray(batches) || batches.length < 1 || !Array.isArray(prFiles) || !Number.isFinite(now)) {
    throw new Error("rebuildSlot needs a slot, generation, pull request, head and baseline");
  }
  const label = slot.replace(/^pr_slot_/, "");
  const ordered = [...prFiles].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const timeouts = migrationTimeouts([...batches.flatMap((batch) => batch.files), ...ordered], "preview");
  const failure = (text) => ({ sha, state: "failure", description: statusText(text.startsWith("Migration failed") ? text : "slot rebuild failed: " + text) });
  const superseded = new Error("superseded");
  let reason = "unknown";
  await client.query("begin");
  try {
    reason = "locks";
    await client.query("set local lock_timeout = '" + timeouts.lockTimeout + "'; set local statement_timeout = '" + timeouts.statementTimeout + "'");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [slotLockKey(slot)]);
    const row = (await client.query(`select state, generation, sha from ${REGISTRY_SCHEMA}.slots where slot = $1 for update`, [slot])).rows[0];
    if (!row || row.state !== "building" || Number(row.generation) !== generation || row.sha !== sha) throw superseded;
    reason = "wipe";
    await dropSlotObjects(client, slot);
    await client.query("set local search_path to " + slot + ", pg_catalog");
    const identity = (await client.query("select current_user as role, current_schema() as schema")).rows[0];
    if (identity?.role !== PREVIEW_MIGRATOR || identity?.schema !== slot) {
      reason = "identity";
      throw new Error("Check effective schema and migration role");
    }
    // 数据库报的错只留 SQLSTATE（错误文字可能带数据）；safeMigration 的校验错误文字只含固定句子与已校验的文件名，可以写进状态描述。
    const replay = async (file, releaseSha, bootstrap) => {
      reason = "migration " + file.name;
      try {
        await client.query(safeMigration(file.source, file.name, "preview", { bootstrap }));
      } catch (error) {
        reason = "Migration failed: " + releaseSha.slice(0, 7) + " " + file.name + " " + (error.code ? "SQLSTATE " + error.code : "validation: " + String(error.message).replace(" in " + file.name, ""));
        throw error;
      }
    };
    for (const [index, batch] of batches.entries()) {
      for (const file of batch.files) await replay(file, batch.sha, index === 0);
    }
    for (const file of ordered) await replay(file, sha, false);
    if (seed) {
      reason = "seed";
      if (checkSeed(seed)) await client.query(seed);
    }
    reason = "tables";
    await assertTables(client, slot, "preview");
    reason = "ready";
    const done = await client.query(
      `update ${REGISTRY_SCHEMA}.slots set state = 'ready', base_sha = $3, updated_at = now() where slot = $1 and generation = $2::bigint and state = 'building' and sha = $4`,
      [slot, generation, baseSha, sha]);
    if (done.rowCount !== 1) throw superseded;
    await client.query("commit");
    return { ok: true, status: { sha, state: "success", description: statusText("slot=" + label + " gen=" + generation + " base=" + baseSha.slice(0, 7)) } };
  } catch (error) {
    await rollbackQuietly(client);
    if (error === superseded) return { ok: false, superseded: true, code: "superseded", freed: false };
    // 没有细分原因的步骤补上 SQLSTATE；表核对与种子核对的报错文字只含固定句子与表名（状态描述里再过一遍 statusText）。
    if (!reason.includes("SQLSTATE") && error?.code) reason += " SQLSTATE " + error.code;
    else if ((reason === "tables" || reason === "seed") && !error?.code && error?.message) reason += ": " + error.message;
    // 失败的头不占槽位：置回 free 并清空。登记行已被别人改动（并发）时不动它。
    let freed = false;
    try {
      await applyPlan(client, { updates: [{ slot, expect: { state: "building", generation }, set: { ...FREED_SET } }], pending: [], capacityEvent: null }, { now });
      freed = true;
    } catch {
      freed = false;
    }
    return { ok: false, code: reason, status: failure(reason), freed };
  }
}

// 回收回执：每次回收作业都写一行（trigger 取触发事件名）。保留 90 天。
export async function recordReap(client, { now, trigger, released, free, busy, oldestLeaseMinutes, runId }) {
  if (!Number.isFinite(now) || !["schedule", "workflow_dispatch"].includes(trigger) || !/^\d+$/.test(String(runId))) throw new Error("recordReap needs a time, a trigger and a run id");
  await client.query(
    `insert into ${REGISTRY_SCHEMA}.reaps(at, trigger, released, free, busy, oldest_lease_minutes, run_id) values ($1::timestamptz, $2, $3, $4, $5, $6, $7)`,
    [isoOf(now), trigger, released, free, busy, oldestLeaseMinutes ?? null, runId]);
  await client.query(`delete from ${REGISTRY_SCHEMA}.reaps where at < $1::timestamptz - interval '90 days'`, [isoOf(now)]);
}

// 上一次回收回执的空闲数与占用数（没有回执返回 null）：回收作业据此判断空闲数有没有跨过告警线。
export async function lastReap(client) {
  const row = (await client.query(`select free, busy from ${REGISTRY_SCHEMA}.reaps order by id desc limit 1`)).rows[0];
  return row ? { free: Number(row.free), busy: Number(row.busy) } : null;
}
