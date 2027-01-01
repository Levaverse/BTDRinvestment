import { hasMergeEvidence } from './batch-state.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const waitingStates = new Set(['queued', 'running', 'waiting']);
const blockedStates = new Set(['blocked', 'skipped']);

// 停因码（delivery.sh 写进搁置草稿 PR 正文的一行 <!-- park-cause v1 code=<码> -->）。读不到、版本不认识、码不在枚举里都算 other（宁可找人）。
export const PARK_CAUSES = Object.freeze(['contract-missing', 'schema-change', 'spec-suspect', 'type-sync', 'infra', 'ai-deferred',
  'judge-ask', 'judge-error', 'other', ...[1, 2, 3, 4, 5, 6, 7].map(n => 'must-human:' + n)]);
export function parseParkCause(body) {
  const found = [...String(body ?? '').matchAll(/<!-- park-cause v(\d+) code=([a-z0-9:-]{1,40}) -->/g)].at(-1);
  return found && found[1] === '1' && PARK_CAUSES.includes(found[2]) ? found[2] : 'other';
}

export function runPrNumber(run) {
  const number = run.prRef?.number;
  if (Number.isSafeInteger(number) && number > 0) return number;
  const url = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/([1-9][0-9]*)$/.exec(run.pullRequestUrl ?? '');
  const fromUrl = Number(url?.[1]);
  return Number.isSafeInteger(fromUrl) ? fromUrl : null;
}

export function classifyRunPr(entry, run, pr, now, deliveryBase = 'integration') {
  const number = runPrNumber(run);
  const disagreement = reason => ({ status: 'reconcile', reconcileReason: reason });
  if (entry.prNumber !== null && number !== entry.prNumber) {
    return disagreement('The run PR no longer matches the ledger');
  }
  if ((!number && pr) || (number && !pr)) {
    return disagreement('Cezar and GitHub do not agree on the PR');
  }
  if (pr) {
    if (pr.number !== number || pr.baseRefName !== deliveryBase ||
        pr.headRefName !== entry.expectedBranch || pr.isCrossRepository !== false) {
      return disagreement('GitHub PR is outside this module branch');
    }
    if (pr.state === 'MERGED') {
      if (!shaPattern.test(pr.mergeCommit?.oid ?? '')) {
        return disagreement('GitHub did not return the merge commit');
      }
      return { status: 'merged', prNumber: number, mergeSha: pr.mergeCommit.oid };
    }
    if (pr.state !== 'OPEN' && pr.state !== 'CLOSED') return disagreement('Unknown GitHub PR state');
    if (pr.state === 'CLOSED' && waitingStates.has(run.status)) {
      return disagreement('The PR was closed while the run was active');
    }
  }
  if (waitingStates.has(run.status)) return { status: 'running', prNumber: number };
  if (run.status === 'failed' || run.status === 'cancelled') {
    const human = run.steps?.some(step => step.id === 'prepare_human' && step.status === 'done');
    return human ? { status: 'parked', prNumber: number, parkedAt: now, parkCause: parseParkCause(pr?.body) } : { status: 'blocked', prNumber: number };
  }
  return disagreement('The run finished without a verified merge');
}

// Adopted external PRs: the PR must belong to this entry's branch family and target the delivery branch.
export function classifyExternal(entry, pr, now, deliveryBase) {
  const reconcileTo = reason => ({ status: 'reconcile', reconcileReason: reason });
  const familyBranch = pr?.headRefName === entry.expectedBranch ||
    new RegExp('^fix/' + entry.id + '-[1-9][0-9]*$').test(pr?.headRefName ?? '');
  if (!pr || pr.isCrossRepository !== false || pr.baseRefName !== deliveryBase || !familyBranch) {
    return reconcileTo('The adopted PR is outside this module');
  }
  if (pr.state === 'MERGED') {
    return shaPattern.test(pr.mergeCommit?.oid ?? '')
      ? { status: 'merged', prNumber: pr.number, mergeSha: pr.mergeCommit.oid }
      : reconcileTo('GitHub did not return the merge commit');
  }
  if (pr.state === 'CLOSED') {
    return { status: 'parked', reason: '收养的 PR 已关闭、没有合并', parkedAt: now };
  }
  if (pr.state === 'OPEN') return { status: 'external', headSha: pr.headRefOid };
  return reconcileTo('Unknown GitHub PR state');
}

// `serial` (minimal tier): an upstream counts only when it is merged AND carries merge evidence.
export function dependencyGate(module, entries, proof, { serial = false } = {}) {
  const dependencies = module.dependsOn.filter(id => id !== 'foundation');
  const upstream = dependencies.map(id => ({ id, entry: entries.get(id) }));
  const stopper = upstream.find(({ entry }) => blockedStates.has(entry?.status));
  if (stopper) return { state: 'skip', dependency: stopper.id, cause: { kind: 'upstream', of: stopper.id } };
  const open = upstream.find(({ entry }) => entry?.status !== 'merged' || (serial && !hasMergeEvidence(entry)));
  if (open) return { state: 'wait-upstream', waitingOn: open.id };
  if (upstream.length === 0 || serial) return { state: 'ready' };
  if (!proof || !shaPattern.test(proof.tip) || proof.fullE2e?.sha !== proof.tip ||
      !Array.isArray(proof.contains) ||
      upstream.some(({ entry }) => !shaPattern.test(entry.mergeSha ?? '') || !proof.contains.includes(entry.mergeSha))) {
    return { state: 'wait-integration' };
  }
  if (proof.fullE2e.outcome === 'green') return { state: 'ready', integrationSha: proof.tip };
  if (proof.fullE2e.outcome === 'red') return { state: 'integration-red', integrationSha: proof.tip };
  return { state: 'wait-integration' };
}
