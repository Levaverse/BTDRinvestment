import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, truncateSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMainFirstPath } from '../../.github/scripts/change-classes.mjs';
import { readTier, requiredChecksFromRules } from '../../.github/scripts/tier.mjs';
import { readLedger } from './batch-state.mjs';
import { readMergeEvidence } from './merge-evidence.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const branchPattern = /^(?:module|fix|report)\/[a-z0-9][a-z0-9-]*$/;
const workflowNames = new Set(['module-delivery', 'final-report']);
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
      throw new Error('Cezar returned HTTP ' + response.status + ' while ' + (body ? 'submitting' : 'reading'));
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
    async verifyWorkflows() {
      const result = await request(scope + '/workflows');
      if (!Array.isArray(result.issues) || result.issues.length > 0 ||
          [...workflowNames].some(name => !result.workflows?.some(workflow => workflow.name === name && workflow.source === 'file'))) {
        throw new Error('The required Cezar workflows are not loaded');
      }
    },
    async listRuns() {
      const runs = await request(scope + '/runs');
      if (!Array.isArray(runs)) throw new Error('Unexpected Cezar runs response');
      return runs;
    },
    async submit(workflow, task) {
      if (!workflowNames.has(workflow) || typeof task !== 'string' || !task) {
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
  const prFields = 'number,state,baseRefName,headRefName,isCrossRepository,isDraft,headRefOid,mergeCommit,url';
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
        throw new Error('Required integration rules are missing');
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
    includesFoundation(sha) {
      const tip = git('rev-parse', '--verify', 'refs/remotes/origin/integration^{commit}');
      if (isAncestor(sha, tip)) return true;
      // main 同步是 squash（release-preview.mjs --make-sync）：main 的提交不进 integration 的祖先。这时要求两边分叉点（地基合入）在 integration 上，
      // 而且"只能先改 main"的文件两边一致（同步是最新的）；其余路径是 integration 自己的交付，不比。
      const fork = git('merge-base', sha, tip);
      if (!/^[a-f0-9]{40}$/.test(fork)) return false;
      const changed = git('diff', '--name-only', '-z', sha, tip).split('\0').filter(Boolean);
      return changed.every(path => !isMainFirstPath(path));
    },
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
    async mergeEvidence(prNumber, mergeSha) {
      if (deliveryBase !== 'main') throw new Error('Merge evidence is only read on the minimal tier');
      return readEvidence({ pr: prNumber, mergeSha, base: deliveryBase });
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
    deleteLocalBranchAt(branch, expected) {
      checkBranch(branch);
      checkSha(expected);
      return git('update-ref', '-d', 'refs/heads/' + branch, expected);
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
      if (latest.state !== 'success') return result(latest.state === 'error' ? 'error' : 'failure', { reason });
      const target = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)$/.exec(latest.target_url ?? '');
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
      if (!shaPattern.test(tip)) throw new Error('Invalid integration SHA');
      const runs = gh('api', slug + '/actions/workflows/e2e.yml/runs', '--method', 'GET',
        '-f', 'head_sha=' + tip, '-f', 'branch=integration', '-f', 'event=deployment_status', '--paginate', '--slurp');
      const recent = runs.flatMap(page => page.workflow_runs)
        .filter(run => run.head_branch === 'integration' && run.head_sha === tip && run.event === 'deployment_status')
        .sort((a, b) => b.id - a.id)[0];
      if (!recent) return 'none';
      if (recent.status !== 'completed') return 'running';
      const jobs = gh('api', slug + '/actions/runs/' + recent.id + '/jobs?filter=latest', '--paginate', '--slurp')
        .flatMap(page => page.jobs).filter(job => job.head_sha === tip && job.name === 'deploy');
      return jobs.length === 1 && jobs[0].conclusion !== 'success' ? 'deploy-failed' : 'completed';
    },
  };
}
