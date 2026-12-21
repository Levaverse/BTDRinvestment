// main 同步与发布 PR 的 .github 判定（2.15）。编号对应计划 2.15 第 5 项的表：
//   S-1 到 S-13：main-sync 类别（挑拣式同步：同步分支从 integration 切出，只带范围内的文件，来源写在提交说明的 Sync-Source 里）。
//     其中 S-2 到 S-9、S-13 的"三方一致"（守卫、预览证据、发布链、预演逐列比对，含发布链的拒绝原因文字）在 helpers/shape-table.mjs 的 main 同步各行，
//     这里不再各造一遍假仓库（每条 git 命令在 Windows 上要约 0.15 秒）；这里补纯函数规则、S-1 的发布链条目与接口读取次数、S-10 来源倒退、S-11 历史重验、
//     S-12 --make-sync 与 main 上另有范围外的差异、增量模式下前缀里的 syncSource，以及 --make-sync 本身。
//   R-1 到 R-4：发布 PR 的 checkReleasePr（合并结果保留 main 现有的 .github）。
//   R-5 到 R-7（修复 1，审查发现 1）：发布 PR 的判定用 main 的当前头而不是事件快照，目标前进、PR 头不变时旧绿灯不再成立；绿灯绑定目标（releaseGuardTarget）。
//   修复 1 的其余各条：发现 2（路径含无效 UTF-8 字节）、5（批准记录不同步）、6（docs/waivers.md 不同步）、7（--make-sync 不覆盖本机未跟踪文件）、3（预演走 phase "pr"）、4（大写 SHA 反例）。
// 夹具都在 local/test-fixtures/ 下（fixtureRoot），假仓库用 fast-import 造提交，不联网。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { verifyModules } from "../../../.ai/bin/batch-state.mjs";
import {
  CLASS_TABLE, MAIN_FIRST_PATHS, branchCandidates, classify, isMainFirstPath, parseSyncSource,
} from "../change-classes.mjs";
import { checkReleasePr, makeSync, previewPr } from "../release-preview.mjs";
import { RELEASE_LIST_POLICY, releasesThrough } from "../trusted-release.mjs";
import { fakeApi, fakeArtifacts } from "./helpers/fake-api.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { modulesJson } from "./helpers/shape-world.mjs";

const REPO = "acme/shop";
const MAINT = "maint-login";
const BOT = "github-actions[bot]";
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/";
const hex = (n) => String(n).padStart(40, "a");
const SHA40 = /^[0-9a-f]{40}$/;
const script = fileURLToPath(new URL("../release-preview.mjs", import.meta.url));
const guardYml = readFileSync(new URL("../../workflows/guard.yml", import.meta.url), "utf8");

// guard.yml 的 decide 里发布 PR 分支真正运行的那一行（node .github/scripts/release-preview.mjs release-check …）去掉前两个词后的参数，
// 把 "$VAR" 换成 variables 里给的值；用了没给的变量就报错。测试靠它运行工作流自己的命令行，而不是测试里另写一份。
function workflowReleaseCheckArgs(variables) {
  const line = guardYml.split("\n").map((text) => text.trim()).find((text) => text.startsWith("node .github/scripts/release-preview.mjs release-check"));
  assert.ok(line, "guard.yml 里没有 release-check 这一行");
  return line.split(/\s+/).slice(2).map((token) => {
    const value = token.replace(/^"(.*)"$/, "$1");
    if (!value.startsWith("$")) return value;
    assert.ok(Object.hasOwn(variables, value.slice(1)), "guard.yml 的 release-check 用了没有提供的变量 " + value);
    return variables[value.slice(1)];
  });
}

const repos = new Set();
after(() => repos.forEach((repo) => repo.dispose()));
let counter = 0;
const track = (repo) => {
  repos.add(repo);
  return repo;
};
const uniq = (name) => name + "-" + process.pid + "-" + (counter += 1);

// ───────── 纯函数：路径范围、来源、规则 ─────────

describe("isMainFirstPath：只能先改 main 的路径（逐行对照 protected-paths.txt）", () => {
  test("在范围内：.github/、.ai/、.claude/、.codex/、.gemini/ 下的任何文件，三个 AI 规则文件，docs/ 下维护者维护的文档", () => {
    for (const path of [
      ".github/workflows/guard.yml", ".github/scripts/trusted-release.mjs", ".github/.hidden", ".github/scripts/.x", ".ai/bin/old.sh", ".claude/settings.json", ".codex/config.toml",
      ".gemini/settings.json", "AGENTS.md", "CLAUDE.md", "GEMINI.md", "docs/modules.json", "docs/plan.md", "docs/field-notes.md", "docs/ops/authorizations.md", "docs/[x].md",
      // 排除项只按整名匹配：名字相近的文件仍在范围内。
      ".github/release-approvals.json.bak", ".github/workflows/release-approvals.json", "docs/waivers.md.bak", "docs/old/waivers.md",
    ]) assert.equal(isMainFirstPath(path), true, path);
  });
  test("不在范围内：板块自己写的 docs/decisions/ 与报告、别的受保护文件、应用代码、迁移、测试", () => {
    for (const path of [
      "docs/decisions/d1.md", "docs/decisions/sub/d2.md", "docs/run-report.md", "docs", "DESIGN.md", "src/app/page.tsx", "src/lib/helper.ts", "package.json",
      "db/migrations/20260101000000_foundation_schema.sql", "e2e/acceptance/home.spec.ts", "e2e/acceptance/delivered/foundation.json", "scripts/gen.mjs",
      ".githubx/a", "github/a", "xdocs/a.md", "AGENTS.md.bak", "docs.md", "a/.github/x", "",
    ]) assert.equal(isMainFirstPath(path), false, JSON.stringify(path));
    assert.equal(isMainFirstPath(undefined), false);
    assert.equal(isMainFirstPath(null), false);
  });
  test("两个受保护文件只留在 main、不经同步：.github/release-approvals.json（批准记录）与 docs/waivers.md（豁免登记，由 main-maintenance 承接）（审查发现 5、6）", () => {
    assert.equal(isMainFirstPath(".github/release-approvals.json"), false);
    assert.equal(isMainFirstPath("docs/waivers.md"), false);
    // 范围的写法没变：它们仍落在 .github/、docs/ 的前缀里，是被显式排除的。
    assert.ok(MAIN_FIRST_PATHS.some((pattern) => pattern.test(".github/release-approvals.json")));
    assert.ok(MAIN_FIRST_PATHS.some((pattern) => pattern.test("docs/waivers.md")));
  });
  test("路径含 U+FFFD（无效 UTF-8 字节被替换后的样子，或本来就是这个字符）一律不在范围内（审查发现 2）", () => {
    for (const path of [".github/workflows/a\uFFFDb.yml", ".ai/bin/\uFFFD.sh", "docs/\uFFFD/x.md", "docs/plan\uFFFD.md", "AGENTS\uFFFD.md"]) {
      assert.equal(isMainFirstPath(path), false, JSON.stringify(path));
    }
  });
  test("MAIN_FIRST_PATHS 是冻结的数组，其中 .github、.ai、.claude、.codex、.gemini、三个规则文件的写法与 protected-paths.txt 的对应行逐字相同", () => {
    assert.ok(Object.isFrozen(MAIN_FIRST_PATHS));
    const protectedLines = readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean);
    for (const pattern of MAIN_FIRST_PATHS.filter((entry) => entry.source !== "^docs\\/")) {
      assert.ok(protectedLines.includes(pattern.source.replace(/\\\//g, "/")), pattern.source);
    }
    assert.ok(protectedLines.includes("^docs/modules\\.json$"));
  });
});

describe("parseSyncSource：提交说明里恰好一行 Sync-Source: <40 位小写十六进制>", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  test("唯一一行（在末行、中间、带 CRLF）", () => {
    assert.equal(parseSyncSource("Sync main\n\nSync-Source: " + sha + "\n"), sha);
    assert.equal(parseSyncSource("Sync-Source: " + sha), sha);
    assert.equal(parseSyncSource("subject\n\nSync-Source: " + sha + "\n\nmore text\n"), sha);
    assert.equal(parseSyncSource("subject\r\n\r\nSync-Source: " + sha + "\r\n"), sha);
  });
  test("缺失、两行（哪怕相同）、格式不对、大写、短、带尾随空格、缩进、不是字符串，都是 null", () => {
    for (const message of [
      "", "no source", "Sync-Source: " + sha + "\nSync-Source: " + sha, "Sync-Source: " + sha + "\nSync-Source: " + "f".repeat(40),
      "Sync-Source: " + sha.slice(0, 39), "Sync-Source: " + sha + "0", "Sync-Source: " + sha.toUpperCase(), "Sync-Source: " + sha + " ", " Sync-Source: " + sha,
      "Sync-Source:" + sha, "sync-source: " + sha, "Sync-Source: HEAD", "Sync-Source: " + sha.replace("0", "g"),
    ]) assert.equal(parseSyncSource(message), null, JSON.stringify(message));
    for (const message of [undefined, null, 5, {}]) assert.equal(parseSyncSource(message), null);
  });
});

describe("main-sync 规则（classify，纯函数）", () => {
  const T = hex(1);
  const SRC = hex(7);
  const ENTRY = "100644 blob " + hex(9);
  const change = (path, status = "M") => ({ path, status, oldMode: status === "A" ? "000000" : "100644", newMode: status === "D" ? "000000" : "100644" });
  const modules = verifyModules([{ id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] }]);
  const entries = (...paths) => paths.map((path) => ({ path, merged: ENTRY, source: ENTRY }));
  // 发布链口径：phase release，没有 sourceIsCurrentMain。
  const chain = (overrides = {}) => ({
    phase: "release", baseBranch: "integration", headBranch: "sync/main-1", sameRepo: true, parents: [T], modules, delivered: true,
    mergedBy: "maintainer", mergedByAuthorized: true, changes: [change(".github/workflows/guard.yml")], sourceSha: SRC, onMainFirstParent: true,
    mainEntries: entries(".github/workflows/guard.yml"), ...overrides,
  });
  const code = (facts) => classify(facts).details?.[0]?.code;

  test("通过：条目带 syncSource，owner 为 null，不是类型同步，证据 none，免 guard，squash", () => {
    const got = classify(chain());
    assert.deepEqual(got, {
      ok: true, classId: "main-sync", label: "main 同步", owner: null, typeSync: false, evidence: "none", guardExempt: true, merge: "squash", syncSource: SRC,
    });
  });
  test("别的类别的结果里没有 syncSource 键", () => {
    const got = classify({ phase: "release", baseBranch: "integration", headBranch: "skin/glow", sameRepo: true, parents: [T], mergedByAuthorized: true, changes: [change("DESIGN.md")] });
    assert.equal(got.ok, true);
    assert.equal(Object.hasOwn(got, "syncSource"), false);
  });
  test("范围：一个路径在范围外（应用代码、迁移、docs/decisions/）即不属此类，原因 sync-paths", () => {
    for (const path of ["src/app/page.tsx", "db/migrations/20260102000000_foundation_x.sql", "docs/decisions/d1.md", "docs/run-report.md", "package.json"]) {
      const facts = chain({ changes: [change(".github/workflows/guard.yml"), change(path, "A")], mainEntries: entries(".github/workflows/guard.yml", path) });
      assert.equal(code(facts), "sync-paths", path);
    }
  });
  test("批准记录、豁免登记、路径含 U+FFFD：即使来源与条目都对得上，也不属此类，原因 sync-paths（审查发现 2、5、6）", () => {
    for (const path of [".github/release-approvals.json", "docs/waivers.md", ".ai/bin/a\uFFFDb.sh", "docs/\uFFFD.md"]) {
      for (const status of ["A", "M"]) {
        const facts = chain({ changes: [change(path, status)], mainEntries: entries(path) });
        assert.equal(code(facts), "sync-paths", status + " " + path);
        assert.equal(classify({ ...facts, phase: "pr", sourceIsCurrentMain: true }).details?.[0]?.code, "sync-paths", "phase pr " + status + " " + path);
      }
    }
    // 同一个路径名重复出现（两个不同的 Git 路径解码成同一个字符串）：其中只要有含 U+FFFD 的就整体拒绝。
    const dup = [change(".ai/bin/a\uFFFDb.sh", "A"), change(".ai/bin/a\uFFFDb.sh", "A")];
    assert.equal(code(chain({ changes: dup, mainEntries: entries(".ai/bin/a\uFFFDb.sh") })), "sync-paths");
  });
  test("来源：缺失 → sync-source-missing；不在 main 第一父链上 → sync-source-untrusted", () => {
    assert.equal(code(chain({ sourceSha: undefined })), "sync-source-missing");
    assert.equal(code(chain({ sourceSha: "abc" })), "sync-source-missing");
    // 大写反例用一个含 a 到 f 的合法 SHA 构造，不依赖 hex() 的填充字符；先断言转换确实改变了输入，再断言被拒（审查发现 4）。
    const lowerSha = "0123456789abcdef0123456789abcdef01234567";
    const upperSha = lowerSha.toUpperCase();
    assert.match(lowerSha, /^[0-9a-f]{40}$/);
    assert.notEqual(upperSha, lowerSha, "大写转换必须改变输入，否则这条断言什么也没验证");
    assert.equal(classify(chain({ sourceSha: lowerSha })).ok, true, "同一个 SHA 小写时合法");
    assert.equal(code(chain({ sourceSha: upperSha })), "sync-source-missing");
    assert.notEqual(SRC.toUpperCase(), SRC, "默认来源转成大写也确实变了");
    assert.equal(code(chain({ sourceSha: SRC.toUpperCase() })), "sync-source-missing");
    assert.equal(code(chain({ onMainFirstParent: false })), "sync-source-untrusted");
    assert.equal(code(chain({ onMainFirstParent: undefined })), "sync-source-untrusted");
  });
  test("逐路径树条目：不同、缺项、两项都空但状态不是删除、删除而合并结果仍有，都是 sync-entries", () => {
    const path = ".github/workflows/guard.yml";
    assert.equal(code(chain({ mainEntries: [{ path, merged: ENTRY, source: "100755 blob " + hex(9) }] })), "sync-entries", "模式不同");
    assert.equal(code(chain({ mainEntries: [{ path, merged: ENTRY, source: "100644 blob " + hex(8) }] })), "sync-entries", "内容不同");
    assert.equal(code(chain({ mainEntries: [] })), "sync-entries", "没有条目");
    assert.equal(code(chain({ mainEntries: undefined })), "sync-entries");
    assert.equal(code(chain({ mainEntries: [{ path: "docs/other.md", merged: ENTRY, source: ENTRY }] })), "sync-entries", "条目不是这个路径的");
    assert.equal(code(chain({ mainEntries: [{ path, merged: "", source: "" }] })), "sync-entries", "状态是修改但合并结果里没有这个文件");
    assert.equal(code(chain({ mainEntries: [{ path, merged: ENTRY, source: undefined }] })), "sync-entries", "条目不全");
    assert.equal(code(chain({ changes: [change(path, "D")], mainEntries: [{ path, merged: ENTRY, source: ENTRY }] })), "sync-entries", "删除但合并结果仍有这个文件");
  });
  test("删除：合并结果与来源提交里都没有这个文件，通过", () => {
    const path = ".ai/bin/old.sh";
    assert.equal(classify(chain({ changes: [change(path, "D")], mainEntries: [{ path, merged: "", source: "" }] })).ok, true);
    assert.equal(code(chain({ changes: [change(path, "D")], mainEntries: [{ path, merged: "", source: ENTRY }] })), "sync-entries", "main 没有删，PR 却删了");
  });
  test("来源不得过期：phase 为 pr 时必须给 sourceIsCurrentMain 且为真", () => {
    const pr = (overrides) => chain({ phase: "pr", ...overrides });
    assert.equal(classify(pr({ sourceIsCurrentMain: true })).ok, true);
    assert.equal(code(pr({ sourceIsCurrentMain: false })), "sync-source-stale");
    assert.equal(code(pr({})), "sync-source-stale", "没给这个事实按过期处理（fail closed）");
  });
  test("release 阶段（发布链、全量重验）不看 sourceIsCurrentMain：用合并当时固定的来源，main 之后再前进也认（审查发现 3）", () => {
    assert.equal(classify(chain()).ok, true, "发布链：main 之后再前进也认");
    assert.equal(classify(chain({ sourceIsCurrentMain: true })).ok, true);
    assert.equal(classify(chain({ sourceIsCurrentMain: false })).ok, true, "给了这个事实也不看：时效只由 phase 为 pr 的预演与守卫要求");
  });
  test("来源不得倒退：链上有上一次同步时，它必须是本次来源的祖先或相同；没有上一次、上一次为 null 时跳过", () => {
    const prev = hex(5);
    assert.equal(classify(chain({ prevSyncSource: prev, prevSyncAncestor: true })).ok, true);
    assert.equal(code(chain({ prevSyncSource: prev, prevSyncAncestor: false })), "sync-source-regressed");
    assert.equal(code(chain({ prevSyncSource: prev })), "sync-source-regressed", "没给祖先事实按倒退处理");
    assert.equal(code(chain({ prevSyncSource: "xyz", prevSyncAncestor: true })), "sync-source-regressed");
    assert.equal(classify(chain({ prevSyncSource: null })).ok, true);
    assert.equal(classify(chain({ prevSyncSource: undefined })).ok, true);
  });
  test("release 阶段：必须同仓库、单父 squash、合并者获授权；同仓库在两个阶段都要求", () => {
    assert.equal(code(chain({ parents: [T, hex(2)] })), "not-squash");
    assert.equal(code(chain({ sameRepo: false })), "not-same-repo");
    assert.equal(code(chain({ mergedByAuthorized: false })), "merger-not-authorized");
    assert.equal(code(chain({ mergedByAuthorized: undefined })), "merger-not-authorized");
    assert.equal(code(chain({ phase: "pr", sameRepo: false, sourceIsCurrentMain: true })), "not-same-repo");
  });
  test("没有改动：sync-empty；目标不是 integration 或头分支不对，类别不成立", () => {
    assert.equal(code(chain({ changes: [], mainEntries: [] })), "sync-empty");
    // 目标是 main 时头分支 sync/main-1 只会落到 main 上的维护类别（阶段 4 起开放），不会是 main-sync。
    assert.notEqual(classify(chain({ baseBranch: "main" })).classId, "main-sync");
    assert.equal(classify(chain({ baseBranch: "main" })).candidates?.includes("main-sync") ?? false, false);
    for (const headBranch of ["sync/main-0", "sync/main-x", "sync/main-1/x", "sync/other-1", "sync/main-01"]) {
      assert.deepEqual(classify(chain({ headBranch })).candidates, [], headBranch);
    }
  });
  test("类别表里这一行已开放，合并方式 squash，目标 integration，只由 sync/main-<n> 命中", () => {
    const row = CLASS_TABLE.find(({ id }) => id === "main-sync");
    assert.equal(row.enabled, true);
    assert.equal(row.disabledAt, null);
    assert.equal(row.base, "integration");
    assert.equal(row.merge, "squash");
    assert.deepEqual(branchCandidates("integration", "sync/main-12"), ["main-sync"]);
    assert.deepEqual(branchCandidates("main", "sync/main-12"), ["maintainer-config", "main-maintenance"], "目标是 main 时只会落到 main 上的维护类别，不是 main-sync");
    assert.deepEqual(branchCandidates("integration", "sync/main-12", "main"), ["main-sync"], "极简档的交付分支是 main，但 main 同步的目标永远是 integration");
  });
});

// ───────── 假集成链：引导合并之后造 main 提交、同步、普通合并 ─────────

const BOOT_HEAD = hex(1);
const BASE_FILES = {
  "docs/modules.json": modulesJson,
  "docs/plan.md": "# plan\n",
  ".github/workflows/guard.yml": "name: guard v1\n",
  ".github/workflows/e2e.yml": "name: e2e v1\n",
  ".ai/bin/old.sh": "#!/bin/sh\n",
  "src/app/page.tsx": "export default function Page() { return null; }\n",
  "src/features/storefront/a.ts": "export const a = 1;\n",
  "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n',
};

const pullsKey = (sha) => "commits/" + sha + "/pulls?per_page=100";
const statusesKey = (sha) => "commits/" + sha + "/statuses?per_page=100";
const prOf = ({ sha, number, base = "integration", head, headSha, mergedBy = MAINT, headRepo = REPO }) => ({
  number, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: sha, base: { ref: base },
  head: { ref: head, sha: headSha, repo: { full_name: headRepo } }, ...(mergedBy ? { merged_by: { login: mergedBy } } : {}),
});

// 基础历史只造一次，每个测试复制一份（假仓库里每条 git 命令在 Windows 上要约 0.1 秒）：
// init（无 PR）→ 引导合并 stage-0（也是 main 的头）。main 与 integration 都从这里分叉。
// origin 就是仓库自己（预演每次重新取目标分支）；去掉默认的取回规则，免得 git fetch origin refs/heads/x 顺手改写 refs/remotes/origin/*（发布链读的是它们）。
// 工作区在 main 上，身份与换行设置写进仓库配置（--make-sync 的脚本里 git 不带 -c）。
let seedChain;
function seed() {
  if (seedChain) return seedChain;
  const repo = track(createRepo("ms-seed-" + process.pid));
  const routes = {};
  const pulls = (sha, prs) => {
    routes[pullsKey(sha)] = [prs];
    routes[statusesKey(sha)] ??= [[]];
  };
  const init = repo.commit({ "README.md": "init\n" }, "init", "integration");
  pulls(init, []);
  const boot = repo.squashOnto("integration", BASE_FILES, "stage-0");
  pulls(boot, [prOf({ sha: boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
  repo.branch("main", boot);
  repo.setRemote("main", boot);
  repo.git("remote", "add", "origin", repo.dir);
  repo.git("config", "--unset-all", "remote.origin.fetch");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) repo.git("config", key, value);
  repo.git("reset", "--hard");
  seedChain = { repo, routes, init, boot };
  return seedChain;
}

// 一条"集成链"的副本：造 main 提交、同步合并，再用发布链核验。
function newChain(name) {
  const base = seed();
  const repo = track(base.repo.clone(uniq(name)));
  repo.git("remote", "set-url", "origin", repo.dir);
  const routes = structuredClone(base.routes);
  const artifacts = {};
  const world = {
    repo, routes, artifacts, counter: 1, init: base.init, boot: base.boot,
    pulls(sha, prs) {
      routes[pullsKey(sha)] = [prs];
      routes[statusesKey(sha)] ??= [[]];
    },
    pr: prOf,
    // main 上的一次提交（第一父链）。同时让 refs/remotes/origin/main 跟上。返回提交号。
    mainCommit(files, message = "main change") {
      const sha = repo.squashOnto("main", files, message);
      repo.setRemote("main", sha);
      return sha;
    },
    // integration 上的一次 squash 同步合并：PR 头（游离提交，说明里写 Sync-Source）与合并提交。source 是提交号或 null（不写）。
    sync({ files, source, message, mergedBy = MAINT, headRepo = REPO, branch }) {
      world.counter += 1;
      const number = 10 + world.counter;
      const text = message ?? (source ? "Sync main\n\nSync-Source: " + source + "\n" : "Sync main\n");
      const tip = repo.rev("integration");
      const head = repo.squashOnto(tip, files, text);
      const sha = repo.squashOnto("integration", files, "squash sync " + number);
      world.pulls(sha, [prOf({ sha, number, head: branch ?? "sync/main-" + number, headSha: head, mergedBy, headRepo })]);
      routes["commits/" + head] = { sha: head, commit: { message: text } };
      return { sha, head, number };
    },
    // 登记合并提交上的 integration-schema 状态与它指向的运行（2.13 的可信基点）。
    trust(sha, runId, releases) {
      routes[statusesKey(sha)] = [[{ context: "integration-schema", state: "success", creator: { login: BOT }, target_url: RUN_URL + runId }]];
      routes["actions/runs/" + runId] = { id: runId, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
      artifacts[runId + "/verified-integration-input"] = releases;
    },
    // 目标 sha（默认 integration 头）的发布链结果：{ ok, releases } 或 { ok: false, message }。
    run(target = repo.rev("integration"), mode = "full") {
      process.env.GITHUB_REPOSITORY = REPO;
      process.env.MAINTAINER_GITHUB_LOGIN = MAINT;
      delete process.env.MACHINE_GITHUB_LOGIN;
      repo.setRemote("integration", target);
      const gitCalls = [];
      const io = { git: (...args) => (gitCalls.push(args), repo.git(...args).trim()), api: fakeApi(routes), downloadArtifact: fakeArtifacts(artifacts) };
      try {
        return { ok: true, releases: releasesThrough(target, true, io, { mode }), io, gitCalls };
      } catch (error) {
        return { ok: false, message: error.message, io, gitCalls };
      }
    },
  };
  return world;
}

const bootEntry = (w) => ({ sha: w.boot, owner: "foundation", reviewedSha: BOOT_HEAD });
const GUARD = ".github/workflows/guard.yml";

describe("发布链：main 同步条目带 syncSource（S-1）", () => {
  test("S-1：main 改 guard.yml 得 Mg，同步（说明写 Sync-Source: Mg）squash 进 integration 得 S：认作 main 同步，条目带 syncSource", () => {
    const w = newChain("ms-s1");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const s = w.sync({ files: { [GUARD]: "name: guard v2\n" }, source: mg });
    const got = w.run();
    assert.equal(got.ok, true, got.message);
    // 每一项带核验策略标记（RELEASE_LIST_POLICY，见 trusted-release.mjs）。
    assert.deepEqual(got.releases, [bootEntry(w), { sha: s.sha, owner: null, typeSync: false, syncSource: mg }].map((entry) => ({ ...entry, policy: RELEASE_LIST_POLICY })));
  });
  test("两次同步来自同一个 main 提交：每个 PR 头提交只读一次（commits/<头>），main 的第一父链只读一次", () => {
    const w = newChain("ms-s1-calls");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n", "docs/plan.md": "# plan 2\n" });
    const a = w.sync({ files: { [GUARD]: "name: guard v2\n" }, source: mg });
    const b = w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg });
    const got = w.run();
    assert.equal(got.ok, true, got.message);
    const calls = got.io.api.calls.map(({ endpoint }) => endpoint);
    assert.equal(calls.filter((endpoint) => endpoint === "commits/" + a.head).length, 1);
    assert.equal(calls.filter((endpoint) => endpoint === "commits/" + b.head).length, 1);
    assert.equal(got.gitCalls.filter((args) => args[0] === "rev-list" && args.includes("origin/main")).length, 1);
    assert.deepEqual(got.releases.filter(({ syncSource }) => syncSource).map(({ syncSource }) => syncSource), [mg, mg]);
  });
  test("接口读不到 PR 头提交时，发布链报接口的错（不当成缺来源）", () => {
    const w = newChain("ms-api-error");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const s = w.sync({ files: { [GUARD]: "name: guard v2\n" }, source: mg });
    delete w.routes["commits/" + s.head];
    const got = w.run();
    assert.equal(got.ok, false);
    assert.match(got.message, /fake api: no route for commits\//);
  });
  test("路径里有通配字符也按字面比较：docs/[x].md 与 docs/x.md 是两个文件", () => {
    const w = newChain("ms-literal");
    const mg = w.mainCommit({ "docs/[x].md": "# bracket\n", "docs/x.md": "# plain\n" });
    w.sync({ files: { "docs/[x].md": "# bracket\n" }, source: mg });
    assert.equal(w.run().ok, true);
    const v = newChain("ms-literal-bad");
    const mgv = v.mainCommit({ "docs/[x].md": "# bracket\n", "docs/x.md": "# plain\n" });
    v.sync({ files: { "docs/[x].md": "# plain\n" }, source: mgv });
    assert.match(v.run().message, /main-sync：文件内容或模式与 main/);
  });
});

describe("S-10 来源倒退、S-11 历史重验、增量模式的前缀", () => {
  // main 上依次两次提交：Mg（改 guard.yml，加 docs/plan.md、docs/notes.md），Mg2（再改 guard.yml）。docs 下两个文件在 Mg 与 Mg2 里相同，所以 Mg2 作来源也能同步它们。
  function twoMainCommits(name) {
    const w = newChain(name);
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n", "docs/plan.md": "# plan 2\n", "docs/notes.md": "# notes\n" }, "Mg");
    const mg2 = w.mainCommit({ [GUARD]: "name: guard v3\n" }, "Mg2");
    return { w, mg, mg2 };
  }
  test("S-10：链上先有源为 Mg2 的同步 S2，再有源为 Mg（更早的 main 提交）的同步 S3：拒 S3", () => {
    const { w, mg, mg2 } = twoMainCommits("ms-s10");
    const s2 = w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    const s3 = w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg });
    const got = w.run();
    assert.equal(got.ok, false);
    assert.ok(got.message.startsWith("Unrecognised integration merge " + s3.sha), got.message);
    assert.match(got.message, new RegExp("main-sync：同步来源倒退：早于链上上一次同步的来源 " + mg2.slice(0, 7)));
    // 只到 S2 的链没有问题。
    assert.equal(w.run(s2.sha).ok, true);
  });
  test("S-10 的正例：先 Mg 后 Mg2（来源前进）通过，条目依次带两个来源", () => {
    const { w, mg, mg2 } = twoMainCommits("ms-s10-ok");
    w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg });
    const s3 = w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    const got = w.run();
    assert.equal(got.ok, true, got.message);
    assert.deepEqual(got.releases.filter(({ syncSource }) => syncSource).map(({ syncSource }) => syncSource), [mg, mg2]);
    assert.equal(got.releases.at(-1).sha, s3.sha);
  });
  test("S-10 的正例：两次同步用同一个 main 提交（来源相同）也通过", () => {
    const { w, mg2 } = twoMainCommits("ms-s10-same");
    w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg2 });
    const got = w.run();
    assert.equal(got.ok, true, got.message);
  });
  test("S-10：上一次同步取链上最近一条带 syncSource 的，不是第一条：S1 源 Mg、S2 源 Mg2、S3 源 Mg，S3 被拒", () => {
    const { w, mg, mg2 } = twoMainCommits("ms-s10-last");
    w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg });
    w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    const back = w.sync({ files: { "docs/notes.md": "# notes\n" }, source: mg });
    const got = w.run();
    assert.equal(got.ok, false);
    assert.ok(got.message.startsWith("Unrecognised integration merge " + back.sha), got.message);
    assert.match(got.message, new RegExp("同步来源倒退：早于链上上一次同步的来源 " + mg2.slice(0, 7)));
  });
  test("S-11：S-1 的链在 main 之后又前进（Mg2 改了同一文件）：全量重验时 S 仍认（用合并当时固定的来源）", () => {
    const w = newChain("ms-s11");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const s = w.sync({ files: { [GUARD]: "name: guard v2\n" }, source: mg });
    assert.equal(w.run().ok, true);
    w.mainCommit({ [GUARD]: "name: guard v3\n" }, "Mg2");
    w.mainCommit({ [GUARD]: "name: guard v4\n" }, "Mg3");
    const got = w.run(w.repo.rev("integration"), "full");
    assert.equal(got.ok, true, got.message);
    assert.equal(got.releases.at(-1).sha, s.sha);
    assert.equal(got.releases.at(-1).syncSource, mg);
  });
  test("增量模式：基点之前的同步条目（取自可信运行的产物）带 syncSource，参与来源倒退的判断", () => {
    const { w, mg, mg2 } = twoMainCommits("ms-inc");
    const s2 = w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    const full = w.run(s2.sha, "full");
    assert.equal(full.ok, true, full.message);
    assert.equal(full.releases.at(-1).syncSource, mg2);
    w.trust(s2.sha, 900, full.releases);
    // 目标是 S3（源为更早的 Mg）：基点是 S2，S2 不会再被验证，它的 syncSource 来自前缀。
    const s3 = w.sync({ files: { "docs/plan.md": "# plan 2\n" }, source: mg });
    const got = w.run(s3.sha, "incremental");
    assert.equal(got.ok, false);
    assert.ok(got.message.startsWith("Unrecognised integration merge " + s3.sha), got.message);
    assert.match(got.message, /main-sync：同步来源倒退/);
    assert.equal(got.io.downloadArtifact.calls.length, 1, "用了基点运行的产物");
  });
  test("增量模式：来源前进时通过，输出里前缀条目带 trusted: true 并原样保留 syncSource", () => {
    const { w, mg2 } = twoMainCommits("ms-inc-ok");
    const s2 = w.sync({ files: { [GUARD]: "name: guard v3\n" }, source: mg2 });
    const full = w.run(s2.sha, "full");
    w.trust(s2.sha, 900, full.releases);
    const mg3 = w.mainCommit({ [GUARD]: "name: guard v4\n", "docs/field-notes.md": "# n\n" }, "Mg3");
    const s3 = w.sync({ files: { [GUARD]: "name: guard v4\n", "docs/field-notes.md": "# n\n" }, source: mg3 });
    const got = w.run(s3.sha, "incremental");
    assert.equal(got.ok, true, got.message);
    assert.deepEqual(got.releases.map(({ trusted }) => trusted === true), [true, true, false]);
    assert.deepEqual(got.releases.map(({ syncSource }) => syncSource), [undefined, mg2, mg3]);
    const fullAgain = w.run(s3.sha, "full");
    assert.deepEqual(got.releases.map(({ sha, owner, syncSource }) => [sha, owner, syncSource]), fullAgain.releases.map(({ sha, owner, syncSource }) => [sha, owner, syncSource]), "增量与全量按 sha、owner、syncSource 逐项相同");
  });
});

// ───────── 合并前预演（previewPr）与 --make-sync ─────────

describe("--make-sync 与预演（S-1 的预演一半、S-9、S-12）", () => {
  const ioOf = (repo) => ({ git: (...args) => repo.git(...args) });
  // 把 head 以 squash 的方式合进 target 分支（树与 merge-tree 的候选树相同）。
  function squashMerge(repo, target, head) {
    const tree = repo.git("merge-tree", "--write-tree", target, head).split("\n")[0].trim();
    const sha = repo.git("commit-tree", tree, "-p", target, "-m", "squash " + head.slice(0, 7)).trim();
    repo.branch(target, sha);
    return sha;
  }
  const preview = (w, head, number = 1) => previewPr({ headSha: head, baseBranch: "integration", headBranch: "sync/main-" + number, prNumber: number }, ioOf(w.repo));

  test("S-1：--make-sync 从 integration 切出 sync/main-1，只带范围内且与 integration 不同的文件，说明最后一行是 Sync-Source；预演认作 main 同步", () => {
    const w = newChain("ms-make");
    w.repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    w.repo.git("reset", "--hard");
    const made = makeSync({ number: 1, io: ioOf(w.repo) });
    assert.equal(made.branch, "sync/main-1");
    assert.equal(made.source, mg);
    assert.deepEqual(made.files, [{ path: GUARD, status: "M" }]);
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "sync/main-1");
    const head = w.repo.rev("sync/main-1");
    const message = w.repo.git("log", "-1", "--format=%B", head).replace(/\n+$/, "");
    assert.equal(message.split("\n").at(-1), "Sync-Source: " + mg);
    assert.equal(parseSyncSource(message), mg);
    assert.equal(w.repo.git("rev-list", "--parents", "-n", "1", head).trim(), head + " " + w.repo.rev("integration"), "单提交、父是 integration 头");
    assert.deepEqual(w.repo.git("diff-tree", "-r", "--no-renames", "--name-only", w.repo.rev("integration"), head).trim().split("\n"), [GUARD]);
    assert.throws(() => w.repo.git("config", "--get", "branch.sync/main-1.remote"), "不设上游，免得 git push 误推到 integration");
    const got = preview(w, head);
    assert.equal(got.state, "success", got.summary + got.lines.join("\n"));
    assert.match(got.summary, /^main-sync target=[0-9a-f]{7} head=[0-9a-f]{7}$/);
    assert.equal(got.cls.syncSource, mg);
    assert.match(got.lines.join("\n"), /同步来源：main 提交 [0-9a-f]{7}/);
    assert.equal(got.phase, "pr", "main 同步的预演按计划走 phase pr（来源不得过期，缺这个事实即失败；审查发现 3）");
  });
  test("S-1：合并（squash）之后发布链认出，条目的 syncSource 等于说明里的来源", () => {
    const w = newChain("ms-make-release");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    w.repo.git("reset", "--hard");
    makeSync({ number: 1, io: ioOf(w.repo) });
    const head = w.repo.rev("sync/main-1");
    const s = squashMerge(w.repo, "integration", head);
    w.pulls(s, [w.pr({ sha: s, number: 1, head: "sync/main-1", headSha: head })]);
    w.routes["commits/" + head] = { sha: head, commit: { message: w.repo.git("log", "-1", "--format=%B", head) } };
    const got = w.run();
    assert.equal(got.ok, true, got.message);
    assert.equal(got.releases.at(-1).syncSource, mg);
  });
  test("S-12：main 上同时改了 docs/plan.md（范围内）与 src/app/page.tsx（范围外）：同步只含 docs/plan.md，认作 main 同步；page.tsx 不在同步里，也不使同步被拒", () => {
    const w = newChain("ms-s12");
    const mg = w.mainCommit({ "docs/plan.md": "# plan 2\n", "src/app/page.tsx": "export default function Page() { return 2; }\n" });
    w.repo.git("reset", "--hard");
    const made = makeSync({ number: 2, io: ioOf(w.repo) });
    assert.deepEqual(made.files, [{ path: "docs/plan.md", status: "M" }]);
    const head = w.repo.rev("sync/main-2");
    assert.deepEqual(w.repo.git("diff-tree", "-r", "--no-renames", "--name-only", w.repo.rev("integration"), head).trim().split("\n"), ["docs/plan.md"]);
    assert.equal(w.repo.git("show", head + ":src/app/page.tsx"), BASE_FILES["src/app/page.tsx"], "范围外的文件保持 integration 上的样子");
    const got = preview(w, head, 2);
    assert.equal(got.state, "success", got.summary + got.lines.join("\n"));
    assert.match(got.summary, /^main-sync /);
    const s = squashMerge(w.repo, "integration", head);
    w.pulls(s, [w.pr({ sha: s, number: 2, head: "sync/main-2", headSha: head })]);
    w.routes["commits/" + head] = { sha: head, commit: { message: w.repo.git("log", "-1", "--format=%B", head) } };
    const released = w.run();
    assert.equal(released.ok, true, released.message);
    assert.equal(released.releases.at(-1).syncSource, mg);
  });
  test("--make-sync：main 上删除的范围内文件用 git rm；多个文件、通配字符路径按字面处理；deleted 文件在提交里确实没有了", () => {
    const w = newChain("ms-make-rm");
    w.mainCommit({ ".ai/bin/old.sh": null, "docs/[x].md": "# bracket\n", "AGENTS.md": "# agents\n" });
    w.repo.git("reset", "--hard");
    const made = makeSync({ number: 3, io: ioOf(w.repo) });
    assert.deepEqual(made.files.map(({ path, status }) => status + " " + path).sort(), ["A AGENTS.md", "A docs/[x].md", "D .ai/bin/old.sh"]);
    const head = w.repo.rev("sync/main-3");
    assert.throws(() => w.repo.git("cat-file", "-e", head + ":.ai/bin/old.sh"));
    assert.equal(w.repo.git("show", head + ":docs/[x].md"), "# bracket\n");
    assert.equal(preview(w, head, 3).state, "success");
  });
  test("--make-sync：模式也一并带上（main 上是 100755 的脚本，同步后仍是 100755）", () => {
    const w = newChain("ms-make-mode");
    w.repo.setExecutable(".ai/bin/run.sh");
    w.mainCommit({ ".ai/bin/run.sh": "#!/bin/sh\n" });
    w.repo.git("reset", "--hard");
    makeSync({ number: 4, io: ioOf(w.repo) });
    const head = w.repo.rev("sync/main-4");
    assert.match(w.repo.git("ls-tree", head, "--", ".ai/bin/run.sh"), /^100755 blob /);
    assert.equal(preview(w, head, 4).state, "success");
  });
  test("--make-sync：没有范围内的差异、工作区不干净、分支已存在、序号不对，都报错，且不留下新分支", () => {
    const hasBranch = (repo, name) => {
      try {
        repo.git("rev-parse", "--verify", "--quiet", "refs/heads/" + name);
        return true;
      } catch {
        return false;
      }
    };
    const none = newChain("ms-make-none");
    none.mainCommit({ "src/app/page.tsx": "export default function Page() { return 2; }\n" });
    none.repo.git("reset", "--hard");
    assert.throws(() => makeSync({ number: 5, io: ioOf(none.repo) }), /没有差异|不需要同步/);
    assert.equal(hasBranch(none.repo, "sync/main-5"), false);
    assert.equal(none.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "main");

    const dirty = newChain("ms-make-dirty");
    dirty.mainCommit({ "docs/plan.md": "# plan 2\n" });
    dirty.repo.git("reset", "--hard");
    writeFileSync(join(dirty.repo.dir, "docs/plan.md"), "local edit\n");
    assert.throws(() => makeSync({ number: 6, io: ioOf(dirty.repo) }), /未提交的改动/);
    assert.equal(hasBranch(dirty.repo, "sync/main-6"), false);

    const exists = newChain("ms-make-exists");
    exists.mainCommit({ "docs/plan.md": "# plan 2\n" });
    exists.repo.git("reset", "--hard");
    assert.equal(makeSync({ number: 7, io: ioOf(exists.repo) }).branch, "sync/main-7");
    exists.repo.git("switch", "main");
    assert.throws(() => makeSync({ number: 7, io: ioOf(exists.repo) }), /已存在/);
    for (const number of ["0", "-1", "x", "1.5", "", undefined]) assert.throws(() => makeSync({ number, io: ioOf(exists.repo) }), /同步序号/, String(number));
  });
  test("--make-sync：提交失败时回到原来的分支并删掉新分支", () => {
    const w = newChain("ms-make-fail");
    w.mainCommit({ "docs/plan.md": "# plan 2\n" });
    w.repo.git("reset", "--hard");
    let commits = 0;
    const io = { git: (...args) => {
      if (args[0] === "commit") {
        commits += 1;
        throw new Error("hook said no");
      }
      return w.repo.git(...args);
    } };
    assert.throws(() => makeSync({ number: 8, io }), /hook said no/);
    assert.equal(commits, 1);
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    assert.throws(() => w.repo.git("rev-parse", "--verify", "--quiet", "refs/heads/sync/main-8"));
    assert.equal(w.repo.git("status", "--porcelain", "--untracked-files=no").trim(), "");
  });
  test("--make-sync 命令行：成功时打印分支、文件与下一步，退出 0；序号不对退出 2", () => {
    const w = newChain("ms-make-cli");
    w.mainCommit({ "docs/plan.md": "# plan 2\n" });
    w.repo.git("reset", "--hard");
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" };
    const ok = spawnSync(process.execPath, [script, "--make-sync", "9"], { cwd: w.repo.dir, encoding: "utf8", env });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /已切出 sync\/main-9/);
    assert.match(ok.stdout, /同步 docs\/plan\.md/);
    assert.match(ok.stdout, /git push -u origin sync\/main-9/);
    assert.equal(spawnSync(process.execPath, [script, "--make-sync", "x"], { cwd: w.repo.dir, encoding: "utf8", env }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, "--make-sync"], { cwd: w.repo.dir, encoding: "utf8", env }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, "--make-sync", "9"], { cwd: w.repo.dir, encoding: "utf8", env }).status, 1, "分支已存在");
  });

  test("S-9：来源过期（Mg 之后 main 又改了同一文件得 Mg2；同步分支是从 Mg 切的）：预演拒，原因同步来源已过期；发布链用合并当时的来源仍认", () => {
    const w = newChain("ms-s9");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const head = w.repo.squashOnto(w.repo.rev("integration"), { [GUARD]: "name: guard v2\n" }, "Sync main\n\nSync-Source: " + mg + "\n");
    assert.equal(preview(w, head).state, "success", "main 还停在 Mg 时预演认");
    const mg2 = w.mainCommit({ [GUARD]: "name: guard v3\n" }, "Mg2");
    const got = preview(w, head);
    assert.equal(got.state, "failure");
    assert.match(got.summary, /^sync-source-stale class=main-sync$/);
    assert.match(got.lines.join("\n"), /同步来源已过期/);
    // 从最新的 main 重新切：来源换成 Mg2，预演又认。
    const fresh = w.repo.squashOnto(w.repo.rev("integration"), { [GUARD]: "name: guard v3\n" }, "Sync main\n\nSync-Source: " + mg2 + "\n");
    assert.equal(preview(w, fresh).state, "success");
  });
  test("预演分类用的阶段：只有 main 同步走 pr（来源不得过期，缺这个事实即失败），其余类别仍按 release（审查发现 3）", () => {
    const w = newChain("ms-phase");
    const head = w.repo.squashOnto(w.repo.rev("integration"), { "DESIGN.md": "# design\n" }, "skin");
    const got = previewPr({ headSha: head, baseBranch: "integration", headBranch: "skin/glow", prNumber: 5 }, ioOf(w.repo));
    assert.equal(got.state, "success", got.summary + got.lines.join("\n"));
    assert.equal(got.classId, "skin");
    assert.equal(got.phase, "release");
  });
  test("S-9 的另一半：main 之后改了同一来源提交里没有改的别的文件，来源没有过期", () => {
    const w = newChain("ms-s9-other");
    const mg = w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const head = w.repo.squashOnto(w.repo.rev("integration"), { [GUARD]: "name: guard v2\n" }, "Sync main\n\nSync-Source: " + mg + "\n");
    w.mainCommit({ "docs/plan.md": "# plan 3\n" }, "Mg2");
    assert.equal(preview(w, head).state, "success");
  });
  test("预演：Sync-Source 指向 main 上并不存在的提交，也不会去读它：来源不可信", () => {
    const w = newChain("ms-missing-object");
    w.mainCommit({ [GUARD]: "name: guard v2\n" });
    const head = w.repo.squashOnto(w.repo.rev("integration"), { [GUARD]: "name: guard v2\n" }, "Sync main\n\nSync-Source: " + hex(4) + "\n");
    const got = preview(w, head);
    assert.equal(got.state, "failure");
    assert.match(got.summary, /^sync-source-untrusted class=main-sync$/);
  });
  test("预演：夹带 .github 之外范围外的文件与迁移：原因 sync-paths，摘要只含英文代码", () => {
    const w = newChain("ms-preview-paths");
    const files = { [GUARD]: "name: guard v2\n", "src/lib/helper.ts": "export const h = 1;\n" };
    const mg = w.mainCommit(files);
    const head = w.repo.squashOnto(w.repo.rev("integration"), files, "Sync main\n\nSync-Source: " + mg + "\n");
    const got = preview(w, head);
    assert.equal(got.state, "failure");
    assert.equal(got.summary, "sync-paths class=main-sync");
    assert.match(got.lines.join("\n"), /src\/lib\/helper\.ts/);
  });
});

// ───────── 修复 1：同步范围（审查发现 2、5、6）与 --make-sync 的本机文件保护（发现 7） ─────────

describe("同步范围：批准记录、豁免登记、无效 UTF-8 路径不能借 main 同步带进 integration（修复 1，审查发现 2、5、6）", () => {
  const ioOf = (repo) => ({ git: (...args) => repo.git(...args) });
  const preview = (w, head, number = 1) => previewPr({ headSha: head, baseBranch: "integration", headBranch: "sync/main-" + number, prNumber: number }, ioOf(w.repo));
  const hasBranch = (repo, name) => {
    try {
      repo.git("rev-parse", "--verify", "--quiet", "refs/heads/" + name);
      return true;
    } catch {
      return false;
    }
  };
  // fast-import 的带引号路径：\377 是第 255 号字节，不是合法的 UTF-8。解码后显示为 U+FFFD。
  const BAD = '".ai/bin/bad\\377name.sh"';
  // 真正的 U+FFFD 字符（UTF-8 编码 EF BF BD）：解码后与 BAD 同名，是两个不同的 Git 路径。
  const LOOKALIKE = ".ai/bin/bad\uFFFDname.sh";
  const syncMessage = (source) => "Sync main\n\nSync-Source: " + source + "\n";

  for (const [label, path, content] of [
    ["批准记录 .github/release-approvals.json（审查发现 5）", ".github/release-approvals.json", '{"approvals": []}\n'],
    ["豁免登记 docs/waivers.md（审查发现 6）", "docs/waivers.md", "# waivers\n"],
  ]) {
    test("手工提交的同步 PR 带上" + label + "：即使与 main 逐字相同，预演拒（sync-paths），合并后发布链也不认", () => {
      const w = newChain("ms-excluded");
      const files = { [GUARD]: "name: guard v2\n", [path]: content };
      const mg = w.mainCommit(files);
      const head = w.repo.squashOnto(w.repo.rev("integration"), files, syncMessage(mg));
      const got = preview(w, head);
      assert.equal(got.state, "failure");
      assert.equal(got.summary, "sync-paths class=main-sync");
      assert.ok(got.lines.join("\n").includes(path), got.lines.join("\n"));
      // 同一个 PR 合并之后：发布链认不出，原因同样是范围。
      w.sync({ files, source: mg });
      const released = w.run();
      assert.equal(released.ok, false);
      assert.match(released.message, /^Unrecognised integration merge [0-9a-f]{40} \(PR #\d+, branch sync\/main-\d+, 2 files\): main-sync：main 同步只能改/);
      assert.ok(released.message.includes(path), released.message);
    });
    test("只改" + label + "的 PR 也不属此类（不能靠它夹带一个单独的同步）", () => {
      const w = newChain("ms-excluded-only");
      const mg = w.mainCommit({ [path]: content });
      const head = w.repo.squashOnto(w.repo.rev("integration"), { [path]: content }, syncMessage(mg));
      assert.equal(preview(w, head).summary, "sync-paths class=main-sync");
    });
  }

  test("--make-sync 不带批准记录与豁免登记：main 上同时改了它们和 guard.yml，同步只含 guard.yml；只改它们时没有可同步的文件", () => {
    const w = newChain("ms-make-excluded");
    w.mainCommit({ [GUARD]: "name: guard v2\n", ".github/release-approvals.json": '{"approvals": []}\n', "docs/waivers.md": "# waivers\n" });
    w.repo.git("reset", "--hard");
    const made = makeSync({ number: 1, io: ioOf(w.repo) });
    assert.deepEqual(made.files, [{ path: GUARD, status: "M" }]);
    const head = w.repo.rev("sync/main-1");
    assert.deepEqual(w.repo.git("diff-tree", "-r", "--no-renames", "--name-only", w.repo.rev("integration"), head).trim().split("\n"), [GUARD]);
    assert.throws(() => w.repo.git("cat-file", "-e", head + ":.github/release-approvals.json"));
    assert.throws(() => w.repo.git("cat-file", "-e", head + ":docs/waivers.md"));
    assert.equal(preview(w, head).state, "success");

    const only = newChain("ms-make-excluded-only");
    only.mainCommit({ ".github/release-approvals.json": '{"approvals": []}\n', "docs/waivers.md": "# waivers\n" });
    only.repo.git("reset", "--hard");
    assert.throws(() => makeSync({ number: 2, io: ioOf(only.repo) }), /没有差异|不需要同步/);
    assert.equal(hasBranch(only.repo, "sync/main-2"), false);
  });

  test("两个不同的 Git 路径解码成同一个字符串：PR 里同时带真正的 U+FFFD 文件（与 main 一致）和无效字节文件（main 没有），不得借前者的树条目通过", () => {
    const w = newChain("ms-collide");
    const mg = w.mainCommit({ [LOOKALIKE]: "good\n" });
    const files = { [LOOKALIKE]: "good\n", [BAD]: "evil\n" };
    const head = w.repo.squashOnto(w.repo.rev("integration"), files, syncMessage(mg));
    // 前提：两个路径在 Git 里是两个条目，解码后同名。
    assert.equal(w.repo.git("diff-tree", "-r", "--no-renames", "--name-only", "-z", w.repo.rev("integration"), head).split("\0").filter(Boolean).length, 2);
    const got = preview(w, head);
    assert.equal(got.state, "failure");
    assert.equal(got.summary, "sync-paths class=main-sync");
    w.sync({ files, source: mg });
    const released = w.run();
    assert.equal(released.ok, false);
    assert.match(released.message, /main-sync：main 同步只能改/);
  });
  test("路径含无效 UTF-8 字节且与 main 一致：同样不属此类", () => {
    const w = newChain("ms-bad-utf8");
    const mg = w.mainCommit({ [BAD]: "x\n" });
    const head = w.repo.squashOnto(w.repo.rev("integration"), { [BAD]: "x\n" }, syncMessage(mg));
    assert.equal(preview(w, head).summary, "sync-paths class=main-sync");
  });

  test("--make-sync：main 上范围内有路径含无效 UTF-8 字节时中止，不留分支、不动工作区；范围外的这类路径不挡同步", () => {
    const w = newChain("ms-make-bad-utf8");
    // 工作区放在一个单独的分支上，main 的引用前进（不碰工作区）：在 Windows 上也不必真的创建这个文件名。
    w.repo.git("switch", "-q", "-c", "work");
    w.mainCommit({ [BAD]: "x\n", "docs/plan.md": "# plan 2\n" });
    assert.throws(() => makeSync({ number: 1, io: ioOf(w.repo) }), /无效 UTF-8/);
    assert.equal(hasBranch(w.repo, "sync/main-1"), false);
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "work");
    assert.equal(w.repo.git("status", "--porcelain", "--untracked-files=no").trim(), "");

    const outside = newChain("ms-make-bad-utf8-outside");
    outside.repo.git("switch", "-q", "-c", "work");
    outside.mainCommit({ '"src/features/storefront/bad\\377.ts"': "x\n", "docs/plan.md": "# plan 2\n" });
    const made = makeSync({ number: 1, io: ioOf(outside.repo) });
    assert.deepEqual(made.files, [{ path: "docs/plan.md", status: "M" }]);
  });
});

describe("--make-sync 不覆盖本机未跟踪或被忽略的文件（修复 1，审查发现 7）", () => {
  const ioOf = (repo) => ({ git: (...args) => repo.git(...args) });
  const hasBranch = (repo, name) => {
    try {
      repo.git("rev-parse", "--verify", "--quiet", "refs/heads/" + name);
      return true;
    } catch {
      return false;
    }
  };
  // main 上新增 docs/newdoc.md（integration 没有）；工作区放在 integration 上，那里没有跟踪这个文件。
  function ready(name, files = { "docs/newdoc.md": "# from main\n" }) {
    const w = newChain(name);
    w.mainCommit(files);
    w.repo.git("reset", "--hard");
    w.repo.git("switch", "-q", "integration");
    return w;
  }
  const untouched = (w, number) => {
    assert.equal(hasBranch(w.repo, "sync/main-" + number), false, "不留新分支");
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "integration", "回到原来的分支");
    assert.equal(w.repo.git("status", "--porcelain", "--untracked-files=no").trim(), "", "已跟踪的文件没有变");
  };

  test("本机有同名的未跟踪文件：中止，文件内容原样保留，不留分支", () => {
    const w = ready("ms-clash");
    const file = join(w.repo.dir, "docs", "newdoc.md");
    writeFileSync(file, "my local notes\n");
    assert.throws(() => makeSync({ number: 1, io: ioOf(w.repo) }), (error) => /未跟踪或被忽略/.test(error.message) && error.message.includes("docs/newdoc.md"));
    assert.equal(readFileSync(file, "utf8"), "my local notes\n");
    untouched(w, 1);
  });
  test("本机有同名的被忽略文件（.git/info/exclude）：同样中止，内容原样保留", () => {
    const w = ready("ms-clash-ignored");
    mkdirSync(join(w.repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(w.repo.dir, ".git", "info", "exclude"), "docs/newdoc.md\n");
    const file = join(w.repo.dir, "docs", "newdoc.md");
    writeFileSync(file, "ignored local\n");
    assert.equal(w.repo.git("status", "--porcelain", "--ignored", "--", "docs/newdoc.md").trim(), "!! docs/newdoc.md", "前提：它确实被忽略");
    assert.throws(() => makeSync({ number: 2, io: ioOf(w.repo) }), /未跟踪或被忽略/);
    assert.equal(readFileSync(file, "utf8"), "ignored local\n");
    untouched(w, 2);
  });
  test("同名的是一个目录（里面有本机文件）：中止，目录里的内容保留", () => {
    const w = ready("ms-clash-dir");
    mkdirSync(join(w.repo.dir, "docs", "newdoc.md"), { recursive: true });
    writeFileSync(join(w.repo.dir, "docs", "newdoc.md", "inner.txt"), "inner\n");
    assert.throws(() => makeSync({ number: 3, io: ioOf(w.repo) }), /未跟踪或被忽略/);
    assert.equal(readFileSync(join(w.repo.dir, "docs", "newdoc.md", "inner.txt"), "utf8"), "inner\n");
    untouched(w, 3);
  });
  test("某一级上级是本机的未跟踪文件（写不出目录）：中止", () => {
    const w = ready("ms-clash-parent", { "docs/sub/a.md": "# a\n" });
    writeFileSync(join(w.repo.dir, "docs", "sub"), "a file where a directory should be\n");
    assert.throws(() => makeSync({ number: 4, io: ioOf(w.repo) }), (error) => /未跟踪或被忽略/.test(error.message) && error.message.includes("docs/sub"));
    assert.equal(readFileSync(join(w.repo.dir, "docs", "sub"), "utf8"), "a file where a directory should be\n");
    untouched(w, 4);
  });
  // 修复 2（2.15 复审 2，发现 3）：git switch 默认会覆盖"目标分支已跟踪、当前分支没有"的路径上被忽略的本机文件。从别的分支起步时，切入就会覆盖，上面的写入前检查来不及。
  function startedElsewhere(name) {
    const w = newChain(name);
    w.repo.squashOnto("integration", { "docs/ig-only.md": "# tracked on integration\n" }, "integration only");
    w.repo.setRemote("integration", w.repo.rev("integration"));
    w.mainCommit({ "docs/newdoc.md": "# from main\n" });
    w.repo.git("reset", "--hard");
    w.repo.git("switch", "-q", "-c", "work");
    mkdirSync(join(w.repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(w.repo.dir, ".git", "info", "exclude"), "docs/ig-only.md\n");
    const file = join(w.repo.dir, "docs", "ig-only.md");
    writeFileSync(file, "my ignored local notes\n");
    assert.equal(w.repo.git("status", "--porcelain", "--ignored", "--", "docs/ig-only.md").trim(), "!! docs/ig-only.md", "前提：它确实被忽略");
    return { w, file };
  }
  test("从别的分支（work）起步：integration 已跟踪 docs/ig-only.md，本机有同名的被忽略文件：中止，文件内容原样保留，仍在 work 分支，不留同步分支", () => {
    const { w, file } = startedElsewhere("ms-switch-ignored");
    assert.throws(() => makeSync({ number: 8, io: ioOf(w.repo) }), /切换到 integration 失败/);
    assert.equal(readFileSync(file, "utf8"), "my ignored local notes\n");
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "work", "还在原来的分支");
    assert.equal(hasBranch(w.repo, "sync/main-8"), false, "不留新分支");
    assert.equal(w.repo.git("status", "--porcelain", "--untracked-files=no").trim(), "");
  });
  test("对照（证明前提是真问题）：同一夹具上不带 --no-overwrite-ignore 的 git switch 会悄悄把被忽略的本机文件换成 integration 上的内容", () => {
    const { w } = startedElsewhere("ms-switch-ignored-old");
    const copy = track(w.repo.clone(uniq("ms-switch-ignored-copy")));
    copy.git("switch", "-q", "--no-track", "-c", "probe", "integration");
    assert.equal(readFileSync(join(copy.dir, "docs", "ig-only.md"), "utf8"), "# tracked on integration\n", "旧写法：本机文件被覆盖，内容找不回来");
  });
  // 第三轮审查低 4：切入成功、后面的同步失败、失败后切回原分支时，原分支已跟踪的路径上出现了被忽略的本机文件——切回也要带 --no-overwrite-ignore，否则那份本机文件被悄悄覆盖。
  function failsAfterSwitch(name) {
    const w = newChain(name);
    w.mainCommit({ "docs/newdoc.md": "# from main\n" });
    w.repo.branch("work", w.repo.rev("integration"));
    w.repo.squashOnto("work", { "docs/work-only.md": "# tracked on work\n" }, "work only");
    w.repo.git("reset", "--hard");
    w.repo.git("switch", "-q", "work");
    mkdirSync(join(w.repo.dir, ".git", "info"), { recursive: true });
    writeFileSync(join(w.repo.dir, ".git", "info", "exclude"), "docs/work-only.md\n");
    const file = join(w.repo.dir, "docs", "work-only.md");
    // 提交这一步失败（模拟同步中途出错），失败之前本机在同步分支上写下一个被忽略的同名文件：work 分支上它是已跟踪的，切回 work 时会碰上。
    const io = {
      git: (...args) => {
        if (args[0] === "commit") {
          writeFileSync(file, "my ignored local notes\n");
          throw new Error("injected commit failure");
        }
        return w.repo.git(...args);
      },
    };
    return { w, file, io };
  }
  test("切入成功、提交失败、切回原分支时碰上被忽略的本机文件：回退中止，文件内容原样保留，报的是原来的错误（旧写法不带 --no-overwrite-ignore 会把它覆盖）", () => {
    const { w, file, io } = failsAfterSwitch("ms-rollback-ignored");
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "work", "前提：从 work 起步");
    assert.throws(() => makeSync({ number: 12, io }), /injected commit failure/);
    assert.equal(readFileSync(file, "utf8"), "my ignored local notes\n", "被忽略的本机文件没有被覆盖");
    assert.equal(w.repo.git("status", "--porcelain", "--ignored", "--", "docs/work-only.md").trim(), "!! docs/work-only.md");
  });
  test("对照：同一夹具上回退处不带 --no-overwrite-ignore 的 git switch - 会把被忽略的本机文件换成 work 上的内容", () => {
    const { w, file, io } = failsAfterSwitch("ms-rollback-ignored-old");
    const old = { git: (...args) => io.git(...(args[0] === "switch" && args[1] === "--no-overwrite-ignore" && args[2] === "-" ? ["switch", "-"] : args)) };
    assert.throws(() => makeSync({ number: 13, io: old }), /injected commit failure/);
    assert.equal(readFileSync(file, "utf8"), "# tracked on work\n", "旧写法：本机文件被覆盖，内容找不回来");
  });
  test("对照：本机没有被忽略的同名文件时，从别的分支起步照常生成同步分支，文件不受影响", () => {
    const { w, file } = startedElsewhere("ms-switch-fine");
    rmSync(file, { force: true });
    const made = makeSync({ number: 9, io: ioOf(w.repo) });
    assert.equal(made.branch, "sync/main-9");
    // main 上没有 docs/ig-only.md（它只在 integration 上），同步会把它删掉；新增的是 docs/newdoc.md。
    assert.deepEqual(made.files, [{ path: "docs/ig-only.md", status: "D" }, { path: "docs/newdoc.md", status: "A" }]);
  });
  test("对照：本机有别的未跟踪文件（不在同步路径上）不挡同步，也原样保留；同步照常生成", () => {
    const w = ready("ms-clash-other");
    const other = join(w.repo.dir, "docs", "my-local-notes.md");
    writeFileSync(other, "keep me\n");
    const made = makeSync({ number: 5, io: ioOf(w.repo) });
    assert.deepEqual(made.files, [{ path: "docs/newdoc.md", status: "A" }]);
    assert.equal(readFileSync(other, "utf8"), "keep me\n");
    assert.equal(w.repo.git("show", "sync/main-5:docs/newdoc.md"), "# from main\n");
  });
  test("对照：要新增的文件在当前分支（main）上是已跟踪的：切到 integration 时工作区里的它被移走，不算冲突，同步照常生成", () => {
    const w = newChain("ms-clash-tracked");
    w.mainCommit({ "docs/newdoc.md": "# from main\n" });
    w.repo.git("reset", "--hard");
    assert.equal(w.repo.git("rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
    assert.equal(makeSync({ number: 6, io: ioOf(w.repo) }).branch, "sync/main-6");
  });
  test("对照：同步里是修改与删除（路径在 integration 上已跟踪）：不涉及新增，不算冲突", () => {
    const w = newChain("ms-clash-modify");
    w.mainCommit({ [GUARD]: "name: guard v2\n", ".ai/bin/old.sh": null });
    w.repo.git("reset", "--hard");
    const made = makeSync({ number: 7, io: ioOf(w.repo) });
    assert.deepEqual(made.files.map(({ path, status }) => status + " " + path).sort(), ["D .ai/bin/old.sh", "M " + GUARD]);
  });
});

// ───────── 发布 PR 的 .github 判定（checkReleasePr） ─────────

describe("checkReleasePr：合并结果保留 main 现有的 .github（R-1 到 R-4）", () => {
  const ioOf = (repo) => ({ git: (...args) => repo.git(...args) });
  const check = (repo, baseSha, headSha) => checkReleasePr({ baseSha, headSha, io: ioOf(repo) });
  // main M0，integration 从 M0 切出。
  function forked(name) {
    const repo = track(createRepo(uniq(name)));
    const m0 = repo.commit({ ...BASE_FILES, "README.md": "# shop\n" }, "M0", "main");
    repo.branch("integration", m0);
    // release-check 每次从 origin 取 main 的当前头；origin 就是仓库自己（与 seed 一样去掉默认的取回规则，免得改写 refs/remotes/origin/*）。
    repo.git("remote", "add", "origin", repo.dir);
    repo.git("config", "--unset-all", "remote.origin.fetch");
    return { repo, m0 };
  }

  test("R-1：S-1 之后板块合并 I2；发布 PR 目标 Mg、头 I2：通过；同一夹具上旧的 git diff --quiet $common $head -- .github 返回非 0", () => {
    const { repo, m0 } = forked("ms-r1");
    repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    const mg = repo.squashOnto("main", { [GUARD]: "name: guard v2\n" }, "Mg");
    repo.squashOnto("integration", { [GUARD]: "name: guard v2\n" }, "S sync");
    const i2 = repo.squashOnto("integration", { "src/features/storefront/c.ts": "export const c = 1;\n" }, "I2");
    const got = check(repo, mg, i2);
    assert.equal(got.ok, true, got.reason);
    assert.match(got.tree, SHA40);
    assert.equal(repo.git("diff-tree", "-r", "--name-only", mg, got.tree, "--", ".github").trim(), "", "合并结果的 .github 与 main 的完全相同");
    const common = repo.git("merge-base", mg, i2).trim();
    assert.equal(common, m0);
    assert.throws(() => repo.git("diff", "--quiet", common, i2, "--", ".github"), (error) => error.status === 1, "旧判定：共同祖先到头之间 .github 有差异，必红");
  });
  test("R-1 的对照：没做过同步时 integration 的 .github 没变，新旧判定都过", () => {
    const { repo } = forked("ms-r1-plain");
    const mg = repo.squashOnto("main", { [GUARD]: "name: guard v2\n" }, "Mg");
    const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    assert.equal(check(repo, mg, head).ok, true);
    repo.git("diff", "--quiet", repo.git("merge-base", mg, head).trim(), head, "--", ".github");
  });
  test("main 上还有 integration 没同步的 .github 改动：合并结果保留 main 的，通过", () => {
    const { repo } = forked("ms-r1-main-ahead");
    const mg = repo.squashOnto("main", { [GUARD]: "name: guard v2\n", ".github/workflows/new.yml": "name: new\n" }, "Mg");
    const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    const got = check(repo, mg, head);
    assert.equal(got.ok, true, got.reason);
  });
  test("R-2：integration 上有一条改 .github/workflows/e2e.yml 的提交，main 没有：失败，原因含 .github，列出文件", () => {
    const { repo } = forked("ms-r2");
    const mg = repo.squashOnto("main", { "docs/plan.md": "# plan 2\n" }, "Mg");
    repo.squashOnto("integration", { ".github/workflows/e2e.yml": "name: e2e v2\n" }, "unreviewed workflow change");
    const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    const got = check(repo, mg, head);
    assert.equal(got.ok, false);
    assert.equal(got.code, "github-changed");
    assert.match(got.reason, /\.github/);
    assert.deepEqual(got.files, [".github/workflows/e2e.yml"]);
    assert.match(got.reason, /`\.github\/workflows\/e2e\.yml`/);
  });
  test("R-2 的变体：integration 新增 .github 文件、删除 .github 文件，也失败", () => {
    const { repo } = forked("ms-r2-add");
    const mg = repo.squashOnto("main", { "docs/plan.md": "# plan 2\n" }, "Mg");
    const head = repo.squashOnto("integration", { ".github/workflows/extra.yml": "name: extra\n", ".github/workflows/e2e.yml": null }, "I1");
    const got = check(repo, mg, head);
    assert.equal(got.ok, false);
    assert.equal(got.code, "github-changed");
    assert.deepEqual([...got.files].sort(), [".github/workflows/e2e.yml", ".github/workflows/extra.yml"]);
  });
  test("R-3：main 与 integration 改同一非 .github 文件的同一行：失败，原因含冲突，列出冲突文件", () => {
    const { repo } = forked("ms-r3");
    const mg = repo.squashOnto("main", { "src/features/storefront/a.ts": "export const a = 2;\n" }, "main edits a");
    const head = repo.squashOnto("integration", { "src/features/storefront/a.ts": "export const a = 3;\n" }, "integration edits a");
    const got = check(repo, mg, head);
    assert.equal(got.ok, false);
    assert.equal(got.code, "merge-conflict");
    assert.match(got.reason, /冲突/);
    assert.deepEqual(got.files, ["src/features/storefront/a.ts"]);
    assert.match(got.reason, /`src\/features\/storefront\/a\.ts`/);
  });
  test("R-4：共同祖先只在 integration 头的第二父链上：失败", () => {
    const repo = track(createRepo(uniq("ms-r4")));
    const m0 = repo.commit({ "README.md": "# shop\n", "docs/plan.md": "# plan\n" }, "M0", "main");
    const mg = repo.squashOnto("main", { "docs/plan.md": "# plan 2\n" }, "Mg");
    repo.commit({ "z.txt": "z\n" }, "Z（与 main 无关的根提交）", "unrelated");
    const side = repo.squashOnto(m0, { "side.txt": "s\n" }, "side");
    const head = repo.mergeCommit("unrelated", side, "merge side into unrelated");
    assert.equal(repo.git("merge-base", mg, head).trim(), m0);
    assert.ok(!repo.git("rev-list", "--first-parent", head).split("\n").includes(m0));
    const got = check(repo, mg, head);
    assert.equal(got.ok, false);
    assert.equal(got.code, "common-not-first-parent");
    assert.match(got.reason, new RegExp(m0.slice(0, 7)));
  });
  test("没有共同祖先：失败（no-common-ancestor）；参数不是完整提交号：bad-input", () => {
    const repo = track(createRepo(uniq("ms-nobase")));
    const a = repo.commit({ "a.txt": "a\n" }, "A", "main");
    const b = repo.commit({ "b.txt": "b\n" }, "B", "other");
    assert.equal(check(repo, a, b).code, "no-common-ancestor");
    for (const [baseSha, headSha] of [["abc", b], [a, "abc"], [undefined, b], [a, undefined], ["a".repeat(40).toUpperCase(), b]]) {
      assert.equal(checkReleasePr({ baseSha, headSha, io: ioOf(repo) }).code, "bad-input");
    }
  });
  test("头与目标相同、或目标是头的祖先（main 没有前进）：通过（合并结果就是头）", () => {
    const { repo } = forked("ms-r-same");
    const main = repo.rev("main");
    const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
    assert.equal(check(repo, head, head).ok, true);
    assert.equal(check(repo, main, head).ok, true);
  });
  test("原因里的文件名去掉控制字符与反引号（改动里有这样的路径时）", () => {
    const fakeIo = {
      git: (...args) => {
        if (args[0] === "merge-base") return hex(1) + "\n";
        if (args[0] === "rev-list") return hex(2) + "\n" + hex(1) + "\n";
        if (args[0] === "merge-tree") return hex(3) + "\0";
        if (args[0] === "diff-tree") return ".github/a`b\u0007c.yml\0";
        throw new Error("unexpected " + args.join(" "));
      },
    };
    const got = checkReleasePr({ baseSha: hex(4), headSha: hex(2), io: fakeIo });
    assert.equal(got.code, "github-changed");
    assert.ok(got.reason.includes("`.github/a b c.yml`"), got.reason);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(got.reason));
  });

  describe("命令行：release-preview.mjs release-check <头SHA>（目标是 origin 上 main 的当前头）", () => {
    const run = (repo, args, outputFile) => spawnSync(process.execPath, [script, "release-check", ...args], {
      cwd: repo.dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...(outputFile ? { GITHUB_OUTPUT: outputFile } : {}) },
    });
    const outputOf = (repo) => join(repo.dir, ".git", "github-output-" + counter++);
    test("通过：退出 0，不打印原因；把取到的 main 头写进 $GITHUB_OUTPUT 的 target=", () => {
      const { repo } = forked("ms-cli-ok");
      const mg = repo.squashOnto("main", { [GUARD]: "name: guard v2\n" }, "Mg");
      repo.squashOnto("integration", { [GUARD]: "name: guard v2\n" }, "S sync");
      const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I2");
      const out = outputOf(repo);
      const got = run(repo, [head], out);
      assert.equal(got.status, 0, got.stderr);
      assert.equal(got.stderr, "");
      assert.equal(readFileSync(out, "utf8"), "target=" + mg + "\n");
    });
    test("不通过：退出 1，stderr 一行里写出原因代码与文件；target 照样写出（绿灯与红灯都绑定它）", () => {
      const { repo } = forked("ms-cli-bad");
      const mg = repo.squashOnto("main", { "docs/plan.md": "# plan 2\n" }, "Mg");
      const head = repo.squashOnto("integration", { ".github/workflows/e2e.yml": "name: e2e v2\n" }, "I1");
      const out = outputOf(repo);
      const got = run(repo, [head], out);
      assert.equal(got.status, 1);
      assert.match(got.stderr, /^github-changed：/);
      assert.match(got.stderr, /\.github\/workflows\/e2e\.yml/);
      assert.equal(got.stderr.trim().split("\n").length, 1);
      assert.equal(readFileSync(out, "utf8"), "target=" + mg + "\n");
    });
    test("没有 $GITHUB_OUTPUT 也能运行（本机手动）", () => {
      const { repo } = forked("ms-cli-no-output");
      repo.squashOnto("main", { "docs/plan.md": "# plan 2\n" }, "Mg");
      const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
      assert.equal(run(repo, [head]).status, 0);
    });
    test("取不到 main 的当前头（没有 origin）：退出 1，不写 target，不拿别的当目标", () => {
      const { repo } = forked("ms-cli-no-origin");
      repo.git("remote", "remove", "origin");
      const head = repo.squashOnto("integration", { "src/features/storefront/b.ts": "export const b = 1;\n" }, "I1");
      const out = outputOf(repo);
      const got = run(repo, [head], out);
      assert.equal(got.status, 1);
      assert.throws(() => readFileSync(out, "utf8"), { code: "ENOENT" });
    });
    test("参数不对：退出 2（包括旧的 <目标SHA> <头SHA> 两个参数的写法：目标不再由调用方给）", () => {
      const { repo } = forked("ms-cli-usage");
      const head = repo.rev("integration");
      for (const args of [[], ["abc"], [head, "abc"], ["abc", head], [head, head], [head, head, head], [head.toUpperCase()]]) {
        assert.equal(run(repo, args).status, 2, args.join(" "));
      }
    });
  });

  describe("R-5 到 R-7：发布 PR 的判定用 main 的当前头，不用事件快照；绿灯绑定目标（修复 1，审查发现 1）", () => {
    const run = (repo, variables, outputFile) => spawnSync(process.execPath, [script, ...workflowReleaseCheckArgs(variables)], {
      cwd: repo.dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_OUTPUT: outputFile },
    });
    // 场景：main M0(guard v1) → Mg(guard v2)；integration 同步了 v2（S）后又合了板块 I2（PR 头）。PR 事件发生时 main 的头是 Mg（事件快照 base.sha）。
    // 之后 main 前进：Mg2 把 guard.yml 撤回成 v1（或别的前进），PR 头不变，GitHub 不会因此重发事件，旧的 guard 绿灯还挂在 I2 上。
    function advanced(name) {
      const { repo, m0 } = forked(name);
      const mg = repo.squashOnto("main", { [GUARD]: "name: guard v2\n" }, "Mg");
      repo.squashOnto("integration", { [GUARD]: "name: guard v2\n" }, "S sync");
      const head = repo.squashOnto("integration", { "src/features/storefront/c.ts": "export const c = 1;\n" }, "I2");
      return { repo, m0, mg, head };
    }
    const outputOf = (repo) => join(repo.dir, ".git", "github-output-" + counter++);

    test("R-5：目标前进（main 撤回了已同步的护栏改动）、PR 头不变：对旧快照算仍通过，对 main 当前头算失败（github-changed）；guard.yml 里 decide 真正运行的命令按当前头判，退出 1", () => {
      const { repo, mg, head } = advanced("ms-r5");
      // 事件快照（旧逻辑的目标）：通过。
      assert.equal(checkReleasePr({ baseSha: mg, headSha: head, io: ioOf(repo) }).ok, true);
      const mg2 = repo.squashOnto("main", { [GUARD]: "name: guard v1\n" }, "Mg2：撤回 guard.yml");
      // 同一个头、旧快照：还是通过，这就是过期的绿灯。
      assert.equal(checkReleasePr({ baseSha: mg, headSha: head, io: ioOf(repo) }).ok, true, "旧快照下仍然是绿的");
      // main 的当前头：合并结果会把 main 撤回的 .github 又带回来，必须拒绝。
      const fresh = checkReleasePr({ baseSha: mg2, headSha: head, io: ioOf(repo) });
      assert.equal(fresh.ok, false);
      assert.equal(fresh.code, "github-changed");
      assert.deepEqual(fresh.files, [GUARD]);
      // guard.yml 里 decide 运行的那一行，PR_BASE 取事件里已经过期的快照：必须仍然拒绝。
      const out = outputOf(repo);
      const got = run(repo, { PR_HEAD: head, PR_BASE: mg }, out);
      assert.equal(got.status, 1, "stdout: " + got.stdout + " stderr: " + got.stderr);
      assert.match(got.stderr, /^github-changed：/);
      assert.equal(readFileSync(out, "utf8"), "target=" + mg2 + "\n", "目标是 main 的当前头，不是事件快照");
    });
    test("R-6：目标前进但与护栏无关（main 只改了别的文件）、PR 头不变：仍通过，target 换成新的 main 头", () => {
      const { repo, mg, head } = advanced("ms-r6");
      const mg3 = repo.squashOnto("main", { "docs/plan.md": "# plan 3\n" }, "Mg3");
      const out = outputOf(repo);
      const got = run(repo, { PR_HEAD: head, PR_BASE: mg }, out);
      assert.equal(got.status, 0, got.stderr);
      assert.equal(readFileSync(out, "utf8"), "target=" + mg3 + "\n");
      assert.notEqual(mg3, mg);
    });
    test("R-7：目标前进成与 PR 头冲突（main 之后改了同一行）：失败，原因 merge-conflict；绿灯上写的目标换成了新的头", () => {
      const { repo, mg, head } = advanced("ms-r7");
      const mg4 = repo.squashOnto("main", { "src/features/storefront/c.ts": "export const c = 2;\n" }, "Mg4：改了 PR 也改的文件");
      assert.equal(checkReleasePr({ baseSha: mg, headSha: head, io: ioOf(repo) }).ok, true, "旧快照下无冲突");
      const out = outputOf(repo);
      const got = run(repo, { PR_HEAD: head, PR_BASE: mg }, out);
      assert.equal(got.status, 1);
      assert.match(got.stderr, /^merge-conflict：/);
      assert.equal(readFileSync(out, "utf8"), "target=" + mg4 + "\n");
    });
    test("R-8（修复 2，发现 2）：判定代码不是 main 当前头里的那份（检出的是事件快照里的旧提交，main 已前进）：拒绝，退出 1，原因 code-not-current；target 仍是 main 的当前头", () => {
      const { repo, mg, head } = advanced("ms-r8");
      const mg2 = repo.squashOnto("main", { "docs/plan.md": "# plan 4\n" }, "Mg2：main 前进，判定脚本也可能变了");
      repo.git("update-ref", "--no-deref", "HEAD", mg);
      assert.equal(repo.rev("HEAD"), mg, "前提：工作区检出的是旧快照");
      const out = outputOf(repo);
      const got = run(repo, { PR_HEAD: head }, out);
      assert.equal(got.status, 1);
      assert.match(got.stderr, /^code-not-current：/);
      assert.equal(readFileSync(out, "utf8"), "target=" + mg2 + "\n");
      // 检出 main 当前头之后同样的命令通过（旧代码不再给新目标签发，新代码可以）。
      repo.git("update-ref", "--no-deref", "HEAD", mg2);
      const again = run(repo, { PR_HEAD: head }, outputOf(repo));
      assert.equal(again.status, 0, again.stderr);
    });
    test("guard.yml 里 decide 的 release-check 一行里不再出现事件快照 $PR_BASE", () => {
      assert.deepEqual(workflowReleaseCheckArgs({ PR_HEAD: "H" }), ["release-check", "H"]);
      assert.throws(() => workflowReleaseCheckArgs({ PR_BASE: "B" }), /没有提供的变量/);
    });
  });
});
