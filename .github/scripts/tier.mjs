// 档位与授权上限的读取（2.3a 阶段 4 第 19 项）：合并入口 merge-gate.mjs、发布链 trusted-release.mjs、M2 的守卫接线都读这里。
// 档位只从 main 读（docs/tier.md 在受保护路径里，main 上那份才可信）；读不出一律抛错或按 0 处理，调用方按"不放行"对待。
// 导入本文件无副作用：不读环境变量、不起子进程、不读写文件；Git 只在函数被调用时通过 io.git 取。
import { execFileSync } from "node:child_process";
import { MIGRATIONS_DIR } from "./change-classes.mjs";

// 合并判定的超时预算（只有这一处）：merge-gate.mjs 给债务门的内层限时，与 approvals.mjs 启动整个判定的外层限时都从这里取，外层必须容得下内层加余量，否则人工入口会在全量核验做完之前杀掉判定。
export const GATE_DEBT_FULL_TIMEOUT_MS = 600000; // 债务门 --full（从来源重算，要读很多 PR 的回执）
export const GATE_DEBT_QUICK_TIMEOUT_MS = 30000; // 债务门其余检查
export const GATE_OUTER_MARGIN_MS = 300000; // 判定里除债务门之外的取数（git、API、产物下载）的余量
export const GATE_END_TO_END_TIMEOUT_MS = GATE_DEBT_FULL_TIMEOUT_MS + GATE_OUTER_MARGIN_MS;
// 人工合并入口 merge-pr.sh --as-maintainer 在一次运行里串行做两次判定（默认判定、--as maintainer 判定，各带一次债务门全量核验），再加锁、合并、读回、合并后核对：外层限时 = 两次判定各一份 + 一份余量。
export const GATE_MERGE_ENTRY_TIMEOUT_MS = 2 * GATE_END_TO_END_TIMEOUT_MS + GATE_OUTER_MARGIN_MS;

// 原始的 git show：返回文件内容本身，不去掉首尾空白（cwd 给了就在那个目录里运行，测试用）。
// 档位与授权文件是"一行一条声明"的格式，首尾空白本身就是格式的一部分：先 trim 再解析，会把 " tier: minimal" 或 "tier: minimal " 这样不合格式的声明当成合格的。
export function gitShowRaw(spec, cwd) {
  return execFileSync("git", [...(cwd ? ["-C", cwd] : []), "show", spec], {
    encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
  });
}

// 默认的 Git 入口（调用时才起子进程）；io.git 的输出去掉首尾空白，与 trusted-release.mjs 的 defaultIo 一致；io.show 是不去空白的原始 blob（readTier、readProdMigrationCap 读它）。
export const defaultTierIo = {
  git: (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] }).trim(),
  show: (spec) => gitShowRaw(spec),
};

// 读 <ref>:<path> 的原始内容：io.show 有就用它（真实的 io 都有，不去空白）；只有 io.git 的假 io 退回到 git show（输出可能已被去掉首尾空白）。
const readBlob = (io, spec) => (typeof io.show === "function" ? io.show(spec) : io.git("show", spec));

const TIERS = ["minimal", "standard", "high"];

// 档位：ref（可以是任意提交号或引用）上 docs/tier.md 里唯一一行 `tier: minimal|standard|high`。
// 文件缺失、没有这一行、不止一行（含值不认识的行）都抛错：把"以 tier: 开头的行"全数一遍，数出不是一行就拒绝。
// 当前运行的授权（合并入口、生产迁移、测试库迁移、预演）读不出就一律拒绝；只有"历史切点探测"（releasesThrough 在旧提交上找哪个提交改成了极简）可以把读不出当成"不是极简"，
// 它用 trusted-release.mjs 里单独的 historicalTierAt，不走这里的拒绝语义。
export function readTier(ref = "origin/main", io = defaultTierIo) {
  let text;
  try {
    text = readBlob(io, ref + ":docs/tier.md");
  } catch {
    throw new Error("Cannot read docs/tier.md on " + ref);
  }
  const lines = text.split(/\r?\n/).filter((line) => line.startsWith("tier:"));
  if (lines.length !== 1) throw new Error("docs/tier.md must have exactly one tier: line (found " + lines.length + ")");
  const value = /^tier: (minimal|standard|high)$/.exec(lines[0])?.[1];
  if (!value) throw new Error("docs/tier.md has an unknown tier value");
  return value;
}

// 极简档的一层结构：业务分支直接合进 main。
export function allowsDirectMain(tier) {
  return tier === "minimal";
}

// 业务分支的交付目标：极简档是 main，其余是 integration。
export function deliveryBranchFor(tier) {
  return allowsDirectMain(tier) ? "main" : "integration";
}

export function isTier(value) {
  return TIERS.includes(value);
}

// 授权文件里"预授权"一节的生产迁移上限（M2-RD-6；接口审查 F28）：非负安全整数，读不出一律 0。
// 顺序：① 去掉围栏代码块；② 标题里含"预授权"的必须恰好一个，该节到下一个同级或更高级标题为止；
// ③ 先数声明：节内每个行首以 prodMigrationMaxFiles: 开头的行都算一条，不管后面写什么，不等于 1 条返回 0；④ 再校验这一条；⑤ 返回。
export function readProdMigrationCap(ref = "origin/main", io = defaultTierIo) {
  let text;
  try {
    text = readBlob(io, ref + ":docs/ops/authorizations.md");
  } catch {
    return 0;
  }
  const lines = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) lines.push(line);
  }
  const heading = (line) => /^(#{1,6})\s/.exec(line);
  const marked = lines.map((line, index) => ({ index, level: heading(line)?.[1].length ?? 0, line })).filter(({ level, line }) => level > 0 && line.includes("预授权"));
  if (marked.length !== 1) return 0;
  const { index: start, level } = marked[0];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const found = heading(lines[i]);
    if (found && found[1].length <= level) {
      end = i;
      break;
    }
  }
  const declarations = lines.slice(start + 1, end).filter((line) => line.startsWith("prodMigrationMaxFiles:"));
  if (declarations.length !== 1) return 0;
  const digits = /^prodMigrationMaxFiles:[ \t]*([0-9]+)[ \t]*$/.exec(declarations[0])?.[1];
  if (digits === undefined) return 0;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : 0;
}

// 合并前的目标提交到合并结果之间新增的迁移文件个数（接口审查 F13）。两点比较，两端都是固定的提交或树：
// targetSha 是合并前的目标提交，resultRef 是合并结果（候选树或合并提交）。不再用 origin/main...<head> 的三点差异：合并之后 head 已是 main 的祖先，三点差异恒为 0。
export function countNewMigrations(targetSha, resultRef, io = defaultTierIo) {
  const output = io.git("diff", "--no-renames", "--name-status", "-z", "--diff-filter=A", targetSha, resultRef, "--", MIGRATIONS_DIR);
  return output.split("\0").filter(Boolean).length / 2;
}

const FIXED_CHECKS = Object.freeze(["verify", "guard", "e2e", "Vercel"]);

// 分支必过检查的名单（M6A-RD-3 要求与 delivery-base.mjs 的 requiredChecks 同口径；RD-20）。纯函数：
//   integration → 固定四项；main → 规则集里 required_status_checks 的各项中 integration_id 为正整数的检查名与四项求交集，按固定顺序返回；
//   结果不含 verify 或 guard、或 base 是别的分支，一律抛错。rules 是 gh api repos/{owner}/{repo}/rules/branches/main 的返回数组。
export function requiredChecksFromRules(base, rules) {
  if (base === "integration") return [...FIXED_CHECKS];
  if (base !== "main") throw new Error("Cannot read the required checks of " + String(base));
  const names = new Set();
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.type !== "required_status_checks") continue;
    for (const check of rule.parameters?.required_status_checks ?? []) {
      if (Number.isSafeInteger(check?.integration_id) && check.integration_id > 0 && typeof check.context === "string") names.add(check.context);
    }
  }
  const found = FIXED_CHECKS.filter((name) => names.has(name));
  if (!found.includes("verify") || !found.includes("guard")) throw new Error("The main rules do not require verify and guard");
  return found;
}

// 各类别在极简档要的检查（第 24 项的表）：names 是 requiredChecksFromRules("main", …) 的名单。
//   module、report → 整个名单；d1-intake → 只要 guard；main-maintenance → 只要 verify；approval-record → 无；
//   其余（守卫必红、免 guard 的维护者类别）→ 名单去掉 guard。
// names 可以是名单本身，也可以是返回名单的函数（读规则集可能失败）：只有真要用名单的类别才调它，所以前四类（固定检查）在规则集读不出时照样有结果。
// 合并入口、一层结构下的发布链、极简档生产迁移三处都按这一个函数选检查。
export function checksForClass(classId, names) {
  if (classId === "d1-intake") return ["guard"];
  if (classId === "main-maintenance") return ["verify"];
  if (classId === "approval-record" || classId === "maintainer-config") return [];
  const list = typeof names === "function" ? names() : names;
  if (classId === "module" || classId === "report") return [...list];
  return list.filter((name) => name !== "guard");
}
