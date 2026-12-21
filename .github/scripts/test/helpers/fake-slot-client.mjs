// 假的预览槽位数据库客户端（M5 3.2）：按 SQL 文本应答并把每条语句记进 log；不连库，不装 pg。
// 数据库层（preview-slots-db.mjs）、入口（preview-slots-entry.mjs）与破坏性迁移的重放用例共用。
// 选项：
//   role         current_user 的值（默认 preview_migrator）
//   row          槽位登记行（select … for update 的结果）；null 表示没有这一行
//   objects      槽位里待删对象的 drop 语句（pg 用 %I 引用后给出的文本）
//   types        待删类型的 drop 语句
//   tableRows    assertTables 查到的有问题的表（默认没有）
//   readyRows    "置 ready"那条更新的影响行数（默认 1）
//   updateRows   登记表槽位更新的影响行数（默认 1）；可以是数组，按调用顺序取（用完取最后一个）
//   eventRows    容量事件插入的影响行数（默认 1）
//   pendingRows  pending 表的现有内容 [{ pr, sha }]
//   slots / pending  readState 读到的行
//   fail         [[正则, 错误]]：SQL 匹配时抛错（每条只抛一次，除非 repeat 为真）
//   answers      [[正则, 结果或函数]]：优先于内置应答
export function slotClient(options = {}) {
  const log = [];
  const state = { schema: null, calls: 0, updateCalls: 0 };
  const failures = (options.fail ?? []).map(([pattern, error, repeat]) => ({ pattern, error, repeat: repeat === true, used: false }));
  const rows = (list) => ({ rows: list, rowCount: list.length });
  const client = {
    log,
    sqls: () => log.map(({ sql }) => sql.replace(/\s+/g, " ").trim()),
    async connect() {
      log.push({ sql: "connect", params: [] });
    },
    async end() {
      log.push({ sql: "end", params: [] });
    },
    async query(sql, params = []) {
      log.push({ sql, params });
      const text = sql.replace(/\s+/g, " ").trim();
      for (const failure of failures) {
        if (failure.pattern.test(text) && (failure.repeat || !failure.used)) {
          failure.used = true;
          throw failure.error;
        }
      }
      for (const [pattern, answer] of options.answers ?? []) {
        if (pattern.test(text)) return typeof answer === "function" ? answer(text, params) : answer;
      }
      const search = /^set local search_path to (\S+),/.exec(text);
      if (search) {
        state.schema = search[1];
        return rows([]);
      }
      if (/^select current_user as role, current_schema\(\) as schema$/.test(text)) return rows([{ role: options.role ?? "preview_migrator", schema: state.schema }]);
      if (/^select current_user as role$/.test(text)) return rows([{ role: options.role ?? "preview_migrator" }]);
      if (/from preview_slot_admin\.slots where slot = \$1 for update$/.test(text)) return rows(options.row === null ? [] : [options.row ?? { state: "building", generation: 1, sha: "a".repeat(40) }]);
      if (/^update preview_slot_admin\.slots set state = 'ready'/.test(text)) {
        const n = options.readyRows ?? 1;
        return { rows: [], rowCount: n };
      }
      if (/^update preview_slot_admin\.slots set /.test(text)) {
        const list = [].concat(options.updateRows ?? 1);
        const n = list[Math.min(state.updateCalls, list.length - 1)];
        state.updateCalls += 1;
        return { rows: [], rowCount: n };
      }
      if (/^select pr, sha from preview_slot_admin\.pending order by pr$/.test(text)) return rows(options.pendingRows ?? []);
      if (/insert into preview_slot_admin\.events/.test(text)) return { rows: [], rowCount: options.eventRows ?? 1 };
      if (/select format\('drop %s if exists %I\.%I cascade'/.test(text)) return rows((options.objects ?? []).map((statement) => ({ statement })));
      if (/select format\('drop type if exists %I\.%I cascade'/.test(text)) return rows((options.types ?? []).map((statement) => ({ statement })));
      if (/^select c\.relname from pg_class c/.test(text)) return rows(options.tableRows ?? []);
      if (/from preview_slot_admin\.slots order by slot$/.test(text)) return rows(options.slots ?? []);
      if (/from preview_slot_admin\.pending order by requested_at, pr$/.test(text)) return rows(options.pending ?? []);
      if (/^select free, busy from preview_slot_admin\.reaps/.test(text)) return rows(options.lastReap ? [options.lastReap] : []);
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}
