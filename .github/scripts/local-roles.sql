-- 仅隔离本地数据库使用。远端由维护者事先创建对应受限身份。
create role test_migrator nologin;
create role test_web nologin;
create role test_worker nologin;
create role prod_migrator nologin;
create role prod_web nologin;
create role prod_worker nologin;
create schema business_test authorization test_migrator;
create schema business_prod authorization prod_migrator;
-- 破坏性迁移的备份 schema：属主是这里的管理角色，只授各自范围的迁移角色，运行时角色与 public 都不授；复验库里让备份代码能跑一遍。
create schema business_test_backup;
create schema business_prod_backup;
revoke all on schema business_test_backup, business_prod_backup from public;
grant usage, create on schema business_test_backup to test_migrator;
grant usage, create on schema business_prod_backup to prod_migrator;
revoke all on schema business_test, business_prod from public;
grant usage on schema business_test to test_web, test_worker;
grant usage on schema business_prod to prod_web, prod_worker;
alter role test_web set search_path = business_test, pg_catalog;
alter role test_worker set search_path = business_test, pg_catalog;
alter role prod_web set search_path = business_prod, pg_catalog;
alter role prod_worker set search_path = business_prod, pg_catalog;
set role prod_migrator;
create table business_prod.permission_fixture(id integer);
alter table business_prod.permission_fixture enable row level security;
reset role;
