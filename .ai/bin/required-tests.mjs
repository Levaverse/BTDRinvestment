// 用法（在仓库根运行）：
//   node .ai/bin/required-tests.mjs proofs --report <相对路径> --binding <相对路径> --run <相对路径> --sha <头提交 40 位> [--wiring docs/wiring.md]
//                                                                                          地基 PR 的 e2e 报告上，地基提供的证明用例两个视口都过，且报告与运行、候选提交绑定（E2 动作 8b）
//   node .ai/bin/required-tests.mjs check [--trusted-ref <引用>] [--require-trusted]     验收登记与 spec、计划、变更单、接线表对得上（进 pnpm acceptance）
//   node .ai/bin/required-tests.mjs status --trusted-ref <main 的 40 位提交号> [--ref <引用>] [--frozen-ref <引用>] [--results <目录，默认 local/ref>]
//                                                                                          本机看每条锁定用例的三态（意图已批准、断言经实现验证、正式锁定）；E2 动作 8a、8d 用
//   node .ai/bin/required-tests.mjs diff <基准> <头> [--trusted-ref <引用>]                一次改动是 L1 还是 L2、有没有命中放松检查（审查工具，不是检查）
// 退出码：check/status：0 通过，1 有问题（status 里 reference 用例过期 stale=yes、引用无效 invalid-ref、缺本机验证记录或与记录不符都算有问题），2 用法或环境错误，或"未核验"（要求可信记录却读不到 <提交号>:docs/changes.md，输出里列明路径）；diff：0 只动了 L2 或没有相关改动，10 动了 L1，20 命中放松检查，2 读不到引用、合并基点算不出或分词失败。
// 只读：不写任何文件，不联网；git 只用来读对象。批准来源只认 --trusted-ref 上的 docs/changes.md：
// check/diff 缺省 origin/main，读不到只打提示（pnpm acceptance 在 CI 里就是这样）；status 与 check --require-trusted 必须给 40 位提交号，读不到就是"未核验"（退出 2），不看候选提交自己的 docs/changes.md。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CASE_ID, SERVER_KINDS, matchParen, parseReport, parseWiring, safeRelPath, testBlocks } from "./acceptance-lib.mjs";
import { parseLabelTable, renderLabels } from "./gen-labels.mjs";

export const REGISTRY = "e2e/support/required-tests.json";
const CR_ID = /^CR-\d{3}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const DATA_CALLS = new Set(
  "fill type press selectOption setInputFiles goto getByRole getByLabel getByText getByPlaceholder getByTitle getByAltText locator get post put patch delete head fetch".split(" "),
);
const PLACEHOLDER = "⟨lit⟩";
const normalizeText = (text) => String(text).replace(/\r\n?/g, "\n");

// ---- 变更单：某张 CR 的批准状态 ----
// → "approved"（状态以"已批准"或"已并回"开头）| "unapproved"（有标题，但状态不是这两种或没有状态行）| "missing"（没有标题或没有文件）
// 状态行只看该标题到下一个标题之间第一条以 `- 状态：` 开头的行，不会读到下一张单的。
export function crStatus(text, cr) {
  if (typeof text !== "string") return "missing";
  const lines = normalizeText(text).split("\n");
  const i = lines.findIndex((l) => l.startsWith(`### ${cr}：`));
  if (i < 0) return "missing";
  for (let j = i + 1; j < lines.length && !/^#{1,3}\s/.test(lines[j]); j++) {
    if (lines[j].startsWith("- 状态：")) return /^(已批准|已并回)/.test(lines[j].slice("- 状态：".length).trim()) ? "approved" : "unapproved";
  }
  return "unapproved";
}

// ---- check ----
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameKeys = (obj, keys) => {
  const have = Object.keys(obj).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
};
const isStr = (v) => typeof v === "string" && v !== "";

function routeProblem(r) {
  if (!isObj(r)) return "不是对象";
  const keys = Object.keys(r);
  if ("call" in r) {
    if (!keys.every((k) => ["call", "url", "file"].includes(k)) || !("url" in r)) return "call 形状只许 call、url、file";
    if (!Number.isInteger(r.call) || r.call < 1 || !isStr(r.url) || ("file" in r && !isStr(r.file))) return "call 要是正整数，url 要写具体地址";
    return null;
  }
  if ("extra" in r) {
    if (!keys.every((k) => ["extra", "kind", "method", "file"].includes(k)) || !("kind" in r) || !("method" in r)) return "extra 形状只许 extra、kind、method、file";
    if (!isStr(r.extra) || !["page", "api"].includes(r.kind) || !METHODS.has(r.method) || ("file" in r && !isStr(r.file))) return "extra 要写地址，kind 为 page 或 api，method 是 HTTP 方法";
    return null;
  }
  if ("none" in r) {
    if (keys.length !== 1 || !isStr(r.none)) return "none 要写理由，且不许有别的键";
    return null;
  }
  return "不是 call、extra、none 三种形状之一";
}

// reference 的 evidence 必须是 ref-verify 的末行（REF-VERIFY …，全部变异被抓到、正例全过、counted=yes），且与同一对象里的 at、impl、cases 互相对得上。
const REF_EVIDENCE = /^REF-VERIFY module=(\S+) base=([0-9a-f]{12}) head=([0-9a-f]{12}) cases=(\d+) verified=(\d+) skipped=(\d+) pass=(\d+) mutations=(\d+) caught=(\d+) survived=0 wrong=0 inconclusive=0 counted=yes$/;

function verifiedProblem(v, moduleId, caseId) {
  if (!isObj(v)) return "verified 要恰有 state、at、by、evidence 四项（state 为 reference 时另加 impl、cases，共六项）";
  if (v.state === "unverified") {
    if (!sameKeys(v, ["state", "at", "by", "evidence"])) return "verified 要恰有 state、at、by、evidence 四项";
    return v.at === null && v.by === null && v.evidence === null ? null : "unverified 时 at、by、evidence 都要是 null";
  }
  if (v.state === "reference") {
    if (!sameKeys(v, ["state", "at", "by", "evidence", "impl", "cases"])) return "reference 的 verified 要恰有 state、at、by、evidence、impl、cases 六项";
    if (moduleId === "foundation") return "foundation 用例的 verified 一律写 unverified（它们由 E2 动作 8b 核对）";
    if (typeof v.at !== "string" || !SHA40.test(v.at)) return "reference 的 at 要是 40 位提交号（地基基线，就是 ref-plan.json 的 base）";
    if (typeof v.impl !== "string" || !SHA40.test(v.impl)) return "reference 的 impl 要是 40 位提交号（参考实现，就是 ref-plan.json 的 head）";
    if (v.by !== "e1c") return 'reference 的 by 要写 "e1c"';
    if (!Array.isArray(v.cases) || v.cases.length === 0 || v.cases.some((x) => typeof x !== "string" || !CASE_ID.test(x) || x.split(":")[0] !== moduleId) ||
        new Set(v.cases).size !== v.cases.length || !v.cases.includes(caseId)) return "reference 的 cases 要是本板块实际验证的用例编号数组（不重复，含这条用例自己）";
    if (typeof v.evidence !== "string" || v.evidence === "" || [...v.evidence].length > 200) return "reference 的 evidence 要是不超过 200 字的 REF-VERIFY 末行";
    const m = REF_EVIDENCE.exec(v.evidence);
    if (!m) return "reference 的 evidence 要原样写 ref-verify 的 REF-VERIFY 末行（counted=yes，survived、wrong、inconclusive 都是 0）";
    if (m[1] !== moduleId || m[2] !== v.at.slice(0, 12) || m[3] !== v.impl.slice(0, 12)) return "evidence 里的板块、base、head 要与这条用例的板块、at、impl 对得上";
    if (Number(m[5]) !== v.cases.length || Number(m[7]) !== Number(m[5]) || Number(m[8]) < 1 || m[8] !== m[9]) return "evidence 里的 verified、pass、mutations、caught 要与 cases 的条数对得上，且每个变异都被抓到";
    return null;
  }
  return "state 只能是 unverified 或 reference";
}

// 同一板块里所有 reference 用例的 at、impl、evidence、cases 必须相同，且 cases 恰好是该板块里状态为 reference 的用例。
function referenceGroupProblems(cases) {
  const problems = [];
  const byModule = new Map();
  for (const c of cases) {
    if (isObj(c) && isObj(c.verified) && c.verified.state === "reference" && typeof c.module === "string") {
      if (!byModule.has(c.module)) byModule.set(c.module, []);
      byModule.get(c.module).push(c);
    }
  }
  for (const [module, list] of byModule) {
    const first = list[0].verified;
    const ids = list.map((c) => c.id).sort();
    for (const c of list) {
      const v = c.verified;
      if (v.at !== first.at || v.impl !== first.impl || v.evidence !== first.evidence || JSON.stringify([...(v.cases ?? [])].sort()) !== JSON.stringify(ids)) {
        problems.push({ subject: c.id, message: `板块 ${module} 里的 reference 用例要共用同一组 at、impl、evidence，且 cases 恰是这个板块里所有 reference 用例` });
      }
    }
  }
  return problems;
}

// records：解析好的登记（对象）、JSON 文本，或 null（文件不存在）。specs：{ 路径: 文本 }（e2e/acceptance/ 下任意深度的 *.spec.ts，不含 delivered/）。
// modules：docs/modules.json 的 modules 数组。planText、changesText、wiringText：文本或 null。
// trustedChangesText：可信引用上 docs/changes.md 的文本、null（那个引用上没有这个文件）或 undefined（没有可信引用）。
// → [{ code, subject, message }]
export function checkRecords({ records, specs = {}, modules = [], planText = null, changesText = null, trustedChangesText, wiringText = null }) {
  const errors = [];
  const err = (code, subject, message) => errors.push({ code, subject, message });
  const moduleIds = new Set(modules.map((m) => m.id));
  const specEntries = Object.entries(specs).filter(([p]) => /^e2e\/acceptance\/.+\.spec\.ts$/.test(p) && !p.startsWith("e2e/acceptance/delivered/")).sort(([a], [b]) => (a < b ? -1 : 1));

  // ---- spec 一侧 ----
  const presence = new Map(); // 顶层 spec 路径 → Set(编号)
  const seen = new Map(); // 编号 → [{ path, line }]
  for (const [path, text] of specEntries) {
    const name = path.slice("e2e/acceptance/".length, -".spec.ts".length);
    const top = !name.includes("/");
    if (!top) err("bad-location", path, "锁定 spec 不建子目录：改放 e2e/acceptance/<板块ID>.spec.ts（首页健康这类用例归 foundation）");
    else if (!moduleIds.has(name)) err("bad-location", path, "顶层 spec 的文件名必须是 <板块ID>.spec.ts，板块 ID 要在 docs/modules.json 里");
    let parsed;
    try {
      parsed = testBlocks(text);
    } catch (e) {
      err("bad-spec", path, `分词失败：${e.message}；先把 spec 改成能解析的写法`);
      continue;
    }
    const ids = new Set();
    for (const b of parsed.bad) err("bad-title", `${path}:${b.line}`, "test( 的第一个参数必须是字符串或不含 ${} 的模板字面量，标题以用例编号开头");
    for (const b of parsed.blocks) {
      if (b.id === null) {
        err("untitled", `${path}:${b.line}`, `用例标题要以"板块ID:短名"开头：${JSON.stringify(b.title)}`);
        continue;
      }
      ids.add(b.id);
      if (!seen.has(b.id)) seen.set(b.id, []);
      seen.get(b.id).push({ path, line: b.line });
    }
    if (top) presence.set(path, ids);
    for (const m of parsed.modifierCalls) {
      if (m.kind === "slow") continue;
      err("skipped", `${path}:${m.line}`, `锁定 spec 里不许写 ${m.via === "describe" ? "test.describe." : "test."}${m.kind}：要按交付开关跳过，只在文件顶部调用一次 skipUnlessDelivered("<板块ID>")`);
    }
    if (top && name !== "foundation" && moduleIds.has(name)) {
      const calls = parsed.deliveredCalls;
      if (calls.length !== 1 || calls[0].depth !== 0 || calls[0].moduleId !== name) {
        err("delivered-guard", path, `每份锁定 spec 顶部只调用一次 skipUnlessDelivered("${name}")：要恰好一次、在文件顶层、板块 ID 与文件名一致`);
      }
    }
  }
  for (const [id, places] of seen) {
    if (places.length > 1) err("dup-case", id, `同一编号出现在 ${places.length} 个 test 块里：${places.map((p) => `${p.path}:${p.line}`).join("、")}`);
  }

  // ---- 登记一侧 ----
  let reg = records;
  if (typeof reg === "string") {
    try {
      reg = JSON.parse(reg);
    } catch (e) {
      err("bad-json", REGISTRY, `登记不是合法的 JSON：${e.message}`);
      return errors;
    }
  }
  if (reg === null || reg === undefined) {
    if (specEntries.length) err("bad-shape", REGISTRY, "登记文件不存在，但 e2e/acceptance/ 下有 spec：地基要交付 e2e/support/required-tests.json");
    return errors;
  }
  const recordIds = new Set();
  const planCovered = [];
  if (!isObj(reg) || !sameKeys(reg, ["version", "viewports", "cases"]) || reg.version !== 1 || !Array.isArray(reg.cases) ||
      !Array.isArray(reg.viewports) || !["desktop", "mobile"].every((v) => reg.viewports.includes(v))) {
    err("bad-shape", REGISTRY, 'version 要是 1，viewports 要含 "desktop" 与 "mobile"，cases 要是数组，顶层不许有别的键');
    return errors;
  }
  const wiring = parseWiring(typeof wiringText === "string" ? wiringText : "");
  const seenIds = new Set();
  for (const [index, c] of reg.cases.entries()) {
    const subject = isObj(c) && typeof c.id === "string" ? c.id : `cases[${index}]`;
    if (!isObj(c) || !sameKeys(c, ["id", "module", "intent", "contracts", "routes", "verified"])) {
      err("bad-shape", subject, "每条用例恰有 id、module、intent、contracts、routes、verified 六项，不许有别的键");
      continue;
    }
    if (typeof c.id !== "string" || !CASE_ID.test(c.id)) {
      err("bad-id", subject, '编号写成"板块ID:短名"，小写英文、数字、短横线');
      continue;
    }
    if (seenIds.has(c.id)) {
      err("dup-id", c.id, "登记里编号重复");
      continue;
    }
    seenIds.add(c.id);
    if (typeof c.module !== "string" || !moduleIds.has(c.module) || c.id.split(":")[0] !== c.module) {
      err("bad-module", c.id, "module 要在 docs/modules.json 的 id 里，且等于编号冒号前的一段");
    }
    if (typeof c.intent !== "string" || !(c.intent === "plan" || CR_ID.test(c.intent))) {
      err("bad-shape", c.id, 'intent 只能是 "plan" 或 "CR-<三位数>"');
    }
    if (!Array.isArray(c.contracts) || c.contracts.some((x) => typeof x !== "string")) err("bad-shape", c.id, "contracts 要是接线编号数组（可以为空）");
    if (!Array.isArray(c.routes)) err("bad-routes", c.id, "routes 要是对象数组（可以为空）");
    else {
      for (const [k, r] of c.routes.entries()) {
        const problem = routeProblem(r);
        if (problem) err("bad-routes", `${c.id} routes[${k}]`, problem);
      }
    }
    const vp = verifiedProblem(c.verified, c.module, c.id);
    if (vp) err("bad-verified", c.id, vp);
    recordIds.add(c.id);

    // 与 spec 对
    const specPath = `e2e/acceptance/${c.module}.spec.ts`;
    if (!presence.get(specPath)?.has(c.id)) err("orphan", c.id, `登记了，但 ${specPath} 里没有标题以它开头的 test`);
    // 意图
    if (c.intent === "plan") {
      if (typeof planText !== "string" || !planText.includes(c.id)) err("intent-missing", c.id, "intent 写 plan，但编号没有出现在 docs/plan.md 里：先在计划验收标准里写上编号");
    } else if (typeof c.intent === "string" && CR_ID.test(c.intent)) {
      if (crStatus(changesText, c.intent) !== "approved") {
        err("intent-not-approved", c.id, `${c.intent} 在 docs/changes.md 里不是"已批准"或"已并回"：业务意图的改变要你批准变更单`);
      } else if (trustedChangesText !== undefined && crStatus(trustedChangesText, c.intent) !== "approved") {
        err("intent-not-approved-on-main", c.id, `${c.intent} 在可信引用（main）的 docs/changes.md 上不是已批准：PR 自己写的批准行不算数`);
      }
    }
    // 接线编号要在 docs/wiring.md 的接线表里；"消费者用例"与 contracts 互指（下面统一核对）
    for (const w of Array.isArray(c.contracts) ? c.contracts : []) {
      if (!wiring.links.some((l) => l.id === w)) err("contract-unknown", c.id, `contracts 里的 ${w} 在 docs/wiring.md 的接线表里找不到`);
    }
  }
  // spec 里有、登记里没有
  for (const [id, places] of seen) {
    if (!recordIds.has(id)) err("unrecorded", id, `${places[0].path}:${places[0].line} 有这条 test，登记里没有：在 ${REGISTRY} 里加一行`);
  }
  // 计划里写了【锁定】的
  if (typeof planText === "string") {
    const re = new RegExp("^\\s*(?:[-*]|\\d+\\.)\\s+`(" + CASE_ID.source.slice(1, -1) + ")`【锁定】", "gm");
    for (const m of normalizeText(planText).matchAll(re)) planCovered.push(m[1]);
    for (const id of new Set(planCovered)) {
      const rec = reg.cases.find((c) => isObj(c) && c.id === id);
      if (!rec || !presence.get(`e2e/acceptance/${rec.module}.spec.ts`)?.has(id)) {
        err("plan-uncovered", id, "计划里标了【锁定】，但登记或 spec 里没有这条：补上，或把计划里的【锁定】去掉");
      }
    }
  }
  // 组内一致性只看结构本身合格的用例：结构不合格的上面已经报过一条，不重复报。
  const wellFormed = reg.cases.filter((c) => isObj(c) && typeof c.id === "string" && verifiedProblem(c.verified, c.module, c.id) === null);
  for (const p of referenceGroupProblems(wellFormed)) err("bad-verified", p.subject, p.message);
  checkWiring({ reg, wiring, wiringText, moduleIds, err });
  return errors;
}

// 接线表与服务端契约表的核对（2.2）。docs/wiring.md 不存在时，只有"有业务板块的锁定用例"才算缺。
function checkWiring({ reg, wiring, wiringText, moduleIds, err }) {
  const cases = reg.cases.filter((c) => isObj(c) && typeof c.id === "string");
  const byId = new Map(cases.map((c) => [c.id, c]));
  if (typeof wiringText !== "string") {
    if (cases.some((c) => c.module !== "foundation")) err("wiring-missing", "docs/wiring.md", "有业务板块的锁定用例，但没有 docs/wiring.md：地基要交付接线表与服务端契约清单（附录 B.2）");
    return;
  }
  for (const e of wiring.errors) err(e.code, e.subject, e.message);
  if (!wiring.linkTable) err("wiring-table", "docs/wiring.md", "找不到跨板块接线表（表头要与附录 B.2 写的完全一致）");
  if (!wiring.serverTable && !wiring.serverNA) err("wiring-table", "docs/wiring.md", '找不到服务端契约表；没有写入型用例时，在表的位置写一行"服务端契约：不适用（理由，至少 4 个字）"');
  const seen = new Set();
  const dupOrBad = (id, pattern, kind) => {
    if (!pattern.test(id)) err("wiring-id", id || kind, `${kind}编号要写成 ${pattern.source.replace(/\\/g, "")}`);
    else if (seen.has(id)) err("wiring-id", id, `${kind}编号重复`);
    seen.add(id);
  };
  for (const l of wiring.links) {
    dupOrBad(l.id, /^W-\d{2}$/, "接线");
    if (l.cells.some((c) => c === "")) err("wiring-cell", l.id, "接线表每格都要有内容（没有占位实现写\"无：上游交付后放行\"）");
    for (const m of [l.provider, ...l.consumers]) {
      if (m && !moduleIds.has(m)) err("wiring-module", l.id, `${m} 不在 docs/modules.json 的板块里`);
    }
    const providerProof = l.proof.length > 0 && l.proof.every((p) => byId.has(p) && byId.get(p).module === l.provider);
    if (!providerProof) err("proof-unknown", l.id, `证明用例要写 ${l.provider || "提供者"} 自己的锁定用例（登记里有、所属板块等于提供者；提供者是 foundation 的写 foundation: 开头的）`);
    if (l.consumerCases.length === 0) err("consumer-case", l.id, "消费者用例不能为空");
    for (const cc of l.consumerCases) {
      const rec = byId.get(cc);
      if (!rec) err("consumer-case", l.id, `消费者用例 ${cc} 不在验收登记里`);
      else if (!l.consumers.includes(rec.module)) err("consumer-case", l.id, `消费者用例 ${cc} 所属板块 ${rec.module} 不在这一行的消费者里`);
      else if (!Array.isArray(rec.contracts) || !rec.contracts.includes(l.id)) err("contract-mismatch", cc, `接线 ${l.id} 的消费者用例写了它，登记里它的 contracts 没有引用 ${l.id}`);
    }
  }
  for (const c of cases) {
    for (const w of Array.isArray(c.contracts) ? c.contracts : []) {
      const l = wiring.links.find((x) => x.id === w);
      if (l && !l.consumerCases.includes(c.id)) err("contract-mismatch", c.id, `登记里引用了 ${w}，但接线 ${w} 的消费者用例里没有它`);
    }
  }
  const kinds = new Set();
  for (const s of wiring.server) {
    dupOrBad(s.id, /^S-\d{2,}$/, "服务端契约");
    if (s.cells.some((c) => c === "")) err("wiring-cell", s.id, "服务端契约表每格都要有内容");
    if (!SERVER_KINDS.includes(s.kind)) err("server-kind", s.id, `类别只能写：${SERVER_KINDS.join("、")}`);
    else kinds.add(s.kind);
    if (s.proof.length === 0 || !s.proof.every((p) => byId.has(p) && p.startsWith("foundation:"))) {
      err("proof-unknown", s.id, "服务端契约的证明用例要是登记里 foundation: 开头的锁定用例");
    }
  }
  if (!wiring.serverNA && wiring.serverTable) {
    const missing = SERVER_KINDS.filter((k) => !kinds.has(k));
    if (missing.length) err("server-missing-kind", "docs/wiring.md", `服务端契约表缺这几类：${missing.join("、")}`);
  }
}

// ---- proofs：地基 PR 的 e2e 报告上，证明用例两个视口都过 ----
// → { out, code }。reportJson 是解析后的 Playwright JSON 报告；records 是登记对象；wiring 是 parseWiring 的结果。
// 报告不是预期结构（没有 suites、或一条用例结果都解析不出来）、或有业务板块的用例却一条要证明的用例都没有（cases=0），都按失败处理：空的证据不能算"全过"。
export function runProofs({ reportJson, records, wiring }) {
  const out = [];
  const report = parseReport(reportJson);
  if (!Array.isArray(reportJson?.suites) || reportJson.suites.length === 0 || report.size === 0) {
    out.push("PROOFS evidence-invalid: 报告不是 Playwright JSON 报告的结构，或里面没有任何用例结果");
    out.push("PROOFS cases=0 pass=0 fail=0 missing=0");
    return { out, code: 1 };
  }
  const ids = new Set();
  // 只核对地基交付的东西：提供者是 foundation 的接线行、服务端契约表、全部 foundation: 用例。业务板块提供的证明是它自己的锁定用例，
  // 地基交付时交付开关按附录 B.4 必须关着，跑不了；它们在该板块交付时随它的验收一起跑（E1 实测：14 条业务证明让初次地基永远过不了 8b）。
  for (const l of wiring.links) if (l.provider === "foundation") l.proof.forEach((p) => ids.add(p));
  for (const s of wiring.server) s.proof.forEach((p) => ids.add(p));
  const registered = (records.cases ?? []).filter((c) => c && typeof c.id === "string");
  for (const c of registered) if (c.id.startsWith("foundation:")) ids.add(c.id);
  let pass = 0;
  let fail = 0;
  let missing = 0;
  for (const id of [...ids].sort()) {
    for (const project of ["desktop", "mobile"]) {
      const entries = report.get(`${id}@${project}`) ?? [];
      let code = "ok";
      if (entries.length === 0) code = "missing";
      else if (entries.length > 1) code = "duplicate";
      else {
        const r = entries[0];
        if (r.status === "flaky") code = "flaky";
        else if (r.last === "timedOut" || r.last === "interrupted") code = "timeout";
        else if (r.status === "skipped" || r.last === "skipped") code = "skipped";
        else if (!(r.status === "expected" && r.last === "passed")) code = "failed";
      }
      out.push(`PROOF ${id}@${project} ${code === "ok" ? "ok" : "fail:" + code}`);
      if (code === "ok") pass += 1;
      else if (code === "missing") missing += 1;
      else fail += 1;
    }
  }
  let empty = false;
  if (ids.size === 0 && registered.some((c) => !c.id.startsWith("foundation:"))) {
    empty = true;
    out.push("PROOFS evidence-invalid: 没有任何要证明的用例（接线表里提供者是 foundation 的行与服务端契约表的证明用例、foundation: 用例都是空的），而登记里有业务板块的用例");
  }
  out.push(`PROOFS cases=${ids.size} pass=${pass} fail=${fail} missing=${missing}`);
  return { out, code: fail + missing > 0 || empty ? 1 : 0 };
}

// ---- 报告与运行、候选提交的绑定（E2 动作 8b）----
// binding：e2e.yml 在同一个 job 里写进产物的 e2e-binding.json（{ version, sha, runId, runAttempt, repository, workflow, files: [{ path, sha256 }] }）；
// run：gh api repos/{owner}/{repo}/actions/runs/<运行编号> 的输出；sha：候选（地基 PR 头）的 40 位提交号，由调用方从自己的检出读出；
// reportRel：报告相对 binding 文件所在目录的路径（用 / 分隔）；reportSha256：本机下载下来的报告文件的哈希。→ 问题数组（空数组表示绑定成立）
export function checkBinding({ binding, run, sha, reportRel, reportSha256 }) {
  const problems = [];
  if (typeof sha !== "string" || !SHA40.test(sha)) problems.push("sha-invalid");
  if (!isObj(binding) || binding.version !== 1 || !Array.isArray(binding.files)) return [...problems, "binding-malformed"];
  if (binding.sha !== sha) problems.push("binding-sha-mismatch");
  if (!isObj(run)) return [...problems, "run-malformed"];
  if (String(binding.runId ?? "") === "" || String(binding.runId) !== String(run.id)) problems.push("run-id-mismatch");
  if (run.head_sha !== sha) problems.push("run-head-mismatch");
  if (run.conclusion !== "success") problems.push("run-not-success");
  if (run.event !== "deployment_status") problems.push("run-event-unexpected");
  // GitHub 对 deployment_status 触发的运行，path 实测不带 "@<ref>"（2026-12-30）；和 preview-evidence、trusted-release 一样只比 "@" 之前的部分
  if (typeof run.path !== "string" || run.path.split("@")[0] !== ".github/workflows/e2e.yml") problems.push("run-workflow-unexpected");
  if (typeof binding.repository !== "string" || binding.repository === "" || binding.repository !== run.repository?.full_name) problems.push("run-repository-mismatch");
  const entry = binding.files.find((f) => isObj(f) && f.path === reportRel);
  if (!entry) problems.push("report-not-in-binding");
  else if (entry.sha256 !== reportSha256) problems.push("report-hash-mismatch");
  return problems;
}

// ---- diff ----
const isLit = (t) => t.type === "str" || t.type === "num" || t.type === "regex" || (t.type === "tpl" && !t.hasExpr);

// 记号序列 → 字符串数组；数据位置（最内层调用属于 DATA_CALLS，或是 test 的标题）的字面量换成占位。
function normalizeTokens(toks) {
  const out = [];
  const stack = [];
  toks.forEach((t, k) => {
    if (t.type === "punct" && t.value === "(") stack.push(toks[k - 1]?.type === "id" ? toks[k - 1].value : null);
    else if (t.type === "punct" && t.value === ")") stack.pop();
    const top = stack[stack.length - 1];
    out.push(isLit(t) && (DATA_CALLS.has(top) || top === "test") ? PLACEHOLDER : `${t.type}:${t.value}`);
  });
  return out;
}

const countExpects = (toks) => toks.filter((t, k) => t.type === "id" && t.value === "expect" && toks[k + 1]?.type === "punct" && toks[k + 1].value === "(").length;

// 每个 expect(...) 后面的匹配器链（toBe、not、toHaveText…）
function matcherChains(toks) {
  const chains = [];
  toks.forEach((t, k) => {
    if (!(t.type === "id" && t.value === "expect" && toks[k + 1]?.value === "(")) return;
    let j = matchParen(toks, k + 1);
    if (j < 0) return;
    j++;
    const chain = [];
    while (toks[j]?.value === "." && toks[j + 1]?.type === "id") {
      chain.push(toks[j + 1].value);
      j += 2;
      if (toks[j]?.value === "(") {
        const close = matchParen(toks, j);
        if (close < 0) break;
        j = close + 1;
      } else break;
    }
    chains.push(chain.join("."));
  });
  return chains;
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// 同一份 spec 的两个版本 → { level, reasons, weakening, expectBefore, expectAfter }；分词失败时抛 SyntaxError。
export function diffSpec(oldSrc, newSrc) {
  const a = testBlocks(oldSrc);
  const b = testBlocks(newSrc);
  const reasons = new Set();
  const weakening = new Set();
  let level = "L2";
  const l1 = (reason) => {
    level = "L1";
    reasons.add(reason);
  };
  const blocksOf = (p) => new Map(p.blocks.filter((x) => x.id).map((x) => [x.id, x]));
  const ma = blocksOf(a);
  const mb = blocksOf(b);
  for (const [id, blockA] of ma) {
    const blockB = mb.get(id);
    if (!blockB) {
      l1("case-removed");
      weakening.add("case-removed");
      continue;
    }
    const ta = a.tokens.slice(blockA.startTok, blockA.endTok + 1);
    const tb = b.tokens.slice(blockB.startTok, blockB.endTok + 1);
    if (countExpects(tb) < countExpects(ta)) {
      l1("expect-removed");
      weakening.add("expect-removed");
    }
    const na = normalizeTokens(ta);
    const nb = normalizeTokens(tb);
    if (!sameList(na, nb)) {
      const literalOnly = na.length === nb.length && na.every((x, i) => x === nb[i] || (/^(str|num|regex|tpl):/.test(x) && /^(str|num|regex|tpl):/.test(nb[i])));
      l1(literalOnly ? "expected-value-changed" : "structure-changed");
    }
    if (!sameList(matcherChains(ta), matcherChains(tb))) l1("matcher-changed");
  }
  for (const id of mb.keys()) if (!ma.has(id)) l1("case-added");
  // 块以外的部分（导入、辅助函数、顶层声明）
  const outside = (p) => {
    const covered = new Set();
    for (const x of p.blocks) for (let k = x.startTok; k <= x.endTok; k++) covered.add(k);
    return p.tokens.filter((_, k) => !covered.has(k)).map((t) => `${t.type}:${t.value}`);
  };
  if (!sameList(outside(a), outside(b))) l1("preamble-changed");
  // 放松检查：修饰调用变多、顶层的交付开关调用被删或移走
  const mods = (p) => p.modifierCalls.filter((m) => m.kind !== "slow").length;
  if (mods(b) > mods(a)) {
    l1("case-skipped");
    weakening.add("case-skipped");
  }
  if (a.deliveredCalls.some((c) => c.depth === 0) && !b.deliveredCalls.some((c) => c.depth === 0)) {
    l1("case-skipped");
    weakening.add("case-skipped");
  }
  if (level === "L2") reasons.add("data-only");
  return { level, reasons: [...reasons], weakening: [...weakening], expectBefore: countExpects(a.tokens), expectAfter: countExpects(b.tokens) };
}

const FLAG_PATH = /^e2e\/acceptance\/delivered\/[^/]+\.json$/;
const SPEC_PATH = /^e2e\/acceptance\/(?!delivered\/).+\.spec\.ts$/;
const STATUS_LINE = /^- 状态：/;

function parseFlagText(text) {
  try {
    const v = JSON.parse(text);
    return isObj(v) && sameKeys(v, ["delivered"]) && typeof v.delivered === "boolean" ? v.delivered : undefined;
  } catch {
    return undefined;
  }
}

// docs/changes.md 里"已批准或已并回"的变更单编号集合（只用于比较两个版本里批准状态变了没有）
function statusMap(text) {
  const map = new Map();
  if (typeof text !== "string") return map;
  const lines = normalizeText(text).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^### (CR-\d{3})：/.exec(lines[i]);
    if (!m) continue;
    for (let j = i + 1; j < lines.length && !/^#{1,3}\s/.test(lines[j]); j++) {
      if (STATUS_LINE.test(lines[j])) {
        map.set(m[1], lines[j].trim());
        break;
      }
    }
    if (!map.has(m[1])) map.set(m[1], "");
  }
  return map;
}

function parseRegistry(text) {
  const v = JSON.parse(text);
  if (!isObj(v) || !Array.isArray(v.cases)) throw new SyntaxError("登记的形状不对");
  return v;
}

// changes：[{ status: "A"|"M"|"D", path }]；readAt("base"|"head", path) → 文本或 null；trustedChangesText 见 checkRecords。
// → { files: [{ path, level, reasons, weakening, note? }], level, weakening, expect: [前, 后], exitCode }；分词失败抛 SyntaxError。
export function classifyDiff({ changes, readAt, trustedChangesText }) {
  const files = [];
  const add = (path, level, reasons, weakening = [], extra = {}) => files.push({ path, level, reasons, weakening, ...extra });
  let expectBefore = 0;
  let expectAfter = 0;
  const byPath = new Map(changes.map((c) => [c.path, c]));
  let labelsMdLevel = null;
  let labelsMdParsedHead = null;

  // 先算 labels.md（labels.ts 要跟着它判级）
  const md = byPath.get("e2e/support/labels.md");
  if (md) {
    const oldText = md.status === "A" ? null : readAt("base", md.path);
    const newText = md.status === "D" ? null : readAt("head", md.path);
    if (oldText === null || newText === null) {
      labelsMdLevel = "L1";
      add(md.path, "L1", ["labels-structure"]);
    } else {
      const pa = parseLabelTable(oldText);
      const pb = parseLabelTable(newText);
      labelsMdParsedHead = pb;
      const ok = pa.found && pb.found && !pa.errors.length && !pb.errors.length;
      const structure = ok && sameList(pa.langs, pb.langs) && sameList(pa.rows.map((r) => r.key), pb.rows.map((r) => r.key)) && sameList(pa.rows.map((r) => r.role), pb.rows.map((r) => r.role));
      labelsMdLevel = structure ? "L2" : "L1";
      add(md.path, labelsMdLevel, [structure ? "names-changed" : "labels-structure"]);
    }
  }

  for (const ch of [...changes].sort((x, y) => (x.path < y.path ? -1 : 1))) {
    const { path, status } = ch;
    if (FLAG_PATH.test(path)) {
      const before = status === "A" ? undefined : parseFlagText(readAt("base", path) ?? "");
      const after = status === "D" ? undefined : parseFlagText(readAt("head", path) ?? "");
      if (status === "M" && before === false && after === true) add(path, "—", ["flag-flip"]);
      else add(path, "—", ["flag-touched"], ["flag-touched"]);
    } else if (SPEC_PATH.test(path)) {
      const sub = path.slice("e2e/acceptance/".length).includes("/");
      if (status === "D") {
        const text = readAt("base", path) ?? "";
        expectBefore += countExpects(testBlocks(text).tokens);
        add(path, "L1", ["case-removed"], ["case-removed"]);
      } else if (status === "A") {
        const text = readAt("head", path) ?? "";
        expectAfter += countExpects(testBlocks(text).tokens);
        if (sub) add(path, "L1", ["bad-location"], ["bad-location"]);
        else add(path, "L1", ["case-added"]);
      } else {
        const r = diffSpec(readAt("base", path) ?? "", readAt("head", path) ?? "");
        expectBefore += r.expectBefore;
        expectAfter += r.expectAfter;
        const weak = [...r.weakening];
        const reasons = [...r.reasons];
        let level = r.level;
        if (sub) {
          level = "L1";
          weak.push("bad-location");
          reasons.push("bad-location");
        }
        add(path, level, reasons, weak);
      }
    } else if (path.startsWith("e2e/fixtures/")) {
      add(path, "L2", ["fixture-data"], [], { note: "夹具内容是否改变业务结果，审查者按 S3 判断" });
    } else if (path === "e2e/support/labels.md") {
      continue; // 已在上面处理
    } else if (path === "e2e/support/labels.ts") {
      const headText = status === "D" ? null : readAt("head", path);
      const follows = md && labelsMdParsedHead && labelsMdLevel && headText !== null && !labelsMdParsedHead.errors.length && labelsMdParsedHead.found &&
        headText === renderLabels(labelsMdParsedHead);
      if (follows) add(path, labelsMdLevel, ["follows-labels.md"]);
      else add(path, "L1", ["labels-ts-only"]);
    } else if (path === REGISTRY) {
      const oldText = status === "A" ? null : readAt("base", path);
      const newText = status === "D" ? null : readAt("head", path);
      const reasons = new Set();
      const weak = new Set();
      let level = "L2";
      const l1 = (r) => {
        level = "L1";
        reasons.add(r);
      };
      if (newText === null) {
        l1("case-removed");
        weak.add("case-removed");
      } else {
        const neu = parseRegistry(newText);
        const old = oldText === null ? { version: neu.version, viewports: neu.viewports, cases: [] } : parseRegistry(oldText);
        if (oldText === null) l1("registry-added");
        if (old.version !== neu.version || !sameList(old.viewports ?? [], neu.viewports ?? [])) l1("registry-meta");
        const mo = new Map(old.cases.map((c) => [c.id, c]));
        const mn = new Map(neu.cases.map((c) => [c.id, c]));
        for (const id of mo.keys()) {
          if (!mn.has(id)) {
            l1("case-removed");
            weak.add("case-removed");
          }
        }
        const unapproved = (intent) => typeof intent === "string" && CR_ID.test(intent) && (trustedChangesText === undefined || crStatus(trustedChangesText, intent) !== "approved");
        for (const [id, c] of mn) {
          const before = mo.get(id);
          if (!before) {
            l1("case-added");
            if (unapproved(c.intent)) {
              reasons.add("intent-unapproved");
              weak.add("intent-unapproved");
            }
            continue;
          }
          if (before.intent !== c.intent) {
            l1("intent-changed");
            if (unapproved(c.intent)) {
              reasons.add("intent-unapproved");
              weak.add("intent-unapproved");
            }
          }
          if (before.module !== c.module) l1("module-changed");
          if (JSON.stringify(before.contracts) !== JSON.stringify(c.contracts)) l1("contracts-changed");
          if (JSON.stringify(before.routes) !== JSON.stringify(c.routes)) l1("routes-changed");
          if (JSON.stringify(before.verified) !== JSON.stringify(c.verified) && level === "L2") reasons.add("verified-changed");
        }
      }
      if (reasons.size === 0) reasons.add("no-change");
      add(path, level, [...reasons], [...weak]);
    } else if (path === "docs/changes.md") {
      const before = statusMap(readAt("base", path));
      const after = statusMap(readAt("head", path));
      const approved = (s) => /^- 状态：\s*(已批准|已并回)/.test(s ?? "");
      let touched = false;
      for (const [cr, line] of after) if ((before.has(cr) ? before.get(cr) !== line : approved(line))) touched = true;
      for (const [cr, line] of before) if (!after.has(cr) && approved(line)) touched = true;
      add(path, "—", touched ? ["approval-self-edited"] : ["no-approval-change"], touched ? ["approval-self-edited"] : []);
    } else if (path.startsWith("e2e/support/")) {
      add(path, "L1", ["support-code"]);
    }
  }
  const relevant = files.filter((f) => !(f.reasons.length === 1 && f.reasons[0] === "no-approval-change"));
  const weakening = relevant.reduce((n, f) => n + f.weakening.length, 0);
  const level = relevant.some((f) => f.level === "L1") ? "L1" : relevant.some((f) => f.level === "L2") ? "L2" : "none";
  const exitCode = weakening > 0 ? 20 : level === "L1" ? 10 : 0;
  return { files: relevant, level, weakening, expect: [expectBefore, expectAfter], exitCode };
}

// ---- status ----
const unverifiedLine = (cmd, label) => `REQUIRED-TESTS ${cmd} unverified: 可信记录读不到：${label}:docs/changes.md（缺失或不可读）；批准来源未核验，E2 动作 8a 不通过。先让 main 上有这个文件，或检查提交号`;
// io：{ resolve(ref) → 提交号或 null；show(ref, path) → 文本或 null；list(ref, 目录) → 路径数组；changed(a, b) → 路径数组或 null；isAncestor(a, b) → 布尔；
//       readResult(板块) → 本机 ref-verify 写下的 <结果目录>/<板块>/result.json 的解析结果，没有或读不了返回 null }
// reference 用例要同时满足：at 与 impl 是能解析的提交且 at 在 HEAD 与 impl 的历史里、at 之后地基除文档和登记外没有改动（stale=no）、本机 result.json 与登记的 at、impl、cases 逐项对得上（evidence=ok）。
// 过期（stale=yes）、引用无效（invalid-ref）、缺本机记录或与记录不符，各是一条错误，status 退出 1。
// trustedChangesText：可信提交上的 docs/changes.md 文本；undefined 表示可信提交本身读不到，null 表示那个提交上没有这个文件；trustedLabel 只用来在输出里列明路径。
// 可信记录不是文本就是"未核验"（退出 2）：不退回到候选提交自己的 docs/changes.md（地基 PR 能自己写"已批准"）。
export function runStatus({ ref = "HEAD", frozenRef = "origin/main", io, trustedChangesText, trustedLabel = "<可信提交>" }) {
  if (typeof trustedChangesText !== "string") return { code: 2, lines: [unverifiedLine("status", trustedLabel)] };
  const head = io.resolve(ref);
  if (!head) return { code: 2, lines: [`REQUIRED-TESTS status error: 读不到引用 ${ref}`] };
  const recordsText = io.show(head, REGISTRY);
  if (recordsText === null) return { code: 2, lines: [`REQUIRED-TESTS status error: ${ref} 上没有 ${REGISTRY}`] };
  let reg;
  try {
    reg = parseRegistry(recordsText);
  } catch (e) {
    return { code: 1, lines: [`bad-json ${REGISTRY}：${e.message}`, "REQUIRED-TESTS errors=1"] };
  }
  const frozen = io.resolve(frozenRef);
  const planText = io.show(head, "docs/plan.md");
  const changesText = io.show(head, "docs/changes.md");
  const idsCache = new Map();
  const idsAt = (sha, module) => {
    const key = `${sha}:${module}`;
    if (!idsCache.has(key)) {
      const text = io.show(sha, `e2e/acceptance/${module}.spec.ts`);
      let ids = null;
      if (text !== null) {
        try {
          ids = new Set(testBlocks(text).blocks.filter((b) => b.id).map((b) => b.id));
        } catch {
          ids = new Set();
        }
      }
      idsCache.set(key, ids);
    }
    return idsCache.get(key);
  };
  const counts = { cases: 0, intentOk: 0, verified: 0, unverified: 0, stale: 0, present: 0, frozen: 0 };
  const lines = [];
  const refErrors = [];
  const resultCache = new Map();
  for (const c of reg.cases) {
    counts.cases++;
    let intent = "missing";
    if (c.intent === "plan") intent = typeof planText === "string" && planText.includes(c.id) ? "ok" : "missing";
    else if (typeof c.intent === "string" && CR_ID.test(c.intent)) {
      const s = crStatus(changesText, c.intent);
      const t = crStatus(trustedChangesText, c.intent);
      intent = s === "approved" ? (t === "approved" ? "ok" : "not-on-main") : s === "unapproved" ? "unapproved" : "missing";
    }
    if (intent === "ok") counts.intentOk++;
    const state = c.verified?.state;
    const verified = state === "reference" || state === "unverified" ? state : "-";
    if (state === "reference") counts.verified++;
    else counts.unverified++;
    let stale = "-";
    let evidence = "-";
    if (state === "reference" && c.module !== "foundation") {
      const v = c.verified;
      const at = typeof v.at === "string" ? io.resolve(v.at) : null;
      if (!at || !io.isAncestor(at, head)) stale = "invalid-ref";
      else {
        const files = io.changed(at, head);
        stale = files === null ? "invalid-ref" : files.some((f) => !/^docs\//.test(f) && f !== REGISTRY) ? "yes" : "no";
      }
      if (stale === "yes") {
        counts.stale++;
        refErrors.push({ code: "stale-reference", subject: c.id, message: "地基在 at 之后除文档和登记外又改过：重跑 E1c 第 6 步，再更新这条的 verified" });
      }
      if (stale === "invalid-ref") refErrors.push({ code: "invalid-reference", subject: c.id, message: "at 读不到、不是 HEAD 的祖先，或 at 到 HEAD 的差异读不出来" });
      const impl = typeof v.impl === "string" ? io.resolve(v.impl) : null;
      if (!impl || !at || !io.isAncestor(at, impl)) refErrors.push({ code: "invalid-reference", subject: c.id, message: "impl（参考实现提交）读不到，或不是从 at 长出来的：参考实现分支 ref/<板块ID> 是否还在本机" });
      // 独立保存的运行结果：本机 ref-verify 写的 result.json，不在仓库里，PR 写不进去
      if (!resultCache.has(c.module)) resultCache.set(c.module, io.readResult ? io.readResult(c.module) : null);
      const r = resultCache.get(c.module);
      if (!isObj(r)) evidence = "missing";
      else {
        const want = new Set(Array.isArray(v.cases) ? v.cases : []);
        const got = new Set(Array.isArray(r.verifiedCases) ? r.verifiedCases : []);
        const same = want.size === got.size && [...want].every((x) => got.has(x));
        evidence = r.version === 1 && r.module === c.module && r.base === v.at && r.head === v.impl && r.counted === true && same ? "ok" : "mismatch";
      }
      if (evidence === "missing") refErrors.push({ code: "evidence-missing", subject: c.id, message: `本机没有 ${c.module} 的 ref-verify 结果（result.json）：在做 E1c 的那台机器上运行 status，或重跑 E1c 第 6 步` });
      if (evidence === "mismatch") refErrors.push({ code: "evidence-mismatch", subject: c.id, message: "登记里的 at、impl、cases 与本机 ref-verify 结果不一致（base、head、验证的用例、counted）" });
    }
    const present = idsAt(head, c.module)?.has(c.id) ? "yes" : "no";
    if (present === "yes") counts.present++;
    let frozenState = "?";
    if (frozen) {
      frozenState = idsAt(frozen, c.module)?.has(c.id) ? "yes" : "no";
      if (frozenState === "yes") counts.frozen++;
    }
    lines.push(`${c.id} intent=${intent} verified=${verified} stale=${stale} present=${present} frozen=${frozenState} evidence=${evidence}`);
  }
  // 与 check 同一口径的结论（读 ref 上的文件）
  const specs = {};
  for (const p of io.list(head, "e2e/acceptance")) {
    if (/\.spec\.ts$/.test(p) && !p.startsWith("e2e/acceptance/delivered/")) specs[p] = io.show(head, p) ?? "";
  }
  let modules = [];
  try {
    modules = JSON.parse(io.show(head, "docs/modules.json") ?? "{}").modules ?? [];
  } catch {
    modules = [];
  }
  const errors = [...checkRecords({ records: reg, specs, modules, planText, changesText, trustedChangesText, wiringText: io.show(head, "docs/wiring.md") }), ...refErrors];
  for (const e of errors) lines.push(`${e.code} ${e.subject}：${e.message}`);
  lines.push(`REQUIRED-TESTS status cases=${counts.cases} intent-ok=${counts.intentOk} verified=${counts.verified} unverified=${counts.unverified} stale=${counts.stale} present=${counts.present} frozen=${counts.frozen}`);
  return { code: errors.length ? 1 : 0, lines };
}

// ---- 命令行 ----
const USAGE = [
  "Usage: required-tests.mjs check [--trusted-ref <ref>] [--require-trusted]",
  "       required-tests.mjs status --trusted-ref <40-hex main commit> [--ref <ref>] [--frozen-ref <ref>] [--results <dir>]",
  "       required-tests.mjs diff <base> <head> [--trusted-ref <ref>]",
  "       required-tests.mjs proofs --report <相对路径> --binding <相对路径> --run <相对路径> --sha <40-hex> [--wiring docs/wiring.md]",
].join("\n");

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] });
}
const gitTry = (args) => {
  try {
    return git(args);
  } catch {
    return null;
  }
};
const resolveRef = (ref) => {
  const out = gitTry(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return out === null ? null : out.trim();
};

function parseOptions(argv, valueFlags, boolFlags = []) {
  const opts = {};
  const flags = new Set();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (boolFlags.includes(a)) flags.add(a);
    else if (valueFlags.includes(a)) {
      if (argv[i + 1] === undefined) throw new Error(`missing value for ${a}`);
      opts[a] = argv[++i];
    } else if (a.startsWith("--")) {
      throw new Error(`unknown argument: ${a}`);
    } else rest.push(a);
  }
  return { opts, rest, flags };
}

function walkSpecs(dir, base = dir, found = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "delivered") continue;
      walkSpecs(p, base, found);
    } else if (entry.isFile() && p.endsWith(".spec.ts")) found[p] = normalizeText(readFileSync(p, "utf8"));
  }
  return found;
}

const readOrNull = (path) => (existsSync(path) ? normalizeText(readFileSync(path, "utf8")) : null);

function trustedChanges(ref, notes) {
  const sha = resolveRef(ref);
  if (!sha) {
    notes.push(`REQUIRED-TESTS note: 批准来源未核对（没有 ${ref}）；严格审查者用 diff --trusted-ref 核对`);
    return { sha: null, text: undefined };
  }
  const text = gitTry(["show", `${sha}:docs/changes.md`]);
  return { sha, text: text === null ? null : normalizeText(text) };
}

function runCheck(argv) {
  const { opts, flags } = parseOptions(argv, ["--trusted-ref"], ["--require-trusted"]);
  const out = [];
  const required = flags.has("--require-trusted");
  if (required && opts["--trusted-ref"] === undefined) return { code: 2, out: [USAGE, "REQUIRED-TESTS check error: --require-trusted 要同时给 --trusted-ref <main 的 40 位提交号>"] };
  if (required && !SHA40.test(opts["--trusted-ref"])) return { code: 2, out: ["REQUIRED-TESTS check error: --trusted-ref 要是 40 位小写十六进制提交号（先 git fetch origin main，再 git rev-parse origin/main）"] };
  const specs = existsSync("e2e/acceptance") ? walkSpecs("e2e/acceptance") : {};
  const recordsText = readOrNull(REGISTRY);
  if (recordsText === null && Object.keys(specs).length === 0) {
    out.push("REQUIRED-TESTS none");
    return { code: 0, out };
  }
  let modules;
  try {
    modules = JSON.parse(readFileSync("docs/modules.json", "utf8")).modules;
    if (!Array.isArray(modules)) throw new Error("没有 modules 数组");
  } catch (e) {
    out.push(`REQUIRED-TESTS error: 读不到 docs/modules.json（${e.message}）`);
    return { code: 2, out };
  }
  const notes = [];
  const trusted = trustedChanges(opts["--trusted-ref"] ?? "origin/main", notes);
  if (required && typeof trusted.text !== "string") return { code: 2, out: [unverifiedLine("check", opts["--trusted-ref"])] };
  out.push(...notes);
  const errors = checkRecords({
    records: recordsText,
    specs,
    modules,
    planText: readOrNull("docs/plan.md"),
    changesText: readOrNull("docs/changes.md"),
    trustedChangesText: trusted.text,
    wiringText: readOrNull("docs/wiring.md"),
  });
  for (const e of errors) out.push(`${e.code} ${e.subject}：${e.message}`);
  if (errors.length) {
    out.push(`REQUIRED-TESTS errors=${errors.length}`);
    return { code: 1, out };
  }
  let cases = 0;
  let unverified = 0;
  try {
    const reg = JSON.parse(recordsText);
    cases = reg.cases.length;
    unverified = reg.cases.filter((c) => c.verified.state === "unverified").length;
  } catch {
    // checkRecords 已经报过
  }
  out.push(`REQUIRED-TESTS ok cases=${cases} unverified=${unverified}`);
  return { code: 0, out };
}

function gitIo() {
  return {
    resolve: resolveRef,
    show: (sha, path) => {
      const t = gitTry(["show", `${sha}:${path}`]);
      return t === null ? null : normalizeText(t);
    },
    list: (sha, dir) => (gitTry(["ls-tree", "-r", "--name-only", sha, dir + "/"]) ?? "").split("\n").filter(Boolean),
    changed: (a, b) => {
      const t = gitTry(["diff", "--name-only", a, b]);
      return t === null ? null : t.split("\n").filter(Boolean);
    },
    isAncestor: (a, b) => {
      try {
        git(["merge-base", "--is-ancestor", a, b]);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// 本机 ref-verify 的结果文件：<目录>/<板块>/result.json。必须是普通文件（符号链接、目录不算），读不了、不是 JSON 都当作没有。
function resultReader(dir) {
  return (module) => {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(module)) return null;
    try {
      const file = `${dir}/${module}/result.json`;
      if (!lstatSync(file).isFile()) return null;
      const json = JSON.parse(readFileSync(file, "utf8"));
      return isObj(json) ? json : null;
    } catch {
      return null;
    }
  };
}

function runStatusCli(argv) {
  const { opts } = parseOptions(argv, ["--ref", "--frozen-ref", "--trusted-ref", "--results"]);
  let resultsDir;
  try {
    resultsDir = safeRelPath(opts["--results"] ?? "local/ref");
  } catch {
    return { code: 2, out: ["REQUIRED-TESTS status error: --results 要是仓库内的相对路径"] };
  }
  const trustedRef = opts["--trusted-ref"];
  if (trustedRef === undefined) return { code: 2, out: [USAGE, "REQUIRED-TESTS status error: 缺 --trusted-ref <main 的 40 位提交号>：批准来源只认 main 上固定提交的 docs/changes.md"] };
  if (!SHA40.test(trustedRef)) return { code: 2, out: ["REQUIRED-TESTS status error: --trusted-ref 要是 40 位小写十六进制提交号（先 git fetch origin main，再 git rev-parse origin/main）"] };
  const trustedSha = resolveRef(trustedRef);
  const text = trustedSha ? gitTry(["show", `${trustedSha}:docs/changes.md`]) : null;
  const r = runStatus({
    ref: opts["--ref"] ?? "HEAD",
    frozenRef: opts["--frozen-ref"] ?? "origin/main",
    io: { ...gitIo(), readResult: resultReader(resultsDir) },
    trustedChangesText: text === null ? undefined : normalizeText(text),
    trustedLabel: trustedRef,
  });
  return { code: r.code, out: r.lines };
}

function runDiffCli(argv) {
  const { opts, rest } = parseOptions(argv, ["--trusted-ref"]);
  const out = [];
  if (rest.length !== 2) return { code: 2, out: [USAGE] };
  const base = resolveRef(rest[0]);
  const head = resolveRef(rest[1]);
  if (!base || !head) return { code: 2, out: [`SPEC-DIFF error: 读不到引用 ${!base ? rest[0] : rest[1]}`] };
  const mbOut = gitTry(["merge-base", base, head]);
  const mb = mbOut === null ? "" : mbOut.trim();
  if (!SHA40.test(mb)) return { code: 2, out: ["SPEC-DIFF error: 算不出合并基点"] };
  const trustedRef = resolveRef(opts["--trusted-ref"] ?? "origin/main");
  const trustedText = trustedRef ? gitTry(["show", `${trustedRef}:docs/changes.md`]) : undefined;
  const tracked = gitTry(["diff", "--name-status", "--no-renames", "-z", mb, head]);
  if (tracked === null) return { code: 2, out: ["SPEC-DIFF error: 读不到改动清单"] };
  const parts = tracked.split("\0").filter((x) => x !== "");
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ status: parts[i][0], path: parts[i + 1] });
  const readAt = (side, path) => {
    const t = gitTry(["show", `${side === "base" ? mb : head}:${path}`]);
    return t === null ? null : normalizeText(t);
  };
  let result;
  try {
    result = classifyDiff({
      changes,
      readAt,
      trustedChangesText: trustedRef ? (trustedText === null ? null : normalizeText(trustedText)) : undefined,
    });
  } catch (e) {
    return { code: 2, out: [`SPEC-DIFF error: 无法解析（${e.message}）；审查者人工核对`] };
  }
  out.push(`SPEC-DIFF base=${mb.slice(0, 12)} head=${head.slice(0, 12)} trusted=${trustedRef ? trustedRef.slice(0, 12) : "none"}`);
  for (const f of result.files) out.push(`${f.path} ${f.level} ${f.reasons.join(",")}${f.note ? `（${f.note}）` : ""}`);
  out.push(`SPEC-DIFF level=${result.level} weakening=${result.weakening} expect=${result.expect[0]}->${result.expect[1]}`);
  out.push("（退出码 0、10 只表示没有命中这些机械迹象，不代表断言没有被改弱；仍按更严清单 S3 逐处核对）");
  return { code: result.exitCode, out };
}

function runProofsCli(argv) {
  const { opts } = parseOptions(argv, ["--report", "--wiring", "--binding", "--run", "--sha"]);
  if (["--report", "--binding", "--run", "--sha"].some((k) => opts[k] === undefined)) {
    return { code: 2, out: [USAGE, "REQUIRED-TESTS proofs error: --report、--binding、--run、--sha 都要给：报告必须能与 e2e 运行和候选提交绑定，缺任何一项都不核对"] };
  }
  if (!SHA40.test(opts["--sha"])) return { code: 2, out: ["REQUIRED-TESTS proofs error: --sha 要是 40 位小写十六进制提交号（地基 PR 头：git rev-parse HEAD）"] };
  let reportBytes;
  let reportJson;
  let binding;
  let run;
  let records;
  let wiring;
  let reportPath;
  let bindingPath;
  try {
    reportPath = safeRelPath(opts["--report"]);
    bindingPath = safeRelPath(opts["--binding"]);
    reportBytes = readFileSync(reportPath);
    reportJson = JSON.parse(reportBytes.toString("utf8"));
    binding = JSON.parse(readFileSync(bindingPath, "utf8"));
    run = JSON.parse(readFileSync(safeRelPath(opts["--run"]), "utf8"));
    records = JSON.parse(readFileSync(REGISTRY, "utf8"));
    wiring = parseWiring(readFileSync(safeRelPath(opts["--wiring"] ?? "docs/wiring.md"), "utf8"));
  } catch (e) {
    return { code: 2, out: [`REQUIRED-TESTS proofs error: 读不到报告、绑定文件、运行记录、登记或接线表，或路径不安全（${String(e.message).slice(0, 100)}）`] };
  }
  const reportRel = relative(dirname(resolve(bindingPath)), resolve(reportPath)).split("\\").join("/");
  const problems = reportRel.startsWith("..")
    ? ["report-outside-binding-dir"]
    : checkBinding({ binding, run, sha: opts["--sha"], reportRel, reportSha256: createHash("sha256").update(reportBytes).digest("hex") });
  if (problems.length) return { code: 1, out: [`PROOFS evidence-invalid: 报告与运行、候选提交的绑定不成立：${problems.join("、")}`, "PROOFS cases=0 pass=0 fail=0 missing=0"] };
  return runProofs({ reportJson, records, wiring });
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "check") return runCheck(rest);
    if (cmd === "status") return runStatusCli(rest);
    if (cmd === "diff") return runDiffCli(rest);
    if (cmd === "proofs") return runProofsCli(rest);
  } catch (e) {
    return { code: 2, out: [`REQUIRED-TESTS error: ${e.message}`, USAGE] };
  }
  return { code: 2, out: [USAGE] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = main(process.argv.slice(2));
  if (out.length) process.stdout.write(out.join("\n") + "\n");
  process.exit(code);
}
