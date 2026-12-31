// 表征测试（2.3a 阶段 0）：记录发布链 releasesThrough 在类别表引入之前的现行行为。
// 假仓库 + 假接口，不联网。期望值是改动前的实现跑出来的，后续阶段对"认得出什么、缺什么证据"的改动都必须先改这里并说明理由。
// 阶段 1 的改动（都按计划 2.3a 第 4、7、9 项）：
//   · 无业主的条目由字符串 "none" 改为 null；
//   · 认不出时的报错在 "Unrecognised integration merge <sha>" 之后追加前三条原因（原句保留为前缀）；
//   · 锁定测试勘误、追加式地基迁移两类按 M5-D05=A 开放，原来"现在认不出"的两例改为认得出（见各例说明）；
//   · 报告的合并者必须是维护者或机器账号（原来不查合并者）。
// 2.13 的改动：认不出时的报错在提交号之后加 " (PR #<编号>, branch <分支>, <k> files)"（原句与 ": 原因" 都保留）；releasesThrough 缺省走增量，
//   这里的例子都没有可信的 integration-schema 基点，所以增量回退全量，行为与全量相同（有基点的情形见 release-incremental-cases.mjs）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkEvidence, manual, migrationWindow, verifyE2e } from "../trusted-release.mjs";
import { fakeIo, holdingOrigin } from "./helpers/fake-api.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { runRelease } from "./helpers/release-driver.mjs";
import { giveReview } from "./helpers/review-fixture.mjs";
import { approvalRecordFor, printApproval } from "../release-preview.mjs";

const REPO = "acme/shop";
const MAINT = "maint-login";
const RUN_URL = "https://github.com/" + REPO + "/actions/runs/";
const hex = (n) => String(n).padStart(40, "c");
const BOOT_HEAD = hex(1);

// 迁移器在假 pg 上的运行（与 production-recheck-cases.mjs 同一套驱动）：返回 { ok, message?, log }。
const registerFakePg = pathToFileURL(fileURLToPath(new URL("./helpers/fake-pg-register.mjs", import.meta.url))).href;
const migrateDriver = fileURLToPath(new URL("./helpers/migrate-driver.mjs", import.meta.url));
function migrateInChild(input, cwd) {
  const output = execFileSync(process.execPath, ["--import", registerFakePg, migrateDriver], {
    cwd, input: JSON.stringify(input), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return JSON.parse(output.trim().split("\n").at(-1));
}

const modulesJson = JSON.stringify({
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/**"] },
    { id: "storefront", dependsOn: ["foundation"], writablePaths: ["src/app/page.tsx", "src/features/storefront/**", "db/migrations/*_storefront_*.sql"] },
    { id: "none", dependsOn: ["foundation"], writablePaths: ["src/features/none/**", "db/migrations/*_none_*.sql"] },
  ],
}, null, 2) + "\n";

const SKIN_PATHS = ["DESIGN.md", "src/app/globals.css", "src/app/layout.tsx", "src/app/page.tsx"];
const worlds = [];
after(() => worlds.forEach((world) => world.repo.dispose()));

// 一个"集成链"：init → 引导合并（stage-0）→ 之后各次合并。每次合并由 merge() 造提交、登记 PR 与证据。
function newWorld(repo, routes) {
  let counter = 1;
  const pullsKey = (sha) => "commits/" + sha + "/pulls?per_page=100";
  const statusesKey = (sha) => "commits/" + sha + "/statuses?per_page=100";

  const w = {
    repo,
    routes,
    artifacts: {},
    setPulls(sha, prs) {
      routes[pullsKey(sha)] = [prs];
      // 合并提交自己的状态默认没有 integration-schema
      if (!routes[statusesKey(sha)]) routes[statusesKey(sha)] = [[]];
    },
    // 登记 PR（commits/<sha>/pulls 的一项）
    pr({ sha, number, base = "integration", head, headSha, mergedBy = MAINT, headRepo = REPO, mergedAt = "2026-01-02T00:00:00Z" }) {
      const value = {
        number, merged_at: mergedAt, merge_commit_sha: sha, base: { ref: base },
        head: { ref: head, sha: headSha, repo: { full_name: headRepo } },
      };
      if (mergedBy) value.merged_by = { login: mergedBy };
      return value;
    },
    // 给 PR 头登记证据；每个字段都可单独改坏
    evidence(head, n, { guard = {}, verify = {}, e2e = {}, vercel = {} } = {}) {
      const g = {
        present: true, creator: "github-actions[bot]", state: "success", runId: 100 + n,
        path: ".github/workflows/guard.yml", event: "pull_request_target", conclusion: "success", artifact: true, ...guard,
      };
      const e = {
        present: true, creator: "github-actions[bot]", state: "success", runId: 200 + n,
        path: ".github/workflows/e2e-status.yml", event: "workflow_run", conclusion: "success", artifact: true, ...e2e,
      };
      const v = { present: true, creator: "vercel[bot]", state: "success", ...vercel };
      const statuses = [];
      if (g.present) statuses.push({ context: "guard", state: g.state, creator: { login: g.creator }, target_url: RUN_URL + g.runId });
      if (e.present) statuses.push({ context: "e2e", state: e.state, creator: { login: e.creator }, target_url: RUN_URL + e.runId });
      if (v.present) statuses.push({ context: "Vercel", state: v.state, creator: { login: v.creator } });
      routes[statusesKey(head)] = [statuses];
      const checks = verify === false ? null : { name: "verify", head_sha: head, app: { slug: "github-actions" }, conclusion: "success", ...verify };
      routes["commits/" + head + "/check-runs?filter=latest&per_page=100"] = [{ check_runs: checks ? [checks] : [] }];
      routes["actions/runs/" + g.runId] = { id: g.runId, path: g.path + "@refs/heads/main", event: g.event, conclusion: g.conclusion, repository: { full_name: REPO } };
      routes["actions/runs/" + g.runId + "/artifacts?per_page=100"] = [{ artifacts: g.artifact ? [{ name: "guard-" + head }] : [] }];
      routes["actions/runs/" + e.runId] = { id: e.runId, path: e.path + "@refs/heads/main", event: e.event, conclusion: e.conclusion, repository: { full_name: REPO } };
      routes["actions/runs/" + e.runId + "/artifacts?per_page=100"] = [{ artifacts: e.artifact ? [{ name: "e2e-" + head }] : [] }];
    },
    // 在集成链上造一次 squash 合并，登记 PR 与（可选）证据。返回 { sha, head }。
    merge({ branch, files, mergedBy = MAINT, headRepo = REPO, base = "integration", evidence = {}, headSha, noEvidence = false, message }) {
      counter += 1;
      const head = headSha ?? hex(counter);
      const sha = repo.squashOnto("integration", files, message ?? ("merge " + branch));
      w.setPulls(sha, [w.pr({ sha, number: 10 + counter, base, head: branch, headSha: head, mergedBy, headRepo })]);
      if (!noEvidence) w.evidence(head, counter, evidence);
      return { sha, head, number: 10 + counter };
    },
    // 给合并提交本身登记 integration-schema 状态（可信时整组头证据都不用查）
    schemaStatus(sha, { creator = "github-actions[bot]", state = "success", runId = 900, path = ".github/workflows/migrate-integration.yml", event = "workflow_run", branch = "main", conclusion = "success" } = {}) {
      routes[statusesKey(sha)] = [[{ context: "integration-schema", state, creator: { login: creator }, target_url: RUN_URL + runId }]];
      routes["actions/runs/" + runId] = { id: runId, repository: { full_name: REPO }, head_branch: branch, event, path: path + "@refs/heads/main", conclusion };
    },
    run({ machine } = {}) {
      const target = repo.rev("integration");
      repo.setRemote("integration", target);
      return runRelease({ repo, routes, artifacts: w.artifacts, repository: REPO, maintainer: MAINT, machine, target });
    },
  };

  return w;
}

// 基础历史（init → 引导合并）只造一次，每个测试复制一份。
let seed;
function world(name) {
  if (!seed) {
    const repo = createRepo("rel-seed");
    seed = newWorld(repo, {});
    // init（没有 PR，被发布链跳过）→ 引导合并
    const init = repo.commit({ "README.md": "init\n" }, "init", "integration");
    seed.setPulls(init, []);
    seed.boot = repo.squashOnto("integration", {
      "docs/modules.json": modulesJson,
      "src/lib/database.types.ts": "export type Json = null;\n",
      ".github/workflows/guard.yml": "name: guard v1\n",
      ".github/scripts/trusted-release.mjs": "// v1\n",
      "e2e/acceptance/delivered/foundation.json": '{"delivered":true}\n',
      "e2e/acceptance/delivered/storefront.json": '{"delivered":false}\n',
      "src/app/page.tsx": "export default function Page() { return null; }\n",
      "DESIGN.md": "# design\n",
      "src/app/globals.css": "body {}\n",
      "src/app/layout.tsx": "export default function Layout() { return null; }\n",
      "db/migrations/20260101000000_foundation_schema.sql": "create table t (id int);\n",
      "e2e/acceptance/home.spec.ts": "// label v1\n",
    }, "stage-0");
    seed.setPulls(seed.boot, [seed.pr({ sha: seed.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD })]);
    worlds.push(seed);
  }
  const w = newWorld(seed.repo.clone(name), structuredClone(seed.routes));
  w.boot = seed.boot;
  worlds.push(w);
  return w;
}

const bootRelease = (w) => ({ sha: w.boot, owner: "foundation", reviewedSha: BOOT_HEAD });
// 审查附件过了 90 天：运行里还列着它（expired 为真），内容下载不到。runId 同 giveReview 的默认值（700 + PR 号）。
const expireReview = (w, pr, head, runId = 700 + pr) => {
  w.routes["actions/runs/" + runId + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "review-" + head, expired: true }, { name: "receipt-" + head, expired: true }] }];
  delete w.artifacts[runId + "/review-" + head];
};
const ok = (...releases) => ({ ok: true, releases });
const fail = (message) => ({ ok: false, message });
// 原句 "Unrecognised integration merge <sha>" 是前缀；阶段 1 起后面可以跟 ": " 与前三条原因；2.13 起提交号之后先有 " (PR #<编号>, branch <分支>, <k> files)"。
function assertUnrecognised(result, sha) {
  assert.equal(result.ok, false);
  const prefix = "Unrecognised integration merge " + sha;
  assert.ok(result.message.startsWith(prefix), result.message);
  assert.match(result.message.slice(prefix.length), /^ \(PR #\d+, branch [^,]+, \d+ files\)(?:: |$)/, result.message);
  return result.message;
}
const missingGuard = (head) => fail("Missing trusted guard and verify on " + head);
const missingE2e = (head) => fail("Missing trusted E2E or Vercel result on " + head);
const moduleFiles = { "src/features/storefront/a.ts": "export const a = 1;\n" };

describe("发布链现行行为：引导合并", () => {
  test("引导 stage-0 合并单独成链", () => {
    const w = world("rel-boot");
    assert.deepEqual(w.run(), ok(bootRelease(w)));
  });
  test("引导 PR 不是维护者合并", () => {
    const w = world("rel-boot-other");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD, mergedBy: "someone" })]);
    assert.deepEqual(w.run(), fail("The maintainer or the machine account must merge the bootstrap stage-0 PR"));
  });
  test("引导 PR 头来自别的仓库", () => {
    const w = world("rel-boot-fork");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD, headRepo: "fork/shop" })]);
    assert.deepEqual(w.run(), fail("The maintainer or the machine account must merge the bootstrap stage-0 PR"));
  });
  test("引导 PR 没带 merged_by 时再查 pulls/<n>（维护者）", () => {
    const w = world("rel-boot-lookup");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD, mergedBy: null })]);
    w.routes["pulls/1"] = { merged_by: { login: MAINT } };
    assert.deepEqual(w.run(), ok(bootRelease(w)));
  });
  test("引导 PR 没带 merged_by 时再查 pulls/<n>（别人）", () => {
    const w = world("rel-boot-lookup-other");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD, mergedBy: null })]);
    w.routes["pulls/1"] = { merged_by: { login: "someone" } };
    assert.deepEqual(w.run(), fail("The maintainer or the machine account must merge the bootstrap stage-0 PR"));
  });
  // 手册 E2 动作 9：各档位都由机器账号经合并入口合地基；发布链认它要头上有可信审查和 verify、guard、e2e、Vercel 四项（BOOTSTRAP_CHECKS）。
  const machineBoot = (w, { review = true, evidence = {} } = {}) => {
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "main", head: "stage-0", headSha: BOOT_HEAD, mergedBy: "robot" })]);
    w.evidence(BOOT_HEAD, 1, evidence);
    if (review) giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: 1, head: BOOT_HEAD });
  };
  test("引导 PR 由机器账号合并、头上有可信审查和四项检查：认出", () => {
    const w = world("rel-boot-machine");
    machineBoot(w);
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w)));
  });
  test("引导 PR 由机器账号合并但头上没有审查：拒绝", () => {
    const w = world("rel-boot-machine-no-review");
    machineBoot(w, { review: false });
    assert.deepEqual(w.run({ machine: "robot" }), fail("Missing trusted independent review on " + BOOT_HEAD));
  });
  test("引导 PR 由机器账号合并、有审查但 e2e 不在：拒绝", () => {
    const w = world("rel-boot-machine-no-e2e");
    machineBoot(w, { evidence: { e2e: { present: false } } });
    assert.deepEqual(w.run({ machine: "robot" }), fail("Missing trusted E2E or Vercel result on " + BOOT_HEAD));
  });
  test("引导 PR 由机器账号合并、审查附件已过期，但引导提交上有可信的 integration-schema：认出（全量重放不因附件过期失败）", () => {
    const w = world("rel-boot-machine-expired");
    machineBoot(w);
    expireReview(w, 1, BOOT_HEAD);
    w.schemaStatus(w.boot);
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w)));
  });
  test("引导 PR 由机器账号合并、审查附件已过期、引导提交上没有可信的 integration-schema：拒绝", () => {
    const w = world("rel-boot-machine-expired-unvouched");
    machineBoot(w);
    expireReview(w, 1, BOOT_HEAD);
    assert.deepEqual(w.run({ machine: "robot" }), fail("Missing trusted independent review on " + BOOT_HEAD));
  });
  test("机器账号没登记（MACHINE_GITHUB_LOGIN 没设）时，同一个合并者算别人：拒绝", () => {
    const w = world("rel-boot-machine-unset");
    machineBoot(w);
    assert.deepEqual(w.run(), fail("The maintainer or the machine account must merge the bootstrap stage-0 PR"));
  });
  test("链上找不到 stage-0 合并", () => {
    const w = world("rel-no-boot");
    w.setPulls(w.boot, []);
    assert.deepEqual(w.run(), fail("Cannot identify reviewed integration baseline"));
  });
  test("目标为 integration 的 stage-0 PR 不算引导", () => {
    const w = world("rel-boot-wrong-base");
    w.setPulls(w.boot, [w.pr({ sha: w.boot, number: 1, base: "integration", head: "stage-0", headSha: BOOT_HEAD })]);
    assert.deepEqual(w.run(), fail("Cannot identify reviewed integration baseline"));
  });
});

describe("发布链现行行为：板块合并", () => {
  test("板块 squash，证据齐", () => {
    const w = world("rel-module-ok");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  test("fix/<板块>-<n> 也按该板块认", () => {
    const w = world("rel-module-fix");
    const m = w.merge({ branch: "fix/storefront-2", files: moduleFiles });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  test("两次合并按链上顺序发布", () => {
    const w = world("rel-two");
    const first = w.merge({ branch: "module/storefront", files: moduleFiles });
    const second = w.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" } });
    assert.deepEqual(w.run(), ok(
      bootRelease(w),
      { sha: first.sha, owner: "storefront", typeSync: false },
      { sha: second.sha, owner: null, typeSync: false },
    ));
  });
  test("缺 e2e 状态", () => {
    const w = world("rel-no-e2e");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { e2e: { present: false } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("缺 Vercel 状态", () => {
    const w = world("rel-no-vercel");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { vercel: { present: false } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("Vercel 状态不是 vercel[bot] 创建的", () => {
    const w = world("rel-vercel-forged");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { vercel: { creator: "someone" } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("e2e 状态不是 success", () => {
    const w = world("rel-e2e-failed");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { e2e: { state: "failure" } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("e2e 状态的运行路径不是 e2e-status.yml", () => {
    const w = world("rel-e2e-path");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { e2e: { path: ".github/workflows/other.yml" } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("e2e 运行缺 e2e-<头> 产物", () => {
    const w = world("rel-e2e-artifact");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { e2e: { artifact: false } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("缺 verify 检查", () => {
    const w = world("rel-no-verify");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { verify: false } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("verify 检查不是 github-actions 应用发的", () => {
    const w = world("rel-verify-app");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { verify: { app: { slug: "someone-else" } } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("verify 检查属于别的提交", () => {
    const w = world("rel-verify-head");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { verify: { head_sha: hex(999) } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("verify 检查没成功", () => {
    const w = world("rel-verify-failed");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { verify: { conclusion: "failure" } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("PR 头提交号不是完整 SHA", () => {
    const w = world("rel-bad-head");
    w.merge({ branch: "module/storefront", files: moduleFiles, headSha: "abc123", noEvidence: true });
    assert.deepEqual(w.run(), fail("Missing reviewed pull request head"));
  });
  test("板块合并的 PR 头来自别的仓库", () => {
    const w = world("rel-module-fork");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, headRepo: "fork/shop" });
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + m.sha));
  });
  test("目标为 main 的板块 PR 不被认作集成合并", () => {
    const w = world("rel-module-base-main");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, base: "main" });
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + m.sha));
  });
  test("未登记的板块名", () => {
    const w = world("rel-module-ghost");
    const m = w.merge({ branch: "module/ghost", files: moduleFiles });
    assertUnrecognised(w.run(), m.sha);
  });
  test("板块合并里含本板块开关 false→true", () => {
    const w = world("rel-module-flag");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "e2e/acceptance/delivered/storefront.json": '{"delivered":true}\n' } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  test("板块合并里含本板块迁移", () => {
    const w = world("rel-module-migration");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "db/migrations/20260102000000_storefront_add.sql": "create table s (id int);\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  test("板块合并里含本板块拥有的共享入口", () => {
    const w = world("rel-module-shared");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "src/app/page.tsx": "export default function Page() { return 1; }\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  test("发布链不重查板块路径（越界文件由守卫把关）", () => {
    const w = world("rel-module-outside");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "docs/other.md": "x\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
});

describe("发布链现行行为：伪造证据", () => {
  test("guard 状态不是 github-actions[bot] 创建的", () => {
    const w = world("rel-guard-creator");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { creator: "someone" } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("guard 状态的运行路径不是 guard.yml", () => {
    const w = world("rel-guard-path");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { path: ".github/workflows/other.yml" } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("运行存在但缺 guard-<头> 产物", () => {
    const w = world("rel-guard-artifact");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { artifact: false } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("guard 状态不是 success", () => {
    const w = world("rel-guard-state");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { state: "failure" } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("guard 运行的事件不是 pull_request_target", () => {
    const w = world("rel-guard-event");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { event: "pull_request" } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
  test("没有 guard 状态", () => {
    const w = world("rel-guard-missing");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { present: false } } });
    assert.deepEqual(w.run(), missingGuard(m.head));
  });
});

describe("发布链现行行为：合并提交已有可信 integration-schema 时整组头证据跳过", () => {
  test("可信 integration-schema：不再查头上的证据", () => {
    const w = world("rel-schema-trusted");
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, noEvidence: true });
    w.schemaStatus(m.sha);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "storefront", typeSync: false }));
  });
  for (const [id, name, options] of [
    ["creator", "integration-schema 的创建者不对", { creator: "someone" }],
    ["path", "integration-schema 的运行路径不对", { path: ".github/workflows/other.yml" }],
    ["branch", "integration-schema 的运行不在 main 上", { branch: "integration" }],
    ["event", "integration-schema 的运行事件不对", { event: "push" }],
    ["conclusion", "integration-schema 的运行没成功", { conclusion: "failure" }],
    ["state", "integration-schema 状态不是 success", { state: "failure" }],
  ]) {
    test(name + "：回到查头上的证据", () => {
      const w = world("rel-schema-" + id);
      const m = w.merge({ branch: "module/storefront", files: moduleFiles, evidence: { guard: { present: false } } });
      w.schemaStatus(m.sha, options);
      assert.deepEqual(w.run(), missingGuard(m.head));
    });
  }
});

describe("发布链现行行为：报告、装潢、类型同步", () => {
  test("报告分支（需要 guard 与 e2e 证据）", () => {
    const w = world("rel-report");
    const m = w.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("报告分支缺 e2e", () => {
    const w = world("rel-report-no-e2e");
    const m = w.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" }, evidence: { e2e: { present: false } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("报告分支日期格式不对", () => {
    const w = world("rel-report-name");
    const m = w.merge({ branch: "report/2026-1-2", files: { "docs/run-report.md": "# r\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("装潢分支改四个文件（维护者合并，免 guard）", () => {
    const w = world("rel-skin-four");
    const files = Object.fromEntries(SKIN_PATHS.map((path) => [path, "changed " + path + "\n"]));
    const m = w.merge({ branch: "skin/glow", files, evidence: { guard: { present: false } } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("装潢分支改五个文件", () => {
    const w = world("rel-skin-five");
    const files = Object.fromEntries([...SKIN_PATHS, "README.md"].map((path) => [path, "changed " + path + "\n"]));
    const m = w.merge({ branch: "skin/glow", files, evidence: { guard: { present: false } } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("装潢分支不是维护者合并", () => {
    const w = world("rel-skin-other");
    const files = Object.fromEntries(SKIN_PATHS.map((path) => [path, "changed " + path + "\n"]));
    const m = w.merge({ branch: "skin/glow", files, mergedBy: "someone", evidence: { guard: { present: false } } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("装潢分支缺 e2e 仍被拒", () => {
    const w = world("rel-skin-no-e2e");
    const files = Object.fromEntries(SKIN_PATHS.map((path) => [path, "changed " + path + "\n"]));
    const m = w.merge({ branch: "skin/glow", files, evidence: { guard: { present: false }, e2e: { present: false } } });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("类型同步 fix/foundation-<n>：只改 database.types.ts，免头证据", () => {
    const w = world("rel-typesync");
    const m = w.merge({ branch: "fix/foundation-3", files: { "src/lib/database.types.ts": "export type Json = string;\n" }, noEvidence: true });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: true }));
  });
  test("类型同步不是维护者合并", () => {
    const w = world("rel-typesync-other");
    const m = w.merge({ branch: "fix/foundation-3", files: { "src/lib/database.types.ts": "export type Json = string;\n" }, mergedBy: "someone", noEvidence: true });
    assertUnrecognised(w.run(), m.sha);
  });
  test("类型同步多改一个文件", () => {
    const w = world("rel-typesync-extra");
    const m = w.merge({ branch: "fix/foundation-3", files: { "src/lib/database.types.ts": "export type Json = string;\n", "src/lib/x.ts": "x\n" }, noEvidence: true });
    assertUnrecognised(w.run(), m.sha);
  });
  test("类型同步编号为 0", () => {
    const w = world("rel-typesync-zero");
    const m = w.merge({ branch: "fix/foundation-0", files: { "src/lib/database.types.ts": "export type Json = string;\n" }, noEvidence: true });
    assertUnrecognised(w.run(), m.sha);
  });
  test("fix/foundation-<n> 改了别的文件（没有批准记录）", () => {
    const w = world("rel-foundation-other");
    const m = w.merge({ branch: "fix/foundation-4", files: { "src/lib/x.ts": "x\n" } });
    const message = assertUnrecognised(w.run(), m.sha);
    assert.match(message, /foundation-repair：没有这个 PR 的批准记录/);
  });
  // 阶段 1（M5-D05=A）：追加式地基迁移按类别认。原来这一例是"现在没有可通过的路径"。
  test("fix/foundation-<n> 追加一份 <时间戳>_foundation_<名>.sql 迁移：认作地基迁移，业主 foundation", () => {
    const w = world("rel-foundation-migration");
    const m = w.merge({ branch: "fix/foundation-5", files: { "db/migrations/20260103000000_foundation_more.sql": "create table u (id int);\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "foundation", typeSync: false }));
  });
  test("追加式地基迁移缺 e2e 仍被拒（免 guard，不免 e2e）", () => {
    const w = world("rel-foundation-migration-no-e2e");
    const m = w.merge({
      branch: "fix/foundation-5", files: { "db/migrations/20260103000000_foundation_more.sql": "create table u (id int);\n" },
      evidence: { guard: { present: false }, e2e: { present: false } },
    });
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("追加式地基迁移不是维护者合并", () => {
    const w = world("rel-foundation-migration-other");
    const m = w.merge({
      branch: "fix/foundation-5", files: { "db/migrations/20260103000000_foundation_more.sql": "create table u (id int);\n" }, mergedBy: "someone",
    });
    assertUnrecognised(w.run(), m.sha);
  });
  for (const [id, name, file, content] of [
    ["schema", "<时间戳>_foundation_schema.sql 名字", "20260103000000_foundation_schema.sql", "create table u (id int);\n"],
    ["owner", "业主不是 foundation 的迁移", "20260103000000_storefront_more.sql", "create table u (id int);\n"],
    ["dup", "时间戳与已有迁移重复", "20260101000000_foundation_more.sql", "create table u (id int);\n"],
    ["modify", "修改已有迁移", "20260101000000_foundation_schema.sql", "create table t (id int, x int);\n"],
  ]) {
    test("追加式地基迁移的反例：" + name, () => {
      const w = world("rel-foundation-migration-bad-" + id);
      const m = w.merge({ branch: "fix/foundation-5", files: { ["db/migrations/" + file]: content } });
      assertUnrecognised(w.run(), m.sha);
    });
  }
  test("追加式地基迁移夹带别的文件：不属此类", () => {
    const w = world("rel-foundation-migration-extra");
    const m = w.merge({
      branch: "fix/foundation-5", files: { "db/migrations/20260103000000_foundation_more.sql": "create table u (id int);\n", "src/lib/x.ts": "x\n" },
    });
    assertUnrecognised(w.run(), m.sha);
  });
  // 阶段 1（M5-D05=A）：锁定测试勘误按类别认。原来这一例是"现在认不出"：新增 spec 文件（状态 A）仍不是勘误，修改已有 spec（状态 M）才是。
  test("锁定验收的勘误：新增 spec 文件（状态 A）不是勘误", () => {
    const w = world("rel-foundation-erratum-added");
    const m = w.merge({ branch: "fix/foundation-6", files: { "e2e/acceptance/other.spec.ts": "// label\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("锁定验收的勘误：修改已有 spec 的一个字面量，认作勘误", () => {
    const w = world("rel-foundation-erratum");
    const m = w.merge({ branch: "fix/foundation-6", files: { "e2e/acceptance/home.spec.ts": "// label v2\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("锁定验收的勘误：不是维护者合并", () => {
    const w = world("rel-foundation-erratum-other");
    const m = w.merge({ branch: "fix/foundation-6", files: { "e2e/acceptance/home.spec.ts": "// label v2\n" }, mergedBy: "someone" });
    assertUnrecognised(w.run(), m.sha);
  });
  test("锁定验收的勘误：改交付开关、改测试基础设施都不属勘误", () => {
    const w = world("rel-foundation-erratum-flag");
    const flag = w.merge({ branch: "fix/foundation-6", files: { "e2e/acceptance/delivered/storefront.json": '{"delivered":true}\n' } });
    assertUnrecognised(w.run(), flag.sha);
    const w2 = world("rel-foundation-erratum-support");
    const support = w2.merge({ branch: "fix/foundation-6", files: { "e2e/support/check.ts": "x\n" } });
    assertUnrecognised(w2.run(), support.sha);
  });
  test("锁定验收的勘误：改文件模式 100644→100755 不属勘误", () => {
    const w = world("rel-foundation-erratum-mode");
    w.repo.setExecutable("e2e/acceptance/home.spec.ts");
    const m = w.merge({ branch: "fix/foundation-6", files: { "e2e/acceptance/home.spec.ts": "// label v1\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("未知分支名", () => {
    const w = world("rel-unknown-branch");
    const m = w.merge({ branch: "feature/x", files: moduleFiles });
    assertUnrecognised(w.run(), m.sha);
  });
  test("sync/main-<n> 同步合并：PR 头提交的说明里没有 Sync-Source，认不出（main-sync 自 2.15 起开放；有来源的正反例见 main-sync-cases.mjs）", () => {
    const w = world("rel-main-sync");
    const m = w.merge({ branch: "sync/main-7", files: { ".github/workflows/ci.yml": "name: ci\n" } });
    w.routes["commits/" + m.head] = { sha: m.head, commit: { message: "Sync main\n\nNo source here.\n" } };
    assert.match(assertUnrecognised(w.run(), m.sha), /main-sync：PR 头提交的说明里没有唯一一行 Sync-Source/);
  });
});

describe("发布链现行行为：镜像提交与合并形状", () => {
  const mirrorFiles = { ".github/workflows/guard.yml": "name: guard v2\n", ".github/scripts/trusted-release.mjs": "// v2\n" };
  test("两个固定文件的镜像提交（同时在 main 第一父链上）", () => {
    const w = world("rel-mirror");
    const mirror = w.repo.squashOnto("integration", mirrorFiles, "mirror");
    w.setPulls(mirror, []);
    w.repo.setRemote("main", mirror);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: mirror, owner: null }));
  });
  test("镜像提交不在 main 第一父链上", () => {
    const w = world("rel-mirror-off-main");
    const mirror = w.repo.squashOnto("integration", mirrorFiles, "mirror");
    w.setPulls(mirror, []);
    w.repo.setRemote("main", w.boot);
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + mirror));
  });
  test("镜像提交多改一个文件", () => {
    const w = world("rel-mirror-extra");
    const mirror = w.repo.squashOnto("integration", { ...mirrorFiles, "README.md": "x\n" }, "mirror");
    w.setPulls(mirror, []);
    w.repo.setRemote("main", mirror);
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + mirror));
  });
  test("两父合并提交", () => {
    const w = world("rel-two-parents");
    const side = w.repo.squashOnto("integration", { "x.txt": "1\n" }, "side");
    w.repo.branch("side", side);
    w.repo.branch("integration", w.boot);
    const merge = w.repo.mergeCommit("integration", "side", "merge side", moduleFiles);
    w.setPulls(merge, [w.pr({ sha: merge, number: 40, head: "module/storefront", headSha: hex(40) })]);
    w.evidence(hex(40), 40);
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + merge));
  });
  test("没有 PR 的普通提交（不是镜像）", () => {
    const w = world("rel-no-pr");
    const plain = w.repo.squashOnto("integration", { "README.md": "plain\n" }, "plain");
    w.setPulls(plain, []);
    assert.deepEqual(w.run(), fail("Expected a single squash-merged pull request for " + plain));
  });
});

describe("发布链（阶段 1）：报告的合并者与板块夹带文件", () => {
  const reportFiles = { "docs/run-report.md": "# r\n" };
  test("报告分支不是维护者、也不是机器账号合并", () => {
    const w = world("rel-report-other");
    const m = w.merge({ branch: "report/2026-01-02", files: reportFiles, mergedBy: "someone" });
    assertUnrecognised(w.run({ machine: "robot" }), m.sha);
  });
  test("报告分支由机器账号合并（MACHINE_GITHUB_LOGIN），没有审查状态也认", () => {
    const w = world("rel-report-machine");
    const m = w.merge({ branch: "report/2026-01-02", files: reportFiles, mergedBy: "robot" });
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("没有设 MACHINE_GITHUB_LOGIN 时机器账号不被认", () => {
    const w = world("rel-report-machine-unset");
    const m = w.merge({ branch: "report/2026-01-02", files: reportFiles, mergedBy: "robot" });
    assertUnrecognised(w.run(), m.sha);
  });
  test("机器账号合并的报告头上缺 e2e 仍被拒", () => {
    const w = world("rel-report-machine-no-e2e");
    const m = w.merge({ branch: "report/2026-01-02", files: reportFiles, mergedBy: "robot", evidence: { e2e: { present: false } } });
    assert.deepEqual(w.run({ machine: "robot" }), missingE2e(m.head));
  });
  test("报告分支夹带别的文件：不属此类", () => {
    const w = world("rel-report-extra");
    const m = w.merge({ branch: "report/2026-01-02", files: { ...reportFiles, "src/a.ts": "x\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("装潢分支由机器账号合并：没有可信审查就不认（机器账号要带可信审查，阶段 4）", () => {
    const w = world("rel-skin-machine");
    const files = Object.fromEntries(SKIN_PATHS.map((path) => [path, "changed " + path + "\n"]));
    const m = w.merge({ branch: "skin/glow", files, mergedBy: "robot", evidence: { guard: { present: false } } });
    assertUnrecognised(w.run({ machine: "robot" }), m.sha);
  });
  test("板块合并夹带 docs/waivers.md：不属普通板块", () => {
    const w = world("rel-module-waivers");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "docs/waivers.md": "x\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("板块合并夹带破坏性迁移文件：不属普通板块", () => {
    const w = world("rel-module-destructive");
    const m = w.merge({ branch: "module/storefront", files: { ...moduleFiles, "db/migrations/20260102000000_storefront_destructive_drop.sql": "-- destructive: v1\n" } });
    assertUnrecognised(w.run(), m.sha);
  });
  test("名叫 none 的板块带自己的迁移：照常认（无业主已改用 null，不再占用 none）", () => {
    const w = world("rel-module-none");
    const m = w.merge({ branch: "module/none", files: { "src/features/none/a.ts": "x\n", "db/migrations/20260102000000_none_add.sql": "create table n (id int);\n" } });
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "none", typeSync: false }));
  });
});

describe("发布链（阶段 1）：地基修订按批准记录认", () => {
  const prNumber = (w, m) => w.routes["commits/" + m.sha + "/pulls?per_page=100"][0][0].number;
  // 在 origin/main 上放一份 release-approvals.json（假仓库里造一个提交并指给 refs/remotes/origin/main）。
  function publish(w, records, text) {
    const sha = w.repo.commit({ ".github/release-approvals.json": text ?? JSON.stringify({ approvals: records }) + "\n" }, "approvals", "approvals-main");
    w.repo.setRemote("main", sha);
  }
  function record(w, m, overrides = {}) {
    const target = w.repo.git("rev-parse", m.sha + "^").trim();
    const number = prNumber(w, m);
    return {
      approvalId: "pr" + number + "-" + target.slice(0, 12), kind: "foundation-repair", pr: number, targetSha: target, baseSha: target,
      headSha: m.head, mergedTree: w.repo.tree(m.sha), allowedPaths: ["src/lib/x.ts"], migrationMode: "none", ...overrides,
    };
  }
  const files = { "src/lib/x.ts": "x\n" };

  test("有与目标、树、头、路径都相符的记录：认作地基修订（无业主）", () => {
    const w = world("rel-repair-ok");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [record(w, m)]);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("同一个 PR 有两条记录（旧目标一条、当前目标一条）：取目标相符的那条", () => {
    const w = world("rel-repair-two");
    const m = w.merge({ branch: "fix/foundation-4", files });
    const current = record(w, m);
    publish(w, [record(w, m, { approvalId: "old", targetSha: hex(77) }), current]);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("记录绑定的目标已过期", () => {
    const w = world("rel-repair-stale");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [record(w, m, { targetSha: hex(77) })]);
    assert.match(assertUnrecognised(w.run(), m.sha), /foundation-repair：批准记录绑定的目标已过期/);
  });
  test("记录里的头与 PR 头不符", () => {
    const w = world("rel-repair-head");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [record(w, m, { headSha: hex(88) })]);
    assertUnrecognised(w.run(), m.sha);
  });
  test("记录里的树与合并提交不符", () => {
    const w = world("rel-repair-tree");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [record(w, m, { mergedTree: hex(99) })]);
    assertUnrecognised(w.run(), m.sha);
  });
  test("记录的 allowedPaths 比实际改动少一个", () => {
    const w = world("rel-repair-paths");
    const m = w.merge({ branch: "fix/foundation-4", files: { ...files, "src/lib/y.ts": "y\n" } });
    publish(w, [record(w, m)]);
    assertUnrecognised(w.run(), m.sha);
  });
  test("改了 .github 下的文件：记录写不进 .github 路径，所以不属地基修订", () => {
    const w = world("rel-repair-github");
    const m = w.merge({ branch: "fix/foundation-4", files: { ...files, ".github/workflows/ci.yml": "name: ci\n" } });
    publish(w, [record(w, m)]);
    assert.match(assertUnrecognised(w.run(), m.sha), /foundation-repair：\.github\/\*\*、\.ai\/\*\* 只能先改 main/);
  });
  test("改动里有迁移而记录是 migrationMode none", () => {
    const w = world("rel-repair-migration-none");
    const m = w.merge({ branch: "fix/foundation-4", files: { ...files, "db/migrations/20260103000000_foundation_more.sql": "create table u (id int);\n" } });
    publish(w, [record(w, m, { allowedPaths: ["src/lib/x.ts", "db/migrations/20260103000000_foundation_more.sql"] })]);
    assertUnrecognised(w.run(), m.sha);
  });
  test("记录是 foundation-append、迁移合规：业主 foundation", () => {
    const w = world("rel-repair-migration-append");
    const paths = ["src/lib/x.ts", "db/migrations/20260103000000_foundation_more.sql"];
    const m = w.merge({ branch: "fix/foundation-4", files: { ...files, [paths[1]]: "create table u (id int);\n" } });
    publish(w, [record(w, m, { allowedPaths: paths, migrationMode: "foundation-append" })]);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: "foundation", typeSync: false }));
  });
  test("有记录但不是维护者合并", () => {
    const w = world("rel-repair-other");
    const m = w.merge({ branch: "fix/foundation-4", files, mergedBy: "someone" });
    publish(w, [record(w, m)]);
    assertUnrecognised(w.run(), m.sha);
  });
  test("有记录但头上缺 e2e：证据照样要", () => {
    const w = world("rel-repair-no-e2e");
    const m = w.merge({ branch: "fix/foundation-4", files, evidence: { e2e: { present: false } } });
    publish(w, [record(w, m)]);
    assert.deepEqual(w.run(), missingE2e(m.head));
  });
  test("记录文件写坏了：报错，不当作没有记录", () => {
    const w = world("rel-repair-bad-file");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [], '{"approvals": [{"approvalId": "x"}]}\n');
    const result = w.run();
    assert.equal(result.ok, false);
    assert.match(result.message, /release-approvals\.json/);
  });
});

describe("checkEvidence 与 verifyE2e", () => {
  function setup(name, options = {}) {
    const w = world(name);
    const m = w.merge({ branch: "module/storefront", files: moduleFiles, ...options });
    process.env.GITHUB_REPOSITORY = REPO;
    return { w, m, io: fakeIo(w.repo, w.routes, w.artifacts) };
  }
  const headChecks = { evidence: "head-checks", guardExempt: false };

  test("证据齐：ok、missing 为空", () => {
    const { m, io } = setup("ce-ok");
    assert.deepEqual(checkEvidence(headChecks, m.head, io), { ok: true, missing: [] });
    assert.deepEqual(verifyE2e(m.head, io), { ok: true, missing: [] });
  });
  test("缺 guard：missing 里是原句", () => {
    const { m, io } = setup("ce-no-guard", { evidence: { guard: { present: false } } });
    assert.deepEqual(checkEvidence(headChecks, m.head, io), { ok: false, missing: ["Missing trusted guard and verify on " + m.head] });
  });
  test("免 guard 的类别：没有 guard 也行，verify 与 e2e 仍要", () => {
    const { m, io } = setup("ce-exempt", { evidence: { guard: { present: false } } });
    assert.deepEqual(checkEvidence({ evidence: "head-checks", guardExempt: true }, m.head, io), { ok: true, missing: [] });
    const missingVerify = setup("ce-exempt-no-verify", { evidence: { guard: { present: false }, verify: false } });
    assert.deepEqual(checkEvidence({ evidence: "head-checks", guardExempt: true }, missingVerify.m.head, missingVerify.io),
      { ok: false, missing: ["Missing trusted guard and verify on " + missingVerify.m.head] });
  });
  test("guard 与 e2e 都缺：两句都列出，guard 在前", () => {
    const { m, io } = setup("ce-both", { evidence: { guard: { present: false }, e2e: { present: false } } });
    assert.deepEqual(checkEvidence(headChecks, m.head, io).missing, [
      "Missing trusted guard and verify on " + m.head,
      "Missing trusted E2E or Vercel result on " + m.head,
    ]);
    assert.deepEqual(verifyE2e(m.head, io), { ok: false, missing: ["Missing trusted E2E or Vercel result on " + m.head] });
  });
  test("e2e 状态同名但创建者不对：verifyE2e 也不认", () => {
    const { m, io } = setup("ce-forged", { evidence: { e2e: { creator: "someone" } } });
    assert.equal(verifyE2e(m.head, io).ok, false);
  });
  test("evidence 为 none 的类别：不查任何接口", () => {
    const { m, io } = setup("ce-none");
    const before = io.api.calls.length;
    assert.deepEqual(checkEvidence({ evidence: "none", guardExempt: true }, m.head, io), { ok: true, missing: [] });
    assert.equal(io.api.calls.length, before);
  });
  test("头不是完整提交号", () => {
    const { io } = setup("ce-short");
    assert.deepEqual(checkEvidence(headChecks, "abc123", io), { ok: false, missing: ["Missing reviewed pull request head"] });
    assert.equal(verifyE2e("abc123", io).ok, false);
  });
});

describe("manual 生产迁移：同一提交的 e2e 与 Vercel 用 verifyE2e 核验（阶段 1，计划 2.3a 第 7 项）", () => {
  const saved = {};
  const keys = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
  after(() => keys.forEach((key) => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))));
  for (const key of keys) saved[key] = process.env[key];

  // 发布头就是引导合并（链上只有这一条）：PR 5 是 integration → main 的发布 PR，头等于 ref。
  async function production(name, { e2e = {}, vercel = {} } = {}) {
    const { manual } = await import("../trusted-release.mjs");
    const w = world(name);
    const ref = w.boot;
    w.repo.setRemote("integration", ref);
    // 当前运行读 origin/main 上的档位：给一个只带 docs/tier.md 的 main 头（标准档）。
    w.repo.setRemote("main", w.repo.squashOnto(w.boot, { "docs/tier.md": "tier: standard\n" }, "tier"));
    const e2eRun = 777;
    w.routes["pulls/5"] = { number: 5, state: "open", base: { ref: "main" }, head: { ref: "integration", sha: ref, repo: { full_name: REPO } } };
    w.routes["pulls/5/reviews?per_page=100"] = [[]];
    w.routes["commits/" + ref + "/statuses?per_page=100"] = [[
      { context: "integration-schema", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + 900 },
      { context: "e2e", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + e2eRun, ...e2e },
      { context: "Vercel", state: "success", creator: { login: "vercel[bot]" }, ...vercel },
    ]];
    w.routes["actions/runs/900"] = { id: 900, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
    w.routes["actions/runs/" + e2eRun] = { id: e2eRun, path: ".github/workflows/e2e-status.yml@refs/heads/main", event: "workflow_run", conclusion: "success", repository: { full_name: REPO } };
    w.routes["actions/runs/" + e2eRun + "/artifacts?per_page=100"] = [{ artifacts: [{ name: "e2e-" + ref }] }];
    Object.assign(process.env, {
      GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: MAINT, GITHUB_TRIGGERING_ACTOR: MAINT, REVIEWED_SHA: ref,
    });
    const io = holdingOrigin(fakeIo(w.repo, w.routes, w.artifacts));
    try {
      return { ref, releases: manual({ inputs: { mode: "production", ref, pull_request: "5" } }, io) };
    } catch (error) {
      return { ref, message: error.message };
    }
  }
  test("e2e 与 Vercel 都可信：通过，返回到发布头的清单", async () => {
    const result = await production("manual-ok");
    assert.equal(result.message, undefined);
    assert.deepEqual(result.releases.map(({ sha, owner }) => ({ sha, owner })), [{ sha: result.ref, owner: "foundation" }]);
  });
  test("e2e 状态同名但创建者不是 github-actions[bot]：报同一句原话", async () => {
    const result = await production("manual-forged", { e2e: { creator: { login: "someone" } } });
    assert.equal(result.message, "Missing trusted E2E or Vercel result on " + result.ref);
  });
  test("缺 Vercel 成功状态：报同一句原话", async () => {
    const result = await production("manual-no-vercel", { vercel: { state: "failure" } });
    assert.equal(result.message, "Missing trusted E2E or Vercel result on " + result.ref);
  });
});

describe("发布链（阶段 4）：机器账号合并要带可信的独立审查（合并者条件表）", () => {
  const skinFiles = Object.fromEntries(SKIN_PATHS.map((path) => [path, "changed " + path + "\n"]));
  const review = (w, m, options = {}) => giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: m.number, head: m.head, ...options });
  test("装潢由机器账号合并、头上有可信的 independent-review（standard 清单）：认出", () => {
    const w = world("rel4-skin-review");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(w, m);
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("装潢由机器账号合并、审查附件已过期，合并提交上有可信的 integration-schema：认出（只原谅过期）", () => {
    const w = world("rel4-skin-review-expired");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(w, m);
    expireReview(w, m.number, m.head);
    w.schemaStatus(m.sha);
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("装潢由机器账号合并、审查附件已过期、合并提交上没有可信的 integration-schema：报认不出", () => {
    const w = world("rel4-skin-review-expired-unvouched");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(w, m);
    expireReview(w, m.number, m.head);
    assert.match(assertUnrecognised(w.run({ machine: "robot" }), m.sha), /合并者不是维护者，也没有可信审查/);
  });
  test("装潢由机器账号合并、运行里根本没有审查附件，即使合并提交上有可信的 integration-schema：报认不出", () => {
    const w = world("rel4-skin-review-unlisted");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(w, m);
    w.routes["actions/runs/" + (700 + m.number) + "/artifacts?per_page=100"] = [{ artifacts: [] }];
    w.schemaStatus(m.sha);
    assert.match(assertUnrecognised(w.run({ machine: "robot" }), m.sha), /合并者不是维护者，也没有可信审查/);
  });
  test("同样情形但没有审查状态：报认不出（原因里有合并者没获授权）", () => {
    const w = world("rel4-skin-no-review");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
    assert.match(assertUnrecognised(w.run({ machine: "robot" }), m.sha), /合并者不是维护者，也没有可信审查/);
  });
  for (const [name, options] of [
    ["审查是同一家族", { review: { reviewerFamily: "claude", authorFamily: "claude" } }],
    ["审查产物里的头不是 PR 头", { review: { headSha: hex(99) } }],
    ["审查状态的创建者不对", { creator: "someone" }],
    ["审查状态失败", { state: "failure" }],
  ]) {
    test("机器账号合并的装潢，" + name + "：认不出", () => {
      const w = world("rel4-skin-bad-" + name.length);
      const m = w.merge({ branch: "skin/glow", files: skinFiles, mergedBy: "robot", evidence: { guard: { present: false } } });
      review(w, m, options);
      assertUnrecognised(w.run({ machine: "robot" }), m.sha);
    });
  }
  test("锁定测试勘误按类别一律 strict：standard 清单的审查不够，strict 的才认", () => {
    const erratum = { "e2e/acceptance/home.spec.ts": "// label v2\n" };
    const weak = world("rel4-erratum-standard");
    const m1 = weak.merge({ branch: "fix/foundation-3", files: erratum, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(weak, m1, { review: { checklist: "standard" } });
    assertUnrecognised(weak.run({ machine: "robot" }), m1.sha);
    const strong = world("rel4-erratum-strict");
    const m2 = strong.merge({ branch: "fix/foundation-3", files: erratum, mergedBy: "robot", evidence: { guard: { present: false } } });
    review(strong, m2, { review: { checklist: "strict" } });
    assert.deepEqual(strong.run({ machine: "robot" }), ok(bootRelease(strong), { sha: m2.sha, owner: null, typeSync: false }));
  });
  test("维护者合并的装潢不要审查产物（维护者本身是根信任）", () => {
    const w = world("rel4-skin-maintainer");
    const m = w.merge({ branch: "skin/glow", files: skinFiles, evidence: { guard: { present: false } } });
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("报告：机器账号合并、没有审查状态也没有审查产物、头上检查齐 → 认出（接口审查 F20）", () => {
    const w = world("rel4-report-machine");
    const m = w.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" }, mergedBy: "robot" });
    assert.deepEqual(w.run({ machine: "robot" }), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
    assert.equal(w.routes["commits/" + m.head + "/statuses?per_page=100"][0].some((status) => status.context === "independent-review"), false);
  });
  test("报告：合并者是别人，或头上 verify 失败 → 报错", () => {
    const other = world("rel4-report-other");
    const m1 = other.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" }, mergedBy: "someone" });
    assertUnrecognised(other.run({ machine: "robot" }), m1.sha);
    const red = world("rel4-report-verify-red");
    const m2 = red.merge({ branch: "report/2026-01-02", files: { "docs/run-report.md": "# r\n" }, mergedBy: "robot", evidence: { verify: { conclusion: "failure" } } });
    assert.deepEqual(red.run({ machine: "robot" }), missingGuard(m2.head));
  });
});

describe("发布链（阶段 4）：带 review 的批准记录与 --print-approval --review", () => {
  const files = { "src/lib/x.ts": "x\n" };
  function publish(w, records) {
    const sha = w.repo.commit({ ".github/release-approvals.json": JSON.stringify({ approvals: records }) + "\n" }, "approvals", "approvals-main");
    w.repo.setRemote("main", sha);
  }
  function recordFor(w, m, review) {
    const target = w.repo.git("rev-parse", m.sha + "^").trim();
    return {
      approvalId: "pr" + m.number + "-" + target.slice(0, 12), kind: "foundation-repair", pr: m.number, targetSha: target, baseSha: target, headSha: m.head,
      mergedTree: w.repo.tree(m.sha), allowedPaths: ["src/lib/x.ts"], migrationMode: "none", ...(review ? { review } : {}),
    };
  }
  test("记录带 review、审查仍可信、运行号与头都对得上：认出", () => {
    const w = world("rel4-record-review-ok");
    const m = w.merge({ branch: "fix/foundation-4", files });
    const { runId } = giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: m.number, head: m.head, review: { checklist: "strict" } });
    publish(w, [recordFor(w, m, { context: "independent-review", headSha: m.head, runId })]);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("记录带 review，但该头上的审查状态已被覆盖为失败：报错", () => {
    const w = world("rel4-record-review-overridden");
    const m = w.merge({ branch: "fix/foundation-4", files });
    const { runId } = giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: m.number, head: m.head, review: { checklist: "strict" } });
    giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: m.number, head: m.head, runId: runId + 1, state: "failure" });
    publish(w, [recordFor(w, m, { context: "independent-review", headSha: m.head, runId })]);
    assert.deepEqual(w.run(), fail("Missing trusted independent review on " + m.head));
  });
  test("记录带 review，但运行号对不上现在可信的那次审查：报错", () => {
    const w = world("rel4-record-review-runid");
    const m = w.merge({ branch: "fix/foundation-4", files });
    const { runId } = giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: m.number, head: m.head, review: { checklist: "strict" } });
    publish(w, [recordFor(w, m, { context: "independent-review", headSha: m.head, runId: runId + 5 })]);
    assert.deepEqual(w.run(), fail("Missing trusted independent review on " + m.head));
  });
  test("没有 review 字段的旧记录照认（高保障档由维护者生成的记录不带审查）", () => {
    const w = world("rel4-record-no-review");
    const m = w.merge({ branch: "fix/foundation-4", files });
    publish(w, [recordFor(w, m)]);
    assert.deepEqual(w.run(), ok(bootRelease(w), { sha: m.sha, owner: null, typeSync: false }));
  });
  test("approvalRecordFor 带 review 时输出 review 字段，且仍通过 parseApprovals；不带时没有这个字段", () => {
    const w = world("rel4-print-record");
    const m = w.merge({ branch: "fix/foundation-4", files });
    const target = w.repo.git("rev-parse", m.sha + "^").trim();
    const io = { git: (...args) => w.repo.git(...args) };
    const head = w.repo.squashOnto(target, files, "pr head");
    const base = { pr: m.number, targetSha: target, headSha: head, tree: w.repo.tree(m.sha), changes: [{ path: "src/lib/x.ts", status: "A", oldMode: "000000", newMode: "100644" }] };
    const withReview = approvalRecordFor({ ...base, review: { headSha: head, runId: 712 } }, io);
    assert.deepEqual(withReview.review, { context: "independent-review", headSha: head, runId: 712 });
    assert.equal(Object.hasOwn(approvalRecordFor(base, io), "review"), false);
  });
  test("printApproval 先过迁移预检：迁移不合规（drop table）不签发记录", () => {
    const w = world("rel4-print-bad-migration");
    const bad = "db/migrations/20260103000000_foundation_more.sql";
    const m = w.merge({ branch: "fix/foundation-4", files: { [bad]: "drop table t;\n" } });
    const target = w.repo.git("rev-parse", m.sha + "^").trim();
    process.env.GITHUB_REPOSITORY = REPO;
    const outcome = printApproval({
      pr: m.number, targetSha: target, headSha: m.head, tree: w.repo.tree(m.sha), changes: [{ path: bad, status: "A", oldMode: "000000", newMode: "100644" }],
      headBranch: "fix/foundation-4", baseBranch: "integration", modules: [], existingTimestamps: new Set(["20260101000000"]),
    }, { git: (...args) => w.repo.git(...args) });
    assert.equal(outcome.code, 1);
    assert.match(outcome.text, /迁移预检不通过/);
  });
});

describe("manual 生产迁移按档位（阶段 4 第 25 项：标准、高保障档；极简档见 release-one-layer-cases）", () => {
  const saved = {};
  const keys = ["GITHUB_REPOSITORY", "MAINTAINER_GITHUB_LOGIN", "MACHINE_GITHUB_LOGIN", "GITHUB_REF", "GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR", "REVIEWED_SHA"];
  for (const key of keys) saved[key] = process.env[key];
  after(() => keys.forEach((key) => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))));
  const MIGRATION = "db/migrations/20260102000000_storefront_add.sql";
  const moduleWithMigration = { ...moduleFiles, [MIGRATION]: "create table s (id int);\n" };
  const authorizations = (cap) => "# 授权清单\n\n## 预授权\n\nprodMigrationMaxFiles: " + cap + "\n\n## 降级动作\n";

  // 链：boot → m（板块带一份迁移）；发布 PR 20（main ← integration，头 = m）。main 上有档位与授权文件。
  // merged 为真时 main 前进到发布合并提交（两父，第二父是发布头）。
  function release(name, { tier = "standard", cap = 1, actor = "robot", merged = false, review = "strict", e2e = true, evidence = {}, schema = true } = {}) {
    const w = world(name);
    const m = w.merge({ branch: "module/storefront", files: moduleWithMigration });
    const ref = m.sha;
    w.repo.setRemote("integration", ref);
    const main = w.repo.squashOnto(w.boot, { ...(tier === null ? {} : { "docs/tier.md": "tier: " + tier + "\n" }), "docs/ops/authorizations.md": authorizations(cap) }, "main");
    w.repo.branch("main", main);
    let tip = main;
    if (merged) tip = w.repo.mergeCommit("main", ref, "release", moduleWithMigration);
    w.repo.setRemote("main", tip);
    w.routes["pulls/20"] = {
      number: 20, state: merged ? "closed" : "open", base: { ref: "main" }, head: { ref: "integration", sha: ref, repo: { full_name: REPO } },
      merged_at: merged ? "2026-01-03T00:00:00Z" : null, merge_commit_sha: merged ? tip : null,
    };
    w.routes["pulls/20/reviews?per_page=100"] = [[]];
    const statuses = [];
    if (schema) statuses.push({ context: "integration-schema", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + 900 });
    if (e2e) {
      statuses.push({ context: "e2e", state: "success", creator: { login: "github-actions[bot]" }, target_url: RUN_URL + 777 });
      statuses.push({ context: "Vercel", state: "success", creator: { login: "vercel[bot]" } });
    }
    w.routes["commits/" + ref + "/statuses?per_page=100"] = [statuses];
    w.routes["actions/runs/900"] = { id: 900, repository: { full_name: REPO }, head_branch: "main", event: "workflow_run", path: ".github/workflows/migrate-integration.yml@refs/heads/main", conclusion: "success" };
    w.routes["actions/runs/777"] = { id: 777, path: ".github/workflows/e2e-status.yml@refs/heads/main", event: "workflow_run", conclusion: "success", repository: { full_name: REPO } };
    w.routes["actions/runs/777/artifacts?per_page=100"] = [{ artifacts: [{ name: "e2e-" + ref }] }];
    if (review) giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: 20, head: ref, review: { checklist: review } });
    Object.assign(process.env, {
      GITHUB_REPOSITORY: REPO, MAINTAINER_GITHUB_LOGIN: MAINT, MACHINE_GITHUB_LOGIN: "robot", GITHUB_REF: "refs/heads/main",
      GITHUB_ACTOR: actor === "maintainer" ? MAINT : actor, GITHUB_TRIGGERING_ACTOR: actor === "maintainer" ? MAINT : actor, REVIEWED_SHA: ref,
    });
    const io = holdingOrigin(fakeIo(w.repo, w.routes, w.artifacts));
    const run = () => {
      try {
        return { ref, releases: manual({ inputs: { mode: "production", ref, pull_request: "20" } }, io), io };
      } catch (error) {
        return { ref, message: error.message, io };
      }
    };
    return { w, ref, io, run, tip, main };
  }

  test("标准档：机器账号触发，审查与第三关（迁移数 ≤ 上限）都满足：通过，清单到发布头", () => {
    const result = release("man4-std-ok", { cap: 1 }).run();
    assert.equal(result.message, undefined);
    assert.deepEqual(result.releases.map(({ sha, owner }) => ({ sha, owner })), [{ sha: result.releases[0].sha, owner: "foundation" }, { sha: result.ref, owner: "storefront" }]);
  });
  test("标准档：机器账号触发，新增迁移超上限：报原句（1 > 0）", () => {
    assert.equal(release("man4-std-cap0", { cap: 0 }).run().message, "Production migrations exceed the pre-authorized file count (1 > 0)");
  });
  test("标准档：机器账号触发，没有审查：报缺审查", () => {
    const { run, ref } = release("man4-std-no-review", { review: false });
    assert.equal(run().message, "Missing trusted independent review on " + ref);
  });
  test("标准档：机器账号触发，审查是同一家族：报缺审查", () => {
    const { w, ref } = release("man4-std-family", { review: false });
    giveReview({ routes: w.routes, artifacts: w.artifacts, repository: REPO, pr: 20, head: ref, review: { reviewerFamily: "claude", authorFamily: "claude" } });
    assert.throws(() => manual({ inputs: { mode: "production", ref, pull_request: "20" } }, holdingOrigin(fakeIo(w.repo, w.routes, w.artifacts))), new Error("Missing trusted independent review on " + ref));
  });
  test("标准档：机器账号触发，同一提交缺 e2e：报同一句原话（verifyE2e 单独核验）", () => {
    const { run, ref } = release("man4-std-no-e2e", { e2e: false });
    assert.equal(run().message, "Missing trusted E2E or Vercel result on " + ref);
  });
  test("高保障档：机器账号不能触发，报需要维护者", () => {
    assert.equal(release("man4-high-machine", { tier: "high" }).run().message, "Start manual migrations from protected main as the maintainer");
  });
  // 修复 1（审查发现 5）：读不出档位就拒绝，不再回落成"只许维护者"的老行为：连维护者也不能触发（要先把 docs/tier.md 写进 main）。
  test("档位读不出（没有 docs/tier.md）：机器账号、维护者都不能触发，报读不出档位", () => {
    const expected = "Cannot read the tier on the current main (Cannot read docs/tier.md on origin/main)";
    assert.equal(release("man4-no-tier", { tier: null }).run().message, expected);
    assert.equal(release("man4-no-tier-maint", { tier: null, actor: "maintainer", cap: 0, review: false }).run().message, expected);
  });
  test("档位文件损坏（行首或行尾有空白）：同样拒绝", () => {
    for (const [name, text] of [["lead", " tier: standard\n"], ["trail", "tier: standard \n"]]) {
      const bad = release("man4-damaged-" + name, { tier: "standard", actor: "maintainer", cap: 0, review: false });
      const tip = bad.w.repo.squashOnto(bad.main, { "docs/tier.md": text }, "damage");
      bad.w.repo.branch("main", tip);
      bad.w.repo.setRemote("main", tip);
      assert.match(bad.run().message, /^Cannot read the tier on the current main/, name);
    }
  });
  test("O-13 维护者本人触发：不比上限（新增迁移 1 份、上限 0 也通过）；缺 e2e 仍报错", () => {
    const ok = release("man4-maint-ok", { actor: "maintainer", cap: 0, review: false });
    assert.equal(ok.run().message, undefined);
    const bad = release("man4-maint-no-e2e", { actor: "maintainer", cap: 0, review: false, e2e: false });
    assert.equal(bad.run().message, "Missing trusted E2E or Vercel result on " + bad.ref);
  });
  test("维护者触发在高保障档照旧（要对确切 SHA 的批准或 REVIEWED_MIGRATION_SHA）", () => {
    assert.equal(release("man4-high-maint", { tier: "high", actor: "maintainer", cap: 0, review: false }).run().message, undefined);
  });
  test("O-10 发布已合并：目标取合并提交的第一父、结果是合并提交；上限 0 报超限，上限 1 通过；旧的三点写法在已合并状态返回 0", () => {
    const over = release("man4-merged-cap0", { cap: 0, merged: true });
    assert.equal(over.run().message, "Production migrations exceed the pre-authorized file count (1 > 0)");
    assert.equal(over.w.repo.git("diff", "--name-only", "--diff-filter=A", "refs/remotes/origin/main..." + over.ref, "--", "db/migrations/").trim(), "", "三点写法恒为空");
    const window = migrationWindow({ pr: over.w.routes["pulls/20"], ref: over.ref }, over.io);
    assert.deepEqual(window, { target: over.main, result: over.tip, head: over.ref });
    assert.equal(release("man4-merged-cap1", { cap: 1, merged: true }).run().message, undefined);
  });
  test("O-10 发布未合并：目标取 origin/main，结果是候选合并的树；上限 0 报超限，上限 1 通过", () => {
    assert.equal(release("man4-open-cap0", { cap: 0 }).run().message, "Production migrations exceed the pre-authorized file count (1 > 0)");
    const open = release("man4-open-cap1", { cap: 1 });
    assert.equal(open.run().message, undefined);
    const window = migrationWindow({ pr: open.w.routes["pulls/20"], ref: open.ref }, open.io);
    assert.equal(window.target, open.main);
    assert.equal(window.head, open.ref);
    assert.match(window.result, /^[0-9a-f]{40}$/);
  });
  // 第二轮审查中 5：生产有两道上限，口径不同。① 初验（manual，verify 作业）：这个 PR 相对合并前目标"新增"的迁移文件数；② 迁移器（生产库事务里、拿到锁之后）：已验证清单里账本"还没应用"的文件数。
  // 完整的重跑要依次过这两道：把上限降到 0 之后，哪怕这批迁移已全部应用，只要原 PR 新增过迁移，重跑会被初验拒绝（迁移器那一道此时是 0 > 0 不成立，会放行——但走不到）。
  test("两道上限的完整重跑：上限 1 时初验通过、迁移器应用；上限降到 0 后同一个已合并的发布重跑：初验按 PR 新增数拒绝（1 > 0），而迁移器按账本待应用数 0 放行", () => {
    const first = release("man4-two-caps-1", { cap: 1, merged: true });
    const verified = first.run();
    assert.equal(verified.message, undefined, "初验（上限 1）通过");
    const sqls = (result) => result.log.filter((entry) => entry.kind === "query").map((entry) => entry.sql.trim());
    const table = "create table s (id int);";
    const pending = migrateInChild({ mode: "collect", releases: verified.releases, applied: 1, maxNewFiles: 1 }, first.w.repo.dir);
    assert.equal(pending.ok, true, pending.message);
    assert.ok(sqls(pending).includes(table), "迁移器应用了那一份");
    // 迁移已全部应用之后，原 PR 的发布重跑，上限被降到 0。
    const rerun = release("man4-two-caps-0", { cap: 0, merged: true });
    assert.equal(rerun.run().message, "Production migrations exceed the pre-authorized file count (1 > 0)", "初验（PR 新增 1 份）拒绝");
    const done = migrateInChild({ mode: "collect", releases: verified.releases, applied: 2, maxNewFiles: 0 }, first.w.repo.dir);
    assert.equal(done.ok, true, done.message);
    assert.equal(sqls(done).includes(table), false, "已在账本里的不重跑");
    const over = migrateInChild({ mode: "collect", releases: verified.releases, applied: 1, maxNewFiles: 0 }, first.w.repo.dir);
    assert.equal(over.ok, false);
    assert.equal(over.message, "Production migrations exceed the pre-authorized file count (1 > 0)", "账本里还有 1 份没应用时迁移器按 0 拒绝");
  });
  test("已合并的发布，合并提交不在 main 的第一父链上：拒绝", () => {
    const { w, ref, io } = release("man4-merged-off-chain", { cap: 1, merged: true });
    w.routes["pulls/20"].merge_commit_sha = w.repo.squashOnto("integration", { "x.txt": "x\n" }, "elsewhere");
    assert.throws(() => migrationWindow({ pr: w.routes["pulls/20"], ref }, io), /must be on the main first-parent chain/);
  });

  // 修复 3（阶段 4 第三轮复审的高 / 阶段 5 报告高③）：发布 PR 的生命周期。已关闭、没有合并的发布 PR 不是迁移目标，不论谁启动、档位如何、头上的其余证据多齐。
  const CLOSED = "The release pull request was closed without being merged";
  test("O-14 发布 PR 已关闭、没有合并：维护者与机器账号的初验都拒绝（同一夹具改回 open 通过，对照）；两种档位（标准、高保障）一样", () => {
    for (const [tier, actor] of [["standard", "maintainer"], ["standard", "robot"], ["high", "maintainer"]]) {
      const r = release("man4-closed-" + tier + "-" + actor, { tier, actor, cap: 1, review: actor === "robot" ? "strict" : false });
      r.w.routes["pulls/20"].state = "closed";
      assert.equal(r.run().message, CLOSED, tier + " " + actor);
      r.w.routes["pulls/20"].state = "open";
      assert.equal(r.run().message, undefined, tier + " " + actor + " 对照");
    }
  });
  test("O-14 migrationWindow 本身：缺 merged_at 的 PR 只有仍是 open 才当待合并；closed、缺 state 都拒绝，不去取 main、不算合并结果", () => {
    const r = release("man4-closed-window", { cap: 1 });
    const seen = [];
    const spy = { ...r.io, git: (...args) => { seen.push(args[0]); return r.io.git(...args); } };
    for (const state of ["closed", undefined, "draft"]) {
      assert.throws(() => migrationWindow({ pr: { ...r.w.routes["pulls/20"], state }, ref: r.ref }, spy), new Error(CLOSED), String(state));
    }
    assert.deepEqual(seen, [], "拒绝发生在任何 git 调用之前");
    assert.equal(migrationWindow({ pr: { ...r.w.routes["pulls/20"], state: "open" }, ref: r.ref }, spy).head, r.ref);
  });
  test("O-14 已合并且合并提交在 main 第一父链上：维护者、机器账号都通过（对照）；合并提交不在第一父链：维护者初验也拒绝（原先维护者路径不查）", () => {
    assert.equal(release("man4-merged-maint-ok", { actor: "maintainer", cap: 0, review: false, merged: true }).run().message, undefined);
    assert.equal(release("man4-merged-robot-ok", { cap: 1, merged: true }).run().message, undefined);
    for (const [actor, review] of [["maintainer", false], ["robot", "strict"]]) {
      const r = release("man4-merged-off-" + actor, { actor, cap: 1, review, merged: true });
      r.w.routes["pulls/20"].merge_commit_sha = r.w.repo.squashOnto("integration", { "x.txt": "x\n" }, "elsewhere");
      assert.equal(r.run().message, "The merged pull request must be on the main first-parent chain", actor);
    }
  });
  // 修复 4（阶段 5 复审 r4 的高）：标准档、高保障档的已合并发布必须是"两个父提交、第二父等于输入的发布头"（计划第 25 项）；初验（manual）、migrationWindow、写入前复核共用同一个校验。
  const TWO_PARENT = "Use the merged release head: a two-parent merge commit whose second parent is the verified integration release head";
  // 在已合并夹具上把 PR 的合并提交换成 main 上的另一个提交（并让 origin/main 指向它）：single = 单父提交（第一父是真正的合并提交），other = 两父但第二父是另一个头。
  function reshape(r, shape) {
    const merge = shape === "single"
      ? r.w.repo.squashOnto(r.tip, { "x.txt": "x\n" }, "squash-like")
      : r.w.repo.mergeCommit(r.tip, r.w.repo.squashOnto(r.ref, { "other.txt": "other\n" }, "another head"), "merge of another head");
    r.w.repo.setRemote("main", merge);
    r.w.routes["pulls/20"].merge_commit_sha = merge;
    return merge;
  }
  test("O-14 已合并的发布不是两父合并提交（单父：squash、rebase 的形状）：标准档维护者与机器账号、高保障档维护者的初验都拒绝", () => {
    for (const [tier, actor, review] of [["standard", "maintainer", false], ["standard", "robot", "strict"], ["high", "maintainer", false]]) {
      const r = release("man4-merged-single-" + tier + "-" + actor, { tier, actor, cap: 1, review, merged: true });
      assert.equal(r.run().message, undefined, tier + " " + actor + " 对照");
      reshape(r, "single");
      assert.equal(r.run().message, TWO_PARENT, tier + " " + actor);
    }
  });
  test("O-14 已合并的发布是两父提交但第二父不是输入的发布头：标准档维护者与机器账号、高保障档维护者的初验都拒绝", () => {
    for (const [tier, actor, review] of [["standard", "maintainer", false], ["standard", "robot", "strict"], ["high", "maintainer", false]]) {
      const r = release("man4-merged-other-" + tier + "-" + actor, { tier, actor, cap: 1, review, merged: true });
      reshape(r, "other");
      assert.equal(r.run().message, TWO_PARENT, tier + " " + actor);
    }
  });
  test("O-14 migrationWindow 本身：给了标准档或高保障档就要求两父且第二父等于 ref（单父、第二父不符都拒绝）；不给档位的旧调用形状不变（单父且等于 ref 的直接合并仍通过）", () => {
    for (const tier of ["standard", "high"]) {
      const ok = release("man4-window-ok-" + tier, { tier, actor: "maintainer", cap: 1, review: false, merged: true });
      assert.deepEqual(migrationWindow({ pr: ok.w.routes["pulls/20"], ref: ok.ref, tier }, ok.io), { target: ok.main, result: ok.tip, head: ok.ref }, tier);
      for (const shape of ["single", "other"]) {
        const r = release("man4-window-" + shape + "-" + tier, { tier, actor: "maintainer", cap: 1, review: false, merged: true });
        reshape(r, shape);
        assert.throws(() => migrationWindow({ pr: r.w.routes["pulls/20"], ref: r.ref, tier }, r.io), new Error(TWO_PARENT), tier + " " + shape);
      }
    }
    // 极简档的直接合并形状（单父且合并提交就是 ref，head 取 PR 头）：没有 tier 参数、或 tier 为 minimal，都照旧。
    const direct = release("man4-window-direct", { actor: "maintainer", cap: 1, review: false, merged: true });
    reshape(direct, "single");
    const pr = { ...direct.w.routes["pulls/20"] };
    for (const tier of [undefined, "minimal"]) {
      assert.deepEqual(migrationWindow({ pr, ref: pr.merge_commit_sha, tier }, direct.io), { target: direct.tip, result: pr.merge_commit_sha, head: pr.head.sha }, String(tier));
    }
  });
  test("O-14 未合并发布 PR 的头必须是输入的提交（头换了：拒绝）", () => {
    const r = release("man4-head-moved", { actor: "maintainer", cap: 1, review: false });
    r.w.routes["pulls/20"].head.sha = "b".repeat(40);
    assert.equal(r.run().message, "Use the maintainer-reviewed integration release SHA");
  });
});
