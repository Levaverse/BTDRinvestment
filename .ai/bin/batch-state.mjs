import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, basename } from 'node:path';

const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const shaPattern = /^[a-f0-9]{40}$/;

function requireSlug(value, field) {
  const pattern = field === 'module ID' ? slug : /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error('Invalid ' + field);
  }
}

export function verifyModules(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('Missing module plan');
  const modules = new Map();
  for (const input of raw) {
    requireSlug(input?.id, 'module ID');
    if (modules.has(input.id) ||
      !Array.isArray(input.dependsOn) || input.dependsOn.some(id => typeof id !== 'string' || !slug.test(id)) ||
      !Array.isArray(input.writablePaths) || input.writablePaths.length === 0 ||
      input.writablePaths.some(path => typeof path !== 'string' || !path ||
        /[\\\r\n]/.test(path) || path.startsWith('/') || path.split('/').includes('..'))) {
      throw new Error('Invalid plan record for ' + input.id);
    }
    modules.set(input.id, { id: input.id, dependsOn: [...input.dependsOn], writablePaths: [...input.writablePaths] });
  }
  if (!modules.has('foundation') || modules.get('foundation').dependsOn.length !== 0) {
    throw new Error('The plan must declare its foundation prerequisite');
  }
  const visiting = new Set();
  const seen = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error('Dependency cycle at ' + id);
    if (seen.has(id)) return;
    const module = modules.get(id);
    if (!module) throw new Error('Unknown dependency ' + id);
    visiting.add(id);
    for (const upstream of module.dependsOn) visit(upstream);
    visiting.delete(id);
    seen.add(id);
  }
  for (const id of modules.keys()) visit(id);
  return [...modules.values()];
}

export function readPlan(repo) {
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const sha = git('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
  if (!shaPattern.test(sha)) throw new Error('Could not pin origin/main');
  const plan = JSON.parse(git('show', sha + ':docs/modules.json'));
  return { sha, modules: verifyModules(plan.modules) };
}

export const dispatchHours = 12;
// 同一个板块在原分支上续做（上一批推迟过来，或 ledger.sh redo --keep-branch）至多这么多次；再多就交给你。
// 同一板块最多在原分支、原 PR 上续做几次。发起人 2027-01-01 从 2 调到 10：先实际量出一个板块要续做几次。
export const resumeLimit = 10;
export const agingAlertHours = 24;
export const STATUSES = Object.freeze(['pending', 'submitting', 'running', 'reconcile', 'parked', 'external', 'merged', 'blocked', 'skipped']);
export const FINAL = new Set(['merged', 'blocked', 'skipped']);
export const WAITING_HUMAN = new Set(['parked', 'reconcile']);
const statusSet = new Set(STATUSES);
const deliveryBases = new Set(['integration', 'main']);
const refPattern = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,100}$/;
const upstreamReasonPrefix = 'Upstream module did not complete: ';
const evidencePrefix = 'merge-evidence: ';

const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isPositiveInt = value => Number.isSafeInteger(value) && value > 0;

// Attempt 1 keeps the v1 key so a run submitted before the upgrade is still found; later attempts add a suffix.
export function attemptKey(project, batch, id, attempt) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid attempt number');
  return 'Cezar batch ' + project + '/' + batch + ' module ' + id + (attempt === 1 ? '' : ' attempt ' + attempt);
}

// 子任务（搁置后自动处理）：ledger.repairs 里 kind 'child'，ref 是 child-<序号>，分支由认领给出 fix/foundation-<n>。
export const CHILD_KINDS = Object.freeze(['repair', 'erratum', 'type-sync']);
export const childRef = sequence => 'child-' + sequence;
export const childrenPerModule = 2;

// 开了子任务、子任务还在做（在跑、正在接单、待开工且派发没停）的板块：按"AI 在处理"显示，不算等你。子任务待对账、派发停了、
// 已经结束的，板块照实算搁置。看板（status.mjs）和摘要、老化提醒（batch-finish.mjs）都用它。
export function workingParents(ledger) {
  const working = new Set();
  for (const child of ledger?.repairs ?? []) {
    if (child?.kind !== 'child') continue;
    const busy = ['submitting', 'running'].includes(child.status) || (child.status === 'pending' && child.waitReason !== 'dispatch-stopped');
    if (!busy) continue;
    for (const ref of child.parents ?? []) {
      const parent = (ledger.modules ?? []).find(entry => entry.ref === ref);
      if (parent?.status === 'parked' && parent.handling === 'child:' + child.ref) working.add(ref);
    }
  }
  return working;
}

export function repairRef(id, failedSha) {
  if (!shaPattern.test(failedSha ?? '')) throw new Error('Invalid failed revision');
  return id + '@' + failedSha.slice(0, 12);
}

// `only`: null (every module of the plan) or the ids a first batch is limited to (CEZAR_BATCH_ONLY). `carried`: modules an earlier batch
// already merged and the caller has verified (see carryOver); they become "carried" entries that are never dispatched. A carried item is
// { id, mergeSha, prNumber, fromBatch, fromPlanSha, evidence }; `evidence` is what readMergeEvidence returned (minimal tier only).
export function newLedger({ project, batch, plan, now, deliveryBase = 'integration', only = null, carried = [], resumable = [] }) {
  requireSlug(project, 'project name');
  requireSlug(batch, 'batch name');
  if (!shaPattern.test(plan.sha) || !Number.isFinite(Date.parse(now)) || !deliveryBases.has(deliveryBase)) {
    throw new Error('Invalid batch baseline or start time');
  }
  const planned = verifyModules(plan.modules).filter(module => module.id !== 'foundation');
  const known = new Set(planned.map(module => module.id));
  let selected = known;
  let recordedOnly = null;
  if (only !== null) {
    if (!Array.isArray(only) || only.length === 0 || only.some(id => typeof id !== 'string' || !known.has(id))) {
      throw new Error('CEZAR_BATCH_ONLY lists unknown modules');
    }
    selected = new Set(only);
    recordedOnly = [...selected];
  }
  if (!Array.isArray(carried)) throw new Error('Invalid carried modules');
  const carriedById = new Map();
  for (const item of carried) {
    if (!known.has(item?.id) || carriedById.has(item.id) || !shaPattern.test(item.mergeSha ?? '') || !isPositiveInt(item.prNumber) ||
        typeof item.fromBatch !== 'string' || !item.fromBatch || !shaPattern.test(item.fromPlanSha ?? '')) {
      throw new Error('Invalid carried modules');
    }
    carriedById.set(item.id, item);
  }
  // 上一批推迟到这一批的板块（verifyResumable 核对过 PR 还开着）：在原分支、原 PR 上续做，不从头重写。
  if (!Array.isArray(resumable)) throw new Error('Invalid resumable modules');
  const resumeById = new Map();
  for (const item of resumable) {
    if (!known.has(item?.id) || carriedById.has(item.id) || resumeById.has(item.id) || !isPositiveInt(item.prNumber) ||
        !shaPattern.test(item.head ?? '') || !Number.isSafeInteger(item.resumes) || item.resumes < 0) {
      throw new Error('Invalid resumable modules');
    }
    resumeById.set(item.id, item);
  }
  if (only !== null) {
    for (const module of planned) {
      if (!selected.has(module.id) || carriedById.has(module.id)) continue;
      const missing = module.dependsOn.filter(id => id !== 'foundation').some(id => !selected.has(id) && !carriedById.has(id));
      if (missing) throw new Error('The first batch must include its dependencies');
    }
  }
  const entries = planned.filter(module => selected.has(module.id) || carriedById.has(module.id));
  return {
    version: 2,
    project,
    batch,
    planSha: plan.sha,
    startedAt: now,
    updatedAt: now,
    dispatchUntil: new Date(Date.parse(now) + dispatchHours * 60 * 60 * 1000).toISOString(),
    deliveryBase,
    // What this batch was limited to (CEZAR_BATCH_ONLY ids, or null) and how many modules the plan has besides foundation: the E3
    // waiver exception (waivers-check.mjs waiversGateApplies) is bound to a limited, non-full scope, so it has to be on the ledger.
    only: recordedOnly,
    plannedCount: planned.length,
    events: [],
    repairs: [],
    report: null,
    reportHistory: [],
    pendingOp: null,
    modules: entries.map(module => {
      const item = carriedById.get(module.id);
      if (item) return carriedEntry(module, item, { batch, now, deliveryBase });
      return {
        kind: 'module',
        ref: module.id,
        ...module,
        key: attemptKey(project, batch, module.id, 1),
        expectedBranch: 'module/' + module.id,
        attempt: 1,
        history: [],
        status: 'pending',
        runId: null,
        prNumber: null,
        headSha: null,
        waitReason: null,
        ...(resumeById.has(module.id) ? {
          resumeOf: { pr: resumeById.get(module.id).prNumber, head: resumeById.get(module.id).head, branch: 'module/' + module.id },
          resumes: resumeById.get(module.id).resumes + 1,
        } : {}),
      };
    }),
  };
}

// A module an earlier batch merged. Never dispatched; it goes through settleMerged like every other "merged" (minimal tier: with the
// merge evidence, or "reconcile" when the evidence is not complete, which holds back whatever depends on it).
function carriedEntry(module, item, { batch, now, deliveryBase }) {
  const entry = {
    kind: 'carried', ref: module.id, ...module, key: null, attempt: 0, history: [], status: 'merged',
    prNumber: item.prNumber, mergeSha: item.mergeSha, carriedFrom: { batch: item.fromBatch, planSha: item.fromPlanSha },
    reason: '此前批次已合并（' + item.fromBatch + '），本批（' + batch + '）不再做',
  };
  const settled = settleMerged(entry, {
    prNumber: item.prNumber, mergeSha: item.mergeSha, result: item.evidence ?? null, source: 'carried', now, deliveryBase,
  });
  if (!settled) throw new Error('Merge evidence for a carried module could not be read');
  return settled;
}

const untouched = entry => entry.kind === 'module' && entry.status === 'pending' && !entry.runId && !entry.prNumber && !entry.submittedAt &&
  (entry.history ?? []).length === 0 && (entry.attempt ?? 1) <= 1;
const sameSet = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// Pure. Which modules of `plan` an earlier batch of the same project already merged. `otherLedgers` are version 2 ledgers (a version 1 file is
// upgraded by readLedger first); the batch being built is not among them. For every module the latest real attempt decides (ledger
// `updatedAt ?? startedAt`, then `attempt`; an attempt nobody ever started does not count). Only an attempt that is "merged" with a full merge SHA
// and a PR number, whose `dependsOn` and `writablePaths` equal the current plan's, is returned:
//   { carried: [{ id, mergeSha, prNumber, fromBatch, fromPlanSha }], skipped: [{ id, why: 'plan-changed' }] }
// The caller still has to verify each one against GitHub and the delivery branch (verifyCarried in batch-io.mjs).
export function carryOver(otherLedgers, plan) {
  const wanted = new Map(verifyModules(plan.modules).filter(module => module.id !== 'foundation').map(module => [module.id, module]));
  const latest = new Map();
  for (const ledger of Array.isArray(otherLedgers) ? otherLedgers : []) {
    const time = Date.parse(ledger?.updatedAt ?? ledger?.startedAt);
    const stamp = Number.isFinite(time) ? time : 0;
    for (const entry of ledger?.modules ?? []) {
      if ((entry?.kind !== 'module' && entry?.kind !== 'carried') || !wanted.has(entry.id) || untouched(entry)) continue;
      const attempt = Number.isSafeInteger(entry.attempt) ? entry.attempt : 0;
      const best = latest.get(entry.id);
      if (!best || stamp > best.stamp || (stamp === best.stamp && attempt > best.attempt)) latest.set(entry.id, { stamp, attempt, entry, ledger });
    }
  }
  const carried = [];
  const skipped = [];
  const resumable = [];
  for (const [id, module] of wanted) {
    const best = latest.get(id);
    if (!best) continue;
    const { entry, ledger } = best;
    // 推迟到下一批（停因码 ai-deferred）、草稿 PR 还开着的：这一批续做它。续做满 resumeLimit 次的、计划改了的不续做：
    // 它的 PR 还开着，提交时会转待对账，交给你（关掉 PR 从头做，或 ledger.sh adopt）。
    if (entry.status === 'parked' && entry.parkCause === 'ai-deferred' && isPositiveInt(entry.prNumber) &&
        (entry.resumes ?? 0) < resumeLimit && sameSet(entry.dependsOn, module.dependsOn) && sameSet(entry.writablePaths, module.writablePaths)) {
      resumable.push({ id, prNumber: entry.prNumber, resumes: entry.resumes ?? 0, fromBatch: ledger.batch });
      continue;
    }
    if (entry.status !== 'merged' || !shaPattern.test(entry.mergeSha ?? '') || !isPositiveInt(entry.prNumber)) continue;
    if (!sameSet(entry.dependsOn, module.dependsOn) || !sameSet(entry.writablePaths, module.writablePaths)) {
      skipped.push({ id, why: 'plan-changed' });
      continue;
    }
    const from = entry.kind === 'carried' ? entry.carriedFrom : { batch: ledger.batch, planSha: ledger.planSha };
    carried.push({ id, mergeSha: entry.mergeSha, prNumber: entry.prNumber, fromBatch: from.batch, fromPlanSha: from.planSha });
  }
  return { carried, skipped, resumable };
}

function utcStamp(now) {
  return new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

// Pure. Turns a version 1 ledger into version 2; `now` stamps the parked time and the upgrade event.
export function upgradeLedger(v1, now) {
  if (v1?.version !== 1 || !shaPattern.test(v1.planSha ?? '') || !Array.isArray(v1.modules)) {
    throw new Error('Invalid batch ledger');
  }
  const { deadlineAt, ...rest } = structuredClone(v1);
  const settle = entry => entry.status === 'needs-human'
    ? { ...entry, status: 'parked', parkedAt: entry.parkedAt ?? now } : entry;
  const modules = rest.modules.map(raw => {
    const entry = settle(raw);
    const upgraded = {
      ...entry, kind: 'module', ref: entry.id, attempt: 1, history: [],
    };
    if (entry.status === 'skipped' && !entry.skipCause) {
      const reason = typeof entry.reason === 'string' ? entry.reason : '';
      upgraded.skipCause = reason.startsWith(upstreamReasonPrefix) && reason.length > upstreamReasonPrefix.length
        ? { kind: 'upstream', of: reason.slice(upstreamReasonPrefix.length).trim() } : { kind: 'v1' };
    }
    return upgraded;
  });
  const repairs = (rest.repairs ?? []).map(raw => {
    const entry = settle(raw);
    if (entry.id === 'integration') {
      return { ...entry, kind: 'event', ref: 'integration@' + String(entry.failedSha).slice(0, 12) };
    }
    const upgraded = {
      ...entry, kind: 'repair', ref: repairRef(entry.id, entry.failedSha), attempt: 1, history: [],
    };
    if (entry.status === 'skipped' && !entry.skipCause) {
      upgraded.skipCause = { kind: /no longer current/.test(entry.reason ?? '') ? 'outdated' : 'v1' };
    }
    return upgraded;
  });
  return {
    ...rest,
    version: 2,
    dispatchUntil: deadlineAt,
    deliveryBase: 'integration',
    updatedAt: rest.updatedAt ?? rest.startedAt,
    modules,
    repairs,
    events: [{ at: now, command: 'upgrade', from: 1, to: 2 }],
    report: rest.report ?? null,
    reportHistory: rest.reportHistory ?? [],
    pendingOp: null,
  };
}

// An entry on a minimal-tier ledger may be "merged" only with this record (see settleMerged).
export function hasMergeEvidence(entry) {
  const evidence = entry?.mergeEvidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  if (evidence.source === 'maintainer') return typeof evidence.reason === 'string' && evidence.reason.trim() !== '';
  // 子任务的凭据不要 guard 绿（guardExempt，见 merge-evidence.mjs），别的条目一律要
  const guardOk = entry.kind === 'child' && evidence.guardExempt === true;
  return ['merge', 'adopt', 'carried'].includes(evidence.source) &&
    [evidence.headSha, evidence.targetSha, evidence.mergeSha].every(sha => shaPattern.test(sha ?? '')) &&
    Array.isArray(evidence.checks) && evidence.checks.includes('verify') && (guardOk || evidence.checks.includes('guard'));
}

// The only way an entry becomes "merged". `result` is what merge-evidence.mjs returned (only read on the minimal tier).
export function settleMerged(entry, { prNumber, mergeSha, result, source, now, deliveryBase }) {
  const { reconcileReason, reconcileSince, ...rest } = entry;
  if (deliveryBase !== 'main') return { ...rest, status: 'merged', prNumber, mergeSha };
  if (result?.ok === true) {
    return { ...rest, status: 'merged', prNumber, mergeSha, mergeEvidence: { ...result.evidence, source } };
  }
  if (result?.why === 'unreadable' || !result) return null;
  const missing = Array.isArray(result.missing) && result.missing.length > 0
    ? ': ' + result.missing.slice(0, 3).join(', ') : '';
  return {
    ...rest, status: 'reconcile', prNumber, mergeSha,
    reconcileReason: evidencePrefix + result.why + missing,
    reconcileSince: reconcileSince ?? now,
  };
}

const attemptFields = ['runId', 'prNumber', 'headSha', 'mergeSha', 'mergeEvidence', 'submittedAt', 'reason', 'reconcileReason', 'parkCause', 'resumeOf',
  'handling', 'childNote', 'reclaimSlot',
  'parkedAt', 'reconcileSince', 'waitReason', 'skipCause', 'claimId', 'claimIntent', 'externalSince', 'prUrl', 'adopted',
  'decisionNote', 'integrationWaitSince', 'integrationWaitPausedMs', 'integrationWaitPausedSince', 'integrationWaitPauseEnd',
  'integrationNotice', 'integrationSha', 'submitError'];

// Starts the next attempt of a module that stopped. The previous one is kept in `history`.
export function startAttempt(entry, { project, batch, now }) {
  if (entry?.kind !== 'module' || !['blocked', 'parked', 'skipped', 'reconcile'].includes(entry.status)) {
    throw new Error('This entry cannot start a new attempt');
  }
  const record = {
    attempt: entry.attempt, key: entry.key, runId: entry.runId ?? null, prNumber: entry.prNumber ?? null,
    headSha: entry.headSha ?? null, mergeSha: entry.mergeSha ?? null, status: entry.status,
    reason: entry.reason ?? entry.reconcileReason ?? null, endedAt: now,
  };
  const next = { ...entry };
  for (const field of attemptFields) delete next[field];
  return {
    ...next,
    history: [...(entry.history ?? []), record],
    attempt: entry.attempt + 1,
    key: attemptKey(project, batch, entry.id, entry.attempt + 1),
    status: 'pending',
    runId: null, prNumber: null, headSha: null,
  };
}

export function appendEvent(ledger, event) {
  const reason = typeof event.reason === 'string'
    ? event.reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200) : null;
  ledger.events ??= [];
  ledger.events.push({
    at: event.at, command: event.command, ref: event.ref ?? null, from: event.from ?? null,
    to: event.to ?? null, attempt: event.attempt ?? null, reason,
  });
  return ledger;
}

function fail() {
  throw new Error('Invalid batch ledger');
}

function validateEntry(entry, where, ledger) {
  if (!entry || typeof entry !== 'object' || !statusSet.has(entry.status) || !refPattern.test(entry.ref ?? '')) fail();
  const base = ledger.deliveryBase;
  const evidenced = () => base !== 'main' || hasMergeEvidence(entry);
  if (where === 'modules') {
    if (entry.kind === 'module') {
      if (entry.ref !== entry.id || !slug.test(entry.id) || !Array.isArray(entry.dependsOn) ||
          !Array.isArray(entry.writablePaths) || entry.writablePaths.length === 0 ||
          typeof entry.key !== 'string' || entry.expectedBranch !== 'module/' + entry.id ||
          !isPositiveInt(entry.attempt) || !Array.isArray(entry.history)) fail();
      if (entry.status === 'merged' && !evidenced()) fail();
      return;
    }
    if (entry.kind === 'carried') {
      if (entry.ref !== entry.id || !slug.test(entry.id) || entry.attempt !== 0 || entry.key !== null ||
          !shaPattern.test(entry.mergeSha ?? '') || !isPositiveInt(entry.prNumber) ||
          typeof entry.carriedFrom?.batch !== 'string' || !shaPattern.test(entry.carriedFrom?.planSha ?? '') ||
          !['merged', 'reconcile'].includes(entry.status)) fail();
      if (entry.status === 'merged' && !evidenced()) fail();
      return;
    }
    fail();
  }
  if (entry.kind === 'repair') {
    if (!slug.test(entry.id) || !shaPattern.test(entry.failedSha ?? '') ||
        entry.ref !== repairRef(entry.id, entry.failedSha) || entry.workflowRun == null ||
        typeof entry.key !== 'string' || !isPositiveInt(entry.attempt) || !Array.isArray(entry.history) ||
        (entry.expectedBranch !== null && !new RegExp('^fix/' + entry.id + '-[1-9][0-9]*$').test(entry.expectedBranch ?? '')) ||
        entry.status === 'external') fail();
    if (entry.status === 'merged' && !evidenced()) fail();
    return;
  }
  if (entry.kind === 'child') {
    if (entry.id !== 'foundation' || !/^child-[1-9][0-9]*$/.test(entry.ref) || !CHILD_KINDS.includes(entry.childKind) ||
        typeof entry.cause !== 'string' || !Array.isArray(entry.parents) || entry.parents.length === 0 ||
        entry.parents.some(ref => !ledger.modules.some(module => module.kind === 'module' && module.ref === ref)) ||
        !Array.isArray(entry.writablePaths) || typeof entry.key !== 'string' || !isPositiveInt(entry.attempt) || !Array.isArray(entry.history) ||
        (entry.expectedBranch !== null && !/^fix\/foundation-[1-9][0-9]*$/.test(entry.expectedBranch ?? '')) ||
        entry.status === 'external') fail();
    if (entry.status === 'merged' && !evidenced()) fail();
    return;
  }
  if (entry.kind === 'event') {
    if (entry.id !== 'integration' || !shaPattern.test(entry.failedSha ?? '') ||
        entry.ref !== 'integration@' + entry.failedSha.slice(0, 12) || typeof entry.reason !== 'string' ||
        !['parked', 'skipped'].includes(entry.status)) fail();
    return;
  }
  fail();
}

// Throws "Invalid batch ledger" unless `data` is a well-formed version 2 ledger.
export function validateLedger(data) {
  if (data?.version !== 2 || !shaPattern.test(data.planSha ?? '') || !Array.isArray(data.modules) ||
      !Array.isArray(data.repairs) || !isTime(data.dispatchUntil) || !deliveryBases.has(data.deliveryBase) ||
      !Array.isArray(data.events)) fail();
  requireSlug(data.project, 'project name');
  requireSlug(data.batch, 'batch name');
  // `only` and `plannedCount` are absent on ledgers written before the E3 exception was bound to its scope (read as "no scope").
  if (data.only !== undefined && data.only !== null &&
      (!Array.isArray(data.only) || data.only.some(id => typeof id !== 'string' || !slug.test(id)))) fail();
  if (data.plannedCount !== undefined && !isPositiveInt(data.plannedCount)) fail();
  const refs = new Set();
  for (const [where, list] of [['modules', data.modules], ['repairs', data.repairs]]) {
    for (const entry of list) {
      validateEntry(entry, where, data);
      if (refs.has(entry.ref)) fail();
      refs.add(entry.ref);
    }
  }
  return data;
}

// What the submit service started with and must still be looking at after every re-read of the ledger file: project, batch, the
// CEZAR_BATCH_ONLY set (order does not matter) and the plan size. Anything else on the ledger may legitimately change.
export function ledgerIdentity(ledger) {
  return JSON.stringify([ledger.project, ledger.batch, Array.isArray(ledger.only) ? [...new Set(ledger.only)].sort() : null, ledger.plannedCount ?? null]);
}

export function assertSameIdentity(ledger, identity) {
  if (ledgerIdentity(ledger) !== identity) throw new Error('The ledger belongs to a different batch');
}

export function readLedger(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version === 1) return validateLedger(upgradeLedger(data, data.updatedAt ?? data.startedAt));
  if (data?.version !== 2) throw new Error('Invalid batch ledger');
  return validateLedger(data);
}

// For callers that hold the project lock and may write. A version 1 file is copied aside first and never overwritten.
export function loadLedgerForWrite(file, now) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw?.version !== 1) return readLedger(file);
  const upgraded = validateLedger(upgradeLedger(raw, now));
  const original = file + '.v1-' + utcStamp(now);
  fs.copyFileSync(file, original, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(original, 0o600);
  saveLedger(file, upgraded);
  return readLedger(file);
}

export function saveLedger(file, data) {
  writeBatchFile(file, JSON.stringify(data, null, 2) + '\n');
}

export function writeBatchFile(file, contents) {
  const directory = dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, '.' + basename(file) + '.' + randomUUID());
  try {
    const handle = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(handle, contents, 'utf8');
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, file);
    // Windows cannot fsync a directory (EPERM); the server is Linux and keeps the strict behaviour.
    try {
      const parent = fs.openSync(directory, 'r');
      try {
        fs.fsyncSync(parent);
      } finally {
        fs.closeSync(parent);
      }
    } catch (error) {
      if (process.platform !== 'win32') throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// The caller must durably save this intent before it makes the HTTP request.
export function reserve(entry, now) {
  if (entry.status !== 'pending' || entry.runId !== null) {
    throw new Error('The task is already reserved');
  }
  entry.status = 'submitting';
  entry.submittedAt = now;
}

export function reconcile(entry, runs, workflow, now) {
  if (!['submitting', 'reconcile', 'running'].includes(entry.status)) {
    throw new Error('Not a submitted task');
  }
  const candidates = runs.filter(run => run.workflow === workflow &&
    typeof run.task === 'string' && run.task.split('\n', 1)[0] === entry.key);
  const [candidate] = candidates;
  if (candidates.length !== 1 || typeof candidate.id !== 'string' || !candidate.id ||
      (entry.runId && entry.runId !== candidate.id) ||
      (candidate.branch && candidate.branch !== entry.expectedBranch)) {
    entry.status = 'reconcile';
    entry.reconcileReason = candidates.length !== 1 ? 'Cannot identify one accepted run' : 'Run or branch identity disagrees';
    if (now) entry.reconcileSince ??= now;
    return false;
  }
  entry.runId = candidate.id;
  entry.status = 'running';
  delete entry.reconcileReason;
  delete entry.reconcileSince;
  delete entry.submitError;
  return true;
}
