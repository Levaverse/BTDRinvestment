// 2.3a 阶段 0：preview-evidence.mjs 的可测试化。
// 导入无副作用；validateDeployment 是 validate 的无副作用版本（不读环境变量、不抛错）；
// validate 的报错文字与改动前逐字相同；deploymentOutputs 把"从部署证据得出输出"抽成纯函数，输出不变。
// 阶段 1：deploymentOutputs 多一个输出 class（分支名可能属于的类别，用 + 连接）；module 只在候选恰为 ["module"] 时取板块，与原来"foundation、装潢等一律为空"等价。
// 阶段 5：破坏性迁移类别开放后，fix/<板块>-<n> 的候选是 destructive-migration 加 module；候选里的 destructive-migration 不算，普通返修仍取板块（保留本板块用例）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as pe from "../preview-evidence.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";
import {
  SHA, GOOD_URL, accepted, goodConfig, goodDeployment, goodStatus, rejected,
} from "./helpers/preview-samples.mjs";

const moduleUrl = new URL("../preview-evidence.mjs", import.meta.url).href;

const envNames = {
  projectId: "TEST_VERCEL_PROJECT_ID",
  env: "TEST_VERCEL_DEPLOYMENT_ENV",
  actorId: "TEST_VERCEL_ACTOR_ID",
  slug: "TEST_VERCEL_PROJECT_SLUG",
  suffix: "TEST_VERCEL_PREVIEW_SUFFIX",
  productionOrigin: "PRODUCTION_ORIGIN",
};

// 按 cfg 设好 validate 读的六个环境变量，返回恢复函数
function useEnv(cfg) {
  const saved = Object.values(envNames).map((name) => [name, process.env[name]]);
  for (const [key, name] of Object.entries(envNames)) {
    if (cfg[key] === undefined) delete process.env[name];
    else process.env[name] = String(cfg[key]);
  }
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

const build = (sample) => ({
  deployment: goodDeployment(sample.deployment),
  status: goodStatus(sample.status),
  cfg: goodConfig(sample.cfg),
});

describe("导入 preview-evidence.mjs 没有副作用", () => {
  const dir = makeFixtureDir("preview-import");
  after(() => removeFixtureDir(dir));
  test("没有 GITHUB_EVENT_PATH、GITHUB_OUTPUT 时导入：exitCode 不变，夹具目录没有新文件，标准错误为空", () => {
    const before = readdirSync(dir);
    const script = "await import(" + JSON.stringify(moduleUrl) + "); console.log(JSON.stringify({ exitCode: process.exitCode ?? null }));";
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { exitCode: null });
    assert.deepEqual(readdirSync(dir), before);
  });
  test("导出的名字", () => {
    for (const name of ["validate", "validateDeployment", "previewConfigFromEnv", "deploymentOutputs"]) {
      assert.equal(typeof pe[name], "function", name);
    }
  });
});

describe("previewConfigFromEnv", () => {
  test("按现有六个变量名组出 cfg，不含 sha", () => {
    assert.deepEqual(pe.previewConfigFromEnv({
      TEST_VERCEL_PROJECT_ID: "prj_abc123",
      TEST_VERCEL_DEPLOYMENT_ENV: "Preview",
      TEST_VERCEL_ACTOR_ID: "12345",
      TEST_VERCEL_PROJECT_SLUG: "shop",
      TEST_VERCEL_PREVIEW_SUFFIX: "acme-team.vercel.app",
      PRODUCTION_ORIGIN: "https://shop.example.com",
      OTHER: "ignored",
    }), goodConfig());
  });
  test("缺的变量在 cfg 里是 undefined", () => {
    const cfg = pe.previewConfigFromEnv({});
    assert.equal(cfg.projectId, undefined);
    assert.equal(cfg.suffix, undefined);
    assert.equal("sha" in cfg, false);
  });
  test("默认读 process.env", () => {
    const restore = useEnv(goodConfig());
    try {
      assert.deepEqual(pe.previewConfigFromEnv(), goodConfig());
    } finally {
      restore();
    }
  });
});

describe("validateDeployment", () => {
  for (const sample of accepted) {
    test("通过：" + sample.name, () => {
      const { deployment, status, cfg } = build(sample);
      const result = pe.validateDeployment(deployment, status, cfg);
      assert.deepEqual(result, {
        id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: deployment.ref,
      });
    });
  }
  test("cfg.sha 与部署一致时通过", () => {
    assert.notEqual(pe.validateDeployment(goodDeployment(), goodStatus(), goodConfig({ sha: SHA })), null);
  });
  for (const sample of rejected) {
    test("返回 null、不抛错：" + sample.name, () => {
      const { deployment, status, cfg } = build(sample);
      assert.equal(pe.validateDeployment(deployment, status, cfg), null);
    });
  }
  test("cfg 为空或缺失：返回 null", () => {
    assert.equal(pe.validateDeployment(goodDeployment(), goodStatus(), undefined), null);
    assert.equal(pe.validateDeployment(goodDeployment(), goodStatus(), null), null);
    assert.equal(pe.validateDeployment(goodDeployment(), goodStatus(), {}), null);
  });
  test("部署或状态缺失：返回 null、不抛错", () => {
    assert.equal(pe.validateDeployment(undefined, goodStatus(), goodConfig()), null);
    assert.equal(pe.validateDeployment(goodDeployment(), undefined, goodConfig()), null);
  });
  test("函数内不读环境变量：环境里配对的值不影响结果", () => {
    const restore = useEnv(goodConfig());
    try {
      assert.equal(pe.validateDeployment(goodDeployment(), goodStatus(), goodConfig({ suffix: undefined })), null);
    } finally {
      restore();
    }
  });
});

describe("validate（原 CLI 用的包装）：报错文字与改动前逐字相同", () => {
  for (const sample of accepted) {
    test("通过：" + sample.name, () => {
      const { deployment, status, cfg } = build(sample);
      const restore = useEnv(cfg);
      try {
        assert.deepEqual(pe.validate(deployment, status), pe.validateDeployment(deployment, status, cfg));
      } finally {
        restore();
      }
    });
  }
  for (const sample of rejected) {
    test("抛错：" + sample.name, () => {
      const { deployment, status, cfg } = build(sample);
      if (sample.text === null && !sample.throws) return; // 只有 validateDeployment 才有的条件（cfg.sha）
      const restore = useEnv(cfg);
      try {
        if (sample.text === null) assert.throws(() => pe.validate(deployment, status));
        else assert.throws(() => pe.validate(deployment, status), { message: sample.text });
      } finally {
        restore();
      }
    });
  }
});

describe("deploymentOutputs", () => {
  const evidence = (ref) => ({ id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref });
  const pr = (head, base = "integration") => ({ head: { ref: head, sha: SHA }, base: { ref: base } });
  // slot（3.2）：目标为 integration 的 PR 预览要槽位（不分类别），integration 部署与目标为 main 的预览不要。
  const out = (integration, module, cls, slot = false) => ({ sha: SHA, origin: GOOD_URL, integration, module, class: cls, slot });

  test("integration 部署：ref 是 refs/heads/integration", () => {
    assert.deepEqual(pe.deploymentOutputs({ evidence: evidence("refs/heads/integration"), pr: null, integrationHead: undefined }), out(true, "", "integration"));
    assert.deepEqual(pe.deploymentOutputs({ evidence: evidence("integration"), pr: null, integrationHead: undefined }), out(true, "", "integration"));
  });
  test("原生部署记录：ref 等于 sha 且 sha 是 integration 头", () => {
    assert.deepEqual(pe.deploymentOutputs({ evidence: evidence(SHA), pr: null, integrationHead: SHA }), out(true, "", "integration"));
  });
  test("原生部署记录：ref 等于 sha，integration 头是别的提交，按匹配到的 PR 取板块", () => {
    assert.deepEqual(pe.deploymentOutputs({ evidence: evidence(SHA), pr: pr("module/storefront"), integrationHead: "b".repeat(40) }), out(false, "storefront", "module", true));
  });
  for (const [head, expectedModule, expectedClass] of [
    ["module/storefront", "storefront", "module"],
    // fix/<板块>-<n> 也可能是破坏性迁移（要看文件才知道，这里只看分支名）：两种都保留本板块的用例，普通返修不因破坏性迁移类别开放而丢掉它们。
    ["fix/storefront-2", "storefront", "destructive-migration+module"],
    ["module/order-flow", "order-flow", "module"],
    ["fix/foundation-3", "", "destructive-migration+type-sync+locked-test-erratum+foundation-migration+foundation-repair"],
    ["module/foundation", "", ""],
    ["stage-0", "", ""],
    ["skin/glow", "", "skin"],
    ["report/2026-01-02", "", "report"],
    ["feature/x", "", ""],
    ["sync/main-1", "", "main-sync"],
  ]) {
    test("PR 头 " + head + " → module=" + JSON.stringify(expectedModule) + "，class=" + JSON.stringify(expectedClass), () => {
      assert.deepEqual(pe.deploymentOutputs({ evidence: evidence("refs/heads/" + head), pr: pr(head), integrationHead: undefined }), out(false, expectedModule, expectedClass, true));
    });
  }
  test("目标为 main 的 stage-0（地基交接前）：class 为 bootstrap，module 为空", () => {
    assert.deepEqual(pe.deploymentOutputs({ evidence: evidence("refs/heads/stage-0"), pr: pr("stage-0", "main"), integrationHead: undefined }), out(false, "", "bootstrap"));
  });
  test("返回对象只含 sha、origin、integration、module、class、slot 六个键，顺序固定", () => {
    const result = pe.deploymentOutputs({ evidence: evidence("refs/heads/integration"), pr: null });
    assert.deepEqual(Object.keys(result), ["sha", "origin", "integration", "module", "class", "slot"]);
  });
  test("slot：目标为 integration 的 PR 预览一律 true（含 type-sync、main-sync、无法归类的分支），目标为 main 的预览与 integration 部署为 false", () => {
    for (const head of ["module/storefront", "fix/foundation-3", "sync/main-1", "skin/glow", "report/2026-01-02", "feature/x", "stage-0"]) {
      assert.equal(pe.deploymentOutputs({ evidence: evidence("refs/heads/" + head), pr: pr(head, "integration"), integrationHead: undefined }).slot, true, head);
    }
    for (const head of ["stage-0", "integration", "module/storefront"]) {
      assert.equal(pe.deploymentOutputs({ evidence: evidence("refs/heads/" + head), pr: pr(head, "main"), integrationHead: undefined }).slot, false, "main ← " + head);
    }
    assert.equal(pe.deploymentOutputs({ evidence: evidence("refs/heads/integration"), pr: null }).slot, false);
    assert.equal(pe.deploymentOutputs({ evidence: evidence(SHA), pr: null, integrationHead: SHA }).slot, false);
  });
});

// 修复 2（第二轮审查中 8）：deployment 模式上传的证据文件记下这次是不是 integration（全量）模式；publish 模式原样带着它，发布门禁据此只认全量那次的 playwright 报告。
describe("deploymentEvidenceRecord：证据文件记 integration 模式", () => {
  const record = { id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: "integration" };
  test("integration 部署：integration 为 true；PR 预览：为 false；其他值一律当 false", () => {
    assert.deepEqual(pe.deploymentEvidenceRecord(record, { integration: true }), { ...record, integration: true });
    assert.deepEqual(pe.deploymentEvidenceRecord(record, { integration: false }), { ...record, integration: false });
    for (const odd of ["true", 1, undefined, null]) assert.equal(pe.deploymentEvidenceRecord(record, { integration: odd }).integration, false, String(odd));
  });
  test("不改原记录的其他字段，也不改传入的对象", () => {
    const frozen = Object.freeze({ ...record });
    assert.deepEqual(Object.keys(pe.deploymentEvidenceRecord(frozen, { integration: true })), [...Object.keys(record), "integration"]);
  });
});

// 修复 1（审查发现 9）：publish 模式把这次判定对着的 e2e.yml 运行号写进上传的证据文件（e2eRunId），发布门禁据此回到同一次运行取 playwright 报告。
describe("publish 模式：证据文件记下 e2e.yml 的运行号", () => {
  const preload = pathToFileURL(fileURLToPath(new URL("./helpers/fake-gh-preload.mjs", import.meta.url))).href;
  const script = fileURLToPath(new URL("../preview-evidence.mjs", import.meta.url));
  const REPO = "acme/shop";
  const dirs = [];
  after(() => dirs.forEach((dir) => removeFixtureDir(dir)));
  function publish({ conclusion = "success", runId = 4242, evidence } = {}) {
    const dir = makeFixtureDir("pe-publish-" + dirs.length + "-" + process.pid);
    dirs.push(dir);
    const deployment = { ...goodDeployment({ id: 11, sha: SHA, ref: "integration" }) };
    const base = evidence ?? { id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: "integration" };
    writeFileSync(join(dir, "deployment-evidence.json"), JSON.stringify(base));
    writeFileSync(join(dir, "routes.json"), JSON.stringify({
      "actions/workflows/e2e.yml": { id: 77 }, "deployments/11": deployment, "deployments/11/statuses/21": goodStatus({ id: 21 }),
    }));
    writeFileSync(join(dir, "event.json"), JSON.stringify({
      repository: { full_name: REPO },
      workflow_run: { id: runId, repository: { full_name: REPO }, head_repository: { full_name: REPO }, event: "deployment_status", workflow_id: 77, path: ".github/workflows/e2e.yml@refs/heads/main", head_sha: SHA, conclusion },
    }));
    writeFileSync(join(dir, "output.txt"), "");
    const cfg = goodConfig();
    const result = spawnSync(process.execPath, ["--import", preload, script, "publish"], {
      cwd: dir, encoding: "utf8",
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_REPOSITORY: REPO, GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_OUTPUT: join(dir, "output.txt"),
        FAKE_GH_ROUTES: join(dir, "routes.json"), TEST_VERCEL_PROJECT_ID: cfg.projectId, TEST_VERCEL_DEPLOYMENT_ENV: cfg.env, TEST_VERCEL_ACTOR_ID: cfg.actorId,
        TEST_VERCEL_PROJECT_SLUG: cfg.slug, TEST_VERCEL_PREVIEW_SUFFIX: cfg.suffix, PRODUCTION_ORIGIN: cfg.productionOrigin,
      },
    });
    return { status: result.status, stderr: result.stderr, output: readFileSync(join(dir, "output.txt"), "utf8"), evidence: JSON.parse(readFileSync(join(dir, "deployment-evidence.json"), "utf8")) };
  }
  test("成功的运行：输出 sha 与 state=success，上传的证据文件在原有字段之外多一个 e2eRunId（就是这次 e2e.yml 运行的编号）", () => {
    const got = publish();
    assert.equal(got.status, 0, got.stderr);
    assert.equal(got.output, "sha=" + SHA + "\nstate=success\n");
    assert.deepEqual(got.evidence, { id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: "integration", e2eRunId: 4242 });
  });
  test("证据文件里的 integration 原样带过去（publish 不改它）：全量与子集各一次", () => {
    for (const integration of [true, false]) {
      const got = publish({ evidence: { id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: "integration", integration } });
      assert.equal(got.status, 0, got.stderr);
      assert.deepEqual(got.evidence, { id: 11, statusId: 21, origin: GOOD_URL, sha: SHA, ref: "integration", integration, e2eRunId: 4242 });
    }
  });
  test("失败的运行：state=failure，运行号同样写进去（门禁看状态，不因为有运行号就放行）", () => {
    const got = publish({ conclusion: "failure", runId: 77 });
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.output, /state=failure/);
    assert.equal(got.evidence.e2eRunId, 77);
  });
});

// 3.2：slot 模式（e2e.yml 的 deploy 作业等槽位）。纯函数 slotExitCode：最新一条 github-actions[bot] 发的 preview-schema 状态 + 它指向的运行。
describe("slotExitCode：e2e 等槽位的信号", () => {
  const REPO = "acme/shop";
  const SERVER = "https://github.com";
  const BOT = { login: "github-actions[bot]" };
  const APPLY = ".github/workflows/preview-slots-apply.yml@refs/heads/main";
  const REAP = ".github/workflows/preview-slots-reap.yml@refs/heads/main";
  const status = (state, id = 100, extra = {}) => ({ context: "preview-schema", state, creator: BOT, target_url: SERVER + "/" + REPO + "/actions/runs/" + id, ...extra });
  const run = (over = {}) => ({ path: APPLY, event: "workflow_run", repository: { full_name: REPO }, conclusion: "success", ...over });
  const code = (statuses, runs = {}) => pe.slotExitCode({ statuses, repo: REPO, serverUrl: SERVER, getRun: (id) => runs[id] ?? run() });

  test("没有 preview-schema 状态 → 3（再等）；别人（非 github-actions[bot]）发的、别的 context 的都不算", () => {
    assert.equal(code([]), 3);
    assert.equal(code([status("success", 100, { creator: { login: "someone" } })]), 3);
    assert.equal(code([{ ...status("success"), context: "integration-schema" }]), 3);
  });
  test("success 且运行是 apply 的成功运行 → 0；运行还没结束 → 3；运行失败或取消 → 2", () => {
    assert.equal(code([status("success")]), 0);
    assert.equal(code([status("success")], { 100: run({ conclusion: null }) }), 3);
    for (const conclusion of ["failure", "cancelled", "timed_out"]) assert.equal(code([status("success")], { 100: run({ conclusion }) }), 2, conclusion);
  });
  test("pending → 3（排队或正在建）；pending 的运行已经失败或取消 → 2（不空等）", () => {
    assert.equal(code([status("pending")]), 3);
    assert.equal(code([status("pending")], { 100: run({ conclusion: null }) }), 3);
    assert.equal(code([status("pending")], { 100: run({ conclusion: "failure" }) }), 2);
    assert.equal(code([status("pending")], { 100: run({ conclusion: "cancelled" }) }), 2);
  });
  test("failure、error（已释放）→ 2；取最新一条：新的 error 盖住旧的 success", () => {
    assert.equal(code([status("failure")]), 2);
    assert.equal(code([status("error")]), 2);
    assert.equal(code([status("error", 101), status("success", 100)], { 101: run() }), 2);
    assert.equal(code([status("success", 101), status("error", 100)], { 101: run() }), 0);
  });
  test("success 的来源契约：apply 的成功运行、reap 的定时重建成功（带完整 slot/gen/base）都放行 → 0；运行没结束 → 3；运行失败 → 2", () => {
    const reap = (over = {}) => run({ path: REAP, event: "schedule", ...over });
    const ready = (gen = 2) => status("success", 100, { description: "slot=01 gen=" + gen + " base=abcdef0" });
    assert.equal(code([ready()], { 100: reap() }), 0);
    assert.equal(code([ready()], { 100: reap({ event: "workflow_dispatch" }) }), 0);
    assert.equal(code([ready()], { 100: reap({ conclusion: null }) }), 3);
    for (const conclusion of ["failure", "cancelled", "timed_out"]) assert.equal(code([ready()], { 100: reap({ conclusion }) }), 2, conclusion);
    assert.equal(code([ready()], { 100: run() }), 0, "apply 签发的格式完整的成功照常放行");
  });
  test("来源不明的成功不放行：reap 的成功没有或带格式不对的 slot/gen/base → 2（apply 签发不要求描述，沿用既有行为）；回收作业的 error（已释放）照样 2", () => {
    const reap = (over = {}) => run({ path: REAP, event: "schedule", ...over });
    assert.equal(code([status("success")], { 100: reap() }), 2);
    for (const description of ["", "slot=01", "slot=01 gen=0 base=abcdef0", "slot=01 gen=2 base=xyz", "released", "slot=01 gen=2 base=abcdef0 extra"]) {
      assert.equal(code([status("success", 100, { description })], { 100: reap() }), 2, description);
    }
    assert.equal(code([status("success")], { 100: run() }), 0);
    assert.equal(code([status("error")], { 100: reap({ event: "workflow_dispatch" }) }), 2);
  });
  test("代际不符的成功不放行：同一提交上更老的成功状态带更大的代际 → 2；同代或更小的旧代不挡", () => {
    const reap = run({ path: REAP, event: "schedule" });
    const ready = (gen, id) => status("success", id, { description: "slot=01 gen=" + gen + " base=abcdef0" });
    const runs = { 100: reap, 101: run() };
    assert.equal(code([ready(2, 100), ready(3, 101)], runs), 2);
    assert.equal(code([ready(3, 100), ready(3, 101)], runs), 0);
    assert.equal(code([ready(3, 100), ready(2, 101)], runs), 0);
    assert.equal(code([ready(3, 101), ready(5, 100)], runs), 2, "apply 签发的更小代际同样被更老的更大代际压住");
  });
  test("代际只在同一槽位内比较：同一提交换槽（旧槽 gen=8、新槽 gen=1）放行；同槽旧代仍拒绝；换槽后旧槽的成功不会盖过新槽", () => {
    const reap = run({ path: REAP, event: "schedule" });
    const runs = { 100: reap, 101: run() };
    const at = (slot, gen, id) => status("success", id, { description: "slot=" + slot + " gen=" + gen + " base=abcdef0" });
    assert.equal(code([at("02", 1, 100), at("01", 8, 101)], runs), 0, "换槽：新槽 gen=1 放行，旧槽历史 gen=8 不相干");
    assert.equal(code([at("02", 1, 101), at("01", 8, 100)], runs), 0, "换槽（apply 签发）同样放行");
    assert.equal(code([at("01", 2, 100), at("01", 8, 101)], runs), 2, "同槽更老的更大代际仍拒绝");
    assert.equal(code([at("02", 1, 100), at("01", 8, 101), at("02", 3, 101)], runs), 2, "换槽后同槽（02）里更老的更大代际仍拒绝，旧槽 01 不影响判定");
    assert.equal(code([at("02", 3, 100), at("01", 8, 101), at("02", 1, 101)], runs), 0, "新槽比自己同槽旧代更大 → 放行");
    assert.equal(code([at("02", 1, 100), at("01", 8, 101), at("01", 9, 101)], runs), 0, "旧槽的成功（任何代际）都不会盖过新槽");
  });
  test("SHA 不符的成功不放行：调用方给出 sha 时，成功状态必须挂在这个提交上（url 以 /statuses/<sha> 结尾），不是就抛错", () => {
    const head = "a".repeat(40);
    const other = "b".repeat(40);
    const onCommit = (commit) => status("success", 100, { url: "https://api.github.com/repos/" + REPO + "/statuses/" + commit, description: "slot=01 gen=2 base=abcdef0" });
    const reap = { 100: run({ path: REAP, event: "schedule" }) };
    const withSha = (entry, commit) => pe.slotExitCode({ statuses: [entry], repo: REPO, serverUrl: SERVER, getRun: (id) => reap[id], sha: commit });
    assert.equal(withSha(onCommit(head), head), 0);
    assert.throws(() => withSha(onCommit(other), head), /another commit/);
    assert.throws(() => withSha(status("success", 100, { description: "slot=01 gen=2 base=abcdef0" }), head), /another commit/);
    assert.equal(code([onCommit(other)], reap), 0, "不给 sha 时不查（既有调用方式）");
  });
  test("来源不对 → 抛错（命令行退出 1）：链接不是本仓库的运行、运行来自别的工作流、事件不对、仓库不同", () => {
    const bad = [
      [status("success", 100, { target_url: "https://example.invalid/acme/shop/actions/runs/100" }), {}],
      [status("success", 100, { target_url: undefined }), {}],
      [status("success"), { 100: run({ path: ".github/workflows/e2e.yml@refs/heads/main" }) }],
      [status("success"), { 100: run({ event: "push" }) }],
      [status("success"), { 100: run({ event: "pull_request_target" }) }],
      [status("success"), { 100: run({ repository: { full_name: "evil/shop" } }) }],
      [status("error"), { 100: run({ path: ".github/workflows/migrate-integration.yml@refs/heads/main" }) }],
    ];
    for (const [entry, runs] of bad) assert.throws(() => code([entry], runs), /Slot status must point to the trusted workflow|Wrong slot status source/);
  });
});
