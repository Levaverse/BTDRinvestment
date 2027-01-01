import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readTier, requiredChecksFromRules } from '../../.github/scripts/tier.mjs';
import { mainSyncedInto } from './delivery-base.mjs';
import { readLedger } from './batch-state.mjs';
import { readMergeEvidence } from './merge-evidence.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const branchPattern = /^(?:module|fix|report)\/[a-z0-9][a-z0-9-]*$/;
const workflowNames = new Set(['module-delivery', 'final-report']);
// Optional: the child-task graph (搁置后自动处理). Not loaded → no child tasks, the service still starts (an older project).
const optionalWorkflows = new Set(['foundation-revision']);
const tagPattern = /^archive\/[a-z0-9-]+\/[a-z0-9-]+\/attempt-[1-9][0-9]*(-local)?(-[2-9])?$/;
const failedConclusions = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

// 云端版谁开发、谁审查：读仓库里的 .ai/cezar/agents.json（只由 set-agents.mjs 改）。worker 写代码，reviewer 审查和代决，两款不同。
export const AGENT_CLIS = Object.freeze(['claude', 'codex']);
export function readAgents(repo) {
  const file = join(repo, '.ai/cezar/agents.json');
  let agents;
  try {
    agents = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('Cannot read .ai/cezar/agents.json (run node .ai/bin/set-agents.mjs claude|codex): ' + error.message);
  }
  if (!AGENT_CLIS.includes(agents?.worker) || !AGENT_CLIS.includes(agents?.reviewer) || agents.worker === agents.reviewer) {
    throw new Error('.ai/cezar/agents.json must name two different CLIs out of ' + AGENT_CLIS.join(', ') + ' as worker and reviewer');
  }
  return { worker: agents.worker, reviewer: agents.reviewer };
}

// What Cezar said when it refused a request: control characters removed, anything that looks like a token or a password in a URL masked,
// at most 300 characters. It goes into error messages, the service log and the ledger; notifications only name the CLI (loginNotice).
const secretLike = /sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._~+/-]+=*/g;
export function refusalDetail(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//***@')
    .replace(secretLike, '***').replace(/\s+/g, ' ').trim().slice(0, 300);
}

// Cezar 0.20.0 checks, before it accepts a run, that every CLI the graph uses is logged in, and answers HTTP 409
// "<CLI> credentials are unavailable" when it is not (manual 3.5.1 "驾驶舱认哪份登录"). Such an answer means the run was NOT accepted.
export function refusedForLogin(error) {
  return error?.cezarStatus === 409 && /credentials? (?:are|is) unavailable/i.test(error.cezarDetail ?? '');
}
// After such a refusal nothing new is submitted for 10 minutes (ledger.loginPause), so a broken login does not claim and release a
// board slot every round. Returns what Cezar said while the pause lasts, otherwise null.
export const loginRetryMs = 10 * 60000;
export function loginPaused(ledger, now) {
  const pause = ledger?.loginPause;
  return pause && Date.parse(now) - Date.parse(pause.since) < loginRetryMs ? String(pause.detail ?? '') : null;
}
// The phone notification for a refusal: names the CLI, not Cezar's text.
export function loginNotice(detail) {
  const cli = /claude/i.test(detail) ? 'Claude Code' : /codex/i.test(detail) ? 'Codex' : 'AI 命令行';
  return '驾驶舱认不到 ' + cli + ' 的登录（HTTP 409），拒收了新任务，暂停提交（已在跑的继续）。按手册 3.5.1"驾驶舱认哪份登录"处理，处理好后自动继续。';
}

// The login state Cezar shows for its agent accounts (GET /api/v1/workspace/agent-profiles). The response format is not documented
// [unverified]: only an account of the CLI whose status plainly says "not connected" counts as a problem; an unknown shape, a missing
// endpoint or a status word we do not recognise is no problem (the submit itself still reports a 409 clearly, see refusedForLogin).
const notConnected = /disconnect|unavailable|missing|not[ _-]?(?:logged|connected|configured|authenticated)|logged[ _-]?out|needs?[ _-]?login|expired|invalid|unauthori[sz]ed|error/i;
export function loginProblems(result, clis) {
  const list = Array.isArray(result) ? result
    : [result?.profiles, result?.agentProfiles, result?.accounts, result?.items].find(Array.isArray) ?? [];
  const text = value => (typeof value === 'string' && value ? value : null);
  const problems = [];
  for (const cli of clis) {
    const mine = list.filter(item => item && typeof item === 'object' && String(item.provider ?? item.runner ?? '').toLowerCase() === cli);
    const states = mine.map(item => ({ state: text(item.status) ?? text(item.state) ?? text(item.connection),
      why: text(item.reason) ?? text(item.message) ?? text(item.error) ?? text(item.detail) })).filter(item => item.state);
    // A problem only when every account of this CLI plainly says "not connected" (one in an unknown state might be the one in use).
    if (states.length === 0 || !states.every(item => notConnected.test(item.state))) continue;
    const [bad] = states;
    problems.push(cli + ' ' + refusalDetail(bad.state + (bad.why ? ' (' + bad.why + ')' : '')).slice(0, 160));
  }
  return problems;
}
export const LOGIN_PROBLEM = 'Cezar cannot use the agent login';

export async function openCezar(location, repo) {
  const origin = new URL(location);
  if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) ||
      origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) {
    throw new Error('Cezar must use a loopback HTTP origin');
  }
  async function request(path, body) {
    const response = await fetch(origin.origin + path, {
      redirect: 'error', signal: AbortSignal.timeout(12000),
      ...(body ? {
        method: 'POST',
        headers: { origin: origin.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      } : {}),
    });
    if (response.status !== (body ? 201 : 200)) {
      // Keep what Cezar said (a 409 names the CLI whose login it cannot use); the request carries no credentials to leak.
      const detail = refusalDetail(await response.text().catch(() => ''));
      const error = new Error('Cezar returned HTTP ' + response.status + ' while ' + (body ? 'submitting' : 'reading') + (detail ? ': ' + detail : ''));
      error.cezarStatus = response.status;
      error.cezarDetail = detail;
      throw error;
    }
    return response.json();
  }
  const registry = await request('/api/v1/projects');
  const root = realpathSync(repo);
  const matches = registry.projects.filter(project => project.root === root);
  if (matches.length !== 1 || !/^[a-zA-Z0-9_-]+$/.test(matches[0].id)) {
    throw new Error('Cannot identify the registered project');
  }
  const scope = '/api/v1/p/' + matches[0].id;
  return {
    configuration() { return request(scope + '/config'); },
    // Returns the optional workflows that are loaded (the child-task graph); a missing required one stops the service.
    async verifyWorkflows() {
      const result = await request(scope + '/workflows');
      const loaded = name => result.workflows?.some(workflow => workflow.name === name && workflow.source === 'file');
      if (!Array.isArray(result.issues) || result.issues.length > 0 || [...workflowNames].some(name => !loaded(name))) {
        throw new Error('The required Cezar workflows are not loaded');
      }
      return [...optionalWorkflows].filter(loaded);
    },
    // Read only. Problems with the logins of these CLIs as Cezar sees them; [] when all look connected or the state cannot be read.
    async agentLogins(clis) {
      let result;
      try {
        result = await request('/api/v1/workspace/agent-profiles');
      } catch {
        return [];
      }
      return loginProblems(result, clis);
    },
    async listRuns() {
      const runs = await request(scope + '/runs');
      if (!Array.isArray(runs)) throw new Error('Unexpected Cezar runs response');
      return runs;
    },
    async submit(workflow, task) {
      if ((!workflowNames.has(workflow) && !optionalWorkflows.has(workflow)) || typeof task !== 'string' || !task) {
        throw new Error('Invalid workflow submission');
      }
      const run = await request(scope + '/runs', {
        workflow, task, runner: readAgents(repo).worker, autonomous: true, worktree: true, generateFollowups: false,
      });
      if (typeof run.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(run.id)) {
        throw new Error('Cezar did not return a valid run ID');
      }
      return run;
    },
  };
}

// The other batches of this project: every `*.json` ledger in the project's state directory except the batch being created. Backups
// (`.bak-`, `.v1-`), summaries and fact files are not ledgers; a file that cannot be read as a ledger is listed in `unreadable` (by name).
export function listProjectLedgers(directory, exceptBatch) {
  const ledgers = [];
  const unreadable = [];
  if (!existsSync(directory)) return { ledgers, unreadable };
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith('.json') || /\.bak-|\.v1-|-summary|-facts/.test(name) || name === exceptBatch + '.json') continue;
    try {
      ledgers.push(readLedger(join(directory, name)));
    } catch {
      unreadable.push(name);
    }
  }
  return { ledgers, unreadable };
}

// Checks what carryOver proposes against GitHub and the delivery branch. A candidate passes only when its PR is MERGED with exactly that
// merge commit and the commit is on the delivery branch; on the minimal tier the merge evidence is read too (`evidence`: the full result, which
// may say "checks are missing" and then makes a "reconcile" entry). Anything that is a verdict (not merged, other commit, not on the branch)
// goes to `rejected`; anything that cannot be READ (GitHub down, evidence unreadable) throws, so the service stops instead of treating a
// merged module as "not merged" and doing it again.
// 上一批推迟过来的板块：它的 PR 必须还开着、来自本仓库、目标是交付分支、头分支就是 module/<板块>，才在这一批续做；
// 头提交取 PR 现在的头（提交前还会再核对一次）。不成立的照常从头做（提交时若还有开着的 PR，会转待对账）。
export async function verifyResumable(candidates, forge, base) {
  const resumable = [];
  const rejected = [];
  for (const item of candidates) {
    // 读不到 PR 就抛错（同 verifyCarried）：提交服务退出、重启后再试，不在读不到时悄悄放弃续做。
    const pr = forge.readPr(item.prNumber);
    if (pr?.state !== 'OPEN' || pr.isCrossRepository !== false || pr.baseRefName !== base || pr.headRefName !== 'module/' + item.id ||
        !shaPattern.test(pr.headRefOid ?? '')) {
      rejected.push({ id: item.id, why: 'pr-not-resumable' });
      continue;
    }
    resumable.push({ id: item.id, prNumber: item.prNumber, head: pr.headRefOid, resumes: item.resumes });
  }
  return { resumable, rejected };
}

export async function verifyCarried(candidates, forge, base) {
  const carried = [];
  const rejected = [];
  for (const item of candidates) {
    const pr = forge.readPr(item.prNumber);
    if (pr?.state !== 'MERGED') {
      rejected.push({ id: item.id, why: 'pr-not-merged' });
    } else if (pr.mergeCommit?.oid !== item.mergeSha) {
      rejected.push({ id: item.id, why: 'merge-commit-differs' });
    } else if (!forge.isOnDelivery(item.mergeSha, base)) {
      rejected.push({ id: item.id, why: 'not-on-delivery-branch' });
    } else if (base === 'main') {
      const evidence = await forge.mergeEvidence(item.prNumber, item.mergeSha);
      if (!evidence || evidence.why === 'unreadable') throw new Error('Merge evidence for a carried module could not be read');
      carried.push({ ...item, evidence });
    } else {
      carried.push({ ...item, evidence: null });
    }
  }
  return { carried, rejected };
}

// Which GitHub account the submit service works as: with CEZAR_GITHUB_LOGIN set (the development account, manual 3.5.3 "提交服务的设置"),
// `gh api user` must answer exactly that login. A wrong account or a rejected token is a setting to fix (the caller exits 78); GitHub
// not answering at all is retried. Without the setting nothing is checked (installs from before it).
export const GITHUB_LOGIN_PROBLEM = 'The submit service is not logged in to GitHub as CEZAR_GITHUB_LOGIN';
export function checkGithubLogin(expected, repo, invoke = defaultInvoke(repo)) {
  if (!expected) return;
  let login;
  try {
    login = invoke('gh', ['api', 'user', '--jq', '.login']);
  } catch (error) {
    const text = refusalDetail(String(error?.stderr ?? '') + ' ' + String(error?.message ?? ''));
    // A rate limit also answers 403: that passes, so it is retried, not a setting to fix.
    if (/rate limit|abuse|secondary/i.test(text)) throw new Error('GitHub could not be reached to check the submit service login');
    if (/Bad credentials|HTTP 40[13]|gh auth login|not logged in|authentication/i.test(text)) {
      throw new Error(GITHUB_LOGIN_PROBLEM + ': the token was rejected (' + text.slice(0, 120) + ')');
    }
    throw new Error('GitHub could not be reached to check the submit service login');
  }
  if (String(login).trim().toLowerCase() !== expected.toLowerCase()) { // GitHub logins are case-insensitive
    throw new Error(GITHUB_LOGIN_PROBLEM + ': gh answers ' + refusalDetail(login).slice(0, 60) + ', expected ' + expected);
  }
}

function defaultInvoke(repo) {
  return (file, args) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete env.GH_REPO;
    return execFileSync(file, args, {
      cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000, maxBuffer: 8 * 1024 * 1024, env,
    }).trim();
  };
}

// ── infrastructure events (written by classify-failure.mjs and wait-checks.sh, one JSON object per line) ──

export function gitCommonDir(repo) {
  const out = execFileSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  return resolve(repo, out);
}

const eventFile = directory => join(directory, 'cezar-infra-events.jsonl');

export function readInfraEvents(directory) {
  const file = eventFile(directory);
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '').slice(-500);
  const events = [];
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event && event.v === 1) events.push(event);
    } catch {
      // A damaged line is dropped.
    }
  }
  return events;
}

export function appendInfraEvent(directory, event) {
  appendFileSync(eventFile(directory), JSON.stringify({ v: 1, ...event }) + '\n', 'utf8');
}

// { latestAt, prs }: only "classified infra-*" entries whose latest word is still red count.
export function infraSummary(lines, now, windowMs) {
  const latest = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    if (line?.event !== 'classified' && line?.event !== 'recovered') continue;
    const at = Date.parse(line.at);
    const key = Number.isSafeInteger(line.pr) ? 'pr#' + line.pr : typeof line.sha === 'string' ? 'integration@' + line.sha : null;
    if (!key || !Number.isFinite(at)) continue;
    if (!latest.has(key) || at >= latest.get(key).time) latest.set(key, { time: at, at: line.at, line });
  }
  let latestAt = null;
  let latestTime = -Infinity;
  let prs = 0;
  const current = Date.parse(now);
  for (const { time, at, line } of latest.values()) {
    if (line.event !== 'classified' || typeof line.class !== 'string' || !line.class.startsWith('infra-')) continue;
    if (time > latestTime) {
      latestTime = time;
      latestAt = at;
    }
    if (current - time <= windowMs && time <= current) prs++;
  }
  return { latestAt, prs };
}

export function archiveInfraEvents(directory, dest) {
  const file = eventFile(directory);
  if (!existsSync(file)) return false;
  try {
    renameSync(file, dest);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    copyFileSync(file, dest);
    truncateSync(file, 0);
  }
  return true;
}

// Every ledger file of a project directory (~/cezar-state/<project>/). Skips backups (.bak-), version 1 originals (.v1-), temporary
// files, summaries and facts snapshots (they are not .json). Unreadable files are dropped. Shared by the report snapshot and the carry-over check.
export function readLedgerDirectory(directory) {
  const found = [];
  let names = [];
  try {
    names = readdirSync(directory);
  } catch {
    return found;
  }
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.') || name.includes('.bak-') || name.includes('.v1-')) continue;
    try {
      found.push({ file: join(directory, name), data: JSON.parse(readFileSync(join(directory, name), 'utf8')) });
    } catch {
      // A file that is not a ledger is not our business.
    }
  }
  return found;
}

// The integration head is red: ask the failure classifier about the failed run. Without it, answer "unknown".
export async function classifyIntegrationRed(workflowRun, invoke = defaultInvoke(process.cwd())) {
  try {
    if (!Number.isSafeInteger(Number(workflowRun)) || Number(workflowRun) <= 0) throw new Error('Invalid run');
    const { classifyCheck } = await import('./classify-failure.mjs');
    const text = invoke('gh', ['run', 'view', String(workflowRun), '--log-failed']);
    const logs = text.length > 4 * 1024 * 1024 ? text.slice(-4 * 1024 * 1024) : text;
    const result = classifyCheck({ check: 'e2e', logs });
    return { class: result.class, reason: result.reason };
  } catch {
    return { class: 'unknown', reason: 'classifier-unavailable' };
  }
}

export function openForge(repo, invoke = defaultInvoke(repo), { deliveryBase = 'integration', readEvidence = readMergeEvidence } = {}) {
  const git = (...args) => invoke('git', args);
  const gh = (...args) => JSON.parse(invoke('gh', args));
  const slug = 'repos/{owner}/{repo}';
  // body: a parked draft carries its park cause there (<!-- park-cause v1 code=… -->, written by delivery.sh).
  const prFields = 'number,state,baseRefName,headRefName,isCrossRepository,isDraft,headRefOid,mergeCommit,url,body';
  const stateFields = 'number,state,isDraft,title,headRefOid,mergeCommit,baseRefName,headRefName,isCrossRepository';
  const checkBranch = branch => {
    if (typeof branch !== 'string' || !branchPattern.test(branch)) throw new Error('Invalid task branch');
  };
  const checkTag = name => {
    if (typeof name !== 'string' || !tagPattern.test(name)) throw new Error('Invalid archive tag name');
  };
  const checkSha = sha => {
    if (!shaPattern.test(sha ?? '')) throw new Error('Invalid commit SHA');
  };
  const lsRemote = ref => {
    const out = git('ls-remote', 'origin', ref);
    const line = out.split('\n').find(entry => entry.endsWith('\t' + ref));
    const sha = line?.split('\t')[0];
    return shaPattern.test(sha ?? '') ? sha : null;
  };
  function isAncestor(ancestor, tip) {
    if (!shaPattern.test(ancestor) || !shaPattern.test(tip)) throw new Error('Invalid ancestry input');
    try {
      git('merge-base', '--is-ancestor', ancestor, tip);
      return true;
    } catch (error) {
      if (error.status === 1) return false;
      throw new Error('Could not verify integration ancestry');
    }
  }
  function mainSync(sha) {
    checkSha(sha);
    const tip = git('rev-parse', '--verify', 'refs/remotes/origin/integration^{commit}');
    return mainSyncedInto({ git }, sha, tip);
  }
  // The newest deployment-triggered e2e run on this integration commit: { state: 'none' | 'running' | 'deploy-failed' | 'completed', id }.
  function e2eRun(tip) {
    if (!shaPattern.test(tip)) throw new Error('Invalid integration SHA');
    const runs = gh('api', slug + '/actions/workflows/e2e.yml/runs', '--method', 'GET',
      '-f', 'head_sha=' + tip, '-f', 'branch=integration', '-f', 'event=deployment_status', '--paginate', '--slurp');
    const recent = runs.flatMap(page => page.workflow_runs)
      .filter(run => run.head_branch === 'integration' && run.head_sha === tip && run.event === 'deployment_status')
      .sort((a, b) => b.id - a.id)[0];
    if (!recent) return { state: 'none', id: null };
    const id = Number.isSafeInteger(recent.id) ? recent.id : null;
    if (recent.status !== 'completed') return { state: 'running', id };
    const jobs = gh('api', slug + '/actions/runs/' + recent.id + '/jobs?filter=latest', '--paginate', '--slurp')
      .flatMap(page => page.jobs).filter(job => job.head_sha === tip && job.name === 'deploy');
    return { state: jobs.length === 1 && jobs[0].conclusion !== 'success' ? 'deploy-failed' : 'completed', id };
  }
  function selectE2e(tip) {
    const runs = gh('api', slug + '/actions/workflows/e2e.yml/runs', '--method', 'GET',
      '-f', 'head_sha=' + tip, '-f', 'branch=integration', '-f', 'event=deployment_status',
      '--paginate', '--slurp');
    const recent = runs.flatMap(page => page.workflow_runs)
      .filter(run => run.head_branch === 'integration' && run.head_sha === tip &&
        run.event === 'deployment_status' && Number.isSafeInteger(run.id))
      .sort((a, b) => b.id - a.id)[0];
    if (!recent || recent.status !== 'completed') return null;
    const jobs = gh('api', slug + '/actions/runs/' + recent.id + '/jobs?filter=latest', '--paginate', '--slurp');
    const exact = jobs.flatMap(page => page.jobs).filter(job => job.head_sha === tip);
    const deploy = exact.filter(job => job.name === 'deploy');
    const browser = exact.filter(job => job.name === 'browser');
    if (deploy.length !== 1 || deploy[0].status !== 'completed' || deploy[0].conclusion !== 'success' ||
        browser.length !== 1 || browser[0].status !== 'completed') return null;
    const result = browser[0].conclusion;
    const outcome = result === 'success' && recent.conclusion === 'success' ? 'green' :
      failedConclusions.has(result) && failedConclusions.has(recent.conclusion) ? 'red' : null;
    if (!outcome) return null;

    const state = outcome === 'green' ? 'success' : 'failure';
    const statuses = gh('api', slug + '/commits/' + tip + '/statuses?per_page=100', '--paginate', '--slurp').flat();
    const status = statuses.find(entry => entry.context === 'e2e');
    if (status?.state !== state || status.creator?.login !== 'github-actions[bot]') return null;
    const target = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)$/.exec(status.target_url ?? '');
    if (!target) return null;
    const [, repository, publisherId] = target;
    const publisher = gh('api', slug + '/actions/runs/' + publisherId);
    if (publisher.path?.split('@')[0] !== '.github/workflows/e2e-status.yml' ||
        publisher.repository?.full_name !== repository || publisher.event !== 'workflow_run' ||
        publisher.status !== 'completed' || publisher.conclusion !== state) return null;
    const artifacts = gh('api', slug + '/actions/runs/' + publisherId + '/artifacts?per_page=100', '--paginate', '--slurp')
      .flatMap(page => page.artifacts);
    if (!artifacts.some(artifact => artifact.name === 'e2e-' + tip && artifact.expired === false)) return null;
    return { sha: tip, outcome, workflowRun: recent.id };
  }
  return {
    fetchRefs() { git('fetch', '--prune', 'origin'); },
    // The delivery branch's ruleset must still be there. `integration`: the three rule types and the required checks (the high tier
    // also needs independent-review); `main` (the minimal tier, no integration branch): the three rule types and a required-check list
    // that tier.mjs accepts (it must name verify and guard). The tier is read from origin/main, which fetchRefs just refreshed.
    verifyDeliveryRules(base) {
      if (base !== 'main' && base !== 'integration') throw new Error('verifyDeliveryRules needs the delivery branch');
      const rules = gh('api', slug + '/rules/branches/' + base);
      const types = new Set(rules.map(rule => rule.type));
      const required = rules.filter(rule => rule.type === 'required_status_checks')
        .flatMap(rule => rule.parameters?.required_status_checks ?? []);
      const enabled = new Set(required.filter(check => Number.isSafeInteger(check.integration_id) && check.integration_id > 0)
        .map(check => check.context));
      const kinds = ['pull_request', 'non_fast_forward', 'deletion'];
      if (base === 'main') {
        if (kinds.some(type => !types.has(type))) throw new Error('Required main rules are missing');
        requiredChecksFromRules('main', rules);
        return;
      }
      const needed = ['verify', 'guard', 'e2e', 'Vercel'];
      let tier;
      try {
        tier = readTier('origin/main', { git: (...args) => invoke('git', args), show: spec => invoke('git', ['show', spec]) });
      } catch {
        throw new Error('Cannot read docs/tier.md from origin/main');
      }
      if (tier === 'high') needed.push('independent-review');
      if (kinds.some(type => !types.has(type)) || needed.some(check => !enabled.has(check))) {
        // Say what is missing: a check named without its source (integration_id) is the usual one (manual B.6, E3 action 1).
        const named = new Set(required.map(check => check.context));
        const what = [...kinds.filter(type => !types.has(type)).map(type => 'rule ' + type),
          ...needed.filter(check => !enabled.has(check)).map(check => named.has(check) ? check + ' has no source (integration_id)' : check + ' is not required')];
        throw new Error('Required integration rules are missing: ' + what.join(', '));
      }
    },
    readPr(number) {
      if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid PR number');
      return gh('pr', 'view', String(number), '--json', prFields);
    },
    listOpenPrs(branch) {
      if (!branchPattern.test(branch)) throw new Error('Invalid task branch');
      return gh('pr', 'list', '--head', branch, '--state', 'open', '--limit', '2', '--json', prFields);
    },
    readDecisionRecord(sha, id) {
      if (!shaPattern.test(sha) || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid decision scope');
      try {
        const data = gh('api', slug + '/contents/docs/decisions/' + id + '.md?ref=' + sha);
        if (data.encoding !== 'base64' || typeof data.content !== 'string') return null;
        return Buffer.from(data.content, 'base64').toString('utf8');
      } catch {
        return null;
      }
    },
    // Does integration carry main's baseline (this commit of main)? Not ancestry alone: main reaches integration as --make-sync squash
    // commits, so after a sync or a release main is no longer an ancestor; then the "main first" files must be the same on both
    // (delivery-base.mjs mainSyncedInto). → { ok, how, differing }
    mainSync,
    // `base` is required: a missing or unknown delivery branch is a bug in the caller, never "not merged".
    isOnDelivery(sha, base) {
      if (base !== 'main' && base !== 'integration') throw new Error('isOnDelivery needs the delivery branch');
      try {
        git('fetch', 'origin', 'refs/heads/' + base + ':refs/remotes/origin/' + base);
      } catch {
        throw new Error('The delivery branch ' + base + ' is not on origin');
      }
      const tip = git('rev-parse', '--verify', 'refs/remotes/origin/' + base + '^{commit}');
      return isAncestor(sha, tip);
    },
    remoteBranchHead(branch) {
      checkBranch(branch);
      return lsRemote('refs/heads/' + branch);
    },
    // The numbers already used on origin for fix/<id>-<n>: the claim board takes the larger of these and its own counter.
    remoteFixNumbers(id) {
      if (typeof id !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)) throw new Error('Invalid module ID');
      const out = git('ls-remote', 'origin', 'refs/heads/fix/' + id + '-*');
      const pattern = new RegExp('^refs/heads/fix/' + id + '-([0-9]+)$');
      return out.split('\n').map(line => pattern.exec(line.split('\t')[1] ?? '')?.[1]).filter(Boolean).map(Number);
    },
    remoteTag(name) {
      checkTag(name);
      return lsRemote('refs/tags/' + name);
    },
    // The newest "wip:" checkpoint commit on a task branch of this checkout (read only): { sha, at } or null.
    lastCheckpoint(branch) {
      checkBranch(branch);
      let out;
      try {
        out = git('log', '-1', '--format=%H%x09%cI', '--grep=^wip:', 'refs/heads/' + branch);
      } catch {
        return null;
      }
      const [sha, at] = String(out).trim().split('\t');
      return shaPattern.test(sha ?? '') ? { sha, at: at || null } : null;
    },
    localBranchHead(branch) {
      checkBranch(branch);
      try {
        const sha = git('rev-parse', '--verify', '--quiet', 'refs/heads/' + branch);
        return shaPattern.test(sha) ? sha : null;
      } catch {
        return null;
      }
    },
    worktreeHolding(branch) {
      checkBranch(branch);
      let path = null;
      for (const line of git('worktree', 'list', '--porcelain').split('\n')) {
        if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
        if (line === 'branch refs/heads/' + branch) return path;
      }
      return null;
    },
    isAncestorOf(ancestor, tip) {
      return isAncestor(ancestor, tip);
    },
    fetchBranch(branch) {
      checkBranch(branch);
      git('fetch', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch);
    },
    readPrState(number) {
      if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid PR number');
      return gh('pr', 'view', String(number), '--json', stateFields);
    },
    // Every open PR whose head is this branch. A full page means there may be more: that is an error, never a shorter list.
    listPrsForBranch(branch) {
      checkBranch(branch);
      const limit = 200;
      const list = gh('pr', 'list', '--head', branch, '--state', 'open', '--limit', String(limit), '--json', stateFields);
      if (!Array.isArray(list) || list.length >= limit) throw new Error('The open PR list for ' + branch + ' may be incomplete');
      return list;
    },
    async mergeEvidence(prNumber, mergeSha, { guardExempt = false } = {}) {
      if (deliveryBase !== 'main') throw new Error('Merge evidence is only read on the minimal tier');
      return readEvidence({ pr: prNumber, mergeSha, base: deliveryBase, guardExempt });
    },
    createTag(name, sha) {
      checkTag(name);
      checkSha(sha);
      return invoke('gh', ['api', '--method', 'POST', slug + '/git/refs', '-f', 'ref=refs/tags/' + name, '-f', 'sha=' + sha]);
    },
    pushTag(name, sha) {
      checkTag(name);
      checkSha(sha);
      return git('push', 'origin', sha + ':refs/tags/' + name);
    },
    closePr(number, comment) {
      if (!Number.isSafeInteger(number) || number <= 0 || typeof comment !== 'string') throw new Error('Invalid PR close request');
      return invoke('gh', ['pr', 'close', String(number), '--comment', comment]);
    },
    deleteRemoteBranchAt(branch, expected) {
      checkBranch(branch);
      checkSha(expected);
      return git('push', '--force-with-lease=refs/heads/' + branch + ':' + expected, 'origin', ':refs/heads/' + branch);
    },
    // A finished run's worktree that still holds a branch: removed only when it has no changes (git refuses otherwise; ignored files
    // such as local/ do not count). Returns true when it is gone.
    // carry：续做的板块 ID，移除前把工作树 local/review、local/judge 存到 <公共 git 目录>/resume-carry/<板块>/（delivery.sh scope 续做时拷回）。
    removeCleanWorktree(path, { carry = null } = {}) {
      if (typeof path !== 'string' || path === '') return false;
      try {
        if (git('-C', path, 'status', '--porcelain') !== '') return false;
        if (carry !== null) {
          if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(carry)) return false;
          const target = join(gitCommonDir(repo), 'resume-carry', carry);
          for (const part of ['review', 'judge']) {
            const from = join(path, 'local', part);
            if (existsSync(from)) cpSync(from, join(target, part), { recursive: true, force: true });
          }
        }
        git('worktree', 'remove', path);
        return true;
      } catch {
        return false;
      }
    },
    // 子任务的说明卡（种类、停因码、在等的板块）：提交服务提交前写到 <公共 git 目录>/cezar-child/<分支里的 / 换成 -→>.json，
    // 子任务图的 child-scope.mjs 按它核对改动的种类。只认 fix/foundation-<n>。
    writeChildCard(branch, card) {
      if (!/^fix\/foundation-[1-9][0-9]*$/.test(branch ?? '')) throw new Error('Invalid child branch');
      const directory = join(gitCommonDir(repo), 'cezar-child');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, branch.replace('/', '-') + '.json'), JSON.stringify(card) + '\n');
    },
    // 搁置后自动处理要读的 main 上的文件（先取最新的 main）：{ <路径>: 内容或 null }。取不到最新的 main 就抛错（当作这一轮不自动处理）。
    readMainFiles(paths) {
      git('fetch', '-q', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');
      return Object.fromEntries(paths.map(path => {
        if (!/^[A-Za-z0-9._/-]+$/.test(path) || path.includes('..')) throw new Error('Invalid path');
        try {
          return [path, git('show', 'refs/remotes/origin/main:' + path)];
        } catch {
          return [path, null];
        }
      }));
    },
    deleteLocalBranchAt(branch, expected) {
      checkBranch(branch);
      checkSha(expected);
      return git('update-ref', '-d', 'refs/heads/' + branch, expected);
    },
    // 只删本地的跟踪引用，远端分支不动；没有这个引用时也算成功。
    dropTrackingRef(branch) {
      checkBranch(branch);
      git('update-ref', '-d', 'refs/remotes/origin/' + branch);
    },
    // Module IDs of the plan commit (docs/modules.json), for the report's "not started" rows.
    readModuleIds(planSha) {
      checkSha(planSha);
      return JSON.parse(git('show', planSha + ':docs/modules.json')).modules.map(module => module.id);
    },
    integrationProof(mergeShas) {
      git('fetch', 'origin', 'refs/heads/integration:refs/remotes/origin/integration');
      const tip = git('rev-parse', '--verify', 'refs/remotes/origin/integration^{commit}');
      if (!shaPattern.test(tip)) throw new Error('Invalid integration SHA');
      const contains = [...new Set(mergeShas)].filter(sha => isAncestor(sha, tip));
      return { tip, fullE2e: selectE2e(tip), contains };
    },
    // Latest integration-schema status on origin/<branch>; same rules as M5 findTrustedBase steps 1-2.
    integrationSchema(branch = 'integration') {
      if (branch !== 'integration' && branch !== 'main') throw new Error('Invalid schema branch');
      git('fetch', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch);
      const tip = git('rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}');
      if (!shaPattern.test(tip)) throw new Error('Invalid branch SHA');
      const tipTime = Number(git('show', '-s', '--format=%ct', tip));
      const result = (state, extra = {}) => ({ branch, tip, tipTime, state, trusted: state === 'success', run: null, reason: '', ...extra });
      const statuses = gh('api', slug + '/commits/' + tip + '/statuses?per_page=100', '--paginate', '--slurp').flat();
      // The newest status of that context by id (then creation time), whatever order the API returned: an older success never hides a newer failure.
      const newest = (a, b) => (Number(b.id) - Number(a.id)) || (Date.parse(b.created_at ?? '') - Date.parse(a.created_at ?? '')) || 0;
      const latest = statuses.filter(entry => entry.context === 'integration-schema').sort(newest)[0];
      if (!latest) return result('missing');
      const reason = String(latest.description ?? '').replace(/[^\w :/#.,()-]/g, ' ').slice(0, 140);
      if (latest.creator?.login !== 'github-actions[bot]') return result('untrusted', { reason: 'creator' });
      if (latest.state === 'pending') return result('pending');
      const target = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)$/.exec(latest.target_url ?? '');
      // failedRun: the run a red status points at (unverified here; rerunFailed checks the run itself before asking for a rerun).
      if (latest.state !== 'success') {
        return result(latest.state === 'error' ? 'error' : 'failure', { reason, failedRun: target ? Number(target[2]) : null });
      }
      if (!target) return result('untrusted', { reason: 'target' });
      const [, repository, runId] = target;
      const self = gh('api', slug).full_name;
      const run = gh('api', slug + '/actions/runs/' + runId);
      const same = repository === self && run.repository?.full_name === self && run.head_branch === 'main' &&
        run.event === 'workflow_run' && run.path?.split('@')[0] === '.github/workflows/migrate-integration.yml';
      if (!same) return result('untrusted', { reason: 'run' });
      if (run.status !== 'completed') return result('pending', { reason: 'run-in-progress' });
      return run.conclusion === 'success' ? result('success', { run: Number(runId) }) : result('untrusted', { reason: 'run' });
    },
    branchTip(branch) {
      if (branch !== 'integration' && branch !== 'main') throw new Error('Invalid schema branch');
      git('fetch', 'origin', 'refs/heads/' + branch + ':refs/remotes/origin/' + branch);
      return git('rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}');
    },
    // 'none' | 'running' | 'deploy-failed' | 'completed' for the newest deployment-triggered e2e run on this integration commit.
    e2eRunState(tip) {
      return e2eRun(tip).state;
    },
    e2eRun,
    // Ask GitHub to re-run the failed jobs (and the jobs after them) of one completed, failed run of this workflow. Only that: the run must
    // belong to this repository and workflow file; anything else, or a run still going, returns false without a request.
    rerunFailed(runId, workflowPath) {
      if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid run id');
      if (!['.github/workflows/e2e.yml', '.github/workflows/migrate-integration.yml'].includes(workflowPath)) throw new Error('Invalid workflow');
      const self = gh('api', slug).full_name;
      const run = gh('api', slug + '/actions/runs/' + runId);
      const event = workflowPath === '.github/workflows/e2e.yml' ? 'deployment_status' : 'workflow_run';
      const branch = workflowPath === '.github/workflows/e2e.yml' ? 'integration' : 'main';
      if (run.repository?.full_name !== self || run.path?.split('@')[0] !== workflowPath || run.event !== event || run.head_branch !== branch ||
          run.status !== 'completed' || !failedConclusions.has(run.conclusion)) return false;
      invoke('gh', ['api', '--method', 'POST', slug + '/actions/runs/' + runId + '/rerun-failed-jobs']);
      return true;
    },
  };
}
