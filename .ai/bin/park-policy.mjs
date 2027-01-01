// 搁置后自动处理的策略表（云端版提交服务用，手册 3.5.4"搁置后自动处理"）：从 origin/main 的 docs/ops/authorizations.md 读"## 搁置后自动处理"一节。
// 表里一行一个停因码，按档位写"开"或"关"，再写每批至多开几个子任务。只认下面 KINDS 里的码；码对应哪种子任务写死在这里，不看表里的文字，
// 改表只能开关和改上限，改不了"做什么"。整节缺失、表头不对，一律当作全部关闭（老项目同步后行为不变，直到你加这一节）。
// 这个文件只由你改（改它的 PR 只能由你合进 main）；提交服务读的是 main 上的那一份，不读工作树。
// 导入本文件没有副作用。

// 停因码 → 子任务种类（merge-gate 的类别）：contract-missing 地基修订（foundation-repair），spec-suspect 锁定用例勘误（locked-test-erratum），
// type-sync 类型同步（type-sync）。schema-change（要改数据库结构）不自动处理：迁移要分迁移、类型两个 PR，照旧等你。
export const KINDS = Object.freeze({
  'contract-missing': 'repair',
  'spec-suspect': 'erratum',
  'type-sync': 'type-sync',
});
export const TIERS = Object.freeze(['minimal', 'standard', 'high']);
const HEADER = ['停因码', '子任务', '极简', '标准', '高保障', '每批上限'];
const SECTION = /^##\s+搁置后自动处理\s*$/;

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim().replace(/^`|`$/g, ''));

// → { rows: { <码>: { kind, tiers: { minimal, standard, high }, limit } }, problems: [<一句话>] }
export function parseParkPolicy(text) {
  const rows = {};
  const problems = [];
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => SECTION.test(line));
  if (start < 0) return { rows, problems };
  let header = null;
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (!line.trim().startsWith('|')) continue;
    const row = cells(line);
    if (header === null) {
      header = row;
      if (HEADER.some((name, index) => header[index] !== name)) {
        problems.push('表头不是：' + HEADER.join(' | '));
        return { rows: {}, problems };
      }
      continue;
    }
    if (row.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    const [code, , ...rest] = row;
    if (!Object.hasOwn(KINDS, code)) {
      problems.push('不认识的停因码：' + code);
      continue;
    }
    if (Object.hasOwn(rows, code)) {
      problems.push('重复的停因码：' + code);
      delete rows[code];
      continue;
    }
    const switches = rest.slice(0, 3);
    const limit = Number(rest[3]);
    if (switches.some((cell) => cell !== '开' && cell !== '关') || !/^[0-9]$/.test(rest[3] ?? '')) {
      problems.push(code + ' 这一行的档位格只能写开或关、上限只能是 0～9');
      continue;
    }
    rows[code] = {
      kind: KINDS[code],
      tiers: Object.fromEntries(TIERS.map((tier, index) => [tier, switches[index] === '开'])),
      limit,
    };
  }
  return { rows, problems };
}

// 这个停因码在这个档位能不能自动处理：开着、上限大于 0，返回 { kind, limit }；否则 null。
export function policyFor(policy, code, tier) {
  const row = policy?.rows?.[code];
  if (!row || !TIERS.includes(tier) || row.tiers[tier] !== true || row.limit <= 0) return null;
  return { kind: row.kind, limit: row.limit };
}

// ───── 子任务允许的改动（按种类的正向清单）─────
// 提交服务派发时把清单写进任务卡；子任务图的 child-scope.mjs 在推送前按同一份规则核对。合并照旧只经合并入口：
// merge-gate 算类别，可信入口不合改护栏的 PR，这里是多一道"不夹带、不降级"的核对。
export const TYPES_FILE = 'src/lib/database.types.ts';
export const FOUNDATION_NOTE = 'docs/decisions/foundation.md';
const ERRATUM = /^e2e\/acceptance\/(?!delivered\/).+\.spec\.ts$/;
// 地基修订不许碰的：其他窄类（锁定用例、夹具、类型、迁移）、护栏、计划和授权。
const NOT_REPAIR = [/^e2e\/acceptance\//, /^e2e\/fixtures\//, /^db\//, /^\.github\//, /^\.ai\//, /^\.claude\//, /^\.codex\//, /^\.gemini\//,
  /^(?:AGENTS|CLAUDE|GEMINI)\.md$/, /^docs\/(?:tier\.md|review-scope\.md|modules\.json|plan\.md|questionnaire\.md)$/, /^docs\/ops\//];

// 改动 [{ status: 'A'|'M'|'D', path }] 是哪一种：{ kind } 或 { kind: null, path: <第一个不合的路径> }。
// matches(path, pattern) 用 .github/scripts/path-pattern.mjs 的 matchesPathPattern；foundationPaths 是 main 上 docs/modules.json 里 foundation 的 writablePaths。
export function changeShape(changes, foundationPaths, matches) {
  if (!Array.isArray(changes) || changes.length === 0) return { kind: null, path: null };
  if (changes.every(({ path }) => path === TYPES_FILE)) return { kind: 'type-sync' };
  if (changes.length <= 3 && changes.every(({ status, path }) => status === 'M' && ERRATUM.test(path))) return { kind: 'erratum' };
  const outside = changes.find(({ path }) => path !== FOUNDATION_NOTE &&
    (path === TYPES_FILE || NOT_REPAIR.some(rule => rule.test(path)) || !(foundationPaths ?? []).some(pattern => matches(path, pattern))));
  return outside ? { kind: null, path: outside.path } : { kind: 'repair' };
}

// 任务卡里的"允许改的路径"。
export function childPaths(kind, foundationPaths) {
  if (kind === 'type-sync') return [TYPES_FILE];
  if (kind === 'erratum') return ['e2e/acceptance/**/*.spec.ts（只改 1～3 个已有的，不增删，不碰 e2e/fixtures/）'];
  return [...foundationPaths, FOUNDATION_NOTE];
}

// main 上 docs/modules.json 里 foundation 的 writablePaths；读不出来是 null。
export function foundationPathsOf(modulesText) {
  try {
    const found = JSON.parse(modulesText).modules.find(module => module.id === 'foundation');
    const paths = found?.writablePaths;
    return Array.isArray(paths) && paths.length > 0 && paths.every(path => typeof path === 'string' && path) ? paths : null;
  } catch {
    return null;
  }
}
