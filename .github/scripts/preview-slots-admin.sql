-- 预览 schema 槽位的一次性建库脚本（M5 3.2 第 2 步）。只有维护者用管理员角色执行；工作流里没有任何地方运行它。
--
--   psql "<管理员连接串>" -v slots=<N> -f .github/scripts/preview-slots-admin.sql
--
-- N 是槽位数，1 到 99。初值（经验估算，项目三校准）：公式 2 × (同时跑的线数 + 你自己开的会话数) + 4；
-- 云端按 3 条线、无人开会话取 10，本地一次一个任务取 6。以后加槽位：用同一个管理员角色再运行一遍，N 写成新的总数，
-- 已有的角色、schema、登记行与授权原样跳过，只补建编号接着往后的槽位。
--
-- 本脚本只建三个预览角色、槽位 schema 和登记 schema；不碰 business_test、business_prod 和它们的备份 schema，
-- 不授任何数据库级 CREATE，不写密码。角色建好之后，用管理员角色在同一个 psql 会话里交互设置密码（密码不进文件、不进命令行）：
--   \password preview_migrator
--   \password preview_web
-- 不要用 Neon 控制台的 Roles 页建这三个角色（它建出的角色带额外的成员关系，assertPreviewIsolation 会拒绝）。
--
-- 角色：
--   preview_migrator  可登录。迁移工作流（preview-slots-apply、preview-slots-reap）用它连库：在槽位 schema 里建表，读写登记表。
--   preview_web       可登录。Vercel 预览运行时用它登录（PREVIEW_SLOT_DATABASE_URL，池化连接串，只给服务端）：对槽位只有 USAGE，对登记表只读 slots。
--   preview_worker    不可登录。只供迁移里的 :"worker_role" 占位符映射（preview_worker）。
-- 三个角色对 business_test、business_prod、business_test_backup、business_prod_backup 没有任何 USAGE 或 CREATE，没有数据库级 CREATE，
-- 不是超级用户，没有任何成员关系；运行时 assertPreviewIsolation 逐项核对，任何一项不满足都拒绝连库。
-- 槽位之间只靠应用绑定与咨询锁隔离，不是数据库级安全边界（RD-2）：数据库保证的是预览身份碰不到共享测试库和生产范围。

\set ON_ERROR_STOP on

select (:'slots' ~ '^[1-9][0-9]?$') as slots_ok \gset
\if :slots_ok
\else
  \echo '用法：psql <管理员连接串> -v slots=<1 到 99 的整数> -f preview-slots-admin.sql'
  \quit
\endif

-- 角色：不存在才建；已有同名角色保持原样（运行时核对会发现多余的权限）。
select format('create role %I %s', r.name, r.attributes)
from (values ('preview_migrator', 'login'), ('preview_web', 'login'), ('preview_worker', 'nologin')) as r(name, attributes)
where not exists (select 1 from pg_roles where rolname = r.name)
\gexec

-- 槽位 schema pr_slot_01 … pr_slot_NN：属主是管理员；迁移角色可建表，运行时角色只能用。
select format('create schema if not exists %I', 'pr_slot_' || lpad(n::text, 2, '0')) from generate_series(1, :slots) as n
\gexec
select format('revoke all on schema %I from public', 'pr_slot_' || lpad(n::text, 2, '0')) from generate_series(1, :slots) as n
\gexec
select format('grant usage, create on schema %I to preview_migrator', 'pr_slot_' || lpad(n::text, 2, '0')) from generate_series(1, :slots) as n
\gexec
select format('grant usage on schema %I to preview_web, preview_worker', 'pr_slot_' || lpad(n::text, 2, '0')) from generate_series(1, :slots) as n
\gexec

-- 登记 schema：槽位状态、等待建的头、回收回执、已发过的容量事件。
create schema if not exists preview_slot_admin;
revoke all on schema preview_slot_admin from public;

create table if not exists preview_slot_admin.slots(
  slot text primary key,
  state text not null check (state in ('free', 'building', 'ready', 'releasing')),
  pr integer,
  sha text,
  generation bigint not null default 0,
  base_sha text,
  lease_until timestamptz,
  releasing_since timestamptz,
  updated_at timestamptz not null default now(),
  check ((state = 'free') = (pr is null and sha is null)));
create unique index if not exists slots_sha on preview_slot_admin.slots(sha) where sha is not null;
create unique index if not exists slots_current on preview_slot_admin.slots(pr) where state in ('building', 'ready');
create unique index if not exists slots_releasing on preview_slot_admin.slots(pr) where state = 'releasing';
create table if not exists preview_slot_admin.pending(
  pr integer primary key,
  sha text not null,
  requested_at timestamptz not null);
create table if not exists preview_slot_admin.reaps(
  id bigserial primary key,
  at timestamptz not null,
  trigger text not null,
  released integer not null,
  free integer not null,
  busy integer not null,
  oldest_lease_minutes integer,
  run_id bigint not null);
create table if not exists preview_slot_admin.events(
  key text primary key,
  at timestamptz not null);

-- 每个槽位一行登记，初始都是空闲；已有的行（加槽位时）不动。
insert into preview_slot_admin.slots(slot, state)
select 'pr_slot_' || lpad(n::text, 2, '0'), 'free' from generate_series(1, :slots) as n
on conflict (slot) do nothing;

-- 迁移角色：登记 schema 的 USAGE 与四张表的读写（回执表的自增序列要 USAGE 与 SELECT）；运行时角色：只读 slots。
grant usage on schema preview_slot_admin to preview_migrator, preview_web;
grant select, insert, update, delete on preview_slot_admin.slots, preview_slot_admin.pending, preview_slot_admin.reaps, preview_slot_admin.events to preview_migrator;
grant usage, select on sequence preview_slot_admin.reaps_id_seq to preview_migrator;
grant select on preview_slot_admin.slots to preview_web;

-- 自查：三个角色都在；对共享测试库与生产范围的权限（存在的 schema 才查）应全是 f；运行时角色对槽位只有 USAGE。
select r.rolname,
  r.rolsuper as superuser,
  has_database_privilege(r.rolname, current_database(), 'CREATE') as database_create,
  exists (select 1 from pg_namespace n
          where n.nspname in ('business_test', 'business_prod', 'business_test_backup', 'business_prod_backup')
            and has_schema_privilege(r.rolname, n.nspname, 'USAGE, CREATE')) as reaches_business_schema
from pg_roles r where r.rolname in ('preview_migrator', 'preview_web', 'preview_worker') order by r.rolname;
