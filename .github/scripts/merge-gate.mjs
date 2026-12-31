// 按档位的合并入口（2.3a 阶段 4 第 21、24、28 项）：只读、不合并。M6 的合并脚本在调用合并接口之前运行它，按输出的 decision 与 reason 分流。
//
// 用法（仓库根，GITHUB_REPOSITORY 没设时取 gh 当前仓库）：
//   node .github/scripts/merge-gate.mjs --pr <n> [--as maintainer] [--expect-head <40 位>] [--expect-target <40 位>]
//     重新取 PR 的当前头 H 与目标 T 和档位（main 上的 docs/tier.md），按 change-classes.mjs 的类别表归类，再按档位判定。输出一行 JSON 到标准输出：
//       { decision: "allow"|"deny"|"wait", reason, classId, tier, head, target, mergeMethod, handoff, followUp, checks, links, as }
//     退出码：0 allow，1 deny（要修或要人），3 wait（证据还没齐），2 用法错误（不输出 JSON）。判定只对输出里的 head、target 有效：
//     调用方用合并接口的 sha=<head> 钉住头，合并前再核对目标仍是 target，合并后用 --post-merge 核对第一父。
//     --as maintainer 是人工路径唯一的证据判定（只读，不授予任何合并权限）：门禁路径与普通路径（机器账号）不得带它。
//   node .github/scripts/merge-gate.mjs --post-merge --pr <n> --expect-target <40 位>
//     合并之后核对：PR 的合并提交的第一父必须等于判定时的目标（目标在判定与合并之间前进了，合并结果就不是判定过的那个）。输出一行 JSON
//     { ok, reason, mergeCommit, firstParent, expectedTarget }；退出码 0 一致，1 不一致（告警）。
//   node .github/scripts/merge-gate.mjs --self-check
//     自检：依赖文件都在、债务门脚本（.ai/bin/debt.mjs）存在且语法可过；通过打印 merge-gate self-check ok 并退出 0，否则逐个列出缺的文件并退出 1。
//
// 可信副本：M6 的 merge-pr.sh 只从 origin/main 导出下面清单里的文件来运行本入口，所以本入口（连同它导入的一切）用到的每个文件都必须在清单里：
//   .github/scripts  .ai/bin/batch-state.mjs  .ai/bin/debt.mjs
// 导出命令：git archive "$main_sha" .github/scripts .ai/bin/batch-state.mjs .ai/bin/debt.mjs | tar -x -C "$dir"
// 导入本文件无副作用：不读环境变量、不起子进程、不读写文件。
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAINTAINER_CONFIG_PATHS, MIGRATIONS_DIR, classify, migrationName, reviewRequirement } from "./change-classes.mjs";
import {
  candidateTree, changesBetween, checkRecordBinding, checkReleasePr, collectPrFacts, fetchTip, migrationProblem, releaseGuardTarget, timestampsAt,
} from "./release-preview.mjs";
import { GATE_DEBT_FULL_TIMEOUT_MS, GATE_DEBT_QUICK_TIMEOUT_MS, checksForClass, countNewMigrations, deliveryBranchFor, readProdMigrationCap, readTier, requiredChecksFromRules } from "./tier.mjs";
import {
  BOOTSTRAP_CHECKS, defaultIo, hasPlaywrightArtifact, hasTrustedSchemaStatus, inspectEvidence, inspectGuardStatus, recordReviewBackRef, verifyReview,
} from "./trusted-release.mjs";

export const TRUSTED_COPY_PATHS = Object.freeze([".github/scripts", ".ai/bin/batch-state.mjs", ".ai/bin/debt.mjs"]);

const SHA40 = /^[0-9a-f]{40}$/;
const APPROVAL_CODES = ["approval-record-missing", "stale-approval", "approval-record-conflict"];

// ───────── 真实的 io ─────────

// 债务门：用本文件所在可信副本里的 .ai/bin/debt.mjs（路径从 import.meta.url 求出，不用工作树里的版本）。返回退出码，或 "missing" / "failed"（缺文件、超时、起不来）。
function debtScript() {
  return fileURLToPath(new URL("../../.ai/bin/debt.mjs", import.meta.url));
}

// --full（从来源重算，要读很多 PR 的回执）给 10 分钟，其余 30 秒（数值在 tier.mjs 的 GATE_DEBT_*_TIMEOUT_MS；人工入口 approvals.mjs 的外层限时从同处取，须不小于它加余量）。
export function runDebtDefault(args) {
  const script = debtScript();
  if (!existsSync(script)) return "missing";
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: args.includes("--full") ? GATE_DEBT_FULL_TIMEOUT_MS : GATE_DEBT_QUICK_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.signal) return "failed";
  return result.status;
}

export function realIo(env = process.env) {
  return {
    git: defaultIo.git, show: defaultIo.show, api: defaultIo.api, downloadArtifact: defaultIo.downloadArtifact,
    repository: () => env.GITHUB_REPOSITORY, runDebt: runDebtDefault,
  };
}

// ───────── 参数 ─────────

// 返回 { mode: "gate"|"post-merge"|"self-check", ... } 或 { usage: true }。
export function parseArgs(argv) {
  const args = [...argv];
  const result = { mode: "gate", as: "default" };
  const seen = new Set();
  const take = (flag) => {
    if (seen.has(flag)) return undefined;
    seen.add(flag);
    return args.shift();
  };
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--self-check" && !seen.has(flag)) {
      seen.add(flag);
      result.mode = "self-check";
    } else if (flag === "--post-merge" && !seen.has(flag)) {
      seen.add(flag);
      result.mode = "post-merge";
    } else if (flag === "--pr") {
      const value = take(flag);
      if (!/^[1-9][0-9]{0,8}$/.test(value ?? "")) return { usage: true };
      result.pr = Number(value);
    } else if (flag === "--as") {
      if (take(flag) !== "maintainer") return { usage: true };
      result.as = "maintainer";
    } else if (flag === "--expect-head" || flag === "--expect-target") {
      const value = take(flag);
      if (!SHA40.test(value ?? "")) return { usage: true };
      result[flag === "--expect-head" ? "expectHead" : "expectTarget"] = value;
    } else return { usage: true };
  }
  if (result.mode === "self-check") return Object.keys(result).length === 2 && seen.size === 1 ? result : { usage: true };
  if (result.pr === undefined) return { usage: true };
  if (result.mode === "post-merge" && (result.expectTarget === undefined || result.expectHead !== undefined || result.as !== "default")) return { usage: true };
  return result;
}

// ───────── 判定 ─────────

const isAncestor = (older, newer, io) => {
  try {
    io.git("merge-base", "--is-ancestor", older, newer);
    return true;
  } catch {
    return false;
  }
};

const readBlobAt = (commit, path, io) => {
  try {
    return io.git("show", commit + ":" + path);
  } catch {
    return null;
  }
};

// 还地基欠账的地基修订（手册 F1"还地基欠账"，授权清单 A12）：合并结果相对目标，在地基的决策文件里新增了至少一行"- 债务关闭 D-…：…"（debt.mjs 的关闭行）。
// 高保障档的默认模式只对它（和替它签发的批准记录 PR）不交维护者，照标准档审查、签发记录、合并。这只是认"这是哪一类修订"，不是权限边界：
// 守卫为红，高保障档机器账号不在 integration 的越过名单里，GitHub 只让维护者的登录合（替维护者走流程的 AI 在他电脑的主副本里运行 merge-pr.sh）。
// 认的条件全部满足才算：① 不碰 e2e/ 与迁移（锁定的验收、交付开关、库结构在高保障档仍是"必须你"）；② 决策文件新增了至少一个此前没有的欠账编号（改旧行的文字不算）；
// ③ 新增的编号都来自地基 PR 本身（D-<n>-… 的 n 是一个已合并、stage-0 → main 的 PR）：只还 E 阶段地基审查记下的欠账，不替板块的欠账开口子。
const FOUNDATION_DECISIONS = "docs/decisions/foundation.md";
const DEBT_CLOSE_ID = /^- 债务关闭 (D-([1-9][0-9]*)-[A-Za-z0-9_-]{1,24})：.+$/;
export function repaysFoundationDebt({ changes, before, after }, io) {
  if (!changes.some(({ path }) => path === FOUNDATION_DECISIONS)) return false;
  if (changes.some(({ path }) => path.startsWith("e2e/") || path.startsWith(MIGRATIONS_DIR))) return false;
  const ids = (text) => new Map((text ?? "").split("\n").map((line) => DEBT_CLOSE_ID.exec(line.replace(/\r$/, ""))).filter(Boolean).map((m) => [m[1], m[2]]));
  const old = ids(before);
  const added = [...ids(after)].filter(([id]) => !old.has(id));
  if (added.length === 0) return false;
  return [...new Set(added.map(([, pr]) => pr))].every((pr) => {
    try {
      const source = io.api("pulls/" + pr);
      return source?.head?.ref === "stage-0" && source?.base?.ref === "main" && Boolean(source?.merged_at);
    } catch {
      return false;
    }
  });
}

// 目标分支当前头 T、候选树的改动等都是只读取数；evaluate 不改任何东西。
export function evaluate({ pr: number, as = "default", expectHead, expectTarget }, io) {
  const asMaintainer = as === "maintainer";
  const out = {
    decision: "deny", reason: "unclassified", classId: null, tier: null, head: null, target: null, mergeMethod: null, handoff: null, followUp: null,
    checks: {}, links: {}, as: asMaintainer ? "maintainer" : "default",
  };
  const done = (decision, reason, patch = {}) => {
    const { checks, ...rest } = patch;
    Object.assign(out, rest, { decision, reason });
    Object.assign(out.checks, checks);
    if (decision !== "allow") out.mergeMethod = null;
    return out;
  };
  const handoff = (reason, patch = {}) => done("deny", reason, { handoff: "maintainer", ...patch });

  const prData = io.api("pulls/" + number);
  const repository = io.repository();
  const base = prData.base.ref;
  const headBranch = prData.head.ref;
  out.links.pr = "https://github.com/" + repository + "/pull/" + number;
  if (prData.state !== "open") return done("deny", "pr-not-open");

  // ① 重新取头与目标，先与调用方钉住的比对。
  io.git("fetch", "--no-tags", "origin", "refs/pull/" + number + "/head");
  const H = io.git("rev-parse", "--verify", "FETCH_HEAD^{commit}");
  out.head = H;
  if (H !== prData.head.sha) return done("deny", "head-changed");
  const T = fetchTip(base, io);
  out.target = T;
  out.links.head = "https://github.com/" + repository + "/commit/" + H;
  if (expectHead !== undefined && expectHead !== H) return done("deny", "head-changed");
  if (expectTarget !== undefined && expectTarget !== T) return done("deny", "target-changed");
  let tier;
  try {
    tier = readTier(base === "main" ? T : fetchTip("main", io), io);
  } catch {
    return done("deny", "tier-unavailable");
  }
  out.tier = tier;
  const deliveryBranch = deliveryBranchFor(tier);
  // 评估用哪一列：--as maintainer 把高保障档按标准档那一列评估（审查、证据、记录、债务门照常算）。
  const column = asMaintainer && tier === "high" ? "standard" : tier;
  const minimal = column === "minimal";
  const sameRepo = prData.head.repo?.full_name === repository;
  const isRelease = base === "main" && headBranch === "integration";

  // 候选树与改动（T 到候选树）。
  let collected;
  let tree;
  let changes;
  if (isRelease) {
    const merged = candidateTree(T, H, io);
    if (!merged.conflict) {
      tree = merged.tree;
      changes = changesBetween(T, tree, io);
    }
    collected = merged.conflict ? { conflict: true } : { facts: null, candidates: ["release"] };
  } else {
    collected = collectPrFacts({ headSha: H, baseBranch: base, headBranch, prNumber: number, sameRepo, deliveryBranch, target: T }, io);
    tree = collected.tree;
    changes = collected.changes;
  }
  if (collected.conflict) {
    // 落后于目标的极简档 PR 先说落后（包含关系不成立）；其余说有冲突。
    if (tier === "minimal" && base === "main" && !isAncestor(T, H, io)) return done("deny", "behind", { checks: { upToDate: "fail" } });
    return done("deny", "merge-conflict");
  }
  const paths = changes.map(({ path }) => path);

  // ② 改动含档位或授权文件的任何 PR（最先判断）：默认模式一律交维护者；--as maintainer 只核对范围。
  if (paths.some((path) => MAINTAINER_CONFIG_PATHS.includes(path))) {
    // 发布 PR（integration → main）不是改档位或授权文件的入口：这两个文件只走 main 上的配置文件 PR。发布 PR 的差异里有它们，一律拒绝，
    // 不进下面的 maintainer-config 放行（那条路不查发布的独立审查、guard 的目标绑定与 integration-schema），无论默认模式还是 --as maintainer。
    if (isRelease) return done("deny", "maintainer-config-mixed", { classId: "release", checks: { scope: "fail", code: "release-touches-config" } });
    if (!asMaintainer) return handoff("maintainer-required", { classId: "maintainer-config" });
    // 配置文件的内容由维护者本人看过再点，但放行之前仍要核对 PR 来自本仓库、（极简档目标 main）头包含最新的 T：这两项与内容无关，不能省。
    if (!sameRepo) return done("deny", "unclassified", { classId: "maintainer-config", checks: { code: "not-same-repo", scope: "fail" } });
    if (tier === "minimal" && base === "main") {
      if (!isAncestor(T, H, io)) return done("deny", "behind", { classId: "maintainer-config", checks: { upToDate: "fail", scope: "fail" } });
      out.checks.upToDate = "pass";
    }
    const scoped = base === "main" && paths.every((path) => MAINTAINER_CONFIG_PATHS.includes(path));
    if (!scoped) return done("deny", "maintainer-config-mixed", { classId: "maintainer-config", checks: { scope: "fail" } });
    return done("allow", "ok", { classId: "maintainer-config", mergeMethod: tier === "minimal" ? "squash" : "merge", checks: { scope: "pass" } });
  }
  if (!sameRepo) return done("deny", "unclassified", { checks: { code: "not-same-repo" } });

  // ③ 极简档、目标 main：PR 头必须包含 main 最新头（对所有目标为 main 的类别都做）。
  if (tier === "minimal" && base === "main") {
    if (!isAncestor(T, H, io)) return done("deny", "behind", { checks: { upToDate: "fail" } });
    out.checks.upToDate = "pass";
  }

  const ctx = { headBranch, readBlob: (side, path) => readBlobAt(side === "base" ? T : H, path, io) };

  // ───── 发布 integration → main ─────
  if (isRelease) return releaseGate({ out, done, handoff, io, number, T, H, tree, changes, column, asMaintainer, ctx });

  // ───── 归类 ─────
  // io.classTable 只给测试用（加一行还没合入的 d1-intake）；生产一律用类别表。
  let cls = classify(collected.facts, { table: io.classTable });
  // 地基修订只差批准记录时，foundation-repair 那一行的原因是 approval-record-*（别的行各说各的形状不对）。
  const approvalCode = !cls.ok && collected.candidates.includes("foundation-repair")
    ? cls.details.find(({ classId, code }) => classId === "foundation-repair" && APPROVAL_CODES.includes(code))?.code ?? null : null;
  if (!cls.ok && !approvalCode) return done("deny", "unclassified", { checks: { code: cls.details?.[0]?.code ?? "no-candidate", codes: (cls.details ?? []).map(({ code }) => code) } });
  const classId = cls.ok ? cls.classId : "foundation-repair";
  out.classId = classId;

  // 普通板块、报告进 integration：交给普通路径（本入口不查检查与审查）。
  if (["module", "report"].includes(classId) && base === "integration") return done("deny", "ordinary-path");
  // 高保障档（默认模式）：守卫为红的类别、批准记录 PR、main 维护、发布……一律交维护者。初次地基除外（见下面"初次地基"）；
  // 还地基欠账的地基修订除外（repaysFoundationDebt），替它签发的批准记录 PR 在 approvalRecordGate 里认出被审的 PR 之后再判。
  const debtRepair = column === "high" && classId === "foundation-repair" && base === "integration" &&
    repaysFoundationDebt({ changes, before: readBlobAt(T, FOUNDATION_DECISIONS, io), after: readBlobAt(tree, FOUNDATION_DECISIONS, io) }, io);
  if (column === "high" && !["bootstrap", "approval-record"].includes(classId) && !debtRepair) return handoff("maintainer-required");
  if (debtRepair) out.checks.debtRepair = "pass";

  const reviewStep = (need) => {
    if (!need.required) return null;
    const verified = verifyReview(number, H, { strict: need.strict }, io);
    if (verified.url) out.links.review = verified.url;
    if (verified.ok) {
      out.checks.review = "pass";
      return null;
    }
    return verified.reason === "review-pending" ? done("wait", "review-pending") : done("deny", "review-invalid");
  };
  // 头上的检查：极简档用 main 规则集的名单（按类别收窄），别的档位用类别自己的口径（四项，免 guard 的去掉 guard）。
  let ruleNames;
  const names = () => {
    if (ruleNames === undefined) {
      try {
        ruleNames = requiredChecksFromRules("main", io.api("rules/branches/main", true).flat());
      } catch {
        ruleNames = null;
      }
    }
    return ruleNames;
  };
  // 按类别选检查与发布链、生产迁移是同一个 checksForClass：d1-intake 只要 guard、main-maintenance 只要 verify，这两类不读规则集（读不出也照常判）；别的类别才用规则集的名单。
  const RULES_UNAVAILABLE = Symbol("rules-unavailable");
  const requireRuleNames = () => {
    const listed = names();
    if (listed === null) throw RULES_UNAVAILABLE;
    return listed;
  };
  const evidenceStep = (evidenceCls, { only } = {}) => {
    let opts = {};
    if (minimal) {
      try {
        opts = { requiredChecks: checksForClass(classId, requireRuleNames) };
      } catch (error) {
        if (error !== RULES_UNAVAILABLE) throw error;
        return done("deny", "required-checks-unavailable", { checks: { requiredChecks: "fail" } });
      }
    } else if (only) opts = { requiredChecks: only };
    const result = inspectEvidence(evidenceCls, H, io, opts);
    if (result.ok) {
      out.checks[minimal ? "requiredChecks" : "evidence"] = "pass";
      return null;
    }
    if (minimal) out.checks.requiredChecks = result.pending ? "pending" : "fail";
    return result.pending ? done("wait", "evidence-pending") : done("deny", "evidence-missing");
  };
  const migrationStep = () => {
    if (classId === "d1-intake") return null;
    const bad = migrationProblem({ changes, existing: timestampsAt(T, io), tree, bootstrap: false, io }) ??
      (cls.ok ? changes.find(({ path }) => path.startsWith(MIGRATIONS_DIR) && (cls.owner === null || migrationName.exec(path.slice(MIGRATIONS_DIR.length))?.[2] !== cls.owner))?.path ?? null : null);
    return bad === null ? null : done("deny", "bad-migration", { checks: { migration: "fail" } });
  };
  const allowWith = (mergeMethod, patch = {}) => done("allow", "ok", { mergeMethod, ...patch });
  const methodOf = (row) => (tier === "minimal" && base === "main" ? "squash" : row.merge);

  // ───── 初次地基（stage-0 → main）：三个档位都经本入口放行（手册 E2 动作 9，授权清单 A10） ─────
  // 核对：地基迁移的形状、头上 verify、guard、e2e、Vercel 四项全绿（各档位一样，不读 main 规则集的名单）、头上的独立审查通过；用 merge commit 合。
  // 合并的是维护者的登录（替维护者走流程的 AI 在维护者电脑的主副本里运行 merge-pr.sh），高保障档的机器账号不在 main-lock 的越过名单里，
  // GitHub 不让它合；万一别的档位由机器账号合了，发布链认同样四项加同一份审查（trusted-release.mjs 的 BOOTSTRAP_CHECKS）。
  // E2 动作 8 那几项锁定前核对要在本机检出 PR 头才能跑，不在这里重跑：跑完、都过了，才调用本入口。
  if (classId === "bootstrap") {
    // 发布链要地基恰好一份能执行的 <时间戳>_foundation_schema.sql（collectBatches 第 0 批）：合进去之后撤不回来，所以合之前在这里先核对。
    if (migrationProblem({ changes, existing: timestampsAt(T, io), tree, bootstrap: true, io }) !== null) return done("deny", "bad-migration", { checks: { migration: "fail" } });
    out.checks.migration = "pass";
    const result = inspectEvidence({ evidence: "head-checks", guardExempt: false }, H, io, { requiredChecks: BOOTSTRAP_CHECKS });
    if (!result.ok) return result.pending ? done("wait", "evidence-pending", { checks: { evidence: "pending" } }) : done("deny", "evidence-missing", { checks: { evidence: "fail" } });
    out.checks.evidence = "pass";
    return reviewStep({ required: true, strict: false }) ?? allowWith("merge");
  }

  // ───── 批准记录 PR（approval-record） → main ─────
  if (classId === "approval-record") return approvalRecordGate({ out, done, handoff, io, collected, minimal, high: column === "high", methodOf, deliveryBranch });

  // ───── 普通板块、报告 → main（极简档一层） ─────
  if (["module", "report"].includes(classId)) {
    const need = classId === "module" ? reviewRequirement("module", changes, ctx) : { required: false, strict: false };
    // 板块与报告：先看名单里的检查，再看严格路径要不要审查（计划：全绿之后"还要"审查）。
    const stopped = migrationStep() ?? evidenceStep(cls) ?? reviewStep(need);
    return stopped ?? allowWith("squash");
  }

  // ───── D1 清单 PR（M3-B 的 d1-intake 行）：只要头上可信的 guard；标准档另要审查（普通清单） ─────
  if (classId === "d1-intake") {
    const stopped = (minimal ? null : reviewStep(reviewRequirement(classId, changes, ctx))) ?? evidenceStep(cls, { only: ["guard"] });
    return stopped ?? allowWith(methodOf(cls));
  }

  // ───── main 维护（含只改 docs/waivers.md）：strict 审查，头上 verify 绿 ─────
  if (classId === "main-maintenance") {
    const stopped = reviewStep(reviewRequirement(classId, changes, ctx)) ?? evidenceStep(cls, { only: ["verify"] });
    return stopped ?? allowWith(methodOf(cls));
  }

  // ───── 守卫为红的维护者类别 → 交付分支 ─────
  const need = reviewRequirement(classId, changes, ctx);
  if (classId === "foundation-repair") {
    // 批准记录：有与当前目标 T、候选树都相符的记录就按记录；没有时，标准档先审查再请 M6 签发，极简档按审查回执绑定头，合并后再追加记录。
    if (approvalCode) {
      const stopped = migrationStep() ?? reviewStep(need);
      if (stopped) return stopped;
      if (!minimal) return done("deny", approvalCode === "approval-record-conflict" ? "approval-record-conflict" : "approval-record-missing", { checks: { approval: approvalCode === "approval-record-conflict" ? "conflict" : "missing" } });
      cls = classify({ ...collected.facts, phase: "pr", reviewBound: true }, { table: io.classTable });
      if (!cls.ok || cls.classId !== "foundation-repair") return done("deny", "unclassified", { checks: { code: cls.details?.[0]?.code ?? "no-candidate" } });
      out.checks.approval = "post-merge";
      const refused = evidenceStep(cls);
      if (refused) return refused;
      return allowWith("squash", { followUp: "approval-record" });
    }
    out.checks.approval = "record";
  }
  const stopped = migrationStep() ?? reviewStep(need) ?? evidenceStep(cls);
  return stopped ?? allowWith(methodOf(cls));
}

// 批准记录 PR：差异是只追加一条记录；记录与被审的 PR 一致；被审 PR 头上的审查通过且为 strict，产物里的头与运行号等于记录的 review。
// 追加之前先在原 PR 上重算一遍：原 PR 来自本仓库、目标是这一档的交付分支、头分支是地基修订，并按签发时同一套算法（checkRecordBinding，即 printApproval：迁移预检、
// 重算记录、带这条记录跑 classify）重算出记录，与待追加的记录逐字段相同（审查回指另由下面的 verifyReview 与 recordReviewBackRef 核对）。
function approvalRecordGate({ out, done, handoff, io, collected, minimal, high, methodOf, deliveryBranch }) {
  const added = JSON.parse(collected.facts.approvalFiles.after).approvals.at(-1);
  const reviewed = io.api("pulls/" + added.pr);
  let window = null;
  if (!reviewed.merged_at && minimal) {
    // 极简档先合修订、后追加记录：被审的 PR 还没合并就来了记录，说明顺序错了。
  } else if (reviewed.merged_at) {
    // 已合并（极简档）：合并提交的第一父就是记录的目标，树就是记录的树。
    const merge = reviewed.merge_commit_sha;
    const parents = SHA40.test(merge ?? "") ? io.git("rev-list", "--parents", "-n", "1", merge).split(" ").slice(1) : [];
    const tree = parents.length === 1 ? io.git("rev-parse", merge + "^{tree}") : null;
    if (parents.length === 1 && parents[0] === added.targetSha && tree === added.mergedTree && reviewed.head.sha === added.headSha) {
      window = { targetSha: parents[0], tree, changes: changesBetween(parents[0], merge, io) };
    }
  } else {
    // 未合并（标准档）：目标就是当前 integration 头，树就是把被审头合进去的候选树。
    const integration = fetchTip("integration", io);
    const merged = SHA40.test(added.headSha) ? candidateTree(integration, added.headSha, io) : { conflict: true };
    if (added.targetSha === integration && !merged.conflict && merged.tree === added.mergedTree && reviewed.head.sha === added.headSha) {
      window = { targetSha: integration, tree: merged.tree, changes: changesBetween(integration, merged.tree, io) };
    }
  }
  const binding = window ? checkRecordBinding({ added, reviewed, ...window, deliveryBranch, repository: io.repository() }, io) : { ok: false };
  // 高保障档：只有替还地基欠账的修订签发的记录不交维护者，别的照旧交维护者。记录过期（批次在跑，integration 在签发之后前进了）时按被审头与当前
  // integration 头重算一次来认：认出的是欠账修订就报 approval-record-conflict（合并脚本关旧记录、重新签发），不误报"要你合并"。
  const debtWindow = () => {
    if (window) return window;
    const integration = fetchTip("integration", io);
    const merged = SHA40.test(added.headSha) ? candidateTree(integration, added.headSha, io) : { conflict: true };
    return merged.conflict ? null : { targetSha: integration, tree: merged.tree, changes: changesBetween(integration, merged.tree, io) };
  };
  const isDebtRepair = () => {
    if (reviewed.base?.ref !== "integration") return false;
    const w = debtWindow();
    return w !== null && repaysFoundationDebt({ changes: w.changes, before: readBlobAt(w.targetSha, FOUNDATION_DECISIONS, io), after: readBlobAt(w.tree, FOUNDATION_DECISIONS, io) }, io);
  };
  const debtRepair = high && isDebtRepair();
  if (high && !debtRepair) return handoff("maintainer-required", { classId: "approval-record" });
  if (!binding.ok) return done("deny", "approval-record-conflict", { classId: "approval-record", checks: { approval: "conflict" } });
  if (high) out.checks.debtRepair = "pass";
  const verified = verifyReview(added.pr, added.headSha, { strict: true }, io);
  if (verified.url) out.links.review = verified.url;
  if (!verified.ok && verified.reason === "review-pending") return done("wait", "review-pending", { classId: "approval-record" });
  if (!verified.ok || !recordReviewBackRef(added, io)) return done("deny", "review-invalid", { classId: "approval-record" });
  out.checks.review = "pass";
  return done("allow", "ok", { classId: "approval-record", mergeMethod: methodOf({ merge: "merge" }), checks: { ...out.checks, approval: "record" } });
}

// 发布 integration → main（标准档，高保障档的 --as maintainer 按标准档评估）：三道关。
//   ① 发布头 H 的审查（verifyReview）；② 上线门禁的机械检查：发布 PR 的 .github 判定（checkReleasePr）与 guard 状态绑的目标、integration-schema 可信、
//   同一提交的 e2e 与 Vercel 可信且有 playwright-<H> 产物、审查遗留（债务门，可信副本里的 debt.mjs）、新增迁移都过 safeMigration；
//   ③ 生产迁移预授权：合并前的目标 T 到候选树 C 之间新增的迁移数不超过 prodMigrationMaxFiles（--as maintainer 不比对）。
function releaseGate({ out, done, handoff, io, number, T, H, tree, changes, column, asMaintainer, ctx }) {
  out.classId = "release";
  if (column === "minimal") return done("deny", "unclassified", { checks: { code: "release-not-applicable" } });
  if (column === "high") return handoff("maintainer-required");
  const need = reviewRequirement("release", changes, { ...ctx, headBranch: "integration" });
  const verified = verifyReview(number, H, { strict: need.strict }, io);
  if (verified.url) out.links.review = verified.url;
  if (!verified.ok) return verified.reason === "review-pending" ? done("wait", "review-pending") : done("deny", "review-invalid");
  out.checks.review = "pass";

  const checked = checkReleasePr({ baseSha: T, headSha: H, io });
  if (!checked.ok) return done("deny", "release-check", { checks: { release: "fail" } });
  // guard 状态的描述绑着它算候选合并时的 main 头；与现在的 T 对不上，这盏灯是对旧的 main 算的，要让 guard 重跑（关闭再重开 PR 或重新推送）。
  // 来源（可信的运行、产物）与目标（描述里的 release target=）取自同一条状态、同一次读取：不分两次读，guard 在两次读取之间重跑也不会让"新目标配旧来源"过关。
  const statuses = io.api("commits/" + H + "/statuses?per_page=100", true).flat();
  const guard = inspectGuardStatus(statuses, H, io, { release: { pr: number, target: T } });
  if (guard.verdict === "pending") return done("wait", "evidence-pending", { checks: { guardTarget: "pending" } });
  if (guard.status.state !== "success" || releaseGuardTarget(guard.status.description) !== T) return done("deny", "release-check", { checks: { guardTarget: "stale" } });
  if (guard.verdict !== "ok") return done("deny", "evidence-missing", { checks: { guardTarget: "untrusted" } });
  out.checks.release = "pass";
  // integration-schema：没有或还在跑就等，不可信就拒绝（同一份状态快照）。
  const schema = statuses.find((status) => status.context === "integration-schema");
  if (!schema || schema.state === "pending") return done("wait", "evidence-pending", { checks: { schema: "pending" } });
  if (!hasTrustedSchemaStatus(H, io)) return done("deny", "evidence-missing", { checks: { schema: "fail" } });
  // 全量 e2e 与 Vercel（与普通合并的名单无关，永远单独核验），再要 playwright-<H> 产物。
  const e2e = inspectEvidence({ evidence: "head-checks", guardExempt: true }, H, io, { requiredChecks: ["e2e", "Vercel"] });
  if (!e2e.ok) return done(e2e.pending ? "wait" : "deny", e2e.pending ? "evidence-pending" : "evidence-missing", { checks: { e2e: e2e.pending ? "pending" : "fail" } });
  if (!hasPlaywrightArtifact(H, io)) return done("deny", "evidence-missing", { checks: { e2e: "no-playwright" } });
  out.checks.evidence = "pass";
  // 审查遗留（债务门）：只用可信副本里的 debt.mjs；缺文件、出错、超时、台账指纹对不上一律不放行。
  // 带 --full：台账由总报告 PR（只能改 docs/run-report.md）带进来，报告自己的行和指纹是可以被一起改的，所以这里从合并历史与审查回执重算、逐行比较，台账与来源不符退出 4（拒绝）。
  const debt = io.runDebt(["check", "--gate", "G2", "--ref", H, "--full"]);
  const debtReasons = { 1: "debt-blocking", 2: "debt-ledger-missing", 3: "debt-ledger-stale" };
  if (debt !== 0) return done("deny", debtReasons[debt] ?? "debt-gate-unavailable");
  out.checks.debtG2 = "pass";
  // 迁移：新增的每一份都要过 safeMigration；数量不超过预授权。
  const bad = migrationProblem({ changes, existing: timestampsAt(T, io), tree, bootstrap: false, io });
  if (bad !== null) return done("deny", "bad-migration", { checks: { migration: "fail" } });
  const count = countNewMigrations(T, tree, io);
  if (asMaintainer) return done("allow", "ok", { mergeMethod: "merge", checks: { migrationCap: "maintainer" } });
  if (count > readProdMigrationCap(T, io)) return handoff("migration-cap", { checks: { migrationCap: "fail" } });
  return done("allow", "ok", { mergeMethod: "merge", checks: { migrationCap: "pass" } });
}

// 合并之后核对：合并提交的第一父必须等于判定时的目标。
export function evaluatePostMerge({ pr: number, expectTarget }, io) {
  const prData = io.api("pulls/" + number);
  const out = { ok: false, reason: "not-merged", mergeCommit: prData.merge_commit_sha ?? null, firstParent: null, expectedTarget: expectTarget };
  if (!prData.merged_at || !SHA40.test(out.mergeCommit ?? "")) return out;
  try {
    io.git("cat-file", "-e", out.mergeCommit + "^{commit}");
  } catch {
    io.git("fetch", "--no-tags", "origin", "refs/heads/" + prData.base.ref);
  }
  const parents = io.git("rev-list", "--parents", "-n", "1", out.mergeCommit).split(" ").slice(1);
  out.firstParent = parents[0] ?? null;
  out.ok = out.firstParent === expectTarget;
  out.reason = out.ok ? "ok" : "target-moved";
  return out;
}

// 依赖自检：返回缺的文件清单（空表示通过）。静态导入已在启动时全部加载；这里再确认债务门脚本存在且语法可过。
export function selfCheck({ spawn = spawnSync, exists = existsSync } = {}) {
  const missing = [];
  const script = debtScript();
  if (!exists(script)) missing.push(".ai/bin/debt.mjs");
  else {
    const checked = spawn(process.execPath, ["--check", script], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
    if (checked.error || checked.status !== 0) missing.push(".ai/bin/debt.mjs（语法检查没过）");
  }
  return missing;
}

// ───────── 入口 ─────────

const line = (value) => JSON.stringify(value) + "\n";

// 返回 { code, stdout, stderr }；io 给了就用（测试），否则用真实的。
export function run(argv, io, env = process.env) {
  const args = parseArgs(argv);
  if (args.usage) {
    return {
      code: 2, stdout: "",
      stderr: "用法：node .github/scripts/merge-gate.mjs --pr <n> [--as maintainer] [--expect-head <40 位>] [--expect-target <40 位>]\n" +
        "      node .github/scripts/merge-gate.mjs --post-merge --pr <n> --expect-target <40 位>\n      node .github/scripts/merge-gate.mjs --self-check\n",
    };
  }
  if (args.mode === "self-check") {
    const missing = selfCheck();
    return missing.length === 0 ? { code: 0, stdout: "merge-gate self-check ok\n", stderr: "" } : { code: 1, stdout: "", stderr: "merge-gate self-check failed: " + missing.join("、") + "\n" };
  }
  const gateIo = io ?? realIo(env);
  try {
    if (args.mode === "post-merge") {
      const result = evaluatePostMerge(args, gateIo);
      return { code: result.ok ? 0 : 1, stdout: line(result), stderr: "" };
    }
    const result = evaluate(args, gateIo);
    return { code: { allow: 0, deny: 1, wait: 3 }[result.decision], stdout: line(result), stderr: "" };
  } catch (error) {
    // 出了意外：失败即关，不放行。
    const message = String(error?.message ?? error).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 300);
    const result = {
      decision: "deny", reason: "gate-error", classId: null, tier: null, head: null, target: null, mergeMethod: null, handoff: null, followUp: null,
      checks: { error: message }, links: {}, as: args.as ?? "default",
    };
    return { code: 1, stdout: line(result), stderr: message + "\n" };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (!env.GITHUB_REPOSITORY && !process.argv.includes("--self-check")) {
    try {
      env.GITHUB_REPOSITORY = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { encoding: "utf8", timeout: 30000 }).trim();
    } catch {
      // 取不到仓库名时，下面的接口调用会失败，按 gate-error 处理。
    }
  }
  const result = run(process.argv.slice(2), undefined, env);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
