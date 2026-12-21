import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { branchCandidates, branchOwner, requiresSlot } from "./change-classes.mjs";

const repo = process.env.GITHUB_REPOSITORY;
const sha = /^[a-f0-9]{40}$/;
const numeric = (value) => /^\d+$/.test(String(value));

function api(path) {
  return JSON.parse(execFileSync("gh", ["api", "--method", "GET", "repos/" + repo + "/" + path], {
    encoding: "utf8", timeout: 15000,
  }));
}

function assert(valid, reason) {
  if (!valid) throw new Error(reason);
}

function projectId(deployment) {
  const payload = typeof deployment.payload === "string" ? JSON.parse(deployment.payload || "{}") : deployment.payload;
  return payload?.projectId ?? payload?.project?.id;
}

// The six tested-Vercel settings, read from the environment by name. `sha` is not part of it.
export function previewConfigFromEnv(env = process.env) {
  return {
    projectId: env.TEST_VERCEL_PROJECT_ID,
    env: env.TEST_VERCEL_DEPLOYMENT_ENV,
    actorId: env.TEST_VERCEL_ACTOR_ID,
    slug: env.TEST_VERCEL_PROJECT_SLUG,
    suffix: env.TEST_VERCEL_PREVIEW_SUFFIX,
    productionOrigin: env.PRODUCTION_ORIGIN,
  };
}

// The first unmet condition as its original English sentence, or null when the deployment is acceptable.
// Reads only its arguments. A malformed payload or environment_url still throws, as it always did.
function deploymentProblem(deployment, status, cfg) {
  const { projectId: project, env: environment, actorId: actor, slug, suffix, productionOrigin } = cfg ?? {};
  if (!(/^prj_\w+$/.test(project ?? "") && environment && numeric(actor) &&
    /^[a-z0-9-]+$/.test(slug ?? "") && /^[a-z0-9-]+\.vercel\.app$/.test(suffix ?? ""))) {
    return "Configure the tested Vercel project, actor, environment and immutable deployment domain.";
  }
  const eventProject = projectId(deployment);
  if (!(deployment.environment === environment && status.state === "success" &&
    deployment.production_environment === false && deployment.creator?.id === Number(actor) &&
    status.creator?.id === Number(actor) && sha.test(deployment.sha))) {
    return "Expected a successful deployment from the configured Vercel actor.";
  }
  // Vercel's native GitHub records can carry only the commit SHA and the immutable URL.
  // If the project ID is omitted, all status URL fields must match the pinned test host below.
  if (!(eventProject === project || (eventProject === undefined && deployment.ref === deployment.sha &&
    status.target_url === status.environment_url && status.log_url === status.environment_url))) {
    return "Expected the configured Vercel project or its native deployment status.";
  }
  const exact = new URL(status.environment_url);
  if (!(exact.origin === status.environment_url.replace(/\/$/, "") && exact.protocol === "https:" &&
    !exact.username && !exact.password && exact.port === "" &&
    exact.hostname.endsWith("-" + suffix))) {
    return "Use the exact HTTPS URL from the tested deployment record.";
  }
  const name = exact.hostname.slice(0, -(suffix.length + 1));
  if (!(name.startsWith(slug + "-") && /^[a-z0-9]{9}$/.test(name.slice(slug.length + 1)))) {
    return "Use the immutable Vercel deployment URL instead of a branch alias.";
  }
  if (productionOrigin && exact.origin === new URL(productionOrigin).origin) return "Reject the configured production origin.";
  return null;
}

function deploymentEvidence(deployment, status) {
  return { id: deployment.id, statusId: status.id, origin: new URL(status.environment_url).origin, sha: deployment.sha, ref: deployment.ref };
}

// Pure check: no environment, no API, no files, never throws. Returns { id, statusId, origin, sha, ref } or null.
// `cfg.sha`, when given, must equal the deployment's sha.
export function validateDeployment(deployment, status, cfg) {
  try {
    if (cfg?.sha !== undefined && deployment?.sha !== cfg.sha) return null;
    if (deploymentProblem(deployment, status, cfg) !== null) return null;
    return deploymentEvidence(deployment, status);
  } catch {
    return null;
  }
}

// The workflow-facing check: same rules, settings from the environment, failures thrown with the original sentence.
export function validate(deployment, status) {
  const problem = deploymentProblem(deployment, status, previewConfigFromEnv());
  if (problem !== null) throw new Error(problem);
  return deploymentEvidence(deployment, status);
}

// A native deployment record names the commit instead of a branch; it is the integration head when the SHAs match.
function deploymentBranch(evidence, integrationHead) {
  const branch = evidence.ref?.replace(/^refs\/heads\//, "");
  return branch === evidence.sha && integrationHead === evidence.sha ? "integration" : branch;
}

// What the deployment job exports: from the verified evidence, the matched PR (null for an integration deployment)
// and the current integration head (only looked up when the record names a commit).
// `class` is the change classes the PR's branch names could belong to, joined with "+" (empty when none); an integration deployment is "integration".
// `module` is the board id only when the branch can be nothing but an ordinary board branch, so every other kind runs the locked acceptance only.
// `slot` (M5 3.2) says whether this preview waits for a preview schema slot: every preview of a pull request that targets integration does (whatever its class), a preview of a pull request that targets main
// (stage-0) and an integration deployment do not. The same requiresSlot the slot workflows use decides it.
// A fix/<board>-<n> branch is also a possible destructive migration (which of the two depends on the files, and this reads only the branch name): it keeps the board's own cases either way,
// so an ordinary board fix does not lose them when the destructive-migration class is open.
export function deploymentOutputs({ evidence, pr, integrationHead }) {
  const integration = deploymentBranch(evidence, integrationHead) === "integration";
  const candidates = integration ? [] : branchCandidates(pr.base.ref, pr.head.ref);
  const kinds = candidates.filter((id) => id !== "destructive-migration");
  const module = kinds.length === 1 && kinds[0] === "module" ? branchOwner(pr.head.ref) ?? "" : "";
  return {
    sha: evidence.sha, origin: evidence.origin, integration, module, class: integration ? "integration" : candidates.join("+"),
    slot: integration ? false : requiresSlot({ baseBranch: pr.base.ref }),
  };
}

// 上传的证据文件：核验过的部署记录，加上这次是不是 integration（全量）模式。同一个 e2e.yml 对 PR 预览只跑子集、对 integration 部署跑全量，两边上传同名的 playwright 报告；
// 发布门禁据此只认全量那次（trusted-release.mjs hasPlaywrightArtifact）。
export function deploymentEvidenceRecord(evidence, outputs) {
  return { ...evidence, integration: outputs.integration === true };
}

// 预览槽位的信号（M5 3.2）：e2e.yml 的 deploy 作业在开启槽位后等它。取该提交最新一条 github-actions[bot] 发的 preview-schema 状态，
// 目标链接必须是本仓库的运行，且运行来自 preview-slots-apply.yml（事件 workflow_run）或 preview-slots-reap.yml（事件 schedule、workflow_dispatch）。
// 成功证据的契约（两个签发者共用）：apply 的新建、reap 的定时重建（中断的 building 换代后重建成功）都发 `slot=<NN> gen=<代> base=<7 位>` 的成功状态，指向各自的运行：
//   - 签发运行：路径、事件、仓库都要对上，运行成功才放行（运行没结束 → 再等，失败 → 2）；
//   - 代际：reap 签发的成功必须带格式完整的 slot/gen/base（来源不明的成功不放行）；同一提交上、**同一槽位**更老的成功状态里出现更大的代际，说明最新这条是被换代前的旧结果 → 2（代际按槽位各自递增，不同槽位的成功状态互不比较，换槽重建以最新一条为当前分配）；
//   - 提交：调用方给出 sha 时，成功状态必须就是挂在这个提交上的（状态的 url 以 /statuses/<sha> 结尾），否则抛错。
// reap 另有"已释放"这类 error，照样 2。退出码：0 槽位就绪；3 还没好（没有状态、pending、成功状态的运行还没结束）；2 失败或已释放（error、failure、运行失败、成功但证据不全）。
// 来源不对抛错（命令行退出 1）。纯函数：statuses 是 commits/<sha>/statuses 的结果（新的在前），getRun 查运行。
const SLOT_APPLY = ".github/workflows/preview-slots-apply.yml";
const SLOT_REAP = ".github/workflows/preview-slots-reap.yml";
const SLOT_SUCCESS = /^slot=(\d+) gen=([1-9][0-9]{0,15}) base=[0-9a-f]{7}$/;
// generation 按槽位各自递增（preview-slots.mjs 分配时 +1），所以代际只在同一槽位内可比；换槽（旧槽被别的 PR 占用、同一提交重开建在另一个槽位）后，旧槽的历史代际与新槽无关。
const allocationOf = (status) => {
  const match = SLOT_SUCCESS.exec(String(status.description ?? ""));
  return match ? { slot: Number(match[1]), generation: Number(match[2]) } : undefined;
};
export function slotExitCode({ statuses, repo, serverUrl, getRun, sha: commit }) {
  const slotStatuses = statuses.filter((candidate) => candidate.context === "preview-schema" && candidate.creator?.login === "github-actions[bot]");
  const status = slotStatuses[0];
  if (!status) return 3;
  const prefix = serverUrl + "/" + repo + "/actions/runs/";
  const runId = status.target_url?.startsWith(prefix) ? status.target_url.slice(prefix.length) : undefined;
  assert(numeric(runId), "Slot status must point to the trusted workflow.");
  const run = getRun(runId);
  const path = run.path?.split("@")[0];
  const fromApply = path === SLOT_APPLY && run.event === "workflow_run";
  const fromReap = path === SLOT_REAP && ["schedule", "workflow_dispatch"].includes(run.event);
  assert((fromApply || fromReap) && run.repository?.full_name === repo, "Wrong slot status source.");
  const finished = run.conclusion !== null && run.conclusion !== undefined;
  if (status.state === "success") {
    if (commit !== undefined) assert(typeof status.url === "string" && status.url.endsWith("/statuses/" + commit), "Slot status belongs to another commit.");
    const allocation = allocationOf(status);
    if (fromReap && allocation === undefined) return 2;
    if (allocation !== undefined && slotStatuses.slice(1).some((older) => {
      const previous = older.state === "success" ? allocationOf(older) : undefined;
      return previous !== undefined && previous.slot === allocation.slot && previous.generation > allocation.generation;
    })) return 2;
    if (run.conclusion === "success") return 0;
    return finished ? 2 : 3;
  }
  if (status.state === "pending") return finished && run.conclusion !== "success" ? 2 : 3;
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const mode = process.argv[2];
    if (mode === "deployment") {
      assert(event.repository?.full_name === repo && numeric(event.deployment?.id) && numeric(event.deployment_status?.id),
        "Require a deployment status from the current repository.");
      const id = event.deployment.id;
      const statusId = event.deployment_status.id;
      const evidence = validate(api("deployments/" + id), api("deployments/" + id + "/statuses/" + statusId));
      assert(evidence.sha === event.deployment.sha && evidence.sha === process.env.GITHUB_SHA, "Deployment and workflow SHAs differ.");
      let integrationHead;
      if (evidence.ref?.replace(/^refs\/heads\//, "") === evidence.sha) {
        integrationHead = execFileSync("git", ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/integration"],
          { encoding: "utf8", timeout: 15000 }).trim();
      }
      const branch = deploymentBranch(evidence, integrationHead);
      let pr = null;
      if (branch === "integration") {
        execFileSync("git", ["merge-base", "--is-ancestor", evidence.sha, "origin/integration"], { timeout: 15000 });
      } else {
        const prs = api("commits/" + evidence.sha + "/pulls?per_page=100").filter((candidate) =>
          candidate.state === "open" && candidate.head.sha === evidence.sha && candidate.head.repo?.full_name === repo &&
          (candidate.base.ref === "integration" || (candidate.base.ref === "main" && candidate.head.ref === "stage-0")) &&
          (branch === evidence.sha || candidate.head.ref === branch));
        assert(prs.length === 1, "Require one current in-repository PR head or a verified integration deployment.");
        pr = prs[0];
      }
      const outputs = deploymentOutputs({ evidence, pr, integrationHead });
      appendFileSync(process.env.GITHUB_OUTPUT, "sha=" + outputs.sha + "\norigin=" + outputs.origin + "\nintegration=" + outputs.integration + "\nmodule=" + outputs.module + "\nclass=" + outputs.class + "\nslot=" + outputs.slot + "\n");
      writeFileSync("deployment-evidence.json", JSON.stringify(deploymentEvidenceRecord(evidence, outputs)));
    } else if (mode === "publish") {
      const run = event.workflow_run;
      const workflow = api("actions/workflows/e2e.yml");
      assert(event.repository?.full_name === repo && run.repository?.full_name === repo &&
        run.head_repository?.full_name === repo && run.event === "deployment_status" && run.workflow_id === workflow.id &&
        run.path?.split("@")[0] === ".github/workflows/e2e.yml", "Reject an untrusted E2E source.");
      const evidence = JSON.parse(readFileSync("deployment-evidence.json", "utf8"));
      assert(numeric(evidence.id) && numeric(evidence.statusId) && evidence.sha === run.head_sha &&
        validate(api("deployments/" + evidence.id), api("deployments/" + evidence.id + "/statuses/" + evidence.statusId)).sha === evidence.sha,
      "Require deployment evidence bound to the E2E run SHA.");
      const state = run.conclusion === "success" ? "success" : "failure";
      // 把这次判定对着的 e2e.yml 运行号写进上传的证据文件：发布门禁据此回到同一次运行去取 playwright-<头> 报告，而不是同一提交上随便一次成功的运行。
      assert(numeric(run.id), "Require the E2E run id.");
      writeFileSync("deployment-evidence.json", JSON.stringify({ ...evidence, e2eRunId: Number(run.id) }));
      appendFileSync(process.env.GITHUB_OUTPUT, "sha=" + evidence.sha + "\nstate=" + state + "\n");
    } else if (mode === "schema") {
      const commit = process.argv[3];
      assert(sha.test(commit), "Require the full preview SHA.");
      const statuses = api("commits/" + commit + "/statuses?per_page=100");
      const status = statuses.find((candidate) => candidate.context === "integration-schema" && candidate.creator?.login === "github-actions[bot]");
      if (!status) process.exitCode = 3;
      else {
        const prefix = process.env.GITHUB_SERVER_URL + "/" + repo + "/actions/runs/";
        const runId = status.target_url?.startsWith(prefix) ? status.target_url.slice(prefix.length) : undefined;
        assert(numeric(runId), "Schema signal must point to the trusted workflow.");
        const run = api("actions/runs/" + runId);
        assert(run.path?.split("@")[0] === ".github/workflows/migrate-integration.yml" &&
          run.event === "workflow_run" && run.repository.full_name === repo, "Wrong schema status source.");
        if (status.state === "failure" || run.conclusion === "failure") process.exitCode = 2;
        else if (status.state !== "success" || run.conclusion !== "success") process.exitCode = 3;
      }
    } else if (mode === "slot") {
      const commit = process.argv[3];
      assert(sha.test(commit), "Require the full preview SHA.");
      process.exitCode = slotExitCode({
        statuses: api("commits/" + commit + "/statuses?per_page=100"), repo, serverUrl: process.env.GITHUB_SERVER_URL, getRun: (id) => api("actions/runs/" + id), sha: commit,
      });
    } else throw new Error("Select a trusted preview evidence operation.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
