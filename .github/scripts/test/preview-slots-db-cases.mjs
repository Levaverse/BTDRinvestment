// 预览 schema 槽位的数据库层（M5 3.2 第 2 步）：connectPreview、assertPreviewIsolation、applyPlan、wipeSlot、rebuildSlot、回收回执，
// 以及 preview-slots-admin.sql 的静态走读。全部离线：假客户端（helpers/fake-slot-client.mjs）记录每条 SQL，不连库、不装 pg。
// 本机没有 Postgres，建库脚本与 rebuildSlot 的真实执行留给项目三；这里证明的是语句顺序、锁、条件、身份与"哪些情形一条语句也不发"。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { PROVIDER_PUBLIC_ROLES } from "../migrate-schema.mjs";
import * as db from "../preview-slots-db.mjs";
import { summarize } from "../preview-slots.mjs";
import { slotClient } from "./helpers/fake-slot-client.mjs";

const SHA = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BASE = "c".repeat(40);
const HOST = "ep-calm-1.us-east-2.aws.neon.tech";
const URL_OK = "postgresql://preview_migrator:pw@" + HOST + "/neondb?sslmode=require";
const env = (extra = {}) => ({ PREVIEW_MIGRATOR_DATABASE_URL: URL_OK, EXPECTED_DATABASE_HOST: HOST, EXPECTED_DATABASE_NAME: "neondb", ...extra });
const FOUNDATION = "20260101000000_foundation_schema.sql";
const NAME = "20260102000000_storefront_add.sql";

// ───────── connectPreview ─────────

describe("connectPreview：只接受 PREVIEW_MIGRATOR_DATABASE_URL，身份固定为 preview_migrator，没有 target", () => {
  function loader() {
    const seen = { loaded: 0, config: null };
    class Client {
      constructor(config) {
        seen.config = config;
      }
    }
    return { seen, loadPg: async () => { seen.loaded += 1; return { Client }; } };
  }
  test("正例：连接串的主机、库名、角色都对 → 用 databaseClientConfig 的结果建客户端（去掉查询参数、证书校验开启）", async () => {
    const { seen, loadPg } = loader();
    const client = await db.connectPreview({ env: env(), loadPg });
    assert.ok(client);
    assert.equal(seen.config.connectionString, "postgresql://preview_migrator:pw@" + HOST + "/neondb");
    assert.equal(seen.config.ssl.rejectUnauthorized, true);
  });
  test("没有 target 参数：传字符串、传 { target }、{ scope }、{ role }、{ url } 都拒绝，pg 没有被加载", async () => {
    for (const bad of ["test", "production", { target: "test" }, { scope: "test" }, { role: "test_migrator" }, { url: URL_OK }, [], null]) {
      const { seen, loadPg } = loader();
      const options = bad !== null && typeof bad === "object" && !Array.isArray(bad) ? { ...bad, env: env(), loadPg } : bad;
      await assert.rejects(() => db.connectPreview(options), /connectPreview takes no target or identity/, JSON.stringify(bad));
      assert.equal(seen.loaded, 0);
    }
  });
  test("反例：连接串用别的角色（test_migrator、prod_migrator、preview_web）→ 核对失败，文字不含连接串，pg 没有被加载", async () => {
    for (const role of ["test_migrator", "prod_migrator", "preview_web", "preview_worker"]) {
      const { seen, loadPg } = loader();
      const url = "postgresql://" + role + ":pw@" + HOST + "/neondb?sslmode=require";
      await assert.rejects(() => db.connectPreview({ env: env({ PREVIEW_MIGRATOR_DATABASE_URL: url }), loadPg }), (error) => {
        assert.equal(error.message, "Check the configured database host, name, role and direct connection");
        assert.ok(!error.message.includes("pw"));
        return true;
      }, role);
      assert.equal(seen.loaded, 0);
    }
  });
  test("反例：只配了测试迁移连接串（SCHEMA_DATABASE_URL）而没有 PREVIEW_MIGRATOR_DATABASE_URL → 拒绝；主机、库名与配置不符、池化主机、缺主机配置都拒绝", async () => {
    const cases = [
      env({ PREVIEW_MIGRATOR_DATABASE_URL: undefined, SCHEMA_DATABASE_URL: "postgresql://test_migrator:pw@" + HOST + "/neondb" }),
      env({ EXPECTED_DATABASE_HOST: "ep-other-2.us-east-2.aws.neon.tech" }),
      env({ EXPECTED_DATABASE_NAME: "other" }),
      env({ PREVIEW_MIGRATOR_DATABASE_URL: "postgresql://preview_migrator:pw@ep-calm-1-pooler.us-east-2.aws.neon.tech/neondb", EXPECTED_DATABASE_HOST: "ep-calm-1-pooler.us-east-2.aws.neon.tech" }),
      env({ EXPECTED_DATABASE_HOST: undefined }),
    ];
    for (const bad of cases) {
      const { seen, loadPg } = loader();
      await assert.rejects(() => db.connectPreview({ env: bad, loadPg }), /Check the configured database host, name, role and direct connection/);
      assert.equal(seen.loaded, 0);
    }
  });
  test("默认读 process.env", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, env());
    try {
      const { loadPg } = loader();
      assert.ok(await db.connectPreview({ loadPg }));
    } finally {
      for (const key of Object.keys(env())) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

// ───────── assertPreviewIsolation ─────────

describe("assertPreviewIsolation：身份、角色、权限、成员关系、公开授权、登记表写权限", () => {
  // 默认所有核对都干净：三个角色都在，其余查询返回空。
  const answers = (over = {}) => [
    [/^select rolname from pg_roles where rolname = any\(\$1\)$/, (_text, params) => {
      const list = params[0].slice(0, over.roles ?? 3).map((rolname) => ({ rolname }));
      return { rows: list, rowCount: list.length };
    }],
    [/rolsuper or r\.rolcreatedb/, { rows: over.restricted ?? [], rowCount: (over.restricted ?? []).length }],
    [/pg_has_role\(r\.oid, other\.oid, 'MEMBER'\)/, { rows: over.memberships ?? [], rowCount: (over.memberships ?? []).length }],
    [/aclexplode\(coalesce\(n\.nspacl/, { rows: over.grants ?? [], rowCount: (over.grants ?? []).length }],
    [/has_table_privilege\(r\.rolname, c\.oid/, { rows: over.writable ?? [], rowCount: (over.writable ?? []).length }],
  ];
  const run = async (over = {}, options = {}) => {
    const client = slotClient({ ...options, answers: answers(over) });
    let error;
    try {
      await db.assertPreviewIsolation(client);
    } catch (caught) {
      error = caught;
    }
    return { client, error };
  };
  const row = [{ rolname: "preview_web" }];

  test("正例：六条查询按顺序各一次，全部通过", async () => {
    const { client, error } = await run();
    assert.equal(error, undefined);
    assert.equal(client.log.length, 6);
    assert.match(client.sqls()[0], /^select current_user as role$/);
  });
  test("核对的范围：角色是三个预览角色；共享测试库、生产与两个备份 schema 都在禁止清单里；公开角色清单来自 PROVIDER_PUBLIC_ROLES（同一个对象、不写死在 SQL 里）", async () => {
    const { client } = await run();
    const [, rolesQuery, restricted, memberships, grants, writable] = client.log;
    assert.deepEqual(rolesQuery.params[0], ["preview_migrator", "preview_web", "preview_worker"]);
    assert.deepEqual(restricted.params, [["preview_migrator", "preview_web", "preview_worker"], ["business_test", "business_prod", "business_test_backup", "business_prod_backup"]]);
    for (const part of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolbypassrls", "rolreplication", "has_database_privilege(r.rolname, current_database(), 'CREATE')", "has_schema_privilege(r.rolname, n.nspname, 'USAGE, CREATE')"]) {
      assert.ok(restricted.sql.includes(part), part);
    }
    assert.deepEqual(memberships.params, [["preview_migrator", "preview_web", "preview_worker"]]);
    assert.ok(grants.params.includes(PROVIDER_PUBLIC_ROLES), "PROVIDER_PUBLIC_ROLES 是参数");
    assert.deepEqual(grants.params, ["preview_slot_admin", PROVIDER_PUBLIC_ROLES, ["preview_web", "preview_worker"]]);
    assert.match(grants.sql, /a\.grantee = 0/);
    for (const { sql } of client.log) for (const literal of ["'anon'", "'anonymous'", "'authenticated'"]) assert.ok(!sql.includes(literal), literal);
    assert.deepEqual(writable.params, ["preview_slot_admin", ["preview_web", "preview_worker"]]);
    assert.match(writable.sql, /'INSERT, UPDATE, DELETE, TRUNCATE'/);
  });
  test("反例：当前角色不是 preview_migrator → 第一条查询之后就抛错，没有别的查询", async () => {
    for (const role of ["test_migrator", "preview_web", "postgres", ""]) {
      const { client, error } = await run({}, { role });
      assert.match(error?.message ?? "", /^Check effective preview migration role$/, String(role));
      assert.equal(client.log.length, 1);
    }
  });
  test("反例：预览角色没建全（少一个）→ 提示先建角色，之后没有别的查询", async () => {
    const { client, error } = await run({ roles: 2 });
    assert.match(error?.message ?? "", /^Create the preview roles first/);
    assert.equal(client.log.length, 2);
  });
  test("反例：有越权（超级权限、建库、数据库 CREATE、对共享 schema 的 USAGE 或 CREATE 任一）→ 抛错，后面的查询不再发", async () => {
    const { client, error } = await run({ restricted: row });
    assert.match(error?.message ?? "", /^Revoke database and shared-schema privileges from the preview roles$/);
    assert.equal(client.log.length, 3);
  });
  test("反例：有成员关系 → 抛错", async () => {
    const { client, error } = await run({ memberships: row });
    assert.match(error?.message ?? "", /^Remove preview role memberships$/);
    assert.equal(client.log.length, 4);
  });
  test("反例：槽位或登记 schema 的授权里有 public 或服务商的公开角色，或运行时角色有 CREATE → 抛错", async () => {
    const { client, error } = await run({ grants: [{ nspname: "pr_slot_01" }] });
    assert.match(error?.message ?? "", /^Revoke public, provider and runtime CREATE privileges on the preview schemas$/);
    assert.equal(client.log.length, 5);
  });
  test("反例：运行时角色对登记表有写权限 → 抛错（最后一项）", async () => {
    const { client, error } = await run({ writable: [{ relname: "slots" }] });
    assert.match(error?.message ?? "", /^Make the preview slot registry read-only for the runtime roles$/);
    assert.equal(client.log.length, 6);
  });
  test("报错文字都是固定句子，不含任何查询结果里的名字", async () => {
    const { error } = await run({ restricted: [{ rolname: "SECRET_ROLE" }] });
    assert.ok(!error.message.includes("SECRET_ROLE"));
  });
});

// ───────── readState ─────────

describe("readState：可重复读的只读事务里读两张表，换成 plan 的输入形状", () => {
  test("时间换成毫秒数，generation 换成数字，空值保持 null；事务以 rollback 结束", async () => {
    const client = slotClient({
      slots: [
        { slot: "pr_slot_01", state: "ready", pr: 7, sha: SHA, generation: "3", base_sha: BASE, lease_until: new Date("2026-01-01T01:00:00Z"), releasing_since: null },
        { slot: "pr_slot_02", state: "free", pr: null, sha: null, generation: "0", base_sha: null, lease_until: null, releasing_since: null },
      ],
      pending: [{ pr: 9, sha: SHA_B, requested_at: "2026-01-01T00:30:00Z" }],
    });
    const state = await db.readState(client);
    assert.deepEqual(state, {
      slots: [
        { slot: "pr_slot_01", state: "ready", pr: 7, sha: SHA, generation: 3, baseSha: BASE, leaseUntil: Date.parse("2026-01-01T01:00:00Z"), releasingSince: null },
        { slot: "pr_slot_02", state: "free", pr: null, sha: null, generation: 0, baseSha: null, leaseUntil: null, releasingSince: null },
      ],
      pending: [{ pr: 9, sha: SHA_B, requestedAt: Date.parse("2026-01-01T00:30:00Z") }],
    });
    assert.equal(client.sqls()[0], "begin transaction isolation level repeatable read read only");
    assert.equal(client.sqls().at(-1), "rollback");
  });
});

// ───────── applyPlan ─────────

const NOW = Date.parse("2026-01-01T12:00:00Z");
const upd = (slot, from, set, generation = 1) => ({ slot, expect: { state: from, generation }, set });
const FREE_SET = { state: "free", pr: null, sha: null, baseSha: null, leaseUntil: null, releasingSince: null };

describe("applyPlan：登记表锁、条件更新、先腾位再占位、待建头、容量事件、提交后清空", () => {
  test("语句顺序：begin → 超时 → 登记表锁 → 更新 → 待建头 → 容量事件 → commit；清空在 commit 之后（槽位锁 → 核对 → 删 → commit）", async () => {
    const client = slotClient({ row: { state: "free", generation: 1, sha: null }, objects: ["drop table if exists pr_slot_01.t cascade"] });
    const result = await db.applyPlan(client, {
      updates: [upd("pr_slot_01", "releasing", { ...FREE_SET })],
      pending: [{ op: "upsert", pr: 9, sha: SHA_B }, { op: "delete", pr: 3, sha: SHA }],
      capacityEvent: { key: "exhausted:2026-01-01T12", summary: "No free preview schema slot" },
    }, { now: NOW });
    const sqls = client.sqls();
    assert.equal(sqls[0], "begin");
    assert.match(sqls[1], /^set local lock_timeout = '30s'; set local statement_timeout = '60s'$/);
    assert.match(sqls[2], /^select pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)$/);
    assert.deepEqual(client.log[2].params, ["preview-slots-registry"]);
    assert.match(sqls[3], /^update preview_slot_admin\.slots set state = \$4::text, pr = \$5::integer, sha = \$6::text, base_sha = \$7::text, lease_until = \$8::timestamptz, releasing_since = \$9::timestamptz, updated_at = now\(\) where slot = \$1 and state = \$2 and generation = \$3::bigint$/);
    assert.deepEqual(client.log[3].params, ["pr_slot_01", "releasing", 1, "free", null, null, null, null, null]);
    assert.match(sqls[4], /^insert into preview_slot_admin\.pending\(pr, sha, requested_at\) values \(\$1, \$2, \$3::timestamptz\) on conflict \(pr\) do update/);
    assert.deepEqual(client.log[4].params, [9, SHA_B, "2026-01-01T12:00:00.000Z"]);
    assert.match(sqls[5], /^delete from preview_slot_admin\.pending where pr = \$1 and sha = \$2$/);
    assert.match(sqls[6], /^insert into preview_slot_admin\.events\(key, at\) values \(\$1, \$2::timestamptz\) on conflict do nothing$/);
    assert.match(sqls[7], /interval '7 days'/);
    assert.equal(sqls[8], "commit");
    assert.equal(sqls[9], "begin");
    assert.deepEqual(client.log[11].params, ["preview-slot:pr_slot_01"]);
    assert.match(sqls[12], /from preview_slot_admin\.slots where slot = \$1 for update$/);
    assert.ok(sqls.indexOf("drop table if exists pr_slot_01.t cascade") > 8, "删表在 plan 的事务提交之后");
    assert.equal(sqls.at(-1), "commit");
    assert.deepEqual(result, { newCapacityEvent: true, wiped: [{ slot: "pr_slot_01", wiped: true }] });
  });
  test("先腾位再占位：同一份 updates 里 building 排在 free 与 releasing 前面，实际执行顺序是 free → releasing → building / 只改字段（唯一索引是即时检查）", async () => {
    const client = slotClient();
    await db.applyPlan(client, {
      updates: [
        upd("pr_slot_03", "free", { state: "building", pr: 5, sha: SHA, generation: 2 }, 1),
        upd("pr_slot_02", "ready", { state: "releasing", releasingSince: NOW }, 4),
        upd("pr_slot_01", "releasing", { state: "free", pr: null, sha: null }, 7),
        upd("pr_slot_04", "ready", { leaseUntil: NOW + 3600000 }, 2),
      ],
      pending: [], capacityEvent: null,
    }, { now: NOW });
    const updates = client.log.filter(({ sql }) => /^update preview_slot_admin\.slots/.test(sql)).map(({ params }) => params[0]);
    assert.deepEqual(updates, ["pr_slot_01", "pr_slot_02", "pr_slot_03", "pr_slot_04"]);
  });
  test("条件更新：where 带 slot、state、generation 三项；时间换成 ISO 文本、generation 作 bigint", async () => {
    const client = slotClient();
    await db.applyPlan(client, {
      updates: [upd("pr_slot_05", "free", { state: "building", pr: 5, sha: SHA, generation: 8, baseSha: null, leaseUntil: NOW + 60000, releasingSince: null }, 7)], pending: [], capacityEvent: null,
    }, { now: NOW });
    const update = client.log.find(({ sql }) => /^update preview_slot_admin/.test(sql));
    assert.deepEqual(update.params, ["pr_slot_05", "free", 7, "building", 5, SHA, 8, null, "2026-01-01T12:01:00.000Z", null]);
    assert.match(update.sql, /where slot = \$1 and state = \$2 and generation = \$3::bigint/);
  });
  test("反例：条件更新影响行数不是 1（登记行已被改）→ 回滚、抛 RegistryConflict；之后没有待建头、容量事件、commit、清空", async () => {
    for (const rows of [0, 2]) {
      const client = slotClient({ updateRows: rows });
      await assert.rejects(() => db.applyPlan(client, {
        updates: [upd("pr_slot_01", "ready", { state: "releasing", releasingSince: NOW })],
        pending: [{ op: "upsert", pr: 9, sha: SHA_B }], capacityEvent: { key: "k", summary: "s" },
      }, { now: NOW }), (error) => error instanceof db.RegistryConflict && error.code === "registry-conflict");
      const sqls = client.sqls();
      assert.equal(sqls.at(-1), "rollback");
      assert.ok(!sqls.includes("commit"));
      assert.ok(!sqls.some((sql) => /pending|events/.test(sql)), "待建头与容量事件没有写");
      assert.ok(!sqls.some((sql) => /^drop /.test(sql)), "没有清空");
    }
  });
  test("反例：多条更新里第二条冲突 → 整个事务回滚（第一条更新也不留）", async () => {
    const client = slotClient({ updateRows: [1, 0] });
    await assert.rejects(() => db.applyPlan(client, {
      updates: [upd("pr_slot_01", "releasing", { state: "free", pr: null, sha: null }), upd("pr_slot_02", "ready", { state: "releasing", releasingSince: NOW })],
      pending: [], capacityEvent: null,
    }, { now: NOW }), db.RegistryConflict);
    assert.equal(client.sqls().at(-1), "rollback");
    assert.ok(!client.sqls().includes("commit"));
  });
  test("pendingBefore：登记表里的待建头与读状态时不同 → 回滚、抛 RegistryConflict，一条更新也没发；相同（不论顺序）则通过", async () => {
    const stale = slotClient({ pendingRows: [{ pr: 9, sha: SHA_B }] });
    await assert.rejects(() => db.applyPlan(stale, {
      updates: [upd("pr_slot_01", "free", { state: "building", pr: 5, sha: SHA, generation: 2 })], pending: [], capacityEvent: null,
    }, { now: NOW, pendingBefore: [] }), db.RegistryConflict);
    assert.ok(!stale.sqls().some((sql) => /^update/.test(sql)));
    assert.equal(stale.sqls().at(-1), "rollback");
    const changed = slotClient({ pendingRows: [{ pr: 9, sha: SHA }] });
    await assert.rejects(() => db.applyPlan(changed, { updates: [], pending: [], capacityEvent: null }, { now: NOW, pendingBefore: [{ pr: 9, sha: SHA_B }] }), db.RegistryConflict);
    const same = slotClient({ pendingRows: [{ pr: 3, sha: SHA }, { pr: 9, sha: SHA_B }] });
    await db.applyPlan(same, { updates: [], pending: [], capacityEvent: null }, { now: NOW, pendingBefore: [{ pr: 9, sha: SHA_B }, { pr: 3, sha: SHA }] });
    assert.equal(same.sqls().at(-1), "commit");
  });
  test("容量事件：插入成功（新）才算新事件；已有同名事件（on conflict do nothing，影响 0 行）不算", async () => {
    const event = { key: "exhausted:2026-01-01T12", summary: "s" };
    const fresh = await db.applyPlan(slotClient({ eventRows: 1 }), { updates: [], pending: [], capacityEvent: event }, { now: NOW });
    const repeated = await db.applyPlan(slotClient({ eventRows: 0 }), { updates: [], pending: [], capacityEvent: event }, { now: NOW });
    const none = await db.applyPlan(slotClient(), { updates: [], pending: [], capacityEvent: null }, { now: NOW });
    assert.equal(fresh.newCapacityEvent, true);
    assert.equal(repeated.newCapacityEvent, false);
    assert.equal(none.newCapacityEvent, false);
  });
  test("反例：不认识的字段、不合法的槽位名、没有时间 → 抛错，没有发起事务（零查询）；不认识的待建头操作 → 回滚", async () => {
    for (const [result, options] of [
      [{ updates: [upd("pr_slot_01", "free", { state: "building", evil: "x" })], pending: [] }, { now: NOW }],
      [{ updates: [upd("public", "free", { state: "building" })], pending: [] }, { now: NOW }],
      [{ updates: [upd("pr_slot_01; drop table x", "free", { state: "building" })], pending: [] }, { now: NOW }],
      [{ updates: [], pending: [] }, {}],
    ]) {
      const client = slotClient();
      await assert.rejects(() => db.applyPlan(client, result, options));
      assert.deepEqual(client.log, []);
    }
    const client = slotClient();
    await assert.rejects(() => db.applyPlan(client, { updates: [], pending: [{ op: "truncate", pr: 1, sha: SHA }] }, { now: NOW }), /unknown pending operation/);
    assert.equal(client.sqls().at(-1), "rollback");
  });
  test("清空只针对最终是 free 的槽位；同一次 plan 里又被分配的槽位（最终 building）不清空", async () => {
    const client = slotClient();
    const result = await db.applyPlan(client, { updates: [upd("pr_slot_01", "releasing", { state: "building", pr: 5, sha: SHA, generation: 2 })], pending: [], capacityEvent: null }, { now: NOW });
    assert.deepEqual(result.wiped, []);
    assert.ok(!client.sqls().some((sql) => /^drop /.test(sql)));
  });
  test("清空失败（连接出错）不让 applyPlan 失败：登记表已提交，清空结果记为没清掉", async () => {
    let locks = 0;
    const client = slotClient({
      answers: [[/^select pg_advisory_xact_lock/, () => {
        locks += 1;
        if (locks === 2) throw new Error("connection lost");
        return { rows: [], rowCount: 0 };
      }]],
    });
    const result = await db.applyPlan(client, { updates: [upd("pr_slot_01", "releasing", { ...FREE_SET })], pending: [], capacityEvent: null }, { now: NOW });
    assert.deepEqual(result.wiped, [{ slot: "pr_slot_01", wiped: false, reason: "error" }]);
    assert.ok(client.sqls().includes("commit"));
  });
});

// ───────── wipeSlot ─────────

describe("wipeSlot：同一把排他锁下再核对仍是同一代的 free，才删", () => {
  test("正例：槽位锁 → 锁登记行核对 → 删对象 → 删类型 → commit；名字来自 pg 的 %I 引用", async () => {
    const client = slotClient({ row: { state: "free", generation: "4", sha: null }, objects: ["drop table if exists pr_slot_02.a cascade"], types: ["drop type if exists pr_slot_02.mood cascade"] });
    assert.deepEqual(await db.wipeSlot(client, "pr_slot_02", 4), { wiped: true });
    const sqls = client.sqls();
    assert.equal(sqls[0], "begin");
    assert.deepEqual(client.log[2].params, ["preview-slot:pr_slot_02"]);
    assert.match(sqls[3], /for update$/);
    assert.deepEqual(sqls.slice(-3), ["drop table if exists pr_slot_02.a cascade", "drop type if exists pr_slot_02.mood cascade", "commit"]);
    const objects = client.log.find(({ sql }) => /format\('drop %s if exists/.test(sql));
    assert.deepEqual(objects.params, ["pr_slot_02"]);
    assert.match(objects.sql, /%I\.%I/);
  });
  test("反例：登记行不再是 free，或代际变了，或没有这一行 → 回滚，没有任何 drop", async () => {
    for (const row of [{ state: "building", generation: "4", sha: SHA }, { state: "free", generation: "5", sha: null }, { state: "ready", generation: "4", sha: SHA }, null]) {
      const client = slotClient({ row, objects: ["drop table if exists pr_slot_02.a cascade"] });
      assert.deepEqual(await db.wipeSlot(client, "pr_slot_02", 4), { wiped: false, reason: "changed" });
      assert.equal(client.sqls().at(-1), "rollback");
      assert.ok(!client.sqls().some((sql) => /^drop /.test(sql)));
    }
  });
  test("反例：槽位名不合法 → 抛错，零查询", async () => {
    for (const slot of ["public", "pr_slot_1", "pr_slot_01; drop", "business_test", "pr_slot_0001", ""]) {
      const client = slotClient();
      await assert.rejects(() => db.wipeSlot(client, slot, 1), /unknown slot name/);
      assert.deepEqual(client.log, []);
    }
  });
  test("删表出错 → 回滚后抛出", async () => {
    const client = slotClient({ row: { state: "free", generation: 1, sha: null }, objects: ["drop table if exists pr_slot_02.a cascade"], fail: [[/^drop table/, new Error("boom")]] });
    await assert.rejects(() => db.wipeSlot(client, "pr_slot_02", 1), /boom/);
    assert.equal(client.sqls().at(-1), "rollback");
  });
});

// ───────── rebuildSlot ─────────

describe("rebuildSlot：按发布批次重放基线，再加本 PR 的迁移，种子，表核对，置 ready", () => {
  const foundationSource = "create type mood as enum ('sad', 'ok');\ncreate table items (id int, mood mood);\nalter table items enable row level security;\ncreate policy p on items for select to :\"web_role\" using (true);\n";
  const batch0 = { sha: "1".repeat(40), files: [{ name: FOUNDATION, source: foundationSource, bootstrap: true }] };
  const ordersFile = { name: "20260103000000_orders_add.sql", source: "create table orders (id int);\n" };
  const batch1 = { sha: "2".repeat(40), files: [ordersFile] };
  const prFile = { name: NAME, source: "create table s (id int);\n" };
  const seed = "insert into items (id) values (1) on conflict do nothing;";
  const args = (over = {}) => ({ slot: "pr_slot_01", generation: 3, pr: 7, sha: SHA, baseSha: BASE, batches: [batch0, batch1], prFiles: [prFile], seed, now: NOW, ...over });
  const building = { state: "building", generation: 3, sha: SHA };
  const normal = (text) => text.replace(/\s+/g, " ").trim();

  test("正例：语句顺序与内容；成功状态写 slot、gen、base（7 位）", async () => {
    const client = slotClient({ row: building, objects: ["drop table if exists pr_slot_01.old cascade"] });
    const result = await db.rebuildSlot(client, args());
    assert.deepEqual(result, { ok: true, status: { sha: SHA, state: "success", description: "slot=01 gen=3 base=ccccccc" } });
    const sqls = client.sqls();
    assert.equal(sqls[0], "begin");
    assert.equal(sqls[1], "set local lock_timeout = '20s'; set local statement_timeout = '120s'");
    assert.deepEqual(client.log[2].params, ["preview-slot:pr_slot_01"]);
    assert.match(sqls[3], /from preview_slot_admin\.slots where slot = \$1 for update$/);
    const at = (text) => {
      const index = sqls.indexOf(text);
      assert.notEqual(index, -1, text);
      return index;
    };
    const order = [
      at("drop table if exists pr_slot_01.old cascade"),
      at("set local search_path to pr_slot_01, pg_catalog"),
      at("select current_user as role, current_schema() as schema"),
      // 重放：占位符换成预览角色
      at(normal(foundationSource.replace(":\"web_role\"", "preview_web"))),
      at("create table orders (id int);"),
      at("create table s (id int);"),
      at(seed),
    ];
    assert.deepEqual(order, [...order].sort((a, b) => a - b), "删表 → search_path → 身份 → 引导批 → 后批 → 本 PR → 种子");
    const tablesAt = sqls.findIndex((sql) => /^select c\.relname from pg_class c/.test(sql));
    assert.ok(tablesAt > order.at(-1), "表核对在种子之后");
    assert.match(sqls[tablesAt], /pg_policy/);
    assert.deepEqual(client.log[tablesAt].params, ["pr_slot_01", ["preview_web", "preview_worker"], PROVIDER_PUBLIC_ROLES]);
    const ready = client.log.find(({ sql }) => /set state = 'ready'/.test(sql));
    assert.deepEqual(ready.params, ["pr_slot_01", 3, BASE, SHA]);
    assert.match(ready.sql, /where slot = \$1 and generation = \$2::bigint and state = 'building' and sha = \$4/);
    assert.equal(sqls.at(-1), "commit");
  });
  test("每个文件都经 safeMigration（占位符在预览里换成 preview_web，不是 test_web）；重放永不备份：没有备份 schema、账本、锁表、整表复制", async () => {
    const client = slotClient({ row: building });
    await db.rebuildSlot(client, args());
    const all = client.sqls().join("\n");
    assert.ok(all.includes("to preview_web using"), "占位符按 preview 范围替换");
    assert.ok(!/test_web|prod_web/.test(all));
    assert.ok(!/_backup|_backups|create table [^ ]+ as table|lock table|to_regnamespace/.test(all), "不备份");
  });
  test("引导豁免只给第 0 批：同样的 create type 放在后批或本 PR 的文件里被 safeMigration 拒绝，失败状态带校验原因，被拒的语句没有发给数据库", async () => {
    const outside = "create type mood as enum ('sad', 'ok');\n";
    for (const [label, over] of [
      ["后批", { batches: [batch0, { sha: "2".repeat(40), files: [{ name: ordersFile.name, source: outside }] }] }],
      ["本 PR", { prFiles: [{ name: NAME, source: outside }] }],
    ]) {
      const client = slotClient({ row: building });
      const result = await db.rebuildSlot(client, args(over));
      assert.equal(result.ok, false, label);
      assert.equal(result.status.state, "failure");
      assert.match(result.status.description, /^Migration failed: 2222222 20260103000000_orders_add\.sql validation: Only additive DDL RLS and grants are accepted$|^Migration failed: aaaaaaa 20260102000000_storefront_add\.sql validation: Only additive DDL RLS and grants are accepted$/, label);
      assert.ok(!client.sqls().includes(normal(outside)), label);
    }
  });
  test("本 PR 的文件按文件名顺序重放（与传入顺序无关）", async () => {
    const client = slotClient({ row: building });
    await db.rebuildSlot(client, args({ prFiles: [{ name: "20260105000000_storefront_b.sql", source: "create table b (id int);" }, { name: "20260104000000_storefront_a.sql", source: "create table a (id int);" }] }));
    const sqls = client.sqls();
    assert.ok(sqls.indexOf("create table a (id int);") < sqls.indexOf("create table b (id int);"));
  });
  test("基线里已声明的破坏性迁移照样重放（safeMigration 认声明），但不备份、语句时限仍是 120 秒", async () => {
    const destructive = { name: "20260104000000_orders_destructive_drop_old.sql", source: "-- destructive: v1\n-- destructive-object: table old_orders\ndrop table old_orders;\n" };
    const creator = { name: "20260103000000_orders_add.sql", source: "create table old_orders (id int);\n" };
    const client = slotClient({ row: building });
    const result = await db.rebuildSlot(client, args({ batches: [batch0, { sha: "2".repeat(40), files: [creator, destructive] }] }));
    assert.equal(result.ok, true, JSON.stringify(result));
    const sqls = client.sqls();
    assert.ok(sqls.some((sql) => sql.endsWith("drop table old_orders;")));
    assert.ok(!/_backup|_backups|600s|lock table/.test(sqls.join("\n")));
    assert.equal(sqls[1], "set local lock_timeout = '20s'; set local statement_timeout = '120s'");
  });
  test("被取代：登记行不是 building、代际或 sha 不同、没有这一行 → 回滚，返回 superseded；没有删表、没有迁移、没有把槽位置回 free", async () => {
    for (const row of [{ state: "ready", generation: 3, sha: SHA }, { state: "free", generation: 3, sha: null }, { state: "building", generation: 4, sha: SHA }, { state: "building", generation: 3, sha: SHA_B }, null]) {
      const client = slotClient({ row, objects: ["drop table if exists pr_slot_01.old cascade"] });
      assert.deepEqual(await db.rebuildSlot(client, args()), { ok: false, superseded: true, code: "superseded", freed: false });
      const sqls = client.sqls();
      assert.equal(sqls.at(-1), "rollback");
      assert.ok(!sqls.some((sql) => /^drop |^create |set local search_path/.test(sql)));
      assert.ok(!sqls.some((sql) => /^update preview_slot_admin/.test(sql)), "没有动登记行");
    }
  });
  test("提交前复核代际：置 ready 的更新影响 0 行（登记行被别人改了）→ 回滚、返回 superseded，不置 free", async () => {
    const client = slotClient({ row: building, readyRows: 0 });
    assert.equal((await db.rebuildSlot(client, args())).superseded, true);
    assert.ok(!client.sqls().includes("commit"));
    assert.ok(!client.log.some(({ sql }) => /state = \$4::text/.test(sql)), "没有置 free");
  });
  test("迁移执行失败（数据库错误）：回滚；再经 applyPlan 把槽位置回 free（条件是 building 同一代）并清空；状态 failure 只带 SQLSTATE，不带数据库的错误文字", async () => {
    const error = Object.assign(new Error('relation "secret_table" already exists with data 12345'), { code: "42P07" });
    const client = slotClient({ row: building, fail: [[/^create table orders/, error]] });
    const result = await db.rebuildSlot(client, args());
    assert.equal(result.ok, false);
    assert.equal(result.freed, true);
    assert.deepEqual(result.status, { sha: SHA, state: "failure", description: "Migration failed: 2222222 20260103000000_orders_add.sql SQLSTATE 42P07" });
    assert.ok(!JSON.stringify(result).includes("secret_table"));
    const sqls = client.sqls();
    const rollback = sqls.indexOf("rollback");
    assert.ok(rollback !== -1 && rollback < sqls.indexOf("begin", rollback), "先回滚，再开新事务置 free");
    const free = client.log.find(({ sql }) => /^update preview_slot_admin\.slots set state = \$4::text/.test(sql));
    assert.deepEqual(free.params, ["pr_slot_01", "building", 3, "free", null, null, null, null, null]);
    assert.ok(!sqls.includes("create table s (id int);"), "失败之后的文件没有再执行");
  });
  test("种子不合规、表核对不过、身份或 schema 不对：各自失败并带原因；身份不对时一个迁移也没执行", async () => {
    const seedBad = await db.rebuildSlot(slotClient({ row: building }), args({ seed: "delete from items;" }));
    assert.match(seedBad.status.description, /^slot rebuild failed: seed: Use idempotent INSERT statements/);
    const tables = await db.rebuildSlot(slotClient({ row: building, tableRows: [{ relname: "orders" }, { relname: "s$weird" }] }), args());
    assert.equal(tables.ok, false);
    assert.equal(tables.status.description, "slot rebuild failed: tables: Fix RLS explicit policies and role grants on orders sweird");
    for (const options of [{ role: "test_migrator" }, { answers: [[/^select current_user as role, current_schema\(\) as schema$/, { rows: [{ role: "preview_migrator", schema: "pg_catalog" }], rowCount: 1 }]] }]) {
      const client = slotClient({ row: building, ...options });
      const result = await db.rebuildSlot(client, args());
      assert.equal(result.ok, false);
      assert.match(result.status.description, /^slot rebuild failed: identity/);
      assert.ok(!client.sqls().some((sql) => /^create /.test(sql)), "没有执行任何迁移");
    }
  });
  test("失败后置 free 本身失败（登记行被并发改动，影响 0 行）：返回 freed: false，不抛错", async () => {
    const client = slotClient({ row: building, fail: [[/^create table orders/, Object.assign(new Error("x"), { code: "42P07" })]], updateRows: 0 });
    const result = await db.rebuildSlot(client, args());
    assert.equal(result.ok, false);
    assert.equal(result.freed, false);
  });
  test("参数不合格（槽位名、代际、sha、基线、批次、时间）→ 抛错，零查询", async () => {
    for (const over of [{ slot: "public" }, { slot: "pr_slot_1" }, { generation: 0 }, { generation: 1.5 }, { sha: "x" }, { baseSha: undefined }, { batches: [] }, { prFiles: undefined }, { now: undefined }, { pr: "7" }]) {
      const client = slotClient({ row: building });
      await assert.rejects(() => db.rebuildSlot(client, args(over)), /rebuildSlot needs/, JSON.stringify(over));
      assert.deepEqual(client.log, []);
    }
  });
});

// ───────── 回收回执 ─────────

describe("recordReap、lastReap、summarize", () => {
  test("recordReap：插入一行并清掉 90 天前的；trigger 只认 schedule 与 workflow_dispatch，run_id 要是数字", async () => {
    const client = slotClient();
    await db.recordReap(client, { now: NOW, trigger: "schedule", released: 2, free: 7, busy: 3, oldestLeaseMinutes: 47, runId: "123456" });
    assert.match(client.sqls()[0], /^insert into preview_slot_admin\.reaps\(at, trigger, released, free, busy, oldest_lease_minutes, run_id\) values/);
    assert.deepEqual(client.log[0].params, ["2026-01-01T12:00:00.000Z", "schedule", 2, 7, 3, 47, "123456"]);
    assert.match(client.sqls()[1], /interval '90 days'/);
    for (const bad of [{ trigger: "push" }, { trigger: undefined }, { runId: "abc" }, { runId: undefined }, { now: undefined }]) {
      const empty = slotClient();
      await assert.rejects(() => db.recordReap(empty, { now: NOW, trigger: "schedule", released: 0, free: 1, busy: 0, oldestLeaseMinutes: null, runId: "1", ...bad }), /recordReap needs/);
      assert.deepEqual(empty.log, []);
    }
  });
  test("lastReap：没有回执返回 null，有则返回空闲与占用数", async () => {
    assert.equal(await db.lastReap(slotClient()), null);
    assert.deepEqual(await db.lastReap(slotClient({ lastReap: { free: "4", busy: "6" } })), { free: 4, busy: 6 });
  });
  test("summarize：空闲、占用、各状态个数、等待建的头、最老租约年龄（分钟，从最近一次续租算起）", () => {
    const min = 60000;
    const state = {
      slots: [
        { slot: "pr_slot_01", state: "ready", pr: 1, sha: SHA, generation: 1, baseSha: BASE, leaseUntil: NOW + 10 * min, releasingSince: null },
        { slot: "pr_slot_02", state: "releasing", pr: 1, sha: SHA_B, generation: 1, baseSha: BASE, leaseUntil: NOW - 20 * min, releasingSince: NOW - 30 * min },
        { slot: "pr_slot_03", state: "free", pr: null, sha: null, generation: 0, baseSha: null, leaseUntil: null, releasingSince: null },
        { slot: "pr_slot_04", state: "building", pr: 2, sha: "d".repeat(40), generation: 1, baseSha: null, leaseUntil: NOW + 60 * min, releasingSince: null },
      ],
      pending: [{ pr: 9, sha: "e".repeat(40), requestedAt: NOW }],
    };
    assert.deepEqual(summarize(state, NOW), { total: 4, free: 1, busy: 3, building: 1, ready: 1, releasing: 1, pending: 1, oldestLeaseMinutes: 80 });
    assert.equal(summarize({ slots: [state.slots[2]], pending: [] }, NOW).oldestLeaseMinutes, null);
  });
});

// ───────── preview-slots-admin.sql 的走读（静态） ─────────

describe("preview-slots-admin.sql：只建 schema 与登记表，预览身份没有共享测试库与生产权限，不授数据库级 CREATE，不写密码", () => {
  const sql = readFileSync(new URL("../preview-slots-admin.sql", import.meta.url), "utf8");
  // 去掉整行注释后的可执行部分，空白折成一个空格。
  const code = sql.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
  const flat = code.replace(/\s+/g, " ");
  const statements = code.split(/;\s*\n|\\gexec\s*\n|\\gset\s*\n/).map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
  // 最后一条是只读自查（select），其余是建库与授权。
  const [body, check] = code.split("select r.rolname,");

  test("没有密码、没有数据库级授权、没有特权属性；建角色只有三条（两个 login、一个 nologin）；已有同名角色保持原样", () => {
    assert.ok(!/password/i.test(code));
    assert.ok(!/on database|superuser|createdb|createrole|bypassrls|replication|\bin role\b|\bin group\b|with admin/i.test(body));
    assert.deepEqual([...code.matchAll(/\('(preview_[a-z_]+)', '(login|nologin)'\)/g)].map((match) => [match[1], match[2]]), [["preview_migrator", "login"], ["preview_web", "login"], ["preview_worker", "nologin"]]);
    assert.ok(flat.includes("format('create role %I %s', r.name, r.attributes)"));
    assert.ok(flat.includes("where not exists (select 1 from pg_roles where rolname = r.name)"));
  });
  test("除最后的只读自查外，可执行语句里没有 business_ 字样（不碰共享测试库、生产与备份 schema）", () => {
    assert.ok(!/business_/.test(body));
    assert.ok(check.includes("business_test"));
    assert.equal(check.split(";").filter((part) => part.trim()).length, 1, "自查只有一条语句");
    assert.ok(!/\b(?:grant|revoke|alter|insert|update|delete|drop)\b|\bcreate (?:role|schema|table|index)\b/i.test(check), "自查只是 select");
  });
  test("槽位：schema pr_slot_NN 由 slots 参数生成（1 到 99，先用正则核对再转数字），public 一律收回；迁移角色 USAGE 与 CREATE，运行时角色只有 USAGE", () => {
    assert.ok(code.includes("select (:'slots' ~ '^[1-9][0-9]?$') as slots_ok \\gset"));
    assert.ok(code.includes("\\if :slots_ok"));
    assert.ok(/'pr_slot_' \|\| lpad\(n::text, 2, '0'\)/.test(code));
    assert.ok(flat.includes("revoke all on schema %I from public"));
    assert.ok(flat.includes("grant usage, create on schema %I to preview_migrator"));
    assert.ok(flat.includes("grant usage on schema %I to preview_web, preview_worker"));
    assert.ok(!/grant [a-z, ]*create on schema %I to preview_(?:web|worker)/.test(flat));
  });
  test("登记表：四张表、三个唯一索引与自检约束，与计划一致", () => {
    for (const part of [
      "create table if not exists preview_slot_admin.slots(", "state text not null check (state in ('free', 'building', 'ready', 'releasing'))", "check ((state = 'free') = (pr is null and sha is null))",
      "create unique index if not exists slots_sha on preview_slot_admin.slots(sha) where sha is not null",
      "create unique index if not exists slots_current on preview_slot_admin.slots(pr) where state in ('building', 'ready')",
      "create unique index if not exists slots_releasing on preview_slot_admin.slots(pr) where state = 'releasing'",
      "create table if not exists preview_slot_admin.pending(", "create table if not exists preview_slot_admin.reaps(", "create table if not exists preview_slot_admin.events(",
      "oldest_lease_minutes integer", "run_id bigint not null",
    ]) assert.ok(flat.includes(part), part);
    assert.ok(statements.includes("revoke all on schema preview_slot_admin from public"));
  });
  test("登记表授权：迁移角色四张表的 select、insert、update、delete 与回执序列；运行时角色只有 slots 的 select（和 schema 的 usage）", () => {
    assert.ok(statements.includes("grant usage on schema preview_slot_admin to preview_migrator, preview_web"));
    assert.ok(statements.includes("grant select, insert, update, delete on preview_slot_admin.slots, preview_slot_admin.pending, preview_slot_admin.reaps, preview_slot_admin.events to preview_migrator"));
    assert.ok(statements.includes("grant usage, select on sequence preview_slot_admin.reaps_id_seq to preview_migrator"));
    assert.ok(statements.includes("grant select on preview_slot_admin.slots to preview_web"));
    const toRuntime = statements.filter((statement) => /^grant .* to .*preview_(?:web|worker)/.test(statement) && /preview_slot_admin\./.test(statement) && !statement.startsWith("grant usage on schema"));
    assert.deepEqual(toRuntime, ["grant select on preview_slot_admin.slots to preview_web"]);
  });
  test("可重复运行（加槽位时）：建 schema、表、索引都带 if not exists，登记行 on conflict do nothing", () => {
    assert.ok(!/create (?:schema|table|unique index) (?!if not exists)/i.test(flat.replace(/format\('create role[^)]*\)/, "")), "没有不带 if not exists 的建对象语句");
    assert.ok(flat.includes("on conflict (slot) do nothing"));
  });
});
