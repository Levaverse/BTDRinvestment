import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MIGRATIONS_DIR, MIRROR_FILES, branchCandidates, classify, findApproval, migrationName, migrationSourcesOf, parseApprovals, parseSyncSource, reviewRequirement,
} from "./change-classes.mjs";
import { allowsDirectMain, checksForClass, countNewMigrations, gitShowRaw, isTier, readProdMigrationCap, readTier, requiredChecksFromRules } from "./tier.mjs";
import { verifyModules } from "../../.ai/bin/batch-state.mjs";

// Read when called, not when this file is imported, so tests can set the variables after importing.
const repository = () => process.env.GITHUB_REPOSITORY;
const maintainer = () => process.env.MAINTAINER_GITHUB_LOGIN;
const machine = () => process.env.MACHINE_GITHUB_LOGIN;
const fullSha = /^[a-f0-9]{40}$/;

function requireEvidence(condition, reason) {
  if (!condition) throw new Error(reason);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", timeout: 30000 }).trim();
}

function api(endpoint, paginate = false) {
  const args = ["api", "--method", "GET", "repos/" + repository() + "/" + endpoint];
  if (paginate) args.push("--paginate", "--slurp");
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", timeout: 30000 }));
}

// Download one workflow artifact and read back its single JSON file. `fileName` (optional) is the only file the artifact may hold.
function downloadArtifact(runId, name, fileName) {
  const directory = mkdtempSync(join(tmpdir(), "artifact-"));
  try {
    execFileSync("gh", ["run", "download", String(runId), "-n", name, "-D", directory, "-R", repository()], { encoding: "utf8", timeout: 30000 });
    const entries = readdirSync(directory);
    const files = entries.filter((file) => file.endsWith(".json"));
    requireEvidence(files.length === 1 && (fileName === undefined || (entries.length === 1 && files[0] === fileName)),
      "Expected one JSON file in artifact " + name);
    return JSON.parse(readFileSync(join(directory, files[0]), "utf8"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Every function that reaches GitHub or Git takes an `io` as its last argument; tests pass fakes.
// `show` is the raw content of a blob (no trimming): the tier and authorization files are read from it, where leading or trailing blanks are part of the format.
export const defaultIo = { git, api, downloadArtifact, show: (spec) => gitShowRaw(spec) };

function hasRunEvidence(run, name, io = defaultIo) {
  if (!run?.id) return false;
  return io.api("actions/runs/" + run.id + "/artifacts?per_page=100", true)
    .flatMap((page) => page.artifacts).some((artifact) => artifact.name === name);
}

function isMaintainer(login) {
  const expected = maintainer();
  return typeof expected === "string" && expected.length > 0 && login === expected;
}

function isMachine(login) {
  const expected = machine();
  return typeof expected === "string" && expected.length > 0 && login === expected;
}

// The checks the bootstrap (stage-0 → main) head must carry when the machine account merges it: the guard passes a bootstrap by itself,
// e2e runs the locked acceptance on the foundation's preview. merge-gate.mjs asks for the same four in every tier.
export const BOOTSTRAP_CHECKS = Object.freeze(["verify", "guard", "e2e", "Vercel"]);

// Who actually merged the pull request: "maintainer", "machine" (MACHINE_GITHUB_LOGIN, unset when there is no separate account) or "other".
function mergerOf(pr, io) {
  const login = pr.merged_by?.login ?? io.api("pulls/" + pr.number).merged_by?.login;
  return isMaintainer(login) ? "maintainer" : isMachine(login) ? "machine" : "other";
}

// The maintainer-signed approval records live on main. A missing ref or file means no approvals (nothing is accepted
// through them); a file that is there but malformed is an error.
function readApprovals(io) {
  let text;
  try {
    text = io.git("show", "origin/main:.github/release-approvals.json");
  } catch {
    return [];
  }
  return parseApprovals(text).approvals;
}

function readReviews(pr, head, io = defaultIo) {
  return io.api("pulls/" + pr.number + "/reviews?per_page=100", true).flat()
    .filter((review) => review.commit_id === head && isMaintainer(review.user?.login)).at(-1)?.state === "APPROVED";
}

// The id of the workflow run behind an `integration-schema` status, when that status is a success whose link points at a
// successful `migrate-integration.yml` run on main in this repository; otherwise null. The creator is the caller's to check.
function trustedSchemaRunId(status, io) {
  const prefix = "https://github.com/" + repository() + "/actions/runs/";
  const id = status?.target_url?.startsWith(prefix) ? status.target_url.slice(prefix.length) : undefined;
  if (status?.state !== "success" || !/^\d+$/.test(id ?? "")) return null;
  const run = io.api("actions/runs/" + id);
  const trusted = run.repository?.full_name === repository() && run.head_branch === "main" && run.event === "workflow_run" &&
    run.path?.split("@")[0] === ".github/workflows/migrate-integration.yml" && run.conclusion === "success";
  return trusted ? id : null;
}

export function hasTrustedSchemaStatus(sha, io = defaultIo) {
  const incoming = io.api("commits/" + sha + "/statuses?per_page=100", true).flat()
    .find((status) => status.context === "integration-schema" && status.creator?.login === "github-actions[bot]");
  return trustedSchemaRunId(incoming, io) !== null;
}

// The workflow run that issued a status, when its target link points at a run in this repository.
function trustedRunId(url) {
  const trustedUrl = new RegExp("^https://github\\.com/" + repository().replaceAll(".", "\\.") + "/actions/runs/(\\d+)$");
  return trustedUrl.exec(url ?? "")?.[1];
}

// A status or check is either fine, not there yet (absent or still running) or definitely not acceptable (failed, or not from the trusted source).
const OK = "ok";
const PENDING = "pending";
const FAILED = "failed";

// The run behind a trusted `e2e` status: a success created by github-actions[bot] whose link is a successful e2e-status.yml run of this repository (event workflow_run)
// that carries the e2e-<head> artifact. Returns the run id, or null when the status cannot be trusted.
function trustedE2eRunId(status, head, io) {
  if (status?.state !== "success" || status.creator?.login !== "github-actions[bot]") return null;
  const runId = trustedRunId(status.target_url);
  const run = runId && io.api("actions/runs/" + runId);
  const trusted = run?.path?.split("@")[0] === ".github/workflows/e2e-status.yml" &&
    run.event === "workflow_run" && run.conclusion === "success" && hasRunEvidence(run, "e2e-" + head, io);
  return trusted ? runId : null;
}

// The e2e and Vercel half of the head evidence: a trusted `e2e` status (its run, event, conclusion and e2e-<head> artifact) and a Vercel success.
// `want` picks which of the two to look at (default both). Returns { problem, pending }: problem is the original English sentence or null;
// pending is true when nothing looked at is a definite failure and something simply has no result yet.
function e2eInspect(statuses, head, io, want = { e2e: true, vercel: true }) {
  const verdicts = [];
  if (want.e2e) {
    const e2e = statuses.find((status) => status.context === "e2e");
    if (!e2e || e2e.state === "pending") verdicts.push(PENDING);
    else verdicts.push(trustedE2eRunId(e2e, head, io) !== null ? OK : FAILED);
  }
  if (want.vercel) {
    const vercel = statuses.find((status) => status.context === "Vercel" && status.creator?.login === "vercel[bot]");
    verdicts.push(!vercel || vercel.state === "pending" ? PENDING : vercel.state === "success" ? OK : FAILED);
  }
  if (verdicts.every((verdict) => verdict === OK)) return { problem: null, pending: false };
  return { problem: "Missing trusted E2E or Vercel result on " + head, pending: !verdicts.includes(FAILED) };
}

// { ok, missing }: whether the head carries a trusted e2e and Vercel result. Same rule and same wording as checkEvidence.
export function verifyE2e(head, io = defaultIo) {
  if (!fullSha.test(head)) return { ok: false, missing: ["Missing trusted E2E or Vercel result on " + head] };
  const { problem } = e2eInspect(io.api("commits/" + head + "/statuses?per_page=100", true).flat(), head, io);
  return { ok: problem === null, missing: problem === null ? [] : [problem] };
}

// The guard half of the head evidence, judged on ONE status object (the newest `guard` status in `statuses`): PENDING when it is absent or still running,
// OK when it is a success created by github-actions[bot] whose link is a successful guard.yml run of this repository (event pull_request_target) that carries
// the guard-<head> artifact, FAILED otherwise. Returns { verdict, status }: callers that also need what the status says (the release target in its description)
// take it from this same status, so the source and the target are judged on one state, never on two reads that a guard re-run could separate.
// `release` ({ pr, target }, the release gate only): the content of the run's guard-<head>/guard-evidence.json must also say what the gate is judging now: head, pullRequest
// (the pull request number) and target (the main head the candidate merge was computed on) all equal. A re-run of a guard run from an older workflow (Actions re-runs keep the old
// workflow file) can carry the current SHA in the status description yet upload evidence without `target`, or for another target: it refuses.
export function inspectGuardStatus(statuses, head, io = defaultIo, { release } = {}) {
  const status = statuses.find((candidate) => candidate.context === "guard");
  if (!status || status.state === "pending") return { verdict: PENDING, status };
  const guardRunId = trustedRunId(status.target_url);
  const guardRun = guardRunId && io.api("actions/runs/" + guardRunId);
  let trusted = status.state === "success" && status.creator?.login === "github-actions[bot]" &&
    guardRun?.path?.split("@")[0] === ".github/workflows/guard.yml" &&
    guardRun.event === "pull_request_target" && guardRun.conclusion === "success" &&
    guardRun.repository?.full_name === repository() && hasRunEvidence(guardRun, "guard-" + head, io);
  if (trusted && release !== undefined) {
    let evidence;
    try {
      evidence = io.downloadArtifact(guardRunId, "guard-" + head, "guard-evidence.json");
    } catch {
      evidence = null;
    }
    trusted = evidence !== null && typeof evidence === "object" && evidence.head === head && fullSha.test(evidence.target ?? "") && evidence.target === release.target &&
      String(evidence.pullRequest) === String(release.pr) && /^[1-9]\d*$/.test(String(evidence.pullRequest));
  }
  return { verdict: trusted ? OK : FAILED, status };
}

// Like checkEvidence, with one more field: `pending` is true when the evidence is missing only because some check has no result yet
// (nothing failed or came from an untrusted source). merge-gate.mjs waits on that and refuses otherwise.
// opts.requiredChecks (a subset of verify, guard, e2e, Vercel; the main rules' list on a one-layer project) limits the check to those names and
// also applies to classes whose evidence is "none"; guardExempt classes still skip guard.
// opts.notAfter (an ISO time, the merge time of an already merged pull request) asks for the state the head had AT that time: only statuses created and
// check runs completed by then count, a verify run is judged by the newest one that had completed by then (all runs are listed, not just the latest), and
// a result that arrived later, or has no readable time, is as good as missing. Without it the head is judged as it is now (the merge gate).
export function inspectEvidence(cls, head, io = defaultIo, { requiredChecks, notAfter } = {}) {
  const bound = notAfter !== undefined;
  const limit = bound ? Date.parse(notAfter) : null;
  if (bound && !Number.isFinite(limit)) return { ok: false, missing: ["Missing a readable merge time for " + head], pending: false };
  const byThen = (time) => !bound || (typeof time === "string" && Number.isFinite(Date.parse(time)) && Date.parse(time) <= limit);
  const listed = Array.isArray(requiredChecks);
  if (cls.evidence === "none" && !listed) return { ok: true, missing: [], pending: false };
  // A class that needs no head check at all (approval records, tier and authorization files): nothing to look up, not even the statuses.
  if (listed && requiredChecks.length === 0) return { ok: true, missing: [], pending: false };
  const wants = (name) => !listed || requiredChecks.includes(name);
  if (!fullSha.test(head)) return { ok: false, missing: ["Missing reviewed pull request head"], pending: false };
  const statuses = io.api("commits/" + head + "/statuses?per_page=100", true).flat().filter((status) => byThen(status.created_at));
  const missing = [];
  const verdicts = [];
  if (wants("guard") && cls.guardExempt !== true) {
    // The target guard stamps the head with its trusted workflow run URL.
    verdicts.push(inspectGuardStatus(statuses, head, io).verdict);
  }
  if (wants("verify")) {
    const checkRuns = io.api("commits/" + head + "/check-runs?filter=" + (bound ? "all" : "latest") + "&per_page=100", true).flatMap((page) => page.check_runs);
    let verifies = checkRuns.filter((run) => run.name === "verify" && run.head_sha === head);
    let good;
    if (bound) {
      // The newest run that had completed by the merge decides; a run that finished later is not what the merge saw.
      verifies = verifies.filter((run) => run.completed_at && byThen(run.completed_at))
        .sort((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at) || (b.id ?? 0) - (a.id ?? 0));
      good = verifies.length > 0 && verifies[0].app?.slug === "github-actions" && verifies[0].conclusion === "success";
    } else {
      good = verifies.some((run) => run.app?.slug === "github-actions" && run.conclusion === "success");
    }
    // Not there yet: no verify run on this head at all, or every one of them has no conclusion.
    const running = verifies.every((run) => !run.conclusion || (run.status !== undefined && run.status !== "completed"));
    verdicts.push(good ? OK : running ? PENDING : FAILED);
  }
  if (verdicts.some((verdict) => verdict !== OK)) missing.push("Missing trusted guard and verify on " + head);
  const e2e = wants("e2e") || wants("Vercel") ? e2eInspect(statuses, head, io, { e2e: wants("e2e"), vercel: wants("Vercel") }) : { problem: null, pending: false };
  if (e2e.problem !== null) {
    missing.push(e2e.problem);
    verdicts.push(e2e.pending ? PENDING : FAILED);
  }
  return { ok: missing.length === 0, missing, pending: missing.length > 0 && !verdicts.includes(FAILED) };
}

// The evidence a pull request head must carry for the class that `classify` gave it: { ok, missing: [original English sentences] }.
// GitHub requires these named checks on the reviewed head. The target guard also stamps the head with its trusted workflow run URL.
// Classes with `evidence: "none"` need nothing here; classes with `guardExempt` skip the guard half.
// opts.notAfter: see inspectEvidence (the evidence as it stood at a merge time).
export function checkEvidence(cls, head, io = defaultIo, opts = {}) {
  const { ok, missing } = inspectEvidence(cls, head, io, opts);
  return { ok, missing };
}

// The latest `independent-review` status on a pull request head, checked against its source: { ok, reason, detail, runId, review }.
// reason: "ok", "review-pending" (no conclusion yet) or "review-invalid" (a conclusion that cannot be trusted or does not qualify). Trusted means:
//   - created by github-actions[bot], state success, target link a successful `independent-review.yml` run in this repository (dispatched, on main);
//   - that run carries the artifact review-<head> holding exactly one file, review.json, with exactly these eight keys;
//   - its pr and headSha match, verdict is approve, the reviewer's model family differs from the author's, and (strict) the checklist was strict.
// allowExpired: the caller vouches for the merge already (a trusted integration-schema on the merge commit, issued while the artifact was still there). Then an artifact that
// GitHub lists as expired (review artifacts are kept 90 days) does not refuse: the status and the run it points at are still checked, the eight keys can no longer be read
// (`review` is null, `expired` is true). An artifact that is not listed at all still refuses: expiry is the only thing forgiven.
export function verifyReview(prNumber, headSha, { strict = false, allowExpired = false } = {}, io = defaultIo) {
  const refuse = (detail) => ({ ok: false, reason: "review-invalid", detail });
  if (!fullSha.test(headSha) || !Number.isSafeInteger(prNumber) || prNumber < 1) return refuse("bad input");
  const status = io.api("commits/" + headSha + "/statuses?per_page=100", true).flat().find((candidate) => candidate.context === "independent-review");
  if (!status || status.state === "pending") return { ok: false, reason: "review-pending", detail: "no independent-review conclusion on " + headSha };
  if (status.state !== "success" || status.creator?.login !== "github-actions[bot]") return refuse("status is not a success from github-actions[bot]");
  const runId = trustedRunId(status.target_url);
  const run = runId && io.api("actions/runs/" + runId);
  if (!run || run.repository?.full_name !== repository() || run.path?.split("@")[0] !== ".github/workflows/independent-review.yml" ||
      run.event !== "workflow_dispatch" || run.head_branch !== "main" || run.conclusion !== "success") {
    return refuse("status does not point at a successful independent-review run on main");
  }
  const listed = io.api("actions/runs/" + run.id + "/artifacts?per_page=100", true).flatMap((page) => page.artifacts).find((artifact) => artifact.name === "review-" + headSha);
  if (!listed) return refuse("the run has no review-" + headSha + " artifact");
  if (listed.expired === true) {
    return allowExpired
      ? { ok: true, reason: "ok", detail: "review artifact expired; the merge carries a trusted integration-schema", runId: Number(runId), review: null, expired: true, url: status.target_url }
      : refuse("the review-" + headSha + " artifact has expired");
  }
  let review;
  try {
    review = io.downloadArtifact(runId, "review-" + headSha, "review.json");
  } catch {
    return refuse("cannot read review.json from the artifact");
  }
  const keys = ["authorFamily", "checklist", "headSha", "pr", "recordUrl", "reviewerFamily", "round", "verdict"];
  if (review === null || typeof review !== "object" || Array.isArray(review) || Object.keys(review).sort().join() !== keys.join()) {
    return refuse("review.json must have exactly the eight agreed keys");
  }
  const family = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  if (review.pr !== prNumber || review.headSha !== headSha || review.verdict !== "approve") return refuse("review.json is for another pull request or head, or did not approve");
  if (family(review.reviewerFamily) === "" || family(review.authorFamily) === "" || family(review.reviewerFamily) === family(review.authorFamily)) {
    return refuse("the reviewer must be a different model family from the author");
  }
  if (!["standard", "strict"].includes(review.checklist) || (strict && review.checklist !== "strict")) return refuse("the review checklist is not strict enough");
  if (!Number.isSafeInteger(review.round) || review.round < 1 || typeof review.recordUrl !== "string") return refuse("review.json has a malformed round or recordUrl");
  return { ok: true, reason: "ok", detail: "", runId: Number(runId), review, url: status.target_url };
}

// The full e2e's browser report for a head (the release gate asks for it: it stands in for "walk the core flow on a phone"). It must come from the very run that
// produced the trusted `e2e` verdict, not from any successful e2e.yml run on the same commit: the trusted status's run (e2e-status.yml) uploads e2e-<head>, whose
// deployment-evidence.json names the e2e.yml run it judged (`e2eRunId`); that run must be a successful e2e.yml run of this repository on exactly this commit and carry playwright-<head>.
// The record must also say the run was the integration (full-suite) mode (`integration: true`, written by the deployment check): a PR preview's subset run on the same commit
// uploads the same artifact name. An e2e-<head> artifact without a run id or without the mode (written before they were recorded), a different commit, or another run's report all refuse.
export function hasPlaywrightArtifact(head, io = defaultIo) {
  if (!fullSha.test(head)) return false;
  const status = io.api("commits/" + head + "/statuses?per_page=100", true).flat().find((candidate) => candidate.context === "e2e");
  const statusRunId = trustedE2eRunId(status, head, io);
  if (statusRunId === null) return false;
  let evidence;
  try {
    evidence = io.downloadArtifact(statusRunId, "e2e-" + head, "deployment-evidence.json");
  } catch {
    return false;
  }
  if (evidence === null || typeof evidence !== "object" || evidence.sha !== head || !Number.isSafeInteger(evidence.e2eRunId) || evidence.e2eRunId < 1) return false;
  // The same e2e.yml also runs the subset for a pull request preview and uploads a playwright-<head> report of the same name. Only a run the deployment check recorded as the
  // integration (full-suite) mode stands in for the release gate's full run; a record without the mode (written before it was recorded) or with a subset run refuses.
  if (evidence.integration !== true) return false;
  const run = io.api("actions/runs/" + evidence.e2eRunId);
  return run?.head_sha === head && run.conclusion === "success" && run.repository?.full_name === repository() &&
    run.path?.split("@")[0] === ".github/workflows/e2e.yml" && run.event === "deployment_status" && hasRunEvidence(run, "playwright-" + head, io);
}

// What `git diff-tree` says changed between two commits: [{ path, status, oldMode, newMode }].
function changesBetween(from, to, io) {
  const tokens = io.git("diff-tree", "-r", "--no-renames", "--raw", "-z", from, to).split("\0").filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, , , status] = tokens[i].slice(1).split(" ");
    changes.push({ path: tokens[i + 1], status, oldMode, newMode });
  }
  return changes;
}

function timestampsAt(commit, io) {
  const names = io.git("ls-tree", "-rz", "--name-only", commit, "--", MIGRATIONS_DIR).split("\0").filter(Boolean);
  return new Set(names.map((name) => migrationName.exec(name.split("/").at(-1))?.[1]).filter(Boolean));
}

// Is `commit` the same as `tip`, or an ancestor of it? Any git failure counts as no.
function isAncestorOrSelf(commit, tip, io) {
  try {
    io.git("merge-base", "--is-ancestor", commit, tip);
    return true;
  } catch {
    return false;
  }
}

// ───────── main sync (2.15) ─────────

const SYNC_BATCH = 200;

// path → "<mode> <type> <object>": the tree entries `commitish` has for these paths (a missing path has no entry).
// ls-tree reads path arguments literally (no wildcards); --full-tree makes both the arguments and the output relative to the repository root.
function treeEntries(commitish, paths, io) {
  const found = new Map();
  for (let i = 0; i < paths.length; i += SYNC_BATCH) {
    const output = io.git("ls-tree", "-r", "-z", "--full-tree", commitish, "--", ...paths.slice(i, i + SYNC_BATCH));
    for (const record of output.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab !== -1) found.set(record.slice(tab + 1), record.slice(0, tab));
    }
  }
  return found;
}

// The facts the "main-sync" class needs, collected from Git objects only:
//   message   the pull request head commit's message (the source is its single `Sync-Source:` line);
//   merged    the merge result to compare with the source: a merge commit or a candidate tree;
//   changes   what the merge changes against its target ([{ path, status, … }]);
//   mainFirstParents  (() => Set) the SHAs on the first-parent chain of main, read at most once and only when a source was named;
//   mainTip   when given (the preview), also report whether main's current head still has the source's entry for every changed path.
// Nothing is read from the source commit unless it is on main's first-parent chain, so an arbitrary commit named in a message is never trusted.
export function collectSyncFacts({ message, merged, changes, mainFirstParents, mainTip }, io = defaultIo) {
  const sourceSha = parseSyncSource(message) ?? undefined;
  const facts = { sourceSha, onMainFirstParent: false, mainEntries: [] };
  if (!sourceSha || !mainFirstParents().has(sourceSha)) return facts;
  facts.onMainFirstParent = true;
  const paths = changes.map(({ path }) => path);
  const source = treeEntries(sourceSha, paths, io);
  const result = treeEntries(merged, paths, io);
  facts.mainEntries = paths.map((path) => ({ path, merged: result.get(path) ?? "", source: source.get(path) ?? "" }));
  if (mainTip) {
    const tip = treeEntries(mainTip, paths, io);
    facts.sourceIsCurrentMain = paths.every((path) => (tip.get(path) ?? "") === (source.get(path) ?? ""));
  }
  return facts;
}

// How far back from the target `findTrustedBase` looks for a verified starting point.
export const MAX_BASE_SEARCH = 20;

// The verification policy of the release list. Every entry of the list releasesThrough returns carries `policy: <this number>` (`verified-releases.json`, the
// `verified-integration-input` artifact), and an incremental run only reuses the prefix of an artifact whose entries ALL carry a policy at least this high (see acceptPrefix):
// a list written by an older script (no `policy`, or a lower one) may hold merges the current rules refuse, and incremental mode never looks at the commits before the base,
// so such a list is not reused and the whole chain is verified again. Raise the number whenever a change makes the chain verification stricter.
//   1: D1 checklist merges (d1-intake) are checked against the merger and the tier of the merge (M3-B 1.9b fixes 1 and 2); lists from before have no `policy`.
//   2: the D1 checklist merges on the main side BEFORE a legacy release merge (a join entry) are checked too (M3-B 1.9b fix 3); a list written under 1 never looked at that stretch.
export const RELEASE_LIST_POLICY = 2;
const verifiedUnderCurrentPolicy = (entry) => Number.isSafeInteger(entry?.policy) && entry.policy >= RELEASE_LIST_POLICY;

// The newest verified starting point behind the target. `fromTarget` is the integration first-parent chain from the target (index 0) toward
// the oldest commit. Looks at the commits after the target, at most MAX_BASE_SEARCH of them; a commit qualifies when its latest
// `integration-schema` status is a success created by github-actions[bot] that points at a trusted migrate-integration.yml run on main,
// and that run's `verified-integration-input` artifact lists the commit. Returns { base, runId, prefix } (prefix: that artifact's list up to and
// including the base) or null.
export function findTrustedBase(fromTarget, io = defaultIo) {
  for (const sha of fromTarget.slice(1, 1 + MAX_BASE_SEARCH)) {
    const latest = io.api("commits/" + sha + "/statuses?per_page=100", true).flat().find((status) => status.context === "integration-schema");
    if (latest?.creator?.login !== "github-actions[bot]") continue;
    const runId = trustedSchemaRunId(latest, io);
    if (runId === null) continue;
    let releases;
    try {
      releases = io.downloadArtifact(runId, "verified-integration-input");
    } catch {
      continue;
    }
    const index = Array.isArray(releases) ? releases.findIndex((entry) => entry?.sha === sha) : -1;
    if (index !== -1) return { base: sha, runId, prefix: releases.slice(0, index + 1) };
  }
  return null;
}

// Did this commit change anything under the migrations directory, compared with its first parent?
function touchesMigrations(sha, io) {
  return io.git("diff-tree", "-r", "--no-renames", "--name-only", "-z", sha + "^1", sha, "--", MIGRATIONS_DIR).split("\0").some(Boolean);
}

// The prefix of a trusted run's list, ready to put in front of the commits that still need verifying; null when anything about it is off
// (the caller then verifies the whole chain). Every entry must be a commit on the current first-parent chain, neighbours must be first-parent
// neighbours, the last entry must be the base, and every entry must have been verified under the current policy (RELEASE_LIST_POLICY: a list written by an older script
// is never reused, whatever its structure). Entries are copied as they are (reviewedSha, reviewedBootstrap, policy and any other field stay) and marked trusted.
// A one-layer chain's list may hold a `join` entry (a legacy two-layer release merge R, `join` = its second parent P): the entries before it lie on P's own
// first-parent chain instead of the main chain, R's neighbour before it is P, and R's second parent is P (see releasesThrough).
function acceptPrefix({ base, prefix }, chain, io) {
  if (!prefix.length || prefix.at(-1)?.sha !== base) return null;
  const onChain = new Set(chain);
  try {
    for (const entry of prefix) {
      if (!fullSha.test(entry?.sha) || !verifiedUnderCurrentPolicy(entry)) return null;
      if (entry.join !== undefined) {
        if (!fullSha.test(entry.join)) return null;
        for (const sha of io.git("rev-list", "--first-parent", entry.join).split("\n")) onChain.add(sha);
      }
    }
    for (const [index, entry] of prefix.entries()) {
      if (!onChain.has(entry.sha)) return null;
      if (index === 0) continue;
      if (entry.join !== undefined) {
        if (prefix[index - 1].sha !== entry.join || io.git("rev-parse", entry.sha + "^2") !== entry.join) return null;
      } else if (io.git("rev-parse", entry.sha + "^1") !== prefix[index - 1].sha) return null;
    }
    // Lists written before the "no owner" value became null spell it "none"; a board that is itself called "none" keeps its name when it owns migrations.
    return prefix.map((entry) => ({ ...entry, owner: entry.owner === "none" && !touchesMigrations(entry.sha, io) ? null : entry.owner, trusted: true }));
  } catch {
    return null;
  }
}

// ───────── one-layer chain helpers (minimal tier: boards merge straight into main) ─────────

const APPROVALS_FILE = ".github/release-approvals.json";

function readFileAt(commit, path, io) {
  try {
    return io.git("show", commit + ":" + path);
  } catch {
    return null;
  }
}

// The checks main's ruleset requires (verify, guard, e2e, Vercel with a real integration id). Only a one-layer chain needs them.
function mainRequiredChecks(io) {
  try {
    return requiredChecksFromRules("main", io.api("rules/branches/main", true).flat());
  } catch {
    throw new Error("Cannot read the required checks of main");
  }
}

// HISTORICAL tier probe only: which commit of main's old history first says "minimal" (the tier switch). A commit that has no readable docs/tier.md (a project
// from before tiers existed, or an old commit that predates the file) simply is not "minimal" there. This leniency is for locating the cut in the past;
// it never decides what the CURRENT run may do: that goes through requireMainTier below, which refuses when the tier cannot be read.
const historicalTierAt = (commit, io) => {
  try {
    return readTier(commit, io);
  } catch {
    return null;
  }
};

// { readBlob } for strictReviewTriggers: file content on the target side (the first parent) and on the merged side.
const blobReader = (parent, merged, io) => (side, path) => readFileAt(side === "base" ? parent : merged, path, io);

// Does the newest record of an approval-record merge point back at a trusted strict review of the reviewed pull request?
// The artifact's head and the run must be the ones the record names. Used for machine-account merges of record pull requests.
export function recordReviewBackRef(record, io = defaultIo, { allowExpired = false } = {}) {
  if (!record?.review) return false;
  const verified = verifyReview(record.pr, record.headSha, { strict: true, allowExpired }, io);
  // An expired artifact (allowExpired) has no review.json to compare; the status sits on record.headSha, which must equal the record's reviewed head.
  const reviewedHead = verified.expired ? record.headSha : verified.review?.headSha;
  return verified.ok && verified.runId === record.review.runId && reviewedHead === record.review.headSha && record.review.headSha === record.headSha;
}

// Who may merge, by class (the "merger conditions" table): the maintainer always; a machine account only with the review the class asks for.
// `parent` is the merge's first parent: the target the pull request landed on, whose docs/tier.md says which tier the merge was made under.
function mergerAuthorized({ cls, mergedBy, pr, changes, ctx, parent, allowExpired = false }, io) {
  if (mergedBy === "maintainer") return true;
  if (mergedBy !== "machine") return false;
  // report needs no review; an approval record carries its own review reference, which its rule checks; the others never accept a machine account.
  if (cls.classId === "report" || cls.classId === "approval-record") return true;
  if (cls.classId === "maintainer-config" || cls.classId === "bootstrap") return false;
  // A D1 checklist merge is judged by the tier it was merged under (merge-gate.mjs's "D1 清单 PR" row):
  //   minimal: the one class where a machine account merges on the head's guard alone (no independent review; the guard on the head is the evidence checkEvidence asks for below);
  //   high: only the maintainer merges (merge-gate hands the pull request to the maintainer), so a machine account is refused even with a trusted review and guard;
  //   standard, or a tier that cannot be read: the review is required like for the other classes.
  if (cls.classId === "d1-intake") {
    const tier = historicalTierAt(parent, io);
    if (tier === "minimal") return true;
    if (tier === "high") return false;
  }
  const need = reviewRequirement(cls.classId, changes, ctx);
  return !need.required || verifyReview(pr.number, pr.head.sha, { strict: need.strict, allowExpired }, io).ok;
}

// Classes the old (two-layer) part of a one-layer chain may hold between its release merge and the tier switch.
const LEGACY_REGION_CLASSES = Object.freeze(["main-maintenance", "approval-record", "d1-intake", "maintainer-config"]);

// The shape a D1 checklist merge (d1-intake) may have in a one-layer chain, judged by the tier of its first parent (the target it landed on, the same reading mergerAuthorized uses):
//   minimal: merge-gate squashes it, so a two-parent commit is not what that tier makes (refused, whoever merged);
//   standard or high: merge-gate's method for every tier but minimal is the row's own "merge", so the merge commit [target, pull request head] is the compliant shape (the maintainer
//   at the high tier may also squash by hand, which stays a single-parent commit); the second parent must be the head of the pull request the merge belongs to;
//   a tier that cannot be read: no merge-gate verdict exists for it, nothing is accepted. Who merged and with what review is mergerAuthorized's business, for either shape.
// A project that started minimal, went up to standard or high and came back has such commits on the main chain the one-layer replay walks.
function d1MergeCommitShape(parents, pr, io) {
  const tier = historicalTierAt(parents[0], io);
  return (tier === "standard" || tier === "high") && parents.length === 2 && parents[1] === pr.head.sha;
}

function chainContext(io, chainBranch, requireChecks, observe) {
  const prs = new Map();
  let mainChain;
  let checks;
  return {
    io, chainBranch, requireChecks, observe,
    prFor: (sha) => {
      if (!prs.has(sha)) {
        const found = io.api("commits/" + sha + "/pulls?per_page=100", true).flat();
        prs.set(sha, found.find((candidate) => candidate.merged_at && candidate.merge_commit_sha === sha));
      }
      return prs.get(sha);
    },
    // main's first-parent chain, read only when a main-sync merge needs it.
    mainFirstParents: () => (mainChain ??= new Set(io.git("rev-list", "--first-parent", "origin/main").split("\n"))),
    mainChecks: () => (checks ??= mainRequiredChecks(io)),
  };
}

function unrecognised(sha, pr, branch, changes, cls) {
  // A merge that only lacks its approval record says so, so the status description (cut to 140 characters) names the wait.
  const missing = cls.details?.find(({ code }) => ["approval-record-missing", "stale-approval", "approval-record-conflict"].includes(code));
  const wait = missing ? missing.code + " pr=" + pr.number : null;
  const reasons = wait ? cls.reasons.slice(0, 2).concat([wait]) : cls.reasons.slice(0, 3);
  const error = new Error("Unrecognised integration merge " + sha + " (PR #" + pr.number + ", branch " + branch + ", " + changes.length + " files)" +
    (reasons.length ? ": " + reasons.join("; ") : ""));
  if (wait) error.summary = wait;
  return error;
}

// Verify one commit on the chain and append its entry to `releases`. `legacy` marks the old two-layer part of a one-layer chain
// (maintenance merges there may be merge commits; they may not touch migrations); `expectClass` names the class the commit must have.
function verifyMerge(sha, ctx, releases, { legacy = false, expectClass } = {}) {
  const { io, chainBranch, requireChecks } = ctx;
  const pr = ctx.prFor(sha);
  if (!releases.length) {
    if (!pr || pr.base.ref !== "main" || pr.head.ref !== "stage-0") return;
    const mergedBy = mergerOf(pr, io);
    // The bootstrap is merged by the maintainer (the manual's E2 action 9: merge-pr.sh run under the maintainer's login), or by the machine account through merge-gate.mjs:
    // then its head carries a trusted independent review and the four BOOTSTRAP_CHECKS, the same that merge-gate.mjs asked for.
    // A bootstrap commit that already carries a trusted integration-schema was checked this way when that status was issued (the chain starts with it): its head checks
    // are not read again, and its review artifact may have expired (kept 90 days; a full replay, every production migration, would otherwise refuse the whole chain).
    if (mergedBy === "machine") {
      const vouched = hasTrustedSchemaStatus(sha, io);
      requireEvidence(verifyReview(pr.number, pr.head.sha, { strict: false, allowExpired: vouched }, io).ok, "Missing trusted independent review on " + pr.head.sha);
      if (!vouched) {
        const evidence = checkEvidence({ evidence: "head-checks", guardExempt: false }, pr.head.sha, io, { requiredChecks: BOOTSTRAP_CHECKS });
        requireEvidence(evidence.ok, evidence.missing.join("; "));
      }
    }
    const boot = classify({
      phase: "release", baseBranch: pr.base.ref, headBranch: pr.head.ref, isFirstRelease: true,
      sameRepo: pr.head.repo?.full_name === repository(), mergedBy, mergedByAuthorized: mergedBy === "maintainer" || mergedBy === "machine",
    });
    requireEvidence(boot.ok, "The maintainer or the machine account must merge the bootstrap stage-0 PR");
    releases.push({ sha, owner: boot.owner, reviewedSha: pr.head.sha });
    return;
  }
  const fields = io.git("rev-list", "--parents", "-n", "1", sha).split(" ");
  const parents = fields.slice(1);
  if (!pr && parents.length === 1 && chainBranch === "integration") {
    // Recognize the maintainer's protected-main guard update mirrored to integration. Ask about main only when the diff could qualify.
    const changes = changesBetween(parents[0], sha, io);
    const onMainFirstParent = changes.length > 0 && changes.every(({ path }) => MIRROR_FILES.includes(path)) &&
      io.git("rev-list", "--first-parent", "origin/main").split("\n").includes(sha);
    const mirror = classify({ phase: "release", baseBranch: null, headBranch: null, parents: [parents[0]], changes, onMainFirstParent });
    if (mirror.ok) {
      releases.push({ sha, owner: mirror.owner });
      return;
    }
  }
  const mayBeMerge = chainBranch === "main" && parents.length === 2;
  requireEvidence(pr?.base.ref === chainBranch && pr.head.repo?.full_name === repository() && (parents.length === 1 || mayBeMerge),
    "Expected a single squash-merged pull request for " + sha);
  const branch = pr.head.ref;
  const candidates = branchCandidates(pr.base.ref, branch, chainBranch);
  const mergedBy = candidates.some((id) => id !== "module") ? mergerOf(pr, io) : "other";
  const changes = changesBetween(parents[0], sha, io);
  // A merge commit with a trusted integration-schema was verified, reviews included, when that status was issued: a review artifact that has expired since does not refuse it.
  let vouchedValue;
  const vouched = () => (vouchedValue ??= hasTrustedSchemaStatus(sha, io));
  const facts = {
    phase: "release", baseBranch: pr.base.ref, headBranch: branch, sameRepo: pr.head.repo?.full_name === repository(),
    changes, parents, modules: verifyModules(JSON.parse(io.git("show", parents[0] + ":docs/modules.json")).modules),
    mergedBy, mergedByAuthorized: true, prNumber: pr.number, headSha: pr.head.sha, deliveryBranch: chainBranch, allowTwoParents: legacy,
  };
  const readBlob = blobReader(parents[0], sha, io);
  if (candidates.includes("foundation-repair")) {
    facts.approval = readApprovals(io);
    facts.resultTree = io.git("rev-parse", sha + "^{tree}");
  }
  // A destructive migration is judged on the files as merged (the class rule checks the declaration against the statements).
  if (candidates.includes("destructive-migration")) facts.migrationSources = migrationSourcesOf(changes, (path) => readFileAt(sha, path, io));
  if (candidates.includes("approval-record")) {
    facts.approvalFiles = { before: readFileAt(parents[0], APPROVALS_FILE, io), after: readFileAt(sha, APPROVALS_FILE, io) };
    if (mergedBy === "machine") {
      try {
        facts.recordReviewOk = recordReviewBackRef(parseApprovals(facts.approvalFiles.after).approvals.at(-1), io, { allowExpired: vouched() });
      } catch {
        facts.recordReviewOk = false;
      }
    }
  }
  if (changes.some(({ path }) => path.startsWith(MIGRATIONS_DIR))) facts.existingTimestamps = timestampsAt(parents[0], io);
  if (candidates.includes("main-sync")) {
    // The source is declared in the pull request head commit's message; the merge result must match it entry for entry (the class rule checks that).
    const message = io.api("commits/" + pr.head.sha).commit?.message;
    Object.assign(facts, collectSyncFacts({ message, merged: sha, changes, mainFirstParents: ctx.mainFirstParents }, io));
    // A sync may not go back to an older main than the previous sync on this chain used.
    const previous = releases.findLast((entry) => entry.syncSource)?.syncSource;
    if (previous && facts.onMainFirstParent) {
      facts.prevSyncSource = previous;
      facts.prevSyncAncestor = isAncestorOrSelf(previous, facts.sourceSha, io);
    }
  }
  const covered = { covered: (disabledAt) => isAncestorOrSelf(sha, disabledAt, io) };
  let cls = classify(facts, covered);
  // Who merged: the maintainer, or a machine account with the review the class asks for. Decided after the class is known, because the review depends on it.
  if (cls.ok && !mergerAuthorized({ cls, mergedBy, pr, changes, ctx: { headBranch: branch, readBlob }, parent: parents[0], allowExpired: mergedBy === "machine" && vouched() }, io)) {
    cls = classify({ ...facts, mergedByAuthorized: false, recordReviewOk: false }, covered);
  }
  // Only a tier-switch merge (maintainer-config) may be a merge commit once the chain is one-layer; the old part accepts merge commits for its maintenance classes.
  // The one other exception is a D1 checklist merge (d1-intake) whose shape fits the tier it was made under (d1MergeCommitShape); only the shape is judged here, so a merge commit of
  // that shape whose merger or files are not acceptable is reported below with the class's own reason.
  if (mayBeMerge) {
    const d1Shape = candidates.includes("d1-intake") && d1MergeCommitShape(parents, pr, io);
    requireEvidence(legacy || d1Shape || (cls.ok && cls.classId === "maintainer-config"), "Expected a single squash-merged pull request for " + sha);
  }
  if (!cls.ok) throw unrecognised(sha, pr, branch, changes, cls);
  if (legacy) {
    requireEvidence(LEGACY_REGION_CLASSES.includes(cls.classId) && !changes.some(({ path }) => path.startsWith(MIGRATIONS_DIR)),
      "Unrecognised integration merge " + sha + " (PR #" + pr.number + ", branch " + branch + ") in the legacy part of the chain");
  }
  requireEvidence(expectClass === undefined || cls.classId === expectClass,
    "Unrecognised integration merge " + sha + " (PR #" + pr.number + ", branch " + branch + "): expected " + expectClass + ", found " + cls.classId);
  // A board that touches paths needing a stricter review (it is not a plain delivery) carries that review, wherever it merges.
  if (cls.classId === "module" && chainBranch === "main") {
    const need = reviewRequirement("module", changes, { headBranch: branch, readBlob });
    requireEvidence(!need.required || verifyReview(pr.number, pr.head.sha, { strict: need.strict, allowExpired: vouched() }, io).ok, "Missing trusted independent review on " + pr.head.sha);
  }
  if (cls.classId === "foundation-repair") {
    // A record that names its review keeps it honest: that review must still be the trusted one.
    const record = findApproval(facts.approval, { pr: pr.number, targetSha: parents[0] });
    requireEvidence(!record?.review || recordReviewBackRef(record, io, { allowExpired: vouched() }), "Missing trusted independent review on " + record?.headSha);
  }
  // A one-layer chain asks for the checks main's ruleset requires for this class (the same list merge-gate.mjs used, picked by the same checksForClass), not a fixed four;
  // that holds for every class, also the ones whose own evidence is "none" (a type sync still needs its head checks when no trusted integration-schema vouches for it).
  // Classes with fixed checks (d1-intake: guard; main-maintenance: verify) never read the ruleset. Nor does a commit that already has a trusted integration-schema:
  // the ruleset is read only once the head evidence is known to be needed, so a ruleset that cannot be read at the moment does not block history that is already vouched for.
  if (requireChecks && !vouched()) {
    const names = chainBranch === "main" ? checksForClass(cls.classId, ctx.mainChecks) : undefined;
    const headChecked = names ? names.length > 0 : cls.evidence !== "none";
    if (headChecked) {
      const evidence = checkEvidence(cls, pr.head.sha, io, names ? { requiredChecks: names } : {});
      requireEvidence(evidence.ok, evidence.missing[0]);
    }
  }
  releases.push({ sha, owner: cls.owner, typeSync: cls.typeSync, ...(cls.syncSource ? { syncSource: cls.syncSource } : {}) });
  ctx.observe?.(sha, cls, { pr, changes, readBlob });
}

// The legacy two-layer release merge R inside a one-layer chain's old part, checked against its second parent P (the integration head it released):
// two parents, P is the head of the PR (main <- integration, this repository), the merger is authorised, P has a trusted integration-schema, and R and P hold
// the same migrations directory (so nothing slipped in on the main side). Anything missing is "unverifiable"; a different migrations directory is a "mismatch".
function verifyLegacyRelease(sha, ctx) {
  const { io } = ctx;
  const unverifiable = (why) => new Error("legacy-prefix-unverifiable: " + why + " (" + sha + ")");
  const parents = io.git("rev-list", "--parents", "-n", "1", sha).split(" ").slice(1);
  const pr = ctx.prFor(sha);
  if (parents.length !== 2 || !pr || pr.base.ref !== "main" || pr.head.ref !== "integration" || pr.head.repo?.full_name !== repository() || pr.head.sha !== parents[1]) {
    throw unverifiable("not a release merge of this repository's integration head");
  }
  const treeOf = (commit) => {
    try {
      return io.git("rev-parse", commit + ":" + MIGRATIONS_DIR.replace(/\/$/, ""));
    } catch {
      return "";
    }
  };
  // The trees decide first: a mismatch is reported as such even when something else is also off.
  if (treeOf(sha) !== treeOf(parents[1])) throw new Error("legacy-prefix-mismatch: the main side changed migrations (" + sha + ")");
  const mergedBy = mergerOf(pr, io);
  const changes = changesBetween(parents[0], sha, io);
  const strict = reviewRequirement("release", changes, { headBranch: "integration", readBlob: blobReader(parents[0], sha, io) }).strict;
  const authorized = mergedBy === "maintainer" || (mergedBy === "machine" && verifyReview(pr.number, pr.head.sha, { strict }, io).ok);
  const cls = classify({
    phase: "release", baseBranch: "main", headBranch: "integration", sameRepo: true, parents, headSha: pr.head.sha, changes,
    secondParentOnChain: true, schemaTrusted: hasTrustedSchemaStatus(parents[1], io), migrationTreesEqual: true, mergedBy, mergedByAuthorized: authorized,
  });
  if (!cls.ok || cls.classId !== "release") throw unverifiable(cls.ok ? "not a release" : cls.reasons[0]);
  return parents[1];
}

// The main-side commits between the bootstrap and the last two-layer release merge R (R's join entry): the list does not hold them (what was released through them is covered by the
// integration chain behind R's second parent, and the migrations by R's tree check), and nothing else looks at them. A D1 checklist merge made there, under the standard or high tier,
// would therefore escape the merger check that the same merge after R gets. Every commit there whose pull request is a D1 (d1/* into main) goes through verifyMerge like the commits
// after R (legacy: the old part's merge commits are fine, d1-intake the only class it may be); its entry goes to `scratch` and is dropped, so the list keeps its join structure.
function verifyEarlyD1Merges(shas, ctx, scratch) {
  for (const sha of shas) {
    const pr = ctx.prFor(sha);
    if (!pr || !branchCandidates(pr.base.ref, pr.head.ref, "main").includes("d1-intake")) continue;
    verifyMerge(sha, ctx, scratch, { legacy: true, expectClass: "d1-intake" });
  }
}

// The release list up to `target`: [{ sha, owner, policy, typeSync?, reviewedSha?, syncSource?, join?, trusted? }], oldest first, starting at the bootstrap merge.
// `mode` "incremental" (default) starts from the newest verified base (see findTrustedBase) and only classifies and checks the commits after it;
// the list still starts at the bootstrap, its verified part marked `trusted: true`. `mode` "full", or no usable base (including a base whose list was written under an older
// RELEASE_LIST_POLICY), verifies the whole chain.
// `chainBranch` "main" is the one-layer chain (minimal tier: boards merge straight into main; first-parent chain of origin/main, delivery branch main);
// `chainRef` replaces origin/<chainBranch> as the chain's tip (used for the legacy part, which follows a release head's own first-parent chain).
// A one-layer chain whose project started as two-layer begins with a legacy part (see verifyLegacyRelease): its bootstrap is on a standard-tier commit, the first
// commit whose docs/tier.md says minimal is the tier switch (a maintainer-config merge), and what comes before it is checked by the two-layer rules.
export function releasesThrough(target, requireChecks = true, io = defaultIo, { mode = "incremental", chainBranch = "integration", chainRef, observe } = {}) {
  requireEvidence(fullSha.test(target), "Provide a full integration SHA");
  requireEvidence(["integration", "main"].includes(chainBranch), "Select the integration or the main chain");
  const chain = io.git("rev-list", "--first-parent", chainRef ?? "origin/" + chainBranch).split("\n");
  requireEvidence(chain.includes(target), "SHA must be on the " + chainBranch + " first-parent chain");
  const fromTarget = chain.slice(chain.indexOf(target));
  const found = mode === "full" ? null : findTrustedBase(fromTarget, io);
  const trustedPrefix = found ? acceptPrefix(found, chain, io) : null;
  const releases = trustedPrefix ? [...trustedPrefix] : [];
  const ordered = (trustedPrefix ? fromTarget.slice(0, fromTarget.indexOf(found.base)) : fromTarget).reverse();
  const ctx = chainContext(io, chainBranch, requireChecks, observe);
  let start = 0;
  if (chainBranch === "main" && !trustedPrefix) {
    const boot = ordered.findIndex((sha) => {
      const pr = ctx.prFor(sha);
      return pr?.base.ref === "main" && pr.head.ref === "stage-0";
    });
    if (boot !== -1 && historicalTierAt(ordered[boot], io) !== "minimal") {
      const cut = ordered.findIndex((sha, index) => index > boot && historicalTierAt(sha, io) === "minimal");
      requireEvidence(cut !== -1, "Tier switch to minimal not found");
      const old = ordered.slice(boot, cut);
      let join = -1;
      for (let at = old.length - 1; at > 0 && join === -1; at -= 1) {
        const pr = ctx.prFor(old[at]);
        if (pr?.base.ref === "main" && pr.head.ref === "integration" && io.git("rev-list", "--parents", "-n", "1", old[at]).split(" ").length === 3) join = at;
      }
      if (join === -1) {
        // No two-layer release happened: the old part is the bootstrap and maintenance merges.
        for (const sha of old) verifyMerge(sha, ctx, releases, { legacy: true });
      } else {
        const second = verifyLegacyRelease(old[join], ctx);
        const inner = releasesThrough(second, requireChecks, io, { mode, chainBranch: "integration", chainRef: second });
        requireEvidence(inner[0]?.sha === old[0], "legacy-prefix-unverifiable: the release chain does not start at this chain's bootstrap");
        verifyEarlyD1Merges(old.slice(1, join), ctx, [...inner]);
        releases.push(...inner, { sha: old[join], owner: null, join: second });
        for (const sha of old.slice(join + 1)) verifyMerge(sha, ctx, releases, { legacy: true });
      }
      start = cut;
      verifyMerge(ordered[cut], ctx, releases, { expectClass: "maintainer-config" });
      start = cut + 1;
    }
  }
  for (const sha of ordered.slice(start)) verifyMerge(sha, ctx, releases);
  requireEvidence(releases.length && releases.at(-1).sha === target, "Cannot identify reviewed integration baseline");
  // Every entry says which policy verified it: the entries just verified here carry the current one, a reused prefix keeps its own (acceptPrefix made sure it is not lower).
  return releases.map((entry) => (entry.policy === undefined ? { ...entry, policy: RELEASE_LIST_POLICY } : entry));
}

function verifySignal(event, workflowName, filename, trigger) {
  const run = event.workflow_run;
  const workflow = api("actions/workflows/" + workflowName);
  requireEvidence(run && event.repository?.full_name === repository() &&
    run.repository?.full_name === repository() && run.head_repository?.full_name === repository() &&
    run.workflow_id === workflow.id && run.path?.split("@")[0] === ".github/workflows/" + filename &&
    run.event === trigger && fullSha.test(run.head_sha), "Reject untrusted workflow signal");
  return run;
}

// Git config for a read-only fetch of main from a private repository. The checkouts here use persist-credentials: false, so no token stays in .git/config; the fetch gets the
// run's own read-only token (GH_TOKEN, the workflow's github.token with contents: read) for this one command, as `-c http.<server>/.extraheader=...` (nothing is written to disk).
// No GH_TOKEN (a public repository, a local run, tests) means no extra config.
export function readOnlyFetchConfig(env = process.env) {
  const token = env.GH_TOKEN;
  if (!token) return [];
  const server = (env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "");
  return ["-c", "http." + server + "/.extraheader=AUTHORIZATION: basic " + Buffer.from("x-access-token:" + token).toString("base64")];
}

// The tier that governs THIS run, read from the current origin/main (not from the commit the workflow was started on: a queued or re-run job can hold a commit
// from before main changed tier). A tier that cannot be read (file missing, damaged, unknown value) refuses the run: nothing is guessed, there is no
// "old project" fallback (a project from before tiers adds docs/tier.md first; `tier: standard` keeps the two-layer behaviour it had).
// A failed fetch of main is a refusal too, for every entry that decides what this run may do (manual's production mode, the integration entry, the last check before a production
// write): a cached origin/main can hold a tier that is no longer the current one. Only the maintainer-only bootstrap-test mode does not read the tier.
function requireMainTier(io) {
  try {
    io.git(...readOnlyFetchConfig(), "fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
  } catch {
    throw new Error("Cannot fetch the current main to check the tier");
  }
  try {
    return readTier("origin/main", io);
  } catch (error) {
    throw new Error("Cannot read the tier on the current main (" + error.message + ")");
  }
}

// A merged pull request counts as merged into main only when its merge commit is on origin/main's first-parent chain (a merge that main no longer holds, or that
// landed elsewhere, is not a release of main). Returns the merge commit.
function requireMergedOnMain(pr, io) {
  const merge = pr.merge_commit_sha;
  requireEvidence(fullSha.test(merge) && io.git("rev-list", "--first-parent", "origin/main").split("\n").includes(merge), "The merged pull request must be on the main first-parent chain");
  return merge;
}

// The merged commit of a two-layer release (standard and high tiers), checked the same way at all three places that look at it (manual's first verification, migrationWindow,
// the last check before the write): on main's first-parent chain, with exactly two parents, the second being `ref` (the verified integration release head; plan item 25).
// A single-parent commit (a squash or rebase merge) or a second parent that is not `ref` is not the release that was verified. Returns the merge commit and its parents.
function requireTwoLayerMerge(pr, ref, io) {
  const merge = requireMergedOnMain(pr, io);
  const parents = io.git("rev-list", "--parents", "-n", "1", merge).split(" ").slice(1);
  requireEvidence(parents.length === 2 && parents[1] === ref, "Use the merged release head: a two-parent merge commit whose second parent is the verified integration release head");
  return { merge, parents };
}

// The pull request a production migration targets, as it must be at the moment of checking (the first verification in manual() and the last check before the write in
// recheckProduction, both with the same function): it targets main of this repository, and
//   - minimal tier: it is merged and `ref` is its merge commit;
//   - standard and high tiers: its head is `ref`, the integration release head;
//   - merged: minimal tier, the merge commit is on main's first-parent chain; standard and high tiers, it is also a two-parent merge commit whose second parent is `ref`
//     (requireTwoLayerMerge: a single-parent commit or another second parent refuses, for every starter, in the first verification and in the last check before the write);
//   - not merged: it must still be open. A pull request that was closed without merging is no migration target, whatever else is green on its head.
// `ref` is what the maintainer entered (and the verified-context.json records); the head SHA must still be the one that was verified, a force-push after the verification refuses.
function requireReleaseTarget({ pr, ref, tier }, io) {
  requireEvidence(pr?.base?.ref === "main" && pr.head?.repo?.full_name === repository(), "Select the in-repository pull request targeting main");
  if (tier === "minimal") requireEvidence(Boolean(pr.merged_at) && pr.merge_commit_sha === ref, "Use the merge commit of the directly merged pull request");
  else requireEvidence(pr.head.ref === "integration" && pr.head.sha === ref, "Use the maintainer-reviewed integration release SHA");
  if (pr.merged_at) {
    // Minimal tier: the merge commit is `ref` (checked above), a single-parent squash commit on main. Two-layer tiers: a two-parent merge commit whose second parent is `ref`.
    if (tier === "minimal") requireMergedOnMain(pr, io);
    else requireTwoLayerMerge(pr, ref, io);
  } else requireEvidence(pr.state === "open", "The release pull request was closed without being merged");
}

// The window a production migration covers (interface review F13, F7): `target` is the main commit before the release, `result` the merged result (a tree or a commit),
// `head` the pull request head the review and the head checks are bound to. All three come from the pull request and the merge commit, never from main's current head.
//   - not merged yet (a two-layer release PR): target is main's head after a fetch, result the tree of `git merge-tree --write-tree target ref`, head is ref;
//   - merged: pr.merge_commit_sha must be on main's first-parent chain; a two-parent commit whose second parent is ref (a release merge) gives
//     target = its first parent, result = the commit, head = ref; a single-parent commit that is ref itself (a direct squash merge) gives target = ref^1,
//     result = ref, head = the pull request head. Anything else is refused.
//   `tier` (optional; manual passes it): "standard" or "high" requires the two-parent release merge (the same requireTwoLayerMerge) and refuses a single-parent commit;
//   without it either shape is accepted as described above.
export function migrationWindow({ pr, ref, tier }, io = defaultIo) {
  if (!pr.merged_at) {
    // Not merged: only a pull request that is still open is a release that is about to merge; a closed one is not a migration target.
    requireEvidence(pr.state === "open", "The release pull request was closed without being merged");
    try {
      io.git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
    } catch {
      // The checkout already holds main; a stale head only makes the migration count larger, which is the safe direction.
    }
    const target = io.git("rev-parse", "--verify", "origin/main^{commit}");
    const result = io.git("merge-tree", "--write-tree", "--no-messages", target, ref).split(/\s/)[0];
    requireEvidence(fullSha.test(result), "Cannot merge the release head into main");
    return { target, result, head: ref };
  }
  if (tier === "standard" || tier === "high") {
    const { merge, parents } = requireTwoLayerMerge(pr, ref, io);
    return { target: parents[0], result: merge, head: ref };
  }
  const merge = requireMergedOnMain(pr, io);
  const parents = io.git("rev-list", "--parents", "-n", "1", merge).split(" ").slice(1);
  if (parents.length === 2) {
    requireEvidence(parents[1] === ref, "Use the merged release head");
    return { target: parents[0], result: merge, head: ref };
  }
  requireEvidence(parents.length === 1 && merge === ref, "Use the merge commit of the directly merged pull request");
  return { target: parents[0], result: merge, head: pr.head.sha };
}

// Production migration (and the bootstrap test run): who may start it and what they must show, by tier (interface review F7, F13, F14).
//   maintainer: as before (their approval of the exact SHA, or REVIEWED_MIGRATION_SHA); no migration-count limit;
//   machine account (minimal and standard tiers only, never high): the independent review the merge needed, and no more new migrations than the authorization file allows.
// The same commit's e2e and Vercel result is always checked on its own (verifyE2e), whatever the main ruleset lists.
// `record` (optional): receives { tier } — the tier this verification ran under (null for bootstrap-test). The command line writes it next to the verified list
// (verified-context.json), and the last check before the production write only accepts the list under that same tier (recheckProduction).
export function manual(event, io = defaultIo, record = {}) {
  const { mode, ref, pull_request: value } = event.inputs ?? {};
  const tier = mode === "production" ? requireMainTier(io) : null;
  record.tier = tier;
  const byMaintainer = isMaintainer(process.env.GITHUB_ACTOR) && isMaintainer(process.env.GITHUB_TRIGGERING_ACTOR);
  const byMachine = (tier === "minimal" || tier === "standard") && isMachine(process.env.GITHUB_ACTOR) && isMachine(process.env.GITHUB_TRIGGERING_ACTOR);
  requireEvidence(process.env.GITHUB_REF === "refs/heads/main" && (byMaintainer || (mode === "production" && byMachine)),
    "Start manual migrations from protected main as the maintainer");
  requireEvidence(fullSha.test(ref) && /^[1-9]\d*$/.test(value), "Enter the reviewed full SHA and PR number");
  const pr = io.api("pulls/" + value);
  requireEvidence(pr.base.ref === "main" && pr.head.repo?.full_name === repository(),
    "Select the in-repository pull request targeting main");
  if (mode === "bootstrap-test") {
    requireEvidence(pr.head.ref === "stage-0" && pr.head.sha === ref && pr.state === "open", "Select the exact stage-0 PR head");
    requireEvidence(process.env.REVIEWED_SHA === ref, "The maintainer must independently confirm this exact SHA");
    return [{ sha: ref, owner: "foundation", reviewedBootstrap: true }];
  }
  requireEvidence(mode === "production", "Use the maintainer-reviewed integration release SHA");
  // The pull request is the migration target only while it is open (not merged yet) or merged into main's first-parent chain: a closed, unmerged one is refused here,
  // for every starter. The last check before the write (recheckProduction) asks the same question again with the recorded pull request number and SHA.
  requireReleaseTarget({ pr, ref, tier }, io);
  if (tier === "minimal") return manualOneLayer({ pr, ref, byMachine }, io);
  if (byMachine) {
    // A machine account starts a release only with the independent review the release needs and within the pre-authorized migration count.
    const window = migrationWindow({ pr, ref, tier }, io);
    const changes = changesBetween(window.target, window.result, io);
    const need = reviewRequirement("release", changes, { headBranch: "integration", readBlob: blobReader(window.target, window.result, io) });
    requireEvidence(verifyReview(pr.number, ref, { strict: need.strict }, io).ok, "Missing trusted independent review on " + ref);
    const count = countNewMigrations(window.target, window.result, io);
    const cap = readProdMigrationCap("origin/main", io);
    requireEvidence(count <= cap, "Production migrations exceed the pre-authorized file count (" + count + " > " + cap + ")");
  } else {
    requireEvidence(readReviews(pr, ref, io) || process.env.REVIEWED_SHA === ref, "Use the maintainer-reviewed integration release SHA");
  }
  requireEvidence(hasTrustedSchemaStatus(ref, io), "Test schema must already be green on this SHA");
  // The same trusted e2e and Vercel check the release chain uses; a status that only carries the right name is not enough.
  const e2e = verifyE2e(ref, io);
  requireEvidence(e2e.ok, e2e.missing[0]);
  // The production run always verifies the whole chain; it never starts from a verified base.
  return releasesThrough(ref, true, io, { mode: "full" });
}

// Minimal tier: `ref` is the squash commit of a pull request merged straight into main; the review and the head checks are bound to the pull request head, not to `ref`.
// (manual() has already checked, with requireReleaseTarget, that the pull request is merged and `ref` is its merge commit.)
function manualOneLayer({ pr, ref, byMachine }, io) {
  const window = migrationWindow({ pr, ref }, io);
  const head = window.head;
  if (!byMachine) requireEvidence(readReviews(pr, head, io) || process.env.REVIEWED_SHA === head, "Use the maintainer-reviewed integration release SHA");
  requireEvidence(hasTrustedSchemaStatus(ref, io), "Test schema must already be green on this SHA");
  const e2e = verifyE2e(head, io);
  requireEvidence(e2e.ok, e2e.missing[0]);
  let merged;
  const releases = releasesThrough(ref, true, io, { mode: "full", chainBranch: "main", observe: (sha, cls, info) => { if (sha === ref) merged = { cls, ...info }; } });
  requireEvidence(merged !== undefined, "Cannot classify the merge commit");
  // The checks the main ruleset lists for this class, on the pull request head (guard, verify and whatever else is listed).
  const names = checksForClass(merged.cls.classId, () => mainRequiredChecks(io));
  const heads = checkEvidence(merged.cls, head, io, { requiredChecks: names });
  requireEvidence(heads.ok, heads.missing[0]);
  if (byMachine) {
    const need = reviewRequirement(merged.cls.classId, merged.changes, { headBranch: merged.pr.head.ref, readBlob: merged.readBlob });
    if (need.required) {
      const verified = verifyReview(pr.number, head, { strict: need.strict }, io);
      requireEvidence(verified.ok && verified.review.headSha === head, "Missing trusted independent review on " + head);
    }
    const count = countNewMigrations(window.target, window.result, io);
    const cap = readProdMigrationCap("origin/main", io);
    requireEvidence(count <= cap, "Production migrations exceed the pre-authorized file count (" + count + " > " + cap + ")");
  }
  return releases;
}

// The last check before a production write (migrate.yml, right before the migrator runs, after the environment approval): the content to migrate stays bound to what the
// verify job already checked, but WHO may start it, the tier and the pre-authorized file count are read again from the current origin/main (fetched now; a failed fetch or
// an unreadable tier refuses). A run that was queued or re-run from before main moved to a stricter tier therefore does not keep the old policy.
// The verified list is bound to the tier it was verified under (`verified`, the verified-context.json the verify job wrote next to the list): what a tier accepts as a
// production migration differs (standard: an integration release head, maybe not merged yet; minimal: the single-parent squash commit on main), so a list verified under
// one tier does not run under another, in either direction. When the tier changed since, nothing is written: start the production migration again, so the same migration
// target (SHA and pull request) is verified under the current tier. A missing or unreadable record refuses as well.
// The record's pull request number and SHA are checked again too (requireReleaseTarget, `io.api` reads the pull request now): the target must still be open (not merged yet) with the verified head,
// or merged: on main's first-parent chain, and under the standard and high tiers as a two-parent merge commit whose second parent is the verified SHA (a single-parent commit refuses); closed without merging, or a head that is no longer the verified SHA, refuses. A record without the target refuses.
// Returns { actor: "maintainer", tier, cap: null } (the maintainer is never capped) or { actor: "machine", tier, cap } (minimal and standard tiers only; cap comes from the
// authorization file on main and is enforced by the migrator itself, inside the database transaction, against the files the ledger has not applied yet).
// Remaining window: this check runs before the migrator takes the database lock; the runs of this workflow are serialized by its concurrency group, so a tier change can only
// land between this check and the lock (seconds), and the migrator never reads main itself.
export function recheckProduction(io = defaultIo, verified) {
  requireEvidence(process.env.GITHUB_REF === "refs/heads/main", "Start production migrations from protected main");
  requireEvidence(verified !== null && typeof verified === "object" && verified.mode === "production" && isTier(verified.tier),
    "The verified migration list does not record the tier it was verified under; start the production migration again");
  // The migration target the list was verified for: the pull request number and the SHA entered at the start (verified-context.json records both).
  requireEvidence(typeof verified.ref === "string" && fullSha.test(verified.ref) && typeof verified.pull_request === "string" && /^[1-9]\d*$/.test(verified.pull_request),
    "The verified migration list does not record the migration target (SHA and pull request) it was verified for; start the production migration again");
  const tier = requireMainTier(io);
  requireEvidence(verified.tier === tier,
    "The tier changed from " + verified.tier + " (when the migration list was verified) to " + tier + "; start the production migration again so the same migration target is verified under the current tier");
  let result;
  if (isMaintainer(process.env.GITHUB_ACTOR) && isMaintainer(process.env.GITHUB_TRIGGERING_ACTOR)) result = { actor: "maintainer", tier, cap: null };
  else {
    const machineMayStart = (tier === "minimal" || tier === "standard") && isMachine(process.env.GITHUB_ACTOR) && isMachine(process.env.GITHUB_TRIGGERING_ACTOR);
    requireEvidence(machineMayStart, "The current main tier (" + tier + ") does not let this account start a production migration");
    result = { actor: "machine", tier, cap: readProdMigrationCap("origin/main", io) };
  }
  // The target is read again, now (after the environment approval): the pull request must still be what the list was verified for. Closed without merging while the run waited,
  // a head that moved, a merge commit that main no longer holds: refused, nothing is written. Merged as expected during the wait (merge commit on main's first-parent chain, the second parent being the verified SHA) passes.
  requireReleaseTarget({ pr: io.api("pulls/" + verified.pull_request), ref: verified.ref, tier }, io);
  return result;
}

// Lines for the GitHub Actions step output file. Does nothing outside Actions (GITHUB_OUTPUT unset).
function writeStepOutput(...lines) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
}

// One line for a status description: only letters, digits and : / # . _ - and spaces, at most 140 characters.
function oneLine(text) {
  return String(text).replace(/[^A-Za-z0-9:/#._ -]/g, "").slice(0, 140);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const readEvent = () => JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const mode = process.argv[2];
    let releases;
    if (mode === "production-recheck") {
      // No event is needed (the actor and the ref come from the run's own environment); the result goes to standard output for the workflow step.
      // The tier record next to the verified list (argument 3) is required; a missing or damaged file refuses.
      let verified = null;
      try {
        verified = JSON.parse(readFileSync(process.argv[3] ?? "", "utf8"));
      } catch {
        // verified stays null and recheckProduction refuses
      }
      process.stdout.write(JSON.stringify(recheckProduction(defaultIo, verified)) + "\n");
    } else if (mode === "manual") {
      const event = readEvent();
      const record = {};
      releases = manual(event, defaultIo, record);
      // The tier this verification ran under, for the last check before the production write (migrate.yml uploads and downloads it with the list).
      writeFileSync("verified-context.json", JSON.stringify({ mode: event.inputs.mode, tier: record.tier, ref: event.inputs.ref, pull_request: event.inputs.pull_request }, null, 2) + "\n");
    } else if (mode === "integration") {
      const run = verifySignal(readEvent(), "integration-merged.yml", "integration-merged.yml", "push");
      requireEvidence(["integration", "main"].includes(run.head_branch) && run.conclusion === "success", "Integration signal must be a successful integration push");
      // The chain follows the tier: integration for the two-layer tiers, main for the minimal tier. A push to the other branch is not this project's chain.
      // The tier is read from the current main and must be readable: with no tier (or a damaged one) this run is refused, not run as a two-layer project.
      // The signal is already trusted here, so the refusal is reported as a failed integration-schema on the signalled commit (signal_verified).
      let tier;
      try {
        tier = requireMainTier(defaultIo);
      } catch (error) {
        writeStepOutput("signal_verified=true", "signal_sha=" + run.head_sha);
        throw error;
      }
      const chainBranch = allowsDirectMain(tier) ? "main" : "integration";
      if (run.head_branch !== chainBranch) writeStepOutput("skip=true");
      else {
        // From here on the signal is trusted, so the workflow may report a failure for this SHA even when the chain below is not accepted.
        writeStepOutput("signal_verified=true", "signal_sha=" + run.head_sha);
        const newest = git("rev-parse", "origin/" + chainBranch);
        // Reconcile queued signals against current first-parent history. Concurrency queues
        // can collapse pending signals, so a single run publishes evidence for all seen SHAs.
        // RELEASE_CHAIN_MODE=full verifies the whole chain; any other value starts from the newest verified base.
        releases = releasesThrough(newest, true, defaultIo, { mode: process.env.RELEASE_CHAIN_MODE === "full" ? "full" : "incremental", chainBranch });
        requireEvidence(releases.some(({ sha }) => sha === run.head_sha), "Signal SHA is not in the accepted merge chain");
      }
    } else throw new Error("Select an explicit release verification mode");
    if (releases) writeFileSync("verified-releases.json", JSON.stringify(releases, null, 2) + "\n");
  } catch (error) {
    console.error(error.message);
    if (process.argv[2] === "integration") {
      try {
        writeStepOutput("reason=" + oneLine(error.summary ?? error.message));
      } catch (outputError) {
        console.error(outputError.message);
      }
    }
    process.exitCode = 1;
  }
}
