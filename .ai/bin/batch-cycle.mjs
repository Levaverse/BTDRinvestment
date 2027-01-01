import { FINAL, reconcile, repairRef, reserve, settleMerged } from './batch-state.mjs';
import { classifyExternal, classifyRunPr, dependencyGate, runPrNumber } from './batch-evidence.mjs';
import { notifyOnce } from './batch-finish.mjs';
import { countWriters, decideClaim, decideHeartbeat, decideRelease } from './claim.mjs';
import { waiversGateApplies } from './waivers-check.mjs';

const workflow = 'module-delivery';
const handled = new Set(['submitting', 'reconcile', 'running']);
const active = new Set(['queued', 'running', 'waiting']);
const evidencePrefix = 'merge-evidence:';
export const integrationNoticeMs = 60 * 60 * 1000;
export const integrationStuckMs = 3 * 60 * 60 * 1000;
export const infraWindowMs = 30 * 60 * 1000;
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
  ].join('\n');
}

// The only place a run, an adopted PR or a re-read turns an entry into "merged".
async function settle(entry, ledger, forge, now, found) {
  if (!forge.isOnDelivery(found.mergeSha, ledger.deliveryBase)) {
    markForReconciliation(entry, 'The merge commit is not on the delivery branch', now);
    return;
  }
  const result = ledger.deliveryBase === 'main' ? await forge.mergeEvidence(found.prNumber, found.mergeSha) : null;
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
    if (!entry.submittedAt || !reconcile(entry, runs, workflow, now)) return;
    const run = runs.find(candidate => candidate.id === entry.runId);
    const number = runPrNumber(run);
    if (!number && forge.listOpenPrs(entry.expectedBranch).length > 0) {
      markForReconciliation(entry, 'The branch has a PR that Cezar has not recorded', now);
      return;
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
  if (!board || (entry.claimId && (entry.kind !== 'repair' || entry.expectedBranch))) return null;
  if (!entry.claimIntent) {
    entry.claimIntent = { ref: claimRefOf(ledger, entry), at: now };
    save(ledger);
  }
  let outcome;
  try {
    const numbers = entry.kind === 'repair' ? forge.remoteFixNumbers(entry.id) : [];
    outcome = await board.update(current => {
      const verdict = decideClaim(current, {
        kind: entry.kind === 'repair' ? 'fix' : 'module', module: entry.id, holder: holderOf(ledger), ref: entry.claimIntent.ref,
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
  if (entry.kind === 'repair') entry.expectedBranch = result.claim.branch;
  save(ledger);
  return null;
}

// The claim of an entry ends when the entry ends: merged, blocked, skipped; parked and reconcile too, except on the minimal tier, where
// the batch is serial and the slot stays taken until a person deals with it (M6A-RD-6). A running entry renews a claim that has less than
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
    const ended = FINAL.has(entry.status) || ((entry.status === 'parked' || entry.status === 'reconcile') && !minimal);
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
  const sameRequest = runs.some(run => run.workflow === workflow &&
    typeof run.task === 'string' && run.task.split('\n', 1)[0] === entry.key);
  if (sameRequest || forge.listOpenPrs(entry.expectedBranch).length > 0) {
    markForReconciliation(entry, 'A run or PR exists before this batch recorded an attempt', now);
    save(ledger);
    return false;
  }

  reserve(entry, now);
  save(ledger);
  let accepted;
  try {
    accepted = await cezar.submit(workflow, taskFor(entry, ledger.planSha));
  } catch {
    // An unknown response may hide a successful acceptance. A later read resolves the saved intent.
    return true;
  }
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
    entry.waitReason = null;
    if (await submitEntry(entry, runs, ledger, services, cap)) available--;
    blockedByBoard ||= entry.waitReason === 'claim-error';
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
        repair.waitReason = null;
        if (await submitEntry(repair, runs, ledger, services, cap)) available--;
        blockedByBoard ||= repair.waitReason === 'claim-error';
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
  if (blockedByInfra) {
    notifyOnce(ledger, 'infra-paused-' + now.slice(0, 14) + (Number(now.slice(14, 16)) >= 30 ? '30' : '00'), 'blocked',
      '至少 ' + infraPauseRuns + ' 个 PR 同时报基础设施红：暂停提交新任务（已在跑的继续），恢复后自动继续。', services);
  }
}
