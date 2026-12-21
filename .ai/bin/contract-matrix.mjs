// 契约完备性矩阵（M4B 2.10b）：把每条锁定用例访问的地址对到 src/app 的页面或接口文件，再按守卫同样的顺序算出业主；
// 用例所属板块不是业主、又没有登记对应接线的，就是缺口。E2 动作 8c 在本机检出地基 PR 头运行，不进 CI。
// 用法（在仓库根运行）：node .ai/bin/contract-matrix.mjs [--all]
// 读：e2e/support/required-tests.json、e2e/acceptance/*.spec.ts（不含 delivered/）、docs/modules.json、docs/wiring.md、
//     .github/protected-paths.txt、git ls-files 列出的 src/app 与中间件文件。不联网、不写文件。
// 退出码：0 没有缺口也没有待核对；1 有缺口或有待核对；2 读不到登记或板块表、分词失败。
// 末行：CONTRACT-MATRIX cases=<n> accesses=<n> gaps=<n> todo=<n> unresolved=<n>（unresolved 是 gaps 的一部分）。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseWiring, testBlocks, tokenize } from "./acceptance-lib.mjs";
import { matchesPathPattern, sharedEntry } from "../../.github/scripts/path-pattern.mjs";

const PAGE_FILE = /^page\.(?:tsx|ts|jsx|js|mdx)$/;
const API_FILE = /^route\.(?:ts|js)$/;
const MIDDLEWARE = new Set(["middleware.ts", "proxy.ts", "src/middleware.ts", "src/proxy.ts"]);
const REQUEST_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "fetch"]);
const SCORE = { static: 3, dynamic: 2, catchall: 1, optional: 0 };

function segmentType(seg) {
  if (/^\[\[\.\.\.[^\]]+\]\]$/.test(seg)) return "optional";
  if (/^\[\.\.\.[^\]]+\]$/.test(seg)) return "catchall";
  if (/^\[[^\]]+\]$/.test(seg)) return "dynamic";
  return "static";
}

// → { routes: [{ file, kind, segments: [{ type, name }], slot }], rewriteRisk, dirs: Set }
export function buildRoutes(files) {
  const routes = [];
  const dirs = new Set();
  let rewriteRisk = false;
  for (const file of files) {
    if (MIDDLEWARE.has(file)) rewriteRisk = true;
    if (!file.startsWith("src/app/")) continue;
    const parts = file.slice("src/app/".length).split("/");
    const name = parts.pop();
    let acc = "src/app";
    dirs.add(acc);
    for (const p of parts) {
      acc += "/" + p;
      dirs.add(acc);
    }
    const kind = PAGE_FILE.test(name) ? "page" : API_FILE.test(name) ? "api" : null;
    if (!kind) continue;
    if (parts.some((p) => /^\((?:\.|\.\.|\.\.\.)\)/.test(p))) continue; // 拦截路由
    let slot = false;
    const segments = [];
    for (const p of parts) {
      if (/^\(.*\)$/.test(p)) continue; // 路由组
      if (p.startsWith("@")) {
        slot = true;
        continue;
      }
      segments.push({ type: segmentType(p), name: p });
    }
    routes.push({ file, kind, segments, slot });
  }
  return { routes, rewriteRisk, dirs };
}

function urlSegments(url) {
  let u = String(url);
  const hash = u.indexOf("#");
  if (hash >= 0) u = u.slice(0, hash);
  const q = u.indexOf("?");
  if (q >= 0) u = u.slice(0, q);
  u = u.replace(/^https?:\/\/[^/]*/, "");
  while (u.length > 1 && u.endsWith("/")) u = u.slice(0, -1);
  return u.split("/").filter((s) => s !== "").map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
}

// 逐段打分，返回每个 URL 段一项分数的数组；不匹配返回 null。
function scoreRoute(route, segs) {
  const out = [];
  let i = 0;
  const r = route.segments;
  for (let j = 0; j < r.length; j++) {
    const seg = r[j];
    if (seg.type === "static") {
      if (i >= segs.length || segs[i] !== seg.name) return null;
      out.push(SCORE.static);
      i++;
    } else if (seg.type === "dynamic") {
      if (i >= segs.length) return null;
      out.push(SCORE.dynamic);
      i++;
    } else {
      if (j !== r.length - 1) return null; // 全捕获只能是最后一段
      if (seg.type === "catchall" && i >= segs.length) return null;
      while (i < segs.length) {
        out.push(SCORE[seg.type]);
        i++;
      }
    }
  }
  return i === segs.length ? out : null;
}

function compareScores(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function hypotheticalFile(dirs, segs, kind) {
  let cur = "src/app";
  let used = 0;
  const childOf = (dir, pick, depth = 0) => {
    const direct = pick(dir);
    if (direct) return direct;
    if (depth >= 3) return null;
    for (const d of dirs) {
      if (d.startsWith(dir + "/") && !d.slice(dir.length + 1).includes("/") && /^\(.*\)$/.test(d.slice(dir.length + 1))) {
        const hit = childOf(d, pick, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (const seg of segs) {
    const staticHit = childOf(cur, (dir) => (dirs.has(dir + "/" + seg) ? dir + "/" + seg : null));
    const hit = staticHit ?? childOf(cur, (dir) => {
      for (const d of dirs) {
        if (d.startsWith(dir + "/") && !d.slice(dir.length + 1).includes("/") && /^\[[^\].]+\]$/.test(d.slice(dir.length + 1))) return d;
      }
      return null;
    });
    if (!hit) break;
    cur = hit;
    used++;
  }
  const rest = segs.slice(used);
  return [cur, ...rest, kind === "api" ? "route.ts" : "page.tsx"].join("/");
}

// → { best: [{ file, slot, dynamicFirst }], hypothetical: { file } | null }
export function matchUrl(table, url, kind) {
  const segs = urlSegments(url);
  const pick = (want) => {
    const hits = [];
    for (const route of table.routes) {
      if (route.kind !== want) continue;
      const score = scoreRoute(route, segs);
      if (score) hits.push({ route, score });
    }
    if (hits.length === 0) return [];
    let top = hits[0].score;
    for (const h of hits) if (compareScores(h.score, top) > 0) top = h.score;
    return hits.filter((h) => compareScores(h.score, top) === 0).map((h) => ({
      file: h.route.file,
      slot: h.route.slot,
      dynamicFirst: h.route.segments.length > 0 && h.route.segments[0].type !== "static",
    }));
  };
  let best = pick(kind === "api" ? "api" : "page");
  if (best.length === 0 && kind !== "api") best = pick("api");
  if (best.length > 0) return { best, hypothetical: null };
  return { best: [], hypothetical: { file: hypotheticalFile(table.dirs, segs, kind === "api" ? "api" : "page") } };
}

// 业主：① 共享入口 ② 受保护路径 ③ 可写路径。返回板块 ID 数组。
export function ownersOf(modules, path, protectedPaths) {
  if (sharedEntry.test(path)) {
    const claimed = modules.filter((m) => m.id !== "foundation" && (m.writablePaths ?? []).includes(path)).map((m) => m.id);
    return claimed.length ? claimed : ["foundation"];
  }
  const regexes = protectedPaths.map((p) => (p instanceof RegExp ? p : new RegExp(p)));
  if (regexes.some((re) => re.test(path))) return ["foundation"];
  const others = modules.filter((m) => m.id !== "foundation" && (m.writablePaths ?? []).some((pat) => matchesPathPattern(path, pat))).map((m) => m.id);
  if (others.length) return others;
  const foundation = modules.some((m) => m.id === "foundation" && (m.writablePaths ?? []).some((pat) => matchesPathPattern(path, pat)));
  return foundation ? ["foundation"] : [];
}

function routePathOf(file) {
  if (!file.startsWith("src/app/")) return null;
  const parts = file.slice("src/app/".length).split("/");
  parts.pop();
  return "/" + parts.filter((p) => !/^\(.*\)$/.test(p) && !p.startsWith("@")).join("/");
}

// 接线表的"入口"对得上这次访问：路由地址（方括号段按字面）与文件的路由地址或访问地址的路径部分逐段相等；文件路径与文件相等或按路径模式匹配。
export function entryMatches(entry, file, url) {
  const e = String(entry).split("#")[0].trim();
  if (e === "") return false;
  if (e.startsWith("/")) {
    const norm = (p) => p.split("/").filter(Boolean).join("/");
    const want = norm(e);
    const fromFile = routePathOf(file);
    if (fromFile !== null && norm(fromFile) === want) return true;
    return typeof url === "string" && url !== "" && norm(urlSegments(url).join("/")) === want;
  }
  return e === file || matchesPathPattern(file, e);
}

function tokenText(t) {
  return t.type === "str" ? JSON.stringify(t.value) : t.type === "tpl" ? "`" + t.value + "`" : String(t.value);
}

// 用例块里访问的地址，按出现顺序：→ [{ call, kind, method, url | null, raw }]
export function urlsOf(block, tokens) {
  const out = [];
  const end = block.endTok;
  const argOf = (open, call, kind, method) => {
    const first = tokens[open + 1];
    const after = tokens[open + 2];
    const literal = first && (first.type === "str" || (first.type === "tpl" && !first.hasExpr));
    const closes = after && after.type === "punct" && (after.value === "," || after.value === ")");
    let url = null;
    let raw = "";
    if (literal && closes) url = String(first.value);
    else {
      let depth = 0;
      for (let k = open + 1; k < end; k++) {
        const t = tokens[k];
        if (t.type === "punct" && "([{".includes(t.value)) depth++;
        else if (t.type === "punct" && ")]}".includes(t.value)) {
          if (depth === 0) break;
          depth--;
        } else if (t.type === "punct" && t.value === "," && depth === 0) break;
        raw += tokenText(t);
      }
    }
    out.push({ call, kind, method, url, raw: raw.slice(0, 60) });
  };
  for (let i = block.startTok; i <= end && i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];
    const prev = tokens[i - 1];
    const dot = (x) => x && x.type === "punct" && x.value === ".";
    const paren = (x) => x && x.type === "punct" && x.value === "(";
    if (dot(t) && next?.type === "id" && next.value === "goto" && paren(next2)) {
      argOf(i + 2, out.length + 1, "page", "GET");
    } else if (t.type === "id" && t.value === "request" && dot(next) && next2?.type === "id" && REQUEST_METHODS.has(next2.value) && paren(tokens[i + 3])) {
      const method = next2.value === "fetch" ? "GET" : next2.value.toUpperCase();
      argOf(i + 3, out.length + 1, "api", method);
    } else if (t.type === "id" && t.value === "fetch" && paren(next) && !dot(prev)) {
      argOf(i + 1, out.length + 1, "api", "GET");
    }
  }
  return out;
}

// 主分析。records 是登记 JSON（{ cases }），specs 是 { 路径: 文本 }，modules 是板块数组，wiring 是 parseWiring 的结果，
// files 是 git ls-files 的结果，protectedPaths 是正则（或正则源码）数组。
// → { rows, cases, accesses, gaps, todo, unresolved }；rows 每项 { caseId, call, url, file, mark, owner, code, kind: "ok"|"gap"|"todo", advice }
export function analyze({ records, specs, modules, wiring, files, protectedPaths }) {
  const table = buildRoutes(files);
  const links = wiring?.links ?? [];
  const rows = [];
  const cases = records?.cases ?? [];
  let accessCount = 0;
  for (const rec of cases) {
    const X = rec.module;
    const specText = specs[`e2e/acceptance/${X}.spec.ts`];
    let accesses = [];
    if (specText !== undefined) {
      const tokens = tokenize(specText);
      const block = testBlocks(specText).blocks.find((b) => b.id === rec.id);
      if (block) accesses = urlsOf(block, tokens);
    }
    const supplements = Array.isArray(rec.routes) ? rec.routes : [];
    const callBy = new Map(supplements.filter((r) => r && "call" in r).map((r) => [r.call, r]));
    const extras = supplements.filter((r) => r && "extra" in r);
    const hasNone = supplements.some((r) => r && "none" in r);
    const all = accesses.map((a) => {
      const sup = callBy.get(a.call);
      if (!sup) return { ...a, file: null };
      return { ...a, url: sup.url ?? a.url, file: sup.file ?? null };
    });
    for (const x of extras) {
      all.push({ call: "extra", kind: x.kind === "api" ? "api" : "page", method: x.method ?? "GET", url: x.extra, raw: "", file: x.file ?? null });
    }
    if (X !== "foundation" && all.length === 0 && !hasNone) {
      rows.push({
        caseId: rec.id, call: "-", url: "-", file: "-", mark: "", owner: "-", code: "no-access", kind: "gap",
        advice: "用例里没有可识别的访问：经辅助函数发的请求或点击进入的页面在登记的 routes 里用 extra 补录，确实不经过地址的写 none",
      });
    }
    for (const a of all) {
      accessCount += 1;
      const base = { caseId: rec.id, call: a.call, url: a.url ?? "-" };
      if (a.url === null) {
        rows.push({ ...base, url: "(" + a.raw + ")", file: "-", mark: "", owner: "-", code: "unresolved", kind: "gap",
          advice: "地址里有变量解析不出：在登记的 routes 里写 {\"call\": " + a.call + ", \"url\": \"<具体地址>\"}" });
        continue;
      }
      const m = matchUrl(table, a.url, a.kind);
      let file;
      let mark = "";
      let todoCode = null;
      if (m.best.length === 1) {
        file = m.best[0].file;
        if (m.best[0].slot) todoCode = "slot";
        else if (m.best[0].dynamicFirst && table.rewriteRisk) todoCode = "rewrite";
      } else if (m.best.length > 1) {
        file = m.best.map((b) => b.file).join("|");
        todoCode = "ambiguous";
      } else {
        file = m.hypothetical.file;
        mark = " (推测)";
      }
      if (a.file && files.includes(a.file)) {
        file = a.file;
        mark = " (声明)";
        todoCode = null;
      }
      if (todoCode) {
        rows.push({ ...base, file, mark, owner: "-", code: todoCode, kind: "todo",
          advice: "在登记的 routes 里写明实际文件（file），审查者抽查" });
        if (todoCode === "ambiguous") continue;
      }
      const owners = ownersOf(modules, file, protectedPaths);
      const owner = owners.join(",") || "-";
      let verdict = null;
      let via = null;
      if (X === "foundation") verdict = "pass";
      else if (owners.length === 0) verdict = "no-owner";
      else if (owners.length > 1) verdict = "multi-owner";
      else if (owners[0] === X) verdict = "pass";
      else {
        const link = links.find((l) => (rec.contracts ?? []).includes(l.id) && l.provider === owners[0] && l.consumers.includes(X) &&
          l.consumerCases.includes(rec.id) && entryMatches(l.entry, file, a.url));
        if (link) {
          verdict = "pass";
          via = link.id;
        } else verdict = "cross-owner";
      }
      if (verdict === "pass") {
        rows.push({ ...base, file, mark, owner, code: via ? "via:" + via : "ok", kind: "ok", advice: via ? "经 " + via : "" });
      } else {
        const advice = verdict === "cross-owner"
          ? "在 docs/wiring.md 加一行接线（提供者 " + owner + "、消费者 " + X + "、入口写 " + file + " 或地址）并在登记的 contracts 里引用，或者改用例只走 " + X + " 自己的入口"
          : verdict === "no-owner" ? "没有板块的可写路径覆盖这个文件：在 docs/modules.json 里补可写路径或交给地基"
            : "多个板块的可写路径都覆盖这个文件：收窄其中一个";
        rows.push({ ...base, file, mark, owner, code: verdict, kind: "gap", advice });
      }
    }
  }
  const gaps = rows.filter((r) => r.kind === "gap").length;
  const todo = rows.filter((r) => r.kind === "todo").length;
  const unresolved = rows.filter((r) => r.code === "unresolved").length;
  return { rows, cases: cases.length, accesses: accessCount, gaps, todo, unresolved };
}

export function formatRows(result, all = false) {
  const lines = [];
  for (const r of result.rows) {
    if (!all && r.kind === "ok") continue;
    lines.push([r.caseId, r.call, r.url, r.file + r.mark, r.owner, r.code, r.advice].join(" "));
  }
  lines.push("CONTRACT-MATRIX cases=" + result.cases + " accesses=" + result.accesses + " gaps=" + result.gaps + " todo=" + result.todo + " unresolved=" + result.unresolved);
  return lines;
}

function readSpecs(root) {
  const dir = join(root, "e2e/acceptance");
  const specs = {};
  if (!existsSync(dir)) return specs;
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".spec.ts")) specs["e2e/acceptance/" + name] = readFileSync(join(dir, name), "utf8");
  }
  return specs;
}

function lsFiles(root) {
  const r = spawnSync("git", ["-C", root, "ls-files", "--", "src/app", "middleware.ts", "proxy.ts", "src/middleware.ts", "src/proxy.ts"], { encoding: "utf8", maxBuffer: 16 * 1024 ** 2 });
  if (r.status !== 0) throw new Error("git ls-files failed");
  return r.stdout.split("\n").filter(Boolean);
}

export function main(argv, io = {}) {
  const root = io.root ?? process.cwd();
  const all = argv.includes("--all");
  if (argv.some((a) => a !== "--all")) return { code: 2, lines: ["Usage: contract-matrix.mjs [--all]"] };
  let records;
  let modules;
  try {
    records = JSON.parse(readFileSync(join(root, "e2e/support/required-tests.json"), "utf8"));
    modules = JSON.parse(readFileSync(join(root, "docs/modules.json"), "utf8")).modules;
    if (!Array.isArray(modules)) throw new Error("modules");
  } catch {
    return { code: 2, lines: ["CONTRACT-MATRIX 读不到 e2e/support/required-tests.json 或 docs/modules.json"] };
  }
  const wikiPath = join(root, "docs/wiring.md");
  const wiring = existsSync(wikiPath) ? parseWiring(readFileSync(wikiPath, "utf8")) : { links: [], server: [], errors: [] };
  let protectedPaths = [];
  try {
    protectedPaths = readFileSync(join(root, ".github/protected-paths.txt"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => new RegExp(l));
  } catch {
    return { code: 2, lines: ["CONTRACT-MATRIX 读不到 .github/protected-paths.txt"] };
  }
  let result;
  try {
    result = analyze({ records, specs: readSpecs(root), modules, wiring, files: io.files ?? lsFiles(root), protectedPaths });
  } catch (e) {
    return { code: 2, lines: ["CONTRACT-MATRIX 分析失败（" + String(e.message).slice(0, 120) + "）"] };
  }
  return { code: result.gaps > 0 || result.todo > 0 ? 1 : 0, lines: formatRows(result, all) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = main(process.argv.slice(2));
  process.stdout.write(lines.join("\n") + "\n");
  process.exitCode = code;
}
