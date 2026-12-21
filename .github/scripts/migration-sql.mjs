// 迁移 SQL 的静态核对：词法规范化、破坏性迁移的声明、追加式白名单。
// 本文件只含纯函数：导入与调用都不读环境变量、不起子进程、不读写文件、不连库。
// 放在这里而不是 migrate-schema.mjs，是因为类别表（change-classes.mjs）的"破坏性迁移"一行要在规则里调用 parseDestructiveDeclaration 与 safeMigration，
// 而 migrate-schema.mjs 已经导入 change-classes.mjs（直接放进去会成环）。migrate-schema.mjs 原样重新导出这三个函数，旧的导入方不用改。

// Scan once, left to right, the way PostgreSQL lexes: a string literal ('' is an escaped quote) becomes '',
// a line comment (-- up to \n or \r) or a block comment (/* */, nested) becomes one space.
// Anything that needs a second lexer state is refused: dollar quoting, or an unterminated string or comment.
export function normalizeSql(source, name) {
  const dollar = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;
  let out = "";
  let at = 0;
  while (at < source.length) {
    const char = source[at];
    if (char === "'") {
      at += 1;
      while (source[at] !== "'" || source[at + 1] === "'") {
        if (at >= source.length) throw new Error("Close every string literal in " + name);
        at += source[at] === "'" ? 2 : 1;
      }
      at += 1;
      out += "''";
    } else if (char === "-" && source[at + 1] === "-") {
      while (at < source.length && source[at] !== "\n" && source[at] !== "\r") at += 1;
      out += " ";
    } else if (char === "/" && source[at + 1] === "*") {
      let depth = 1;
      at += 2;
      while (depth > 0) {
        if (at >= source.length) throw new Error("Close every block comment in " + name);
        if (source[at] === "/" && source[at + 1] === "*") {
          depth += 1;
          at += 2;
        } else if (source[at] === "*" && source[at + 1] === "/") {
          depth -= 1;
          at += 2;
        } else {
          at += 1;
        }
      }
      out += " ";
    } else {
      dollar.lastIndex = at;
      if (char === "$" && dollar.test(source)) throw new Error("Use plain SQL without dollar-quoted strings in " + name);
      out += char;
      at += 1;
    }
  }
  return out;
}

// ───────── 破坏性迁移的声明（2.3a 阶段 5 第 29 项） ─────────
//
// 文件名 <时间戳>_<业主>_destructive_<说明>.sql；文件开头（前面只允许空行）写：
//   -- destructive: v1
//   -- destructive-object: table <表> | column <表>.<列> | type <表>.<列> | rows <表>      （至少 1 行、至多 10 行，同一对象不得写两次）
// 有声明 ⇔ 文件名含 _destructive_，两者不一致就抛错；声明之外的任何一行再出现 destructive: 或 destructive-object: 也抛错。
// 它读原始文本（normalizeSql 会把注释换成空格，所以在规范化之前解析）。名字不带 schema 前缀。
const OBJECT_NAME = "[a-z_][a-z0-9_]{0,62}";
const OBJECT_LINE = new RegExp("^-- destructive-object: (table|column|type|rows) (" + OBJECT_NAME + ")(?:\\.(" + OBJECT_NAME + "))?$");
const DECLARATION_FIRST_LINE = "-- destructive: v1";
const STRAY_DECLARATION = /destructive(?:-object)?\s*:/i;
const MAX_DECLARED_OBJECTS = 10;

export const isDestructiveName = (name) => String(name).includes("_destructive_");

export function parseDestructiveDeclaration(source, name) {
  const bad = () => new Error("Fix the destructive declaration in " + name);
  const marked = isDestructiveName(name);
  const lines = String(source).split(/\r\n|\r|\n/);
  let at = 0;
  while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 1;
  if (lines[at] !== DECLARATION_FIRST_LINE) {
    if (marked || lines.some((line) => STRAY_DECLARATION.test(line))) throw bad();
    return null;
  }
  if (!marked) throw bad();
  at += 1;
  const objects = [];
  const seen = new Set();
  while (at < lines.length && lines[at].startsWith("-- destructive-object:")) {
    const match = OBJECT_LINE.exec(lines[at]);
    if (!match) throw bad();
    const [, kind, table, column] = match;
    // column 与 type 要写 <表>.<列>，table 与 rows 只写 <表>。
    if ((kind === "column" || kind === "type") !== (column !== undefined)) throw bad();
    const key = kind + " " + table + (column === undefined ? "" : "." + column);
    if (seen.has(key)) throw bad();
    seen.add(key);
    objects.push({ kind, table, column: column ?? null });
    at += 1;
  }
  if (objects.length < 1 || objects.length > MAX_DECLARED_OBJECTS) throw bad();
  if (lines.slice(at).some((line) => STRAY_DECLARATION.test(line))) throw bad();
  return { version: 1, objects };
}

// 声明里的一个对象写成一个字符串：与 _backups 账本的 object 列同一写法。
export const destructiveObjectKey = ({ kind, table, column }) => kind + " " + table + (column === null || column === undefined ? "" : "." + column);

// 规范化之后（空白已折叠成一个空格）精确认四种破坏性语句，返回 { kind, table, column } 或 null；其他写法（cascade、if exists、一条语句多张表、schema 前缀、带引号的名字）一概不认。
const STATEMENT_NAME = "(" + OBJECT_NAME + ")";
const STATEMENT_TYPE = "([a-z][a-z0-9_]*(?: [a-z][a-z0-9_]*)*(?:\\(\\d+(?:, ?\\d+)?\\))?(?:\\[\\])?)";
const DROP_TABLE = new RegExp("^drop table " + STATEMENT_NAME + "$", "i");
const DROP_COLUMN = new RegExp("^alter table " + STATEMENT_NAME + " drop column " + STATEMENT_NAME + "$", "i");
const ALTER_TYPE = new RegExp("^alter table " + STATEMENT_NAME + " alter column " + STATEMENT_NAME + " type " + STATEMENT_TYPE + "(?: using " + STATEMENT_NAME + "::" + STATEMENT_TYPE + ")?$", "i");
const TRUNCATE_TABLE = new RegExp("^truncate(?: table)? " + STATEMENT_NAME + "$", "i");

function destructiveStatement(statement) {
  const text = statement.replace(/\s+/g, " ").trim();
  let match = DROP_TABLE.exec(text);
  if (match) return { kind: "table", table: match[1].toLowerCase(), column: null };
  match = DROP_COLUMN.exec(text);
  if (match) return { kind: "column", table: match[1].toLowerCase(), column: match[2].toLowerCase() };
  match = ALTER_TYPE.exec(text);
  if (match) {
    const [, table, column, type, using, cast] = match;
    // 类型词里混进 using 或 collate（例如 `type integer using c` 没有 ::，被类型规则整句吞下）不算；using 只许是被改的那一列。
    const words = [type, cast ?? ""].join(" ").toLowerCase().split(" ");
    if (words.includes("using") || words.includes("collate")) return null;
    if (using !== undefined && using.toLowerCase() !== column.toLowerCase()) return null;
    return { kind: "type", table: table.toLowerCase(), column: column.toLowerCase() };
  }
  match = TRUNCATE_TABLE.exec(text);
  if (match) return { kind: "rows", table: match[1].toLowerCase(), column: null };
  return null;
}

// 追加式白名单；带声明的文件另收四种精确的破坏性语句。
//   - 没有声明时行为不变：任何 drop、truncate 仍被禁用词拦下。
//   - 有声明时：禁用词检查照旧，只从备选里去掉 drop、truncate 两个词；每条破坏性语句都必须对上一个声明的对象，每个声明的对象恰好被一条语句用到；其余语句走原有白名单，并且不得含 drop、truncate。
//   - bootstrap: true 的文件带声明 → 抛错（引导迁移不许破坏）。
const FORBIDDEN_WORDS = [
  "role", "schema", "search_path", "function", "procedure", "trigger", "extension", "program", "security\\s+definer", "truncate", "drop", "commit", "rollback",
  "concurrently", "do", "copy", "foreign\\s+data", "set_config", "dblink", "lo_import", "lo_export", "pg_read_file", "pg_write_file",
];
const forbiddenWords = (declared) =>
  new RegExp("\\b(?:" + FORBIDDEN_WORDS.filter((word) => !(declared && (word === "drop" || word === "truncate"))).join("|") + ")\\b", "i");
// Roles the database provider creates for its public data API: Supabase `anon` and `authenticated`, Neon Data API `anonymous` and `authenticated`.
// Defined here (migrate-schema.mjs imports this file, so the constant cannot live there) and re-exported by migrate-schema.mjs, where assertIsolation, assertTables and the backup check use it.
// The reserved-name pattern below is built from it, so a role added to the list is refused in migration SQL at the same time.
export const PROVIDER_PUBLIC_ROLES = Object.freeze(["anon", "anonymous", "authenticated"]);
const RESERVED_NAMES = new RegExp("\\b(?:public|" + PROVIDER_PUBLIC_ROLES.join("|") + "|_business_migrations|_business_releases)\\b", "i");

export function safeMigration(source, name, scope, { bootstrap = false } = {}) {
  const declaration = parseDestructiveDeclaration(source, name);
  if (declaration !== null && bootstrap === true) throw new Error("A bootstrap migration may not be destructive: " + name);
  const roles = source.replaceAll(':"web_role"', scope + "_web").replaceAll(':"worker_role"', scope + "_worker");
  // Strip standard literals and comments in one scan before admitting additive statements.
  if (/\\|\/\*/.test(roles)) throw new Error("Use plain SQL with standard single-quoted literals in " + name);
  const syntax = normalizeSql(roles, name);
  if (/[\\$"]|\/\*|(?:[\w"]\s*\.\s*[\w"])/.test(syntax) || forbiddenWords(declaration !== null).test(syntax)) {
    throw new Error("Use schema-relative additive SQL in " + name);
  }
  // PostgreSQL's blanks are exactly space, tab, newline, carriage return, form feed and vertical tab, and it reads every byte from 0x80 up (outside strings and comments, which are
  // gone from `syntax`) as a letter of an unquoted identifier: a non-breaking space (U+00A0), an em space (U+2003) or an ideographic space (U+3000) is part of a name, not a gap.
  // JavaScript's \s and trim() treat those as blanks, so the checks below would read `drop table orders<NBSP>` as `drop table orders` (a declared, backed-up table) while PostgreSQL
  // drops the table named "orders<NBSP>". Allow only printable ASCII and those six blanks here (anything else: control characters, DEL, every non-ASCII character), so that \s, trim()
  // and the word checks below mean exactly what PostgreSQL means; non-ASCII text stays welcome inside comments and string literals.
  if (/[^\t\n\v\f\r\x20-\x7e]/.test(syntax)) throw new Error("Use ASCII characters outside comments and string literals in " + name);
  // Only the caller's explicit `bootstrap: true` skips the additive allow-list; a file name never does, and neither does any other truthy value.
  if (bootstrap !== true) {
    const declared = new Set((declaration?.objects ?? []).map(destructiveObjectKey));
    const used = new Set();
    for (const statement of syntax.split(";").map((part) => part.trim()).filter(Boolean)) {
      const destructive = declaration === null ? null : destructiveStatement(statement);
      if (destructive !== null) {
        const key = destructiveObjectKey(destructive);
        if (!declared.has(key) || used.has(key)) throw new Error("Write one statement for each declared destructive object in " + name);
        if (RESERVED_NAMES.test(statement)) throw new Error("Restrict grants and object names to business roles and tables in " + name);
        used.add(key);
        continue;
      }
      if (declaration !== null && /\b(?:drop|truncate)\b/i.test(statement)) {
        throw new Error("Only the declared destructive statements may drop or truncate in " + name);
      }
      if (!/^(?:create\s+(?:table|(?:unique\s+)?index|policy)|alter\s+table\s+\w+\s+(?:add\s+(?:column|constraint)|enable\s+row\s+level\s+security)|grant\s+(?:select|insert|update|delete|references))\b/i.test(statement)) {
        throw new Error("Only additive DDL, RLS and grants are accepted in " + name);
      }
      if (RESERVED_NAMES.test(statement)) {
        throw new Error("Restrict grants and object names to business roles and tables in " + name);
      }
      if (/\b(?:as\s+(?:select|with)|inherits|partition\s+of)\b/i.test(statement)) {
        throw new Error("Create an empty table in " + name);
      }
    }
    if (declaration !== null && used.size !== declared.size) throw new Error("Write one statement for each declared destructive object in " + name);
  }
  return roles;
}
