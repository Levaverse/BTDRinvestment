// 假 pg：migrate() 在 connect() 里 import("pg")，测试用 fake-pg-register.mjs 把 "pg" 解析到本文件，所以不需要装 pg，
// 也不需要给 migrate-schema.mjs 开测试专用入口。Client 按 SQL 文本返回预置结果并把每条 SQL 记进 log。
// state（可由环境变量 FAKE_PG_STATE 给出，或在同一进程里直接改）：ledger [{ name, digest }] 是库里已应用的迁移账本，releases [{ sha, types }] 是已记录的发布位置；
// 都不给就是一个空库（无越权、无表、无已应用的迁移）。连接用户名以 prod_migrator 开头时，身份查询答生产角色与 business_prod。
export const log = [];
export const state = JSON.parse(process.env.FAKE_PG_STATE ?? "{}");

const empty = () => ({ rows: [], rowCount: 0 });
const rowsOf = (rows) => ({ rows, rowCount: rows.length });

// 破坏性迁移的备份（2.3a 阶段 5）：state.backup 给出备份 schema 与表的状态；不给就是"没有备份 schema"。
//   present / usable：备份 schema 存在、本迁移角色有 USAGE 与 CREATE；exposed：运行时角色或 public 能用它；crossing：本迁移角色碰得到另一侧的备份 schema；
//   tables / columns（"表.列"）：业务 schema 里实际有的；source / saved：源表与备份表的行数与摘要（{ n, d }）；
//   forced：这些表开着 FORCE ROW LEVEL SECURITY（pg_class.relforcerowsecurity 为真，默认都是假）；
//   filtered：整表被迁移角色的行级安全策略过滤——`set local row_security = off` 时读这些表（整表复制、两次摘要）报 SQLSTATE 42501；没关时读到同一个子集 visible（默认空表），
//   源与备份读到的一样，所以不关 row_security 时读回核对照样相等（这正是要防的漏洞）。
const backupState = () => ({
  present: false, usable: false, exposed: false, crossing: false, tables: [], columns: [], forced: [], filtered: false, visible: { n: "0", d: "" },
  source: { n: "0", d: "" }, saved: { n: "0", d: "" }, ...(state.backup ?? {}),
});
const policyError = () => Object.assign(new Error('query would be affected by row-level security policy for table "orders"'), { code: "42501" });

export class Client {
  constructor(config) {
    const url = new URL(config.connectionString);
    this.production = url.username.startsWith("prod_migrator");
    // `set local row_security` 只活到事务结束（begin、commit、rollback 都把它还原成默认的 on）。
    this.rowSecurity = "on";
    log.push({ kind: "new", host: url.hostname });
  }

  async connect() {
    log.push({ kind: "connect" });
  }

  async query(sql, params) {
    log.push({ kind: "query", sql, params });
    const rowSecurity = /^\s*set local row_security = (on|off)\s*$/i.exec(sql);
    if (rowSecurity) {
      this.rowSecurity = rowSecurity[1].toLowerCase();
      return empty();
    }
    if (/^\s*(?:begin|commit|rollback)\s*$/i.test(sql)) this.rowSecurity = "on";
    if (/select current_user as role, current_schema\(\) as schema/.test(sql)) {
      return { rows: [this.production ? { role: "prod_migrator", schema: "business_prod" } : { role: "test_migrator", schema: "business_test" }], rowCount: 1 };
    }
    if (/select name, digest from _business_migrations/.test(sql)) {
      const rows = (state.ledger ?? []).map(({ name, digest }) => ({ name, digest }));
      return { rows, rowCount: rows.length };
    }
    if (/select sha, types from _business_releases/.test(sql)) {
      const rows = (state.releases ?? []).map(({ sha, types }) => ({ sha, types }));
      return { rows, rowCount: rows.length };
    }
    if (/to_regnamespace\(\$1\) is not null as present/.test(sql)) return rowsOf([{ present: backupState().present }]);
    if (/has_schema_privilege\(current_user, \$1, 'USAGE'\) and has_schema_privilege/.test(sql)) return rowsOf([{ ok: backupState().usable }]);
    // 'USAGE' 的那条是备份 schema 的隔离核对；assertIsolation 里同样开头的那条问的是 'CREATE'，不在这里应答。
    if (/select 1 from pg_roles r where r\.rolname = any\(\$2\) and has_schema_privilege\(r\.rolname, \$1, 'USAGE'\)/.test(sql)) return backupState().exposed ? rowsOf([{ "?column?": 1 }]) : empty();
    if (/where n\.nspname = \$1 and \(has_schema_privilege\(current_user/.test(sql)) return backupState().crossing ? rowsOf([{ "?column?": 1 }]) : empty();
    if (/select c\.relname, c\.relforcerowsecurity from pg_class c join pg_namespace/.test(sql)) {
      return rowsOf(backupState().tables.map((relname) => ({ relname, relforcerowsecurity: backupState().forced.includes(relname) })));
    }
    if (/select c\.relname, a\.attname from pg_attribute/.test(sql)) return rowsOf(backupState().columns.map((entry) => ({ relname: entry.split(".")[0], attname: entry.split(".")[1] })));
    // 整表复制（create table … as table …）与两次摘要：被策略过滤的表在 row_security 关着时报错，开着时源与备份读到同一个子集。
    if (/^\s*create table [^ ]+ as table /.test(sql) && backupState().filtered && this.rowSecurity === "off") throw policyError();
    if (/count\(\*\)::bigint as n/.test(sql)) {
      if (backupState().filtered) {
        if (this.rowSecurity === "off" && !/_backup\./.test(sql)) throw policyError();
        return rowsOf([backupState().visible]);
      }
      return rowsOf([/_backup\./.test(sql) ? backupState().saved : backupState().source]);
    }
    // 隔离核对、业务表核对、列信息：都返回空结果（无越权、无表）。
    return empty();
  }

  async end() {
    log.push({ kind: "end" });
  }
}

export default { Client };
