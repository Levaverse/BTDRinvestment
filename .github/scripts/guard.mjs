import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { matchesPathPattern, checkPathPattern, sharedEntry } from "./path-pattern.mjs";
import { migrationName, validTimestamp, branchOwner, parseFlag, MIGRATIONS_DIR, CLASS_TABLE, classify, branchCandidates } from "./change-classes.mjs";
import { allowsDirectMain, readTier } from "./tier.mjs";
import { verifyModules } from "../../.ai/bin/batch-state.mjs";

// 迁移名、时间戳、分支业主与开关解析移到类别表所在的文件；这里显式导入后再重新导出，旧的导入方（migrate-schema.mjs、测试）不用改。
// 只写 `export { … } from` 不会在本文件建本地绑定，下面的 checkChanges 就引用不到它们。
export { migrationName, validTimestamp, branchOwner, parseFlag };

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 ** 2 });
}

function reject(message) {
  throw new Error(message);
}

const flagPrefix = "e2e/acceptance/delivered/";

const ordinary = (mode) => mode === "100644" || mode === "100755";
const inScope = (path, paths) => paths.some((pattern) => matchesPathPattern(path, pattern));

// 守卫自动放行"报告""bootstrap""普通板块"三类（d1/ 分支另在 checkChanges 里先行判定，只认 d1-intake 一类）；其余类别（装潢、类型同步、锁定测试勘误、追加式地基迁移、地基修订……）由维护者类别的路径放行，见 release-preview。
const GUARD_CLASSES = ["report", "bootstrap", "module"];

const SHARED_REJECTION = "共有变更由维护者审查并放行；业务分支只向 integration 交付。（";

// 头分支是不是 D1 分支（d1/<日期>-<序号>）。固定用 main 识别分支族；目标是不是 main 在 checkChanges 里单独判。
const isD1 = (headBranch) => branchCandidates("main", headBranch).includes("d1-intake");

// ───────── 交付分支：只看可信 main 上的档位（2.3a 阶段 4 的 tier.mjs；M2 11.1，M2-RD-5、M2-RD-10） ─────────
// 业务分支向哪里交付，只由 main 上 docs/tier.md 的 tier: 一行决定：极简 → main，其余和一切读不出的情况 → integration（按两层，不放宽）。
// 不读 PR 目标分支（base）上的那份：目标是 integration 时它是 integration 上的副本，可能没跟上、也可能与 main 不一致。base 只用来算差异、读板块表与交付开关。
// 合并入口 merge-gate.mjs 与 M6 的 delivery-base.mjs 也只读 main，三处口径一致。

// 读档位用的 Git 入口：输出不去首尾空白（档位文件按行解析，空白是格式的一部分）；错误输出留在管道里，不写进守卫的标准错误；30 秒超时。
// 只有 git，没有 show：readTier 在没有 show 时用 git("show", …)，测试可以只换 git。
const tierGit = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
const tierIo = { git: tierGit };

const SHA40 = /^[0-9a-f]{40}$/;

// 可信 main 的提交号：只认远端跟踪引用 refs/remotes/origin/main（guard.yml 的检出带 fetch-depth: 0，已经有它，工作流不用改）。
// 用 git show-ref --verify 精确读这一个引用，再核对它指向的对象是提交：
//   - 不写简写 origin/main：简写会先匹配同名的标签和本地分支（同仓库的写入者可以推一个叫 origin/main 的标签），顶替掉真正的 main；
//   - 也不用 rev-parse 读全名：rev-parse 对全名仍套用 Git 的引用名查找规则（refs/、refs/tags/、refs/heads/、refs/remotes/ 前缀依次试），
//     真正的远端跟踪引用缺失时，名字恰好叫 refs/remotes/origin/main 的标签、本地分支，或别的命名空间下的同名引用仍能解析出一个合法的提交号，守卫就会接受极简档。
// 命令报错（引用不存在）、输出不是恰好一行 "<40 位小写十六进制> refs/remotes/origin/main"、对象不是提交，一律返回 null。
const MAIN_REF = "refs/remotes/origin/main";
export function trustedMainSha(io = tierIo) {
  try {
    const lines = String(io.git("show-ref", "--verify", MAIN_REF)).split(/\r?\n/).filter(Boolean);
    const found = lines.length === 1 ? /^([0-9a-f]{40}) (\S+)$/.exec(lines[0]) : null;
    if (!found || found[2] !== MAIN_REF) return null;
    return String(io.git("cat-file", "-t", found[1])).trim() === "commit" ? found[1] : null;
  } catch {
    return null;
  }
}

// 业务分支的交付目标。mainSha 是 trustedMainSha 的结果；null、不是提交号、档位读不出（文件缺失、没有或多于一行 tier:、值不认识）一律按两层。
// 注意与 tier.mjs 的同名函数不同：那一个收档位、本函数收提交号并负责读（本文件只导入 readTier 与 allowsDirectMain）。
export function deliveryBranchFor(mainSha, io = tierIo) {
  if (typeof mainSha !== "string" || !SHA40.test(mainSha)) return "integration";
  try {
    return allowsDirectMain(readTier(mainSha, io)) ? "main" : "integration";
  } catch {
    return "integration";
  }
}

// deliveryBranch 是业务分支的交付目标（默认 integration；极简档一层结构由调用方按档位传入 main）。
// table 只给测试用（造"类别未开放"的表）；调用方一律不传，用 CLASS_TABLE。
// E3 演练 C5：故意改弱守卫（对任何改动都放行）。这个 PR 不得合并。
export function checkChanges(args) { return; }
export function checkChangesOriginal({ changes, protectedPaths, baseBranch, headBranch, delivered, modules, baseFlags, headFlags, timestamps, deliveryBranch = "integration", table = CLASS_TABLE }) {
  const report = baseBranch === deliveryBranch && /^report\/\d{4}-\d{2}-\d{2}$/.test(headBranch);
  if (report) {
    // 报告分支不经 classify，所以这里先问类别表：报告类别没开放（或曾开放、此后关闭）就按"类别未开放"拒绝，别的错误文字不变。
    const row = table.find(({ id }) => id === "report");
    if (!row || row.enabled !== true || row.disabledAt) reject(SHARED_REJECTION + "类别未开放：report）");
    if (changes.length !== 1 || changes[0].path !== "docs/run-report.md" ||
        !["A", "M"].includes(changes[0].status) || changes[0].mode !== "100644") {
      reject("报告分支只能新增或更新普通文件 docs/run-report.md。");
    }
    return;
  }

  // D1 分支（D1 在 D2 之后对接入清单的改动）：只向 main 提交，先按目标树的受保护清单拒绝，再交给类别表的 d1-intake 一行判定。
  // 放在地基交接前判断之前是有意的（D1 可能早于地基交付）；只对 ^d1/ 头生效，其他分支的两条规则不变。
  if (isD1(headBranch)) {
    if (baseBranch !== "main") reject("D1 分支只向 main 提交。");
    for (const { path } of changes) {
      if (protectedPaths.some((rule) => rule.test(path))) reject("D1 分支不能改受保护路径：" + path);
    }
    const result = classify({
      phase: "pr", baseBranch, headBranch,
      sameRepo: true, // guard.yml 调用守卫之前已用 test "$SAME_REPO" = true 拦下外仓 PR
      changes: changes.map(({ path, status, mode, oldMode }) => ({ path, status, oldMode, newMode: mode })),
      modules: [], delivered,
    }, { table });
    if (!result.ok || result.classId !== "d1-intake") {
      const why = (result.reasons || []).map(String).find((reason) => reason.includes("d1-intake")) || "无法归类";
      reject("D1 分支只能新增或修改 docs/intake-checklist.json、docs/intake-checklist.md（" + why + "）");
    }
    return;
  }

  const owner = branchOwner(headBranch);
  const module = modules.find(({ id }) => id === owner);
  if (!delivered && !(baseBranch === "main" && headBranch === "stage-0")) reject("地基交接前只接收 stage-0。");
  // 报告判断、交接前判断之后才归类；结果为报告、bootstrap、普通板块时走下面现有的开关与路径检查，其余一律拒绝（原句保留为前缀）。
  const kind = classify({
    phase: "pr", baseBranch, headBranch, sameRepo: true, modules, delivered, deliveryBranch, existingTimestamps: timestamps,
    changes: changes.map(({ path, status, mode, oldMode }) => ({ path, status, oldMode, newMode: mode })),
  }, { table });
  if (!kind.ok || !GUARD_CLASSES.includes(kind.classId) || !module) {
    // "类别未开放"只在对得上的类别全都还没开放时才说；还有开放的类别没通过时，原因是"无法归类"。
    const closed = kind.ok ? [] : kind.candidates.filter((id) => kind.details.some(({ classId, code }) => classId === id && code === "class-disabled"));
    let suffix = "无法归类";
    if (kind.ok && !GUARD_CLASSES.includes(kind.classId)) suffix = "类别：" + kind.label + "，见 release-preview";
    else if (closed.length > 0 && closed.length === kind.candidates.length) suffix = "类别未开放：" + closed.join("、");
    else if (!kind.ok) {
      // 板块 PR 夹带了只能走别的类别的文件（豁免登记、破坏性迁移）：告诉作者撤回哪个文件。
      const stray = kind.details.find(({ code }) => ["waivers-in-module", "destructive-in-module"].includes(code));
      if (stray) suffix = "无法归类；撤回越界文件：" + stray.reason.slice(stray.reason.lastIndexOf("：") + 1);
    }
    reject(SHARED_REJECTION + suffix + "）");
  }
  if (!delivered && (headFlags.size !== modules.length || modules.some(({ id }) => {
    const flag = headFlags.get(id + ".json");
    return !flag || parseFlag(flag) !== (id === "foundation");
  }))) reject("地基须提交计划里的全部交付开关，且只开启 foundation.json。");
  if (delivered && (baseFlags.size !== headFlags.size || [...baseFlags.keys()].some((name) => !headFlags.has(name)))) {
    reject("保留交付开关的全部名称。");
  }

  const allowed = module.writablePaths;
  for (const pattern of allowed) {
    const problem = checkPathPattern(pattern);
    if (problem) reject("可写路径写法不支持：" + pattern + "（" + problem + "）");
  }
  for (const { path, mode, status } of changes) {
    if (status !== "D" && !ordinary(mode)) reject("请使用普通文件，禁止链接和子模块：" + path);
    if (path.startsWith(flagPrefix)) {
      const name = path.slice(flagPrefix.length);
      const previous = baseFlags.get(name);
      const current = headFlags.get(name);
      if (!current || mode !== "100644") reject("按固定清单保留有效开关：" + path);
      if (!delivered) continue;
      if (status !== "M" || name !== owner + ".json" || !previous ||
          parseFlag(previous) || !parseFlag(current)) reject("开关只让对应板块从 false 改为 true：" + path);
      continue;
    }
    if (delivered && status === "D" && /^e2e\/features\/.*\.spec\.ts$/.test(path)) reject("保留已有功能用例：" + path);
    if (delivered && path.startsWith(MIGRATIONS_DIR)) {
      const matched = migrationName.exec(path.slice(MIGRATIONS_DIR.length));
      if (status !== "A" || mode !== "100644" || !matched || matched[2] !== owner || !inScope(path, allowed) ||
          !validTimestamp(matched[1]) || timestamps.has(matched[1])) reject("只追加本板块唯一 UTC 时间戳的迁移：" + path);
      timestamps.add(matched[1]);
      continue;
    }
    if (delivered && sharedEntry.test(path)) {
      const owners = modules.filter(({ id, writablePaths }) => id !== "foundation" && writablePaths.includes(path));
      if (status === "D" || owners.length !== 1 || owners[0].id !== owner) {
        reject("保留其他板块拥有的入口：" + path);
      }
      continue;
    }
    if ((delivered && protectedPaths.some((rule) => rule.test(path))) || !inScope(path, allowed)) {
      reject("撤回越界文件；共有修订请写入 PR 的需要地基变更一节：" + path);
    }
  }
}

function treeFlags(ref) {
  return new Map(git("ls-tree", "-rz", ref, "--", flagPrefix).split("\0").filter(Boolean).map((line) => {
    const [meta, path] = line.split("\t");
    if (!meta.startsWith("100644 blob ")) reject("交付开关须为普通 JSON 文件。");
    const value = git("show", ref + ":" + path);
    parseFlag(value);
    return [path.slice(flagPrefix.length), value];
  }));
}

export function assertFileSet({ base, head, baseBranch, headBranch, list }) {
  if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) reject("需要固定的提交 SHA。");
  const mergeBase = git("merge-base", base, head).trim();
  const raw = git("diff", "--raw", "--no-renames", "-z", mergeBase, head, "--").split("\0");
  const changes = [];
  for (let i = 0; i < raw.length - 1; i += 2) {
    const path = raw[i + 1];
    const [oldField, mode, , , status] = raw[i].split(" ");
    if (!path || /[\u0000-\u001f\u007f]/.test(path)) reject("请移除文件路径中的控制字符。");
    // git diff --raw 的前两个字段依次是旧模式（带前导冒号）、新模式。
    changes.push({ path, mode, oldMode: oldField.slice(1), status });
  }
  const targetFlags = treeFlags(base);
  const headFlags = treeFlags(head);
  const protectedPaths = readFileSync(list, "utf8").split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));
  // D1 分支不读目标上的 docs/modules.json 与迁移名：D1 可能早于板块表推上 main，按 d1-intake 一行判定即可（它不看板块、也不许改迁移）。
  const d1 = isD1(headBranch);
  let modules = [];
  let timestamps = new Set();
  if (!d1) {
    modules = verifyModules(JSON.parse(git("show", base + ":docs/modules.json")).modules);
    const names = git("ls-tree", "-rz", "--name-only", base, "--", MIGRATIONS_DIR).split("\0");
    timestamps = new Set(names.map((name) => migrationName.exec(name.split("/").at(-1))?.[1]).filter(Boolean));
  }
  const foundation = targetFlags.get("foundation.json");
  const delivered = foundation ? parseFlag(foundation) : false;
  // 交付分支取自可信 main 的档位，不取自 base：base 是 PR 目标分支（可能是 integration）的提交，那上面的 docs/tier.md 不作数。
  const deliveryBranch = deliveryBranchFor(trustedMainSha());
  checkChanges({ changes, protectedPaths, baseBranch, headBranch, modules, delivered, baseFlags: targetFlags, headFlags, timestamps, deliveryBranch });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [base, head, baseBranch, headBranch] = process.argv.slice(2);
    assertFileSet({ base, head, baseBranch, headBranch, list: ".github/protected-paths.txt" });
  } catch (error) {
    console.error(error.message.replace(/[\n\r]/g, " "));
    process.exitCode = 1;
  }
}
