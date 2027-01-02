import { FINAL, appendEvent, childRef, childrenPerModule, reconcile, repairRef, reserve, resumeLimit, settleMerged, startAttempt } from './batch-state.mjs';
import { classifyExternal, classifyRunPr, dependencyGate, runPrNumber } from './batch-evidence.mjs';
import { notifyOnce } from './batch-finish.mjs';
import { loginNotice, loginPaused, refusalDetail, refusedForLogin } from './batch-io.mjs';
import { countWriters, decideClaim, decideHeartbeat, decideRelease } from './claim.mjs';
import { KINDS, childPaths, foundationPathsOf, parseParkPolicy, policyFor } from './park-policy.mjs';
import { waiversGateApplies } from './waivers-check.mjs';

const workflow = 'module-delivery';
// 子任务（搁置后自动处理，授权清单 A13）：ledger.repairs 里 kind 'child'，跑 foundation-revision 图，分支 fix/foundation-<n>。
const childWorkflow = 'foundation-revision';
const workflowOf = entry => (entry.kind === 'child' ? childWorkflow : workflow);
const isFix = entry => entry.kind === 'repair' || entry.kind === 'child';
const CHILD_NAMES = Object.freeze({ repair: '地基修订', erratum: '锁定用例勘误', 'type-sync': '类型同步' });
const CAUSE_NAMES = Object.freeze({ 'contract-missing': '缺共享契约', 'spec-suspect': '锁定用例疑似写错', 'type-sync': '只差类型同步' });
const childActive = new Set(['pending', 'submitting', 'running', 'reconcile']);
const handled = new Set(['submitting', 'reconcile', 'running']);
const active = new Set(['queued', 'running', 'waiting']);
const evidencePrefix = 'merge-evidence:';
export const integrationNoticeMs = 60 * 60 * 1000;
export const integrationStuckMs = 3 * 60 * 60 * 1000;
export const infraWindowMs = 30 * 60 * 1000;
export const nudgeEveryMs = 5 * 60 * 1000;
export const rerunTries = 3;
// 本项目同时排队、运行、等待的运行数：默认 3，可用环境变量 CEZ_MAX_ACTIVE 调到 1～5（提交服务的 systemd 设置里给）。
const maxActive = /^[1-5]$/.test(String(process.env.CEZ_MAX_ACTIVE ?? '').trim()) ? Number(process.env.CEZ_MAX_ACTIVE.trim()) : 3;
const claimLeaseMinutes = 360;
const claimRenewBeforeMs = 180 * 60 * 1000;
const infraPauseRuns = 2;
const integrationFields = ['integrationWaitSince', 'integrationWaitPausedMs', 'integrationWaitPausedSince',
  'integrationWaitPauseEnd', 'integrationNotice'];

function markForReconciliation(entry, reason, now) {
  entry.status = 'reconcile';
  entry.reconcileReason = reason;
  if (now) entry.reconcileSince ??= now;
}

// Replace the contents of `entry` with `next` (a changed copy of it) without losing object identity.
function assignEntry(entry, next) {
  for (const key of Object.keys(entry)) if (!(key in next)) delete entry[key];
  Object.assign(entry, next);
}

function taskFor(entry, planSha) {
  return [
    entry.key,
    'Task branch: ' + entry.expectedBranch,
    'Module ID: ' + entry.id,
    'Plan SHA: ' + planSha,
    ...(entry.failedSha ? [
      'Integration e2e failed for ' + entry.failedSha + '. Inspect GitHub Actions run ' + entry.workflowRun + '.',
      'Repair that failure without changing the tests or taking work outside this module.',
    ] : []),
    'Read docs/plan.md and AGENTS.md. Work only on the assigned module and the listed paths.',
    'Approved writable paths:',
    ...entry.writablePaths.map(path => '- ' + path),
    'Preserve test coverage, guardrails and protected paths. Read .ai/prompts/must-human.md before taking any decision.',
    ...(entry.decisionNote ? ['Maintainer decision:', entry.decisionNote] : []),
    ...(entry.resumeOf ? [
      'Resume: ' + entry.resumeOf.branch + ' already carries an earlier attempt and its draft PR #' + entry.resumeOf.pr + '.',
      'The scope step puts this run on that branch and merges the new delivery-branch commits. Read docs/decisions/' + entry.id +
        '.md (its 人工单 says why it stopped), then finish what is still missing instead of starting over.',
    ] : []),
    ...(entry.childNote ? ['Foundation revision: ' + entry.childNote, 'The merged delivery branch now carries it: use it and finish the module.'] : []),
  ].join('\n');
}

// 子任务的任务卡：第一行是 key；种类、停因码、在等的板块和它们的草稿 PR、允许改的路径。
function childTaskFor(entry, ledger) {
  const parents = entry.parents.map(ref => ledger.modules.find(module => module.ref === ref)).filter(Boolean);
  return [
    entry.key,
    'Task branch: ' + entry.expectedBranch,
    'Module ID: foundation',
    'Plan SHA: ' + ledger.planSha,
    'Child task: ' + entry.childKind + ' (' + CHILD_NAMES[entry.childKind] + '), for the park cause ' + entry.cause + '.',
    'Waiting modules:',
    ...parents.map(parent => '- ' + parent.id + ': draft PR #' + parent.prNumber + ', branch ' + parent.expectedBranch),
    'Follow .ai/prompts/child-task.md. Approved writable paths:',
    ...entry.writablePaths.map(path => '- ' + path),
  ].join('\n');
}

// 续做前（entry.resumeOf）：PR 还是那一个、是这个分支唯一开着的 PR，远端分支头就是 PR 头；服务器副本里旧的本地分支已经推上去了的，
// 让出来（旧运行的工作树没有改动就移除），Cezar 新开的任务分支才会和原来同名。返回 null 可以提交，否则是转待对账的原因。
export function prepareResume(entry, forge, runs = []) {
  const { pr, branch } = entry.resumeOf;
  // 别的运行还在这个分支上（旧批次没停干净）：先不动它，下一轮再看
  if (runs.some(run => active.has(run.status) && typeof run.task === 'string' && run.task.includes('Task branch: ' + branch + '\n'))) {
    return { wait: 'A run still works on ' + branch };
  }
  const open = forge.listPrsForBranch(branch);
  if (!Array.isArray(open) || open.length !== 1 || open[0].number !== pr || open[0].state !== 'OPEN') {
    return 'The resumed PR #' + pr + ' is no longer the only open PR of ' + branch;
  }
  forge.fetchBranch(branch);
  const remote = forge.remoteBranchHead(branch);
  if (!remote || remote !== open[0].headRefOid) return 'The head of ' + branch + ' differs from its PR #' + pr;
  const local = forge.localBranchHead(branch);
  if (local !== null) {
    if (local !== remote && !forge.isAncestorOf(local, remote)) return 'The server copy has commits on ' + branch + ' that were never pushed';
    // 旧运行的工作树：没有改动才移除；移除前把它 local/ 下的审查与判断记录存到公共 git 目录（delivery.sh scope 续做时拷回新工作树），
    // 审查轮次和判断次数不会因为换了工作树清零
    const holder = forge.worktreeHolding(branch);
    if (holder && !forge.removeCleanWorktree(holder, { carry: entry.id })) return 'An old worktree with changes still holds ' + branch + ': ' + holder;
    forge.deleteLocalBranchAt(branch, local);
    if (forge.localBranchHead(branch) !== null) return 'Could not free the local branch ' + branch;
  }
  // Cezar 起新分支名时，refs/heads/<分支> 或 refs/remotes/origin/<分支> 任一存在就加后缀；上面的 fetchBranch 刚建出跟踪引用，
  // 删掉它（不动远端分支），新运行才和原来同名，delivery.sh 才能按名字接上原分支和原 PR。
  forge.dropTrackingRef(branch);
  entry.resumeOf.head = remote;
  return null;
}

// The only place a run, an adopted PR or a re-read turns an entry into "merged".
async function settle(entry, ledger, forge, now, found) {
  if (!forge.isOnDelivery(found.mergeSha, ledger.deliveryBase)) {
    markForReconciliation(entry, 'The merge commit is not on the delivery branch', now);
    return;
  }
  // 子任务的 guard 按类别本来就红：凭据不要 guard（merge-evidence.mjs 的 guardExempt）
  const result = ledger.deliveryBase === 'main'
    ? await (entry.kind === 'child' ? forge.mergeEvidence(found.prNumber, found.mergeSha, { guardExempt: true }) : forge.mergeEvidence(found.prNumber, found.mergeSha))
    : null;
  const settled = settleMerged(entry, {
    prNumber: found.prNumber, mergeSha: found.mergeSha, source: 'merge', now, deliveryBase: ledger.deliveryBase, result,
  });
  if (settled) assignEntry(entry, settled);
}

function needsRecovery(entry) {
  if (entry.kind === 'event') return false;
  return handled.has(entry.status) || entry.status === 'external';
}

async function recoverEntry(entry, runs, ledger, forge, now) {
  try {
    if (entry.status === 'external') {
      const pr = forge.readPr(entry.prNumber);
      const classified = classifyExternal(entry, pr, now, ledger.deliveryBase);
      if (classified.status === 'merged') {
        await settle(entry, ledger, forge, now, classified);
      } else {
        Object.assign(entry, classified);
        if (classified.status === 'reconcile') entry.reconcileSince ??= now;
      }
      return;
    }
    if (entry.status === 'reconcile' && entry.reconcileReason?.startsWith(evidencePrefix)) {
      if (Number.isSafeInteger(entry.prNumber) && entry.mergeSha) {
        await settle(entry, ledger, forge, now, { prNumber: entry.prNumber, mergeSha: entry.mergeSha });
      }
      return;
    }
    if (!entry.submittedAt || !reconcile(entry, runs, workflowOf(entry), now)) return;
    let run = runs.find(candidate => candidate.id === entry.runId);
    let number = runPrNumber(run);
    if (!number) {
      const open = forge.listOpenPrs(entry.expectedBranch);
      // 续做：分支上唯一开着的就是续做的那个 PR；Cezar 要到开 PR 那一步才会记下它，在那之前按它算（每一轮都这样，前后一致）
      if (entry.resumeOf && open.length === 1 && open[0].number === entry.resumeOf.pr) {
        number = entry.resumeOf.pr;
        run = { ...run, prRef: { number } };
      } else if (open.length > 0) {
        markForReconciliation(entry, 'The branch has a PR that Cezar has not recorded', now);
        return;
      }
    }
    const pr = number ? forge.readPr(number) : null;
    const classified = classifyRunPr(entry, run, pr, now, ledger.deliveryBase);
    if (classified.status === 'merged') {
      await settle(entry, ledger, forge, now, classified);
    } else {
      Object.assign(entry, classified);
      if (classified.status === 'reconcile') entry.reconcileSince ??= now;
    }
    if (pr && entry.status !== 'reconcile') {
      entry.prUrl = pr.url;
      entry.headSha = pr.headRefOid;
    }
  } catch {
    // A failed read of an adopted PR is retried next round; it must not drop the entry out of "external".
    if (entry.status !== 'external') markForReconciliation(entry, 'GitHub could not verify the run PR', now);
  }
}

const allEntries = ledger => [...ledger.modules, ...ledger.repairs];
const holderOf = ledger => 'cezar:' + ledger.project + '/' + ledger.batch;
const claimRefOf = (ledger, entry) => holderOf(ledger) + ':' + entry.ref + ':attempt-' + entry.attempt;
const errorClass = error => (typeof error?.kind === 'string' ? error.kind : 'unreachable');

// One claim per attempt (modules and repairs alike). Returns null when the entry holds its claim, else the waitReason to show.
// 1) the intent (a stable ref) is saved before the board is touched; 2) the board gives the claim (the same ref returns the same claim,
// so a crash between the board write and the ledger save costs nothing); 3) the claim id (and, for a repair, the branch) is saved.
async function claimEntry(entry, ledger, services, cap) {
  const { board, forge, save, now } = services;
  if (!board || (entry.claimId && (!isFix(entry) || entry.expectedBranch))) return null;
  if (!entry.claimIntent) {
    entry.claimIntent = { ref: claimRefOf(ledger, entry), at: now };
    save(ledger);
  }
  let outcome;
  try {
    const numbers = isFix(entry) ? forge.remoteFixNumbers(entry.id) : [];
    outcome = await board.update(current => {
      const verdict = decideClaim(current, {
        kind: isFix(entry) ? 'fix' : 'module', module: entry.id, holder: holderOf(ledger), ref: entry.claimIntent.ref,
        paths: entry.writablePaths, leaseMin: claimLeaseMinutes,
      }, now, { cap, remoteNumbers: numbers });
      return verdict.ok && verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
    });
  } catch (error) {
    services.claimProblem = errorClass(error);
    return 'claim-error';
  }
  const result = outcome.result;
  if (!result.ok) {
    if (result.code === 'held') return 'claim:' + result.detail.holder;
    if (result.code === 'cap') return ledger.deliveryBase === 'main' ? 'serial' : 'capacity';
    if (result.code === 'stale') {
      notifyOnce(ledger, 'claim-stale-' + entry.ref, 'blocked',
        entry.id + ' 的认领过期了没释放（持有者 ' + result.detail.holder + '）：核对后用 node .ai/bin/claim.mjs reap --id ' + result.detail.id + ' 放开。', services);
      return 'claim-stale';
    }
    services.claimProblem = 'format';
    return 'claim-error';
  }
  entry.claimId = result.claim.id;
  if (isFix(entry)) entry.expectedBranch = result.claim.branch;
  save(ledger);
  return null;
}

// The claim of an entry ends when the entry ends: merged, blocked, skipped; parked and reconcile too, except on the minimal tier, where
// the batch is serial and the slot stays taken until a person deals with it (M6A-RD-6). A pending entry whose submit Cezar refused for a
// CLI login gives its claim back too (a kept one would count as a running writer, on the minimal tier the only slot, and never be renewed);
// a repair also gives back the branch the claim gave it. A running entry renews a claim that has less than
// 180 minutes left. Failures are retried next round.
async function settleClaims(ledger, services) {
  const { board, save, now } = services;
  if (!board) return;
  let snapshot;
  try {
    snapshot = (await board.read()).board;
  } catch {
    return;
  }
  const minimal = ledger.deliveryBase === 'main';
  for (const entry of allEntries(ledger)) {
    if (!entry.claimId) continue;
    const claim = snapshot.claims.find(item => item.id === entry.claimId);
    const refused = entry.status === 'pending' && entry.waitReason === 'provider-login';
    // 极简档搁置的板块占着唯一的名额；开了子任务的让出来给子任务（子任务没做成时再认领回来，见 endChild）。
    // 搁置的子任务也让出来：它在等的板块会把名额认领回来（endChildren），子任务自己不再占着。
    const handedOver = entry.status === 'parked' && (String(entry.handling ?? '').startsWith('child:') || entry.kind === 'child');
    const ended = FINAL.has(entry.status) || ((entry.status === 'parked' || entry.status === 'reconcile') && !minimal) || refused || handedOver;
    try {
      if (ended) {
        if (claim) {
          await board.update(current => {
            const verdict = decideRelease(current, entry.claimId, now, entry.status);
            return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
          });
        }
        delete entry.claimId;
        delete entry.claimIntent;
        if (refused && isFix(entry)) entry.expectedBranch = null;
        save(ledger);
      } else if (entry.status === 'running' && claim && Date.parse(claim.expiresAt) - Date.parse(now) < claimRenewBeforeMs) {
        await board.update(current => {
          const verdict = decideHeartbeat(current, entry.claimId, now, claimLeaseMinutes);
          return verdict.ok && verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
        });
      }
    } catch {
      // The board is unreachable right now: try again next round.
    }
  }
}

async function submitEntry(entry, runs, ledger, services, cap) {
  const { cezar, forge, save, now } = services;
  const waiting = await claimEntry(entry, ledger, services, cap);
  if (waiting) {
    entry.waitReason = waiting;
    return false;
  }
  const sameRequest = runs.some(run => run.workflow === workflowOf(entry) &&
    typeof run.task === 'string' && run.task.split('\n', 1)[0] === entry.key);
  if (!sameRequest && entry.resumeOf) {
    let problem;
    try {
      problem = prepareResume(entry, forge, runs);
    } catch (error) {
      // 读 GitHub、git 一时出错：这一轮先不提交，下一轮再试（认领留着）
      problem = { wait: 'Could not prepare the resume yet: ' + refusalDetail(error?.message) };
    }
    if (problem?.wait) {
      entry.waitReason = 'resume-retry';
      entry.submitError = problem.wait;
      save(ledger);
      return false;
    }
    if (problem) {
      markForReconciliation(entry, problem, now);
      save(ledger);
      return false;
    }
  } else if (sameRequest || forge.listOpenPrs(entry.expectedBranch).length > 0) {
    markForReconciliation(entry, 'A run or PR exists before this batch recorded an attempt', now);
    save(ledger);
    return false;
  }

  if (entry.kind === 'child') {
    try {
      forge.writeChildCard(entry.expectedBranch, { kind: entry.childKind, cause: entry.cause, parents: entry.parents });
    } catch (error) {
      entry.waitReason = 'child-card';
      entry.submitError = refusalDetail(error?.message);
      save(ledger);
      return false;
    }
  }
  reserve(entry, now);
  save(ledger);
  let accepted;
  try {
    accepted = await cezar.submit(workflowOf(entry), entry.kind === 'child' ? childTaskFor(entry, ledger) : taskFor(entry, ledger.planSha));
  } catch (error) {
    const detail = refusalDetail(error?.message);
    if (refusedForLogin(error)) {
      // Cezar said it cannot use a CLI login: the run was not accepted. Back to pending (the claim stays), no further submits this round.
      entry.status = 'pending';
      delete entry.submittedAt;
      entry.waitReason = 'provider-login';
      entry.submitError = detail;
      ledger.loginPause = { since: now, detail };
      save(ledger);
      return false;
    }
    // An unknown response may hide a successful acceptance. A later read resolves the saved intent; what Cezar said is kept for the status.
    entry.submitError = detail;
    save(ledger);
    console.error('Submitting ' + entry.ref + ' got no clear answer: ' + detail);
    return true;
  }
  delete entry.submitError;
  delete ledger.loginPause;
  entry.runId = accepted.id;
  entry.status = 'running';
  save(ledger);
  return true;
}

function recordRepair(ledger, failedSha, workflowRun, now, claimed = false) {
  if (ledger.repairs.some(entry => entry.failedSha === failedSha)) return;
  const source = ledger.modules.find(entry => entry.mergeSha === failedSha && Array.isArray(entry.writablePaths));
  if (!source) {
    ledger.repairs.push({
      kind: 'event', ref: 'integration@' + failedSha.slice(0, 12), id: 'integration', failedSha, workflowRun,
      status: 'parked', parkedAt: now,
      reason: 'Integration e2e failed at a commit outside the batch merge records',
    });
    return;
  }
  const sequence = 1 + ledger.repairs.filter(entry => entry.kind === 'repair' && entry.id === source.id).length;
  ledger.repairs.push({
    kind: 'repair', ref: repairRef(source.id, failedSha),
    id: source.id, writablePaths: source.writablePaths, failedSha, workflowRun,
    key: 'Cezar batch ' + ledger.project + '/' + ledger.batch + ' repair ' + failedSha,
    // With the claim board the branch (and its number) comes from the claim, made when the repair is dispatched.
    expectedBranch: claimed ? null : 'fix/' + source.id + '-' + sequence,
    attempt: 1, history: [],
    status: 'pending', runId: null, prNumber: null, headSha: null, waitReason: null,
  });
}

function clearIntegrationWait(entry) {
  for (const field of integrationFields) delete entry[field];
}

// Effective wait: wall time minus the stretches during which an infrastructure red was recent (infra.latestAt within infraWindowMs).
function trackIntegrationWait(entry, now, infra) {
  const nowMs = Date.parse(now);
  entry.integrationWaitSince ??= now;
  const latest = infra.latestAt ? Date.parse(infra.latestAt) : NaN;
  const paused = Number.isFinite(latest) && nowMs - latest <= infraWindowMs;
  if (paused) {
    entry.integrationWaitPausedSince ??= now;
    entry.integrationWaitPauseEnd = new Date(latest + infraWindowMs).toISOString();
  } else if (entry.integrationWaitPausedSince) {
    const end = Math.min(nowMs, Date.parse(entry.integrationWaitPauseEnd ?? now));
    entry.integrationWaitPausedMs = (entry.integrationWaitPausedMs ?? 0) +
      Math.max(0, end - Date.parse(entry.integrationWaitPausedSince));
    delete entry.integrationWaitPausedSince;
    delete entry.integrationWaitPauseEnd;
  }
  const ongoing = entry.integrationWaitPausedSince ? nowMs - Date.parse(entry.integrationWaitPausedSince) : 0;
  return Math.max(0, nowMs - Date.parse(entry.integrationWaitSince) - (entry.integrationWaitPausedMs ?? 0) - ongoing);
}

function readInfra(services, now) {
  try {
    const summary = services.infraSummary?.(now);
    if (summary && typeof summary === 'object') return { latestAt: summary.latestAt ?? null, prs: summary.prs ?? 0 };
  } catch {
    // An unreadable event file means "no infrastructure trouble known".
  }
  return { latestAt: null, prs: 0 };
}

async function classifyIntegrationHead(ledger, sha, workflowRun, services, now) {
  ledger.integrationClasses ??= {};
  if (ledger.integrationClasses[sha]) return ledger.integrationClasses[sha];
  let result;
  try {
    result = await services.classifyIntegrationRed?.(workflowRun);
  } catch {
    result = null;
  }
  const verdict = result && typeof result.class === 'string' ? result : { class: 'unknown', reason: 'classifier-unavailable' };
  ledger.integrationClasses[sha] = verdict.class;
  const at = now.replace(/\.\d{3}Z$/, 'Z');
  try {
    services.recordInfraEvent?.({
      event: 'classified', at, pr: null, sha, scope: 'integration', class: verdict.class,
      checks: [{ check: 'e2e', runId: workflowRun, class: verdict.class, reason: verdict.reason }], reason: verdict.reason,
    });
  } catch {
    // The event file is a side channel; losing a line does not stop delivery.
  }
  return verdict.class;
}

// Two reds on the integration head need no code change, only a rerun of the same run, once per run id (ledger.reruns): the trusted schema run
// failed because its types check could not pull an image (its status description starts with "infrastructure:"), or integration-schema
// turned green after the e2e deploy job had given up waiting for it (the e2e run is not started again by anything else). The rerun uses
// this service's own GitHub login (the development token): a rerun asked for with the workflow token would not publish e2e-status.
export function nudgeIntegration(ledger, services) {
  const { forge, now } = services;
  if (typeof forge?.rerunFailed !== 'function' || typeof forge.integrationSchema !== 'function') return null;
  let schema;
  try {
    schema = forge.integrationSchema('integration');
  } catch {
    return null;
  }
  let target = null;
  if (schema.state === 'failure' && /^infrastructure:/.test(schema.reason ?? '') && Number.isSafeInteger(schema.failedRun)) {
    target = { key: 'schema-' + schema.failedRun, id: schema.failedRun, path: '.github/workflows/migrate-integration.yml' };
  } else if (schema.trusted && typeof forge.e2eRun === 'function') {
    let run;
    try {
      run = forge.e2eRun(schema.tip);
    } catch {
      return null;
    }
    if (run?.state === 'deploy-failed' && Number.isSafeInteger(run.id)) {
      target = { key: 'e2e-' + run.id, id: run.id, path: '.github/workflows/e2e.yml' };
    }
  }
  ledger.reruns ??= {};
  const earlier = ledger.reruns[target?.key];
  if (!target || earlier?.requested || (earlier?.tries ?? 0) >= rerunTries) return null;
  // Refused (the run is still finishing, or GitHub said no): tried again at the next look, up to rerunTries times, then left to the
  // integration-stuck notice. A refusal of the login itself is worth telling once: the development token needs Actions write (manual D3).
  let requested = false;
  let denied = false;
  try {
    requested = forge.rerunFailed(target.id, target.path) === true;
  } catch (error) {
    denied = /HTTP 403|Resource not accessible/i.test(String(error?.message ?? '') + String(error?.stderr ?? ''));
  }
  const tries = (earlier?.tries ?? 0) + 1;
  ledger.reruns[target.key] = { at: now, sha: schema.tip, requested, tries };
  services.save?.(ledger);
  console.error((requested ? 'Asked GitHub to rerun ' : 'Could not rerun ') + target.path + ' run ' + target.id + ' on ' + schema.tip.slice(0, 12));
  if (denied) {
    try {
      notifyOnce(ledger, 'rerun-denied-' + target.id, 'blocked', 'GitHub 不让提交服务重跑检查：开发令牌要有 Actions 读写权限（手册 D3 动作 1），改好后它会自己重跑。', services);
    } catch {
      // Best effort: the ledger keeps the attempt.
    }
  }
  return { ...target, requested };
}

// ───── 搁置后自动处理（授权清单 A13、"搁置后自动处理"表；手册 3.5.4）─────
// 板块搁置、停因码在表里对这一档是"开"：开一个子任务（ledger.repairs 里 kind 'child'），板块的 handling 记 child:<子任务>。子任务合进去，
// 板块开下一次尝试、在原分支原 PR 上续做；子任务没做成（搁置、受阻、跳过），板块 handling 记 to-human，回到"等你决定"，这一次尝试里不再自动处理。
// 表只在 main 上读（services.parkFiles，提交服务缓存 10 分钟）；读不到、图没加载（services.childGraph 不是 true）就不开新的子任务。

const nameOf = entry => entry.id;

function toHuman(parent, why, ledger, services) {
  parent.handling = 'to-human';
  notifyOnce(ledger, 'child-human-' + parent.key, 'blocked', nameOf(parent) + ' 搁置了，没有自动处理：' + why + '。它在等你决定（批次 ' + ledger.batch + '）。', services);
}

// 板块用上合进去的子任务，接着做：新的一次尝试，原分支、原 PR（prepareResume 在提交前核对）。
function resumeParent(parent, child, ledger, services) {
  if ((parent.resumes ?? 0) >= resumeLimit || !Number.isSafeInteger(parent.prNumber)) {
    toHuman(parent, '子任务 ' + child.ref + '（PR #' + child.prNumber + '）合进去了，但它已经续做过 ' + (parent.resumes ?? 0) + ' 次，不再自动续做', ledger, services);
    return;
  }
  const restarted = startAttempt(parent, { project: ledger.project, batch: ledger.batch, now: services.now });
  restarted.resumeOf = { pr: parent.prNumber, head: parent.headSha ?? null, branch: parent.expectedBranch };
  restarted.resumes = (parent.resumes ?? 0) + 1;
  restarted.childNote = 'child task ' + child.ref + ' (' + child.childKind + ', PR #' + child.prNumber + ') merged into ' + ledger.deliveryBase +
    ' for the reason this module stopped (' + child.cause + ').';
  assignEntry(parent, restarted);
  appendEvent(ledger, { at: services.now, command: 'child-resume', ref: parent.ref, from: 'parked', to: 'pending', attempt: parent.attempt, child: child.ref });
  notifyOnce(ledger, 'child-merged-' + child.ref + '-' + parent.ref, 'update',
    '子任务 ' + child.ref + '（' + CHILD_NAMES[child.childKind] + '，PR #' + child.prNumber + '）合进去了，' + nameOf(parent) + ' 在原分支、原 PR 上接着做。', services);
}

// 这一轮结束了的子任务：合进去的让板块续做，其余让板块回到"等你决定"。每个子任务只处理一次（childDone）。
async function endChildren(ledger, services, cap) {
  // 极简档：子任务没做成的板块要把唯一的名额认领回来（名额被别人占着就每一轮再试，拿到为止）
  for (const parent of ledger.modules) {
    if (!parent.reclaimSlot || parent.status !== 'parked') continue;
    if (!parent.claimId) {
      delete parent.claimIntent;
      await claimEntry(parent, ledger, services, cap);
    }
    if (parent.claimId) delete parent.reclaimSlot;
    services.save(ledger);
  }
  for (const child of ledger.repairs) {
    if (child.kind !== 'child' || child.childDone || !['merged', 'parked', 'blocked', 'skipped'].includes(child.status)) continue;
    for (const ref of child.parents) {
      const parent = ledger.modules.find(module => module.ref === ref);
      if (!parent || parent.status !== 'parked' || parent.handling !== 'child:' + child.ref) continue;
      if (child.status === 'merged') {
        resumeParent(parent, child, ledger, services);
      } else {
        toHuman(parent, '子任务 ' + child.ref + '（' + CHILD_NAMES[child.childKind] + '）没做成' +
          (child.prNumber ? '，见 PR #' + child.prNumber + '（要用它：你把它合好以后运行 ledger.sh adopt ' + child.ref + ' --pr ' + child.prNumber +
            ' --sha <合并提交> --reason "<一句话>"，再 ledger.sh redo ' + parent.ref + ' --keep-branch --reason "<一句话>" 续做）' : '') +
          '（原因在它的运行记录里；也可能是它核对后认为前提不成立）', ledger, services);
        // 极简档：板块把名额让给了子任务，现在拿回来（每一轮都试，拿到为止）
        if (ledger.deliveryBase === 'main' && services.board && !parent.claimId) {
          parent.reclaimSlot = true;
          services.save(ledger);
          delete parent.claimIntent;
          await claimEntry(parent, ledger, services, cap);
          if (parent.claimId) delete parent.reclaimSlot;
        }
      }
    }
    child.childDone = true;
    services.save(ledger);
  }
}

// 给搁置的板块开子任务。一次只跑一个子任务（它们都改地基）；同一个板块至多 childrenPerModule 个；同一个停因码按表里的每批上限。
async function dispatchChildren(ledger, services, dispatchOpen) {
  const candidates = ledger.modules.filter(entry => entry.kind === 'module' && entry.status === 'parked' && !entry.handling &&
    Object.hasOwn(KINDS, entry.parkCause ?? ''));
  if (candidates.length === 0 || services.childGraph !== true || !dispatchOpen || typeof services.parkFiles !== 'function') return;
  let files;
  try {
    files = await services.parkFiles();
  } catch {
    notifyOnce(ledger, 'park-policy-' + services.now.slice(0, 13), 'blocked', '读不了 main 上的授权清单，这一轮不自动处理搁置的板块。', services);
    return;
  }
  const policy = parseParkPolicy(files['docs/ops/authorizations.md']);
  const foundationPaths = foundationPathsOf(files['docs/modules.json']);
  for (const parent of candidates) {
    const allowed = policyFor(policy, parent.parkCause, services.tier);
    if (!allowed) continue; // 表里关着：照旧等你，不用另行通知（搁置本身已经通知过）
    const sameCause = ledger.repairs.filter(entry => entry.kind === 'child' && entry.cause === parent.parkCause).length;
    const why = (parent.autoChildren ?? 0) >= childrenPerModule ? '这一批里已经为它开过 ' + parent.autoChildren + ' 个子任务'
      : (parent.resumes ?? 0) >= resumeLimit ? '它已经续做过 ' + parent.resumes + ' 次'
        : !Number.isSafeInteger(parent.prNumber) ? '它没有草稿 PR，没法续做'
          : sameCause >= allowed.limit ? '停因码 ' + parent.parkCause + ' 这一批的子任务已经到上限 ' + allowed.limit + ' 个'
            : allowed.kind === 'repair' && !foundationPaths ? 'main 上的 docs/modules.json 没有 foundation 的可写路径' : null;
    if (why) {
      toHuman(parent, why, ledger, services);
      services.save(ledger);
      continue;
    }
    if (ledger.repairs.some(entry => entry.kind === 'child' && childActive.has(entry.status))) return; // 一次一个，下一轮再看
    const sequence = 1 + ledger.repairs.filter(entry => entry.kind === 'child').length;
    let expectedBranch = null;
    if (!services.board) {
      const used = [...services.forge.remoteFixNumbers('foundation'),
        ...ledger.repairs.map(entry => Number(/^fix\/foundation-([0-9]+)$/.exec(entry.expectedBranch ?? '')?.[1] ?? 0))];
      expectedBranch = 'fix/foundation-' + (1 + Math.max(0, ...used));
    }
    const child = {
      kind: 'child', ref: childRef(sequence), id: 'foundation', childKind: allowed.kind, cause: parent.parkCause, parents: [parent.ref],
      writablePaths: childPaths(allowed.kind, foundationPaths ?? []),
      key: 'Cezar batch ' + ledger.project + '/' + ledger.batch + ' child ' + sequence,
      expectedBranch, attempt: 1, history: [], createdAt: services.now,
      status: 'pending', runId: null, prNumber: null, headSha: null, waitReason: null,
    };
    ledger.repairs.push(child);
    parent.handling = 'child:' + child.ref;
    parent.autoChildren = (parent.autoChildren ?? 0) + 1;
    appendEvent(ledger, { at: services.now, command: 'child', ref: child.ref, parents: child.parents, kind: child.childKind, cause: child.cause });
    notifyOnce(ledger, 'child-open-' + child.ref, 'update', nameOf(parent) + ' 搁置的原因是' + (CAUSE_NAMES[parent.parkCause] ?? parent.parkCause) +
      '，按授权清单 A13 自动开了子任务 ' + child.ref + '（' + CHILD_NAMES[child.childKind] + '），合进去后它接着做。不想自动处理：把授权清单"搁置后自动处理"表里这一格改成"关"（已开的子任务照常做完）。', services);
    services.save(ledger);
  }
}

export async function deliverModules(ledger, services) {
  const { cezar, forge, save, now } = services;
  ledger.repairs ??= [];
  // The watchdog (batch-watch.mjs) reuses this round's run list; any failure before it is read leaves null so the round is skipped.
  services.lastRuns = null;
  const infra = readInfra(services, now);
  const runs = await cezar.listRuns();
  services.lastRuns = runs;
  for (const entry of [...ledger.modules, ...ledger.repairs]) {
    if (!needsRecovery(entry)) continue;
    await recoverEntry(entry, runs, ledger, forge, now);
    save(ledger);
  }
  // Entries that ended this round give their slot back before the slots are counted (the minimal tier keeps a parked one).
  await settleClaims(ledger, services);
  await endChildren(ledger, services, services.claimCap ?? maxActive);

  const serial = ledger.deliveryBase === 'main';
  const entries = new Map(ledger.modules.map(entry => [entry.id, entry]));
  const pending = ledger.modules.filter(entry => entry.kind === 'module' && entry.status === 'pending');
  const dispatchOpen = Date.parse(now) < Date.parse(ledger.dispatchUntil);
  let proof = null;
  if (!serial && (pending.some(entry => dependencyGate(entry, entries, null).state === 'wait-integration') ||
      ledger.repairs.some(entry => entry.kind === 'repair' && entry.status === 'pending'))) {
    const merged = ledger.modules.filter(entry => entry.status === 'merged').map(entry => entry.mergeSha);
    try {
      proof = forge.integrationProof(merged);
    } catch {
      // Keep these jobs pending and let unrelated jobs proceed.
    }
  }
  // At most every 5 minutes (each look costs a few GitHub requests), for as long as the service runs: the last merge of a batch needs its
  // integration e2e too, with nothing left pending.
  if (!serial && !(Date.parse(now) - Date.parse(ledger.nudgedAt ?? '') < nudgeEveryMs)) {
    ledger.nudgedAt = now;
    nudgeIntegration(ledger, services);
  }
  const integrationRed = new Map();
  const activeRuns = runs.filter(run => active.has(run.status)).length;
  // Slots: every writer counts (Cezar's own claims and runs, deduplicated, plus every session or /goal claim on the board).
  // An unreadable board stops new dispatch (running work goes on); two PRs with an infrastructure red pause it too.
  let cap = services.claimCap ?? maxActive;
  let available = maxActive - activeRuns;
  let claimError = false;
  if (services.board) {
    try {
      const { board } = await services.board.read();
      const counted = countWriters(board, now, { project: ledger.project, cezarActive: activeRuns, cap });
      cap = counted.cap;
      available = Math.min(maxActive, cap) - counted.used;
    } catch (error) {
      claimError = true;
      services.claimProblem = errorClass(error);
      available = 0;
    }
  }
  const infraPaused = infra.prs >= infraPauseRuns;
  if (infraPaused) available = 0;
  const heldByUs = allEntries(ledger).find(entry => entry.claimId && (entry.status === 'parked' || entry.status === 'reconcile'));
  // Why a dispatchable entry waits when there is no slot: the minimal tier is serial (and a parked or unverified entry of this batch holds
  // the slot until a person deals with it), the other tiers just have no capacity.
  const noSlot = () => {
    if (claimError) return 'claim-error';
    if (infraPaused) return 'infra-paused';
    if (serial) return heldByUs ? 'serial:' + heldByUs.ref : 'serial';
    return 'capacity';
  };
  let blockedByBoard = false;
  let blockedByInfra = false;
  let loginRefused = loginPaused(ledger, now); // what Cezar said when it refused a submit for a CLI login (this round or under 10 minutes ago)
  // Open waivers whose expiry is "F1 开跑前" stop new dispatch (running work is still reconciled). The file is read lazily, only when an
  // entry is really about to be submitted, so a round that only reconciles never reads it; batches whose name starts with "e3" (the E3
  // pilot and drill) skip the check only when the batch was limited to a proper subset of the plan (CEZAR_BATCH_ONLY, kept on the ledger)
  // and that scope still matches what the service started with (services.launch); a borrowed e3 name on a full plan is a formal batch.
  // An unreadable file stops dispatch too (never "no waivers by accident").
  let waiverStopReason;
  const waiverStop = async () => {
    if (waiverStopReason !== undefined) return waiverStopReason;
    if (typeof services.assertNoOpenWaivers !== 'function' || !waiversGateApplies(ledger.batch, { only: ledger.only, planned: ledger.plannedCount }, services.launch)) return (waiverStopReason = null);
    try {
      const verdict = await services.assertNoOpenWaivers();
      if (verdict?.ok) return (waiverStopReason = null);
      const ids = Array.isArray(verdict?.ids) ? verdict.ids.map(String) : [];
      notifyOnce(ledger, 'waivers-' + ids.join('-'), 'blocked',
        '有到期条件为"F1 开跑前"的未关闭豁免（' + ids.join('、') + '），提交服务不派新任务、照常对账；关闭或续期后自动继续。', services);
      return (waiverStopReason = 'waivers');
    } catch {
      notifyOnce(ledger, 'waivers-unreadable-' + now.slice(0, 13), 'blocked',
        '豁免文件（docs/waivers.md）读不了，提交服务不派新任务、照常对账；读得到后自动继续。', services);
      return (waiverStopReason = 'waivers-unreadable');
    }
  };
  // 子任务先于新板块：它在等的板块已经做到一半（极简档还把唯一的名额让给了它）。
  await dispatchChildren(ledger, services, dispatchOpen);
  for (const child of ledger.repairs) {
    if (child.kind !== 'child' || child.status !== 'pending') continue;
    if (!dispatchOpen) {
      child.waitReason = 'dispatch-stopped';
      continue;
    }
    if (available <= 0) {
      child.waitReason = noSlot();
      blockedByBoard ||= claimError;
      blockedByInfra ||= infraPaused && !claimError;
      continue;
    }
    const stopped = await waiverStop();
    if (stopped) {
      child.waitReason = stopped;
      continue;
    }
    if (loginRefused) {
      child.waitReason = 'provider-login';
      continue;
    }
    child.waitReason = null;
    if (await submitEntry(child, runs, ledger, services, cap)) available--;
    blockedByBoard ||= child.waitReason === 'claim-error';
    if (child.waitReason === 'provider-login') loginRefused = child.submitError;
  }
  for (const entry of pending) {
    const gate = dependencyGate(entry, entries, proof, { serial });
    if (gate.state === 'skip') {
      entry.status = 'skipped';
      entry.skipCause = gate.cause;
      entry.reason = 'Upstream module did not complete: ' + gate.dependency;
      entry.waitReason = null;
      clearIntegrationWait(entry);
      save(ledger);
      continue;
    }
    if (!dispatchOpen) {
      entry.waitReason = 'dispatch-stopped';
      continue;
    }
    if (gate.state === 'wait-upstream') {
      // On the minimal tier an upstream that waits for its merge evidence (reconcile) holds the one slot: same wording as a parked holder.
      entry.waitReason = (serial && entries.get(gate.waitingOn)?.status === 'reconcile' ? 'serial:' : 'upstream:') + gate.waitingOn;
      continue;
    }
    if (gate.state === 'integration-red' || gate.state === 'wait-integration') {
      const effective = trackIntegrationWait(entry, now, infra);
      if (effective >= integrationNoticeMs) entry.integrationNotice ??= entry.integrationWaitSince;
      const head = gate.integrationSha ?? proof?.tip ?? null;
      const repairing = ledger.repairs.some(repair => repair.kind === 'repair' && repair.failedSha === head &&
        ['pending', 'submitting', 'running'].includes(repair.status));
      entry.waitReason = effective >= integrationStuckMs && !repairing ? 'integration-stuck'
        : gate.state === 'integration-red' ? 'integration-red' : 'integration-evidence';
      if (gate.state === 'integration-red') integrationRed.set(gate.integrationSha, proof.fullE2e.workflowRun);
      continue;
    }
    clearIntegrationWait(entry);
    if (gate.integrationSha) entry.integrationSha = gate.integrationSha;
    if (available <= 0) {
      entry.waitReason = noSlot();
      blockedByBoard ||= claimError;
      blockedByInfra ||= infraPaused && !claimError;
      continue;
    }
    const stopped = await waiverStop();
    if (stopped) {
      entry.waitReason = stopped;
      continue;
    }
    if (loginRefused) {
      entry.waitReason = 'provider-login';
      continue;
    }
    entry.waitReason = null;
    if (await submitEntry(entry, runs, ledger, services, cap)) available--;
    blockedByBoard ||= entry.waitReason === 'claim-error';
    if (entry.waitReason === 'provider-login') loginRefused = entry.submitError;
  }

  for (const [sha, workflowRun] of integrationRed) {
    const cls = await classifyIntegrationHead(ledger, sha, workflowRun, services, now);
    if (!cls.startsWith('infra-')) recordRepair(ledger, sha, workflowRun, now, Boolean(services.board));
  }
  for (const repair of ledger.repairs) {
    if (repair.kind !== 'repair' || repair.status !== 'pending') continue;
    if (!dispatchOpen) {
      repair.waitReason = 'dispatch-stopped';
      continue;
    }
    if (!proof) continue;
    if (proof.tip !== repair.failedSha || proof.fullE2e?.outcome === 'green') {
      repair.status = 'skipped';
      repair.skipCause = { kind: 'outdated' };
      repair.waitReason = null;
      repair.reason = 'The failed integration revision is no longer current or its rerun passed';
    } else if (proof.fullE2e?.outcome === 'red') {
      if (available > 0) {
        const stopped = await waiverStop();
        if (stopped) {
          repair.waitReason = stopped;
          continue;
        }
        if (loginRefused) {
          repair.waitReason = 'provider-login';
          continue;
        }
        repair.waitReason = null;
        if (await submitEntry(repair, runs, ledger, services, cap)) available--;
        blockedByBoard ||= repair.waitReason === 'claim-error';
        if (repair.waitReason === 'provider-login') loginRefused = repair.submitError;
      } else {
        repair.waitReason = noSlot();
        blockedByBoard ||= claimError;
        blockedByInfra ||= infraPaused && !claimError;
      }
    }
  }
  for (const entry of [...ledger.modules, ...ledger.repairs]) {
    if (entry.status !== 'pending' && entry.waitReason) delete entry.waitReason;
  }
  save(ledger);
  // Once per hour (board) or half hour (infrastructure) while something is held back.
  if (blockedByBoard) {
    notifyOnce(ledger, 'board-' + now.slice(0, 13), 'blocked',
      '认领看板读不了（' + (services.claimProblem ?? 'unreachable') + '），本轮不派新任务（已在跑的继续）。', services);
  }
  if (loginRefused) notifyOnce(ledger, 'provider-login-' + now.slice(0, 13), 'blocked', loginNotice(loginRefused), services);
  if (blockedByInfra) {
    notifyOnce(ledger, 'infra-paused-' + now.slice(0, 14) + (Number(now.slice(14, 16)) >= 30 ? '30' : '00'), 'blocked',
      '至少 ' + infraPauseRuns + ' 个 PR 同时报基础设施红：暂停提交新任务（已在跑的继续），恢复后自动继续。', services);
  }
}
