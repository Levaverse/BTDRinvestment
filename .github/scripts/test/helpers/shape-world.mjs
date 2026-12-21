// 合并形状的假世界：给 shape-table.mjs 的每一行造一个假仓库（目标分支、PR 头、squash 合并提交、批准记录）与假接口，
// 再分别用四个消费方跑一遍——守卫（assertFileSet）、预览证据（preview-evidence.mjs 的部署模式入口，子进程里用假 gh）、
// 发布链（releasesThrough）、合并前预演（previewPr）。每个 run* 返回原始结果，由测试按 expect 比对。
// 仓库一律建在夹具根（local/test-fixtures/）下；基础仓库每种世界只造一次，每行复制一份。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertFileSet } from "../../guard.mjs";
import { previewPr } from "../../release-preview.mjs";
import { branchCandidates } from "../../change-classes.mjs";
import { fixtureRoot, removeFixtureDir } from "./fixture-root.mjs";
import { createRepo } from "./fake-repo.mjs";
import { goodConfig, goodDeployment, goodStatus } from "./preview-samples.mjs";
import { runRelease } from "./release-driver.mjs";

export const REPO = "acme/shop";
export const MAINT = "maint-login";
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/";
const hex = (n) => String(n).padStart(40, "c");
const BOOT_HEAD = hex(1);
const PROTECTED_LIST = fileURLToPath(new URL("../../../protected-paths.txt", import.meta.url));
const preload = pathToFileURL(fileURLToPath(new URL("./fake-gh-preload.mjs", import.meta.url))).href;
const previewScript = fileURLToPath(new URL("../../preview-evidence.mjs", import.meta.url));

export const MIGRATIONS = "db/migrations/";
export const EMPTY_APPROVALS = '{"approvals": []}\n';

export const modulesJson = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["**"] },
    { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/page.tsx", "src/features/storefront/**", "db/migrations/*_storefront_*.sql"] },
    { id: "none", dependsOn: ["foundation"], writablePaths: ["src/features/none/**", "db/migrations/*_none_*.sql"] },
  ],
}, null, 2) + "\n";

// 目标分支上"地基已交接"的基础文件。
export function deliveredFiles() {
  return {
    "docs/modules.json": modulesJson,
    "docs/plan.md": "# plan\n",
    // 档位文件：当前运行读不出档位就拒绝（预演、发布链入口、生产迁移），所以"地基已交接"的世界里要有它；默认是两层结构的标准档。
    "docs/tier.md": "tier: standard\n",
    "README.md": "# shop\n",
    "src/lib/database.types.ts": "export type Json = null;\n",
    "src/lib/helper.ts": "export const helper = 1;\n",
    "src/features/storefront/a.ts": "export const a = 1;\n",
    ".github/workflows/guard.yml": "name: guard v1\n",
    ".github/workflows/e2e.yml": "name: e2e v1\n",
    ".github/scripts/trusted-release.mjs": "// v1\n",
    ".ai/bin/old.sh": "#!/bin/sh\n",
    "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n',
    "e2e/acceptance/delivered/storefront.json": '{"delivered":false}\n',
    "e2e/acceptance/delivered/none.json": '{"delivered":false}\n',
    "e2e/acceptance/home.spec.ts": "// label v1\n",
    "e2e/acceptance/checkout.spec.ts": "// label v1\n",
    "e2e/support/check-delivered.ts": "// support v1\n",
    "e2e/fixtures/data.json": '{"a":1}\n',
    "src/app/page.tsx": "export default function Page() { return null; }\n",
    "src/app/layout.tsx": "export default function Layout() { return null; }\n",
    "src/app/globals.css": "body {}\n",
    "DESIGN.md": "# design\n",
    "db/migrations/20260101000000_foundation_schema.sql": "create table t (id int);\n",
  };
}

const seeds = new Map();
const worlds = [];
const scratch = [];

// 测试结束时清掉所有夹具：基础仓库、每行的仓库、预览证据用的临时目录。
export function disposeShapeWorlds() {
  for (const { repo } of seeds.values()) repo.dispose();
  for (const world of worlds) world.repo.dispose();
  for (const dir of scratch) removeFixtureDir(dir);
  seeds.clear();
  worlds.length = 0;
  scratch.length = 0;
}

// 基础仓库（一种世界只造一次）：分支 integration 上 init →（delivered 世界）引导合并；分支 main 在引导合并之上多一份空批准记录。
function seedFor(kind, label) {
  const id = kind + "-" + label;
  if (seeds.has(id)) return seeds.get(id);
  const repo = createRepo("shape-seed-" + id);
  const routes = {};
  const key = (sha) => ({ pulls: "commits/" + sha + "/pulls?per_page=100", statuses: "commits/" + sha + "/statuses?per_page=100" });
  const none = (sha) => {
    routes[key(sha).pulls] = [[]];
    routes[key(sha).statuses] = [[]];
  };
  const init = repo.commit({ "README.md": "init\n" }, "init", "integration");
  none(init);
  let main;
  if (kind === "delivered") {
    const boot = repo.squashOnto("integration", deliveredFiles(), "stage-0");
    routes[key(boot).pulls] = [[{
      number: 1, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: boot, base: { ref: "main" },
      head: { ref: "stage-0", sha: BOOT_HEAD, repo: { full_name: REPO } }, merged_by: { login: MAINT },
    }]];
    routes[key(boot).statuses] = [[]];
    main = repo.squashOnto(boot, { ".github/release-approvals.json": EMPTY_APPROVALS }, "main tip");
  } else {
    // 交接前：只有一份板块表，没有任何交付开关。目标 main 是 init 加板块表。
    main = repo.squashOnto(init, { "docs/modules.json": modulesJson, "docs/tier.md": "tier: standard\n" }, "main tip");
  }
  repo.branch("main", main);
  // origin 就是仓库自己；去掉默认的取回规则，免得 git fetch origin refs/heads/x 顺手改写 refs/remotes/origin/*（发布链读的是它们）。
  repo.git("remote", "add", "origin", repo.dir);
  repo.git("config", "--unset-all", "remote.origin.fetch");
  const seed = { repo, routes };
  seeds.set(id, seed);
  return seed;
}

// 给 PR 头登记齐全的可信证据（guard、verify、e2e、Vercel），与 release-current-cases 的写法一致。
function giveEvidence(routes, head, n) {
  const statuses = [
    { context: "guard", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + (100 + n) },
    { context: "e2e", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + (200 + n) },
    { context: "Vercel", state: "success", creator: { login: "vercel[bot]" } },
  ];
  routes["commits/" + head + "/statuses?per_page=100"] = [statuses];
  routes["commits/" + head + "/check-runs?filter=latest&per_page=100"] = [{
    check_runs: [{ name: "verify", head_sha: head, app: { slug: "github-actions" }, conclusion: "success" }],
  }];
  const run = (id, path, event) => ({ id, path: path + "@refs/heads/main", event, conclusion: "success", repository: { full_name: REPO } });
  routes["actions/runs/" + (100 + n)] = run(100 + n, ".github/workflows/guard.yml", "pull_request_target");
  routes["actions/runs/" + (100 + n) + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "guard-" + head }] }];
  routes["actions/runs/" + (200 + n)] = run(200 + n, ".github/workflows/e2e-status.yml", "workflow_run");
  routes["actions/runs/" + (200 + n) + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "e2e-" + head }] }];
}

// 批准记录的各种状态；undefined 表示 main 上没有这个 PR 的记录。
function approvalRecord(kind, { pr, target, head, tree, paths, migrations }) {
  const record = {
    approvalId: "pr" + pr + "-" + target.slice(0, 12), kind: "foundation-repair", pr, targetSha: target, baseSha: target, headSha: head,
    mergedTree: tree, allowedPaths: [...paths].sort(), migrationMode: migrations ? "foundation-append" : "none",
  };
  if (kind === "stale-target") return { ...record, targetSha: "d".repeat(40), approvalId: "pr" + pr + "-dddddddddddd" };
  if (kind === "wrong-tree") return { ...record, mergedTree: "e".repeat(40) };
  if (kind === "head-changed") return { ...record, headSha: "f".repeat(40) };
  if (kind === "path-missing") return { ...record, allowedPaths: record.allowedPaths.slice(0, -1) };
  return record;
}

// 为一行造世界。label 让并行的进程互不踩夹具目录（shape-row.mjs 传 "<行号>-<进程号>"）。返回 { row, repo, routes, base, number, target, head, merge, ... }。
// seedLabel：基础仓库按它共享（默认与 label 相同；同一进程里造很多世界时给个固定值，省得每个世界重造基础仓库）。
export function buildWorld(row, label = "0", seedLabel = label) {
  const seed = seedFor(row.world ?? "delivered", seedLabel);
  const repo = seed.repo.clone("shape-" + label);
  repo.git("remote", "set-url", "origin", repo.dir);
  const routes = structuredClone(seed.routes);
  const base = row.base ?? "integration";
  const number = row.pr ?? 23;
  // integration 分支始终停在目标 T：squash 合并提交 S 只造提交不移分支（发布链读的 origin/integration 在 runReleaseChain 里临时指向 S）。
  const integrationTip = repo.rev("integration");
  const target = base === "main" ? repo.rev("main") : integrationTip;
  const files = row.files?.after ?? {};
  const world = { row, repo, routes, base, number, target, files, label };
  worlds.push(world);
  if (row.noPr) {
    // 没有 PR 的镜像提交：单父提交，同时在 main 的第一父链上。
    world.merge = repo.squashOnto(integrationTip, files, "mirror");
    repo.branch("main", world.merge);
    repo.setRemote("main", world.merge);
    routes["commits/" + world.merge + "/pulls?per_page=100"] = [[]];
    routes["commits/" + world.merge + "/statuses?per_page=100"] = [[]];
    return world;
  }
  let headMessage = "pr head";
  if (row.sync) {
    // main 同步（2.15）：main 上先有一次改动 Mg（默认就是这次 PR 要同步的内容），PR 头的提交说明里写 Sync-Source。
    // sync.main：main 上实际改的内容（与 PR 不同就造出"内容不同""模式不同""夹带"）；sync.later：Mg 之后 main 又改了一次（来源过期）；
    // sync.source：mg（默认）| off-chain（不在 main 第一父链上的提交）| none | two-lines | bad-format。
    world.mg = repo.squashOnto("main", row.sync.main ?? files, "main change");
    const kind = row.sync.source ?? "mg";
    const source = kind === "off-chain" ? repo.squashOnto(world.mg, row.sync.main ?? files, "side change") : world.mg;
    if (row.sync.later) world.mg2 = repo.squashOnto("main", row.sync.later, "main change again");
    const line = {
      mg: "Sync-Source: " + source, "off-chain": "Sync-Source: " + source, none: "No source here.",
      "two-lines": "Sync-Source: " + source + "\nSync-Source: " + source, "bad-format": "Sync-Source: " + source.slice(0, 12),
    }[kind];
    headMessage = "Sync main\n\n" + line;
    world.syncSource = ["mg", "off-chain"].includes(kind) ? source : undefined;
  }
  world.head = repo.squashOnto(target, files, headMessage);
  repo.git("update-ref", "refs/pull/" + number + "/head", world.head);
  world.merge = row.twoParents ? repo.mergeCommit(integrationTip, world.head, "merge commit", files) : repo.squashOnto(integrationTip, files, "merge");
  world.tree = repo.tree(world.merge);
  const paths = Object.keys(files);
  if (row.approval) {
    const record = approvalRecord(row.approval, {
      pr: number, target, head: world.head, tree: world.tree, paths, migrations: paths.some((path) => path.startsWith(MIGRATIONS)),
    });
    const main = repo.squashOnto("main", { ".github/release-approvals.json": JSON.stringify({ approvals: [record] }, null, 2) + "\n" }, "approval");
    repo.branch("main", main);
    world.record = record;
  }
  repo.setRemote("main", repo.rev("main"));
  const headRepo = row.sameRepo === false ? "fork/shop" : REPO;
  routes["commits/" + world.merge + "/pulls?per_page=100"] = [[{
    number, merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: world.merge, base: { ref: base },
    head: { ref: row.head, sha: world.head, repo: { full_name: headRepo } },
    merged_by: { login: row.mergedByAuthorized === false ? "someone" : MAINT },
  }]];
  routes["commits/" + world.merge + "/statuses?per_page=100"] = [[]];
  giveEvidence(routes, world.head, 10 + (Number.parseInt(label, 10) || 0));
  // 发布链用接口读 PR 头提交的说明（main 同步的来源在里面）。
  routes["commits/" + world.head] = { sha: world.head, commit: { message: repo.git("log", "-1", "--format=%B", world.head).replace(/\n$/, "") } };
  return world;
}

// ───────── 四个消费方 ─────────

// 守卫：真实的 assertFileSet（在夹具仓库里跑 git），受保护清单取模板里的 protected-paths.txt。
export function runGuard(world) {
  const before = process.cwd();
  process.chdir(world.repo.dir);
  try {
    assertFileSet({ base: world.target, head: world.head, baseBranch: world.base, headBranch: world.row.head, list: PROTECTED_LIST });
    return { accepted: true };
  } catch (error) {
    return { accepted: false, message: error.message };
  } finally {
    process.chdir(before);
  }
}

export const guardCandidates = (world) => branchCandidates(world.base, world.row.head);

// 预览证据：真实的部署模式入口，子进程里用假 gh 应答 GitHub 接口。返回 { allowed, outputs }。
export function runPreviewEvidence(world) {
  const dir = join(fixtureRoot(), "shape-gh-" + world.label);
  mkdirSync(dir, { recursive: true });
  scratch.push(dir);
  const sha = world.head;
  const deployment = goodDeployment({ id: 11, sha, ref: world.row.head });
  const routes = {
    "deployments/11": deployment,
    "deployments/11/statuses/21": goodStatus({ id: 21 }),
    ["commits/" + sha + "/pulls?per_page=100"]: [{
      state: "open", head: { sha, ref: world.row.head, repo: { full_name: world.row.sameRepo === false ? "fork/shop" : REPO } }, base: { ref: world.base },
    }],
  };
  writeFileSync(join(dir, "routes.json"), JSON.stringify(routes));
  writeFileSync(join(dir, "event.json"), JSON.stringify({ repository: { full_name: REPO }, deployment: { id: 11, sha }, deployment_status: { id: 21 } }));
  writeFileSync(join(dir, "output.txt"), "");
  const cfg = goodConfig();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, GITHUB_SHA: sha,
    GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_OUTPUT: join(dir, "output.txt"),
    FAKE_GH_ROUTES: join(dir, "routes.json"), FAKE_GH_LOG: join(dir, "calls.log"),
    TEST_VERCEL_PROJECT_ID: cfg.projectId, TEST_VERCEL_DEPLOYMENT_ENV: cfg.env, TEST_VERCEL_ACTOR_ID: cfg.actorId,
    TEST_VERCEL_PROJECT_SLUG: cfg.slug, TEST_VERCEL_PREVIEW_SUFFIX: cfg.suffix, PRODUCTION_ORIGIN: cfg.productionOrigin,
  };
  let allowed = true;
  try {
    execFileSync(process.execPath, ["--import", preload, previewScript, "deployment"], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    allowed = false;
  }
  const outputs = Object.fromEntries(readFileSync(join(dir, "output.txt"), "utf8").split("\n").filter(Boolean).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  return { allowed, outputs };
}

// 发布链：把 squash 合并提交当作 integration 链的最后一个提交，认得出就返回 { ok: true, releases }。
export function runReleaseChain(world) {
  world.repo.setRemote("integration", world.merge);
  return runRelease({ repo: world.repo, routes: world.routes, artifacts: {}, repository: REPO, maintainer: MAINT, target: world.merge });
}

// 合并前预演：真实的 previewPr（目标分支从 origin 重新取，origin 就是夹具仓库自己）。
export function runRehearsal(world, overrides = {}) {
  const row = world.row;
  return previewPr({
    headSha: world.head, baseBranch: world.base, headBranch: row.head, prNumber: world.number, sameRepo: row.sameRepo !== false, ...overrides,
  }, { git: (...args) => world.repo.git(...args) });
}
