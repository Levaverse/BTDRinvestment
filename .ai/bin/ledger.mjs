// 改批次账本。只经 bash .ai/bin/ledger.sh 运行（它先拿提交服务那把锁）；直接运行时只读命令可用，写命令退出 2。
// bash .ai/bin/ledger.sh status [--json]
// bash .ai/bin/ledger.sh redo   <ref> --reason "<一句话>" [--keep-branch] [--extend-hours <1-12>] [--no-decision] [--assume-no-run] [--dry-run]
//   --keep-branch：续做。不关 PR、不删远端分支（远端头照旧打归档标签），只让出服务器副本里的本地分支；新的一次在原分支、原 PR 上接着做
//   （delivery.sh scope 对到远端头、合进交付分支的新提交）。要求分支上正好一个开着的、属于本条目的 PR，本地没有没推送的提交；同一个板块至多续做 2 次。
// bash .ai/bin/ledger.sh adopt  <ref> --pr <编号> (--sha <40 位合并提交> | --head <40 位头提交>) --reason "<一句话>" [--dry-run]
// bash .ai/bin/ledger.sh reopen --reason "<一句话>" [--dry-run]
// bash .ai/bin/ledger.sh amend  <ref> --set status=<skipped|blocked|parked> --reason "<一句话>" [--dry-run]
// bash .ai/bin/ledger.sh amend  <ref> --accept-evidence --reason "<一句话>" [--dry-run]
// bash .ai/bin/ledger.sh amend  --batch (--set dispatchUntil=<ISO 时间> | --clear-op) --reason "<一句话>" [--dry-run]
// 退出码：0 成功，或干跑打印了计划；1 前置条件不满足或某一步失败（已完成的步骤记在 pendingOp，原样重跑会接着做）；2 用法错误或没有持锁。
// 结构：gatherFacts 只读外部；planRedo / planAdopt / planReopen / planAmend 是纯函数，返回 { ok, error, steps, apply, event }；
// runPlan 按恢复表逐步执行并落盘。外部调用都经可注入的 io，测试不碰真实网络。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendEvent, loadLedgerForWrite, readLedger, saveLedger, settleMerged, startAttempt, validateLedger, resumeLimit } from './batch-state.mjs';
import { quiescence } from './batch-finish.mjs';
import { openCezar, openForge } from './batch-io.mjs';
import { decideRelease, invokeIn, openBoardIo } from './claim.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const activeRunStates = new Set(['queued', 'running', 'waiting']);
const usageExit = 2;
const evidencePrefix = 'merge-evidence:';
const clearedOnResolve = ['parkedAt', 'reconcileSince', 'reconcileReason', 'waitReason', 'skipCause', 'claimId', 'claimIntent', 'reason', 'submitError'];

const utcStamp = now => new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
const clip = (text, length) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length);
const allEntries = ledger => [...ledger.modules, ...(ledger.repairs ?? [])];
const findEntry = (ledger, ref) => allEntries(ledger).find(entry => entry.ref === ref);
const refuse = error => ({ ok: false, error, steps: [], apply: null, event: null });

// ───────── 纯函数：计划 ─────────

function otherPendingOp(ledger, op, ref) {
  const pending = ledger.pendingOp;
  if (!pending || (pending.op === op && pending.ref === ref)) return null;
  return '有另一个没做完的操作（' + pending.op + (pending.ref ? ' ' + pending.ref : '') +
    '）：先原样重跑它；确认外部状态后也可用 amend --batch --clear-op 放弃。';
}

function decisionCheck(entry, facts, opts) {
  if (entry.status !== 'parked' || !entry.prNumber || opts.noDecision) return { ok: true, note: null, skipped: false };
  const decision = facts.decision;
  if (decision === null || decision === undefined) return { ok: true, note: null, skipped: true };
  if (decision.code === 0) return { ok: true, note: clip(decision.text, 2000), skipped: false };
  if (decision.code === 1) {
    return { ok: false, error: '还没有记下你对 PR #' + entry.prNumber + ' 的决定：先用 approvals.mjs decide 记下；确实不需要决定时加 --no-decision 并写明 --reason。' };
  }
  if (decision.code === 3) return { ok: false, error: 'PR #' + entry.prNumber + ' 在记下决定之后变过：先重核，再重新决定。' };
  if (decision.code === 4) return { ok: false, error: '决定之后计划、配置或验收变过：先重核，再用 approvals.mjs decide 重新决定。' };
  return { ok: false, error: '读取决定失败（approvals.mjs read-decision 退出 ' + decision.code + '）。' };
}

// Entries skipped because of `source` (directly or through a chain of upstream skips) go back to pending.
function reviveDownstream(ledger, source) {
  const revived = new Set([source]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of ledger.modules) {
      if (entry.status === 'skipped' && entry.skipCause?.kind === 'upstream' && revived.has(entry.skipCause.of) && !revived.has(entry.ref)) {
        revived.add(entry.ref);
        changed = true;
      }
    }
  }
  revived.delete(source);
  for (const entry of ledger.modules) {
    if (!revived.has(entry.ref)) continue;
    entry.status = 'pending';
    for (const field of ['skipCause', 'reason', 'waitReason']) delete entry[field];
  }
  return [...revived];
}

function archiveBase(ledger, entry, attempt) {
  return 'archive/' + ledger.batch + '/' + entry.id + '/attempt-' + attempt;
}

export function planRedo(ledger, ref, facts, opts = {}) {
  if (ledger.closedAt || ledger.completedAt) return refuse('批次已经收尾（有 closedAt）：先运行 ledger.sh reopen，再 redo。');
  const entry = findEntry(ledger, ref);
  if (!entry) return refuse('账本里没有这个条目：' + ref);
  const conflict = otherPendingOp(ledger, 'redo', ref);
  if (conflict) return refuse(conflict);
  if (entry.kind !== 'module') return refuse(ref + ' 不是板块条目，redo 只对板块用；返修条目用 amend（见手册 3.5.3）。');
  if (['running', 'submitting'].includes(entry.status)) return refuse(ref + ' 还在运行（' + entry.status + '）：等它结束，或先停掉运行。');
  if (!['blocked', 'parked', 'skipped', 'reconcile'].includes(entry.status)) return refuse(ref + ' 现在是 ' + entry.status + '，不能 redo。');
  const extend = opts.extendHours;
  if (extend !== undefined && (!Number.isFinite(extend) || extend < 1 || extend > 12)) return refuse('--extend-hours 要在 1 到 12 之间。');
  if (extend === undefined && !(Date.parse(ledger.dispatchUntil) > Date.parse(facts.now))) {
    return refuse('已过停止派发时限（' + ledger.dispatchUntil + '）：加 --extend-hours <1-12>，或先 amend --batch --set dispatchUntil=…。');
  }

  if (facts.runs === null || facts.runs === undefined) {
    if (!opts.assumeNoRun) return refuse('读不到 Cezar 的运行列表，不能确认旧运行已结束。确认过的话加 --assume-no-run。');
  } else {
    const keys = new Set([entry.key, ...(entry.history ?? []).map(item => item.key)].filter(Boolean));
    const live = facts.runs.filter(run => typeof run?.task === 'string' && keys.has(run.task.split('\n', 1)[0]) && activeRunStates.has(run.status));
    if (live.length > 0) return refuse(ref + ' 的旧运行还在（' + live.map(run => run.id).join('、') + '）：等它结束或先取消。');
  }
  if (facts.foreignClaim) return refuse('认领看板上 ' + ref + ' 已被 ' + facts.foreignClaim + ' 认领，别人在做。');

  // 续做的 PR（resumeOf.pr）也算本条目的：下一批续做过来的条目，自己的尝试历史里还没有它。
  const owned = new Set([entry.prNumber, entry.resumeOf?.pr, ...(entry.history ?? []).map(item => item.prNumber)].filter(number => Number.isSafeInteger(number)));
  const openPrs = (facts.branchPrs ?? []).filter(pr => pr.state === 'OPEN');
  const foreign = openPrs.find(pr => !owned.has(pr.number));
  if (foreign) return refuse('分支 ' + entry.expectedBranch + ' 上的开放 PR #' + foreign.number + ' 不属于本条目的尝试历史，不关它；先弄清它是谁的。');

  const keep = opts.keepBranch === true;
  // 中途停下后重跑：要和第一次用同一种 redo（续做与否决定了第 3、4 步做不做）
  if (ledger.pendingOp?.op === 'redo' && ledger.pendingOp.ref === ref && (ledger.pendingOp.keepBranch === true) !== keep) {
    return refuse('上一次的 redo 停在中途，它' + (ledger.pendingOp.keepBranch ? '带' : '没带') + ' --keep-branch：原样重跑同一条命令。');
  }
  if (keep) {
    const mine = openPrs.filter(pr => owned.has(pr.number));
    if (mine.length !== 1) return refuse('--keep-branch 要分支 ' + entry.expectedBranch + ' 上正好一个开着的、本条目的 PR（现在 ' + mine.length + ' 个）；没有就用不带它的 redo 从头做。');
    if (!facts.remoteHead) return refuse('--keep-branch：远端没有分支 ' + entry.expectedBranch + '，没有可以接着做的。');
    if (facts.localHead && facts.localHead !== facts.remoteHead && facts.localCovered !== true) {
      return refuse('--keep-branch：服务器副本里 ' + entry.expectedBranch + ' 有没推送的提交（本地头 ' + facts.localHead.slice(0, 12) + '），先弄清它们。');
    }
    if ((entry.resumes ?? 0) >= resumeLimit) return refuse(ref + ' 已经续做过 ' + entry.resumes + ' 次：用不带 --keep-branch 的 redo 从头做，或交给你。');
  }
  const decision = decisionCheck(entry, facts, opts);
  if (!decision.ok) return refuse(decision.error);
  const op = ledger.pendingOp;
  const newAttempt = op?.newAttempt ?? entry.attempt + 1;
  const now = facts.now;
  const base = archiveBase(ledger, entry, newAttempt - 1);
  const steps = [
    { n: 0, text: '备份台账（<批次>.json.bak-<时间>）并写入 pendingOp' },
    { n: 1, text: '给远端分支头打归档标签 ' + base + (facts.remoteHead ? '（远端头 ' + facts.remoteHead.slice(0, 12) + '）' : '（远端没有这个分支，跳过）') },
    { n: 2, text: '服务器副本里没推送的本地提交打标签 ' + base + '-local' + (facts.localHead ? '（本地头 ' + facts.localHead.slice(0, 12) + '，已在远端头里就跳过）' : '（本地没有这个分支，跳过）') },
    { n: 3, text: keep ? '续做：PR ' + openPrs.map(pr => '#' + pr.number).join('、') + ' 留着不关' : '关闭开放 PR：' + (openPrs.length ? openPrs.map(pr => '#' + pr.number).join('、') : '（无）') },
    { n: 4, text: keep ? '续做：远端分支 ' + entry.expectedBranch + ' 留着不删' : '带旧值删除远端分支 ' + entry.expectedBranch },
    { n: 5, text: '带旧值删除服务器副本里的本地分支 ' + entry.expectedBranch + (facts.worktree ? '（现在被工作树 ' + facts.worktree + ' 检出，会在这一步停下）' : '') },
    { n: 6, text: '在认领看板释放旧认领' + (entry.claimId ? '（' + entry.claimId + '）' : '（无）') },
    { n: 7, text: '改台账：第 ' + newAttempt + ' 次尝试，状态 pending' + (keep ? '，记为续做（原分支、原 PR）' : '') + '，恢复连带跳过的下游' },
  ];
  const keptPr = keep ? openPrs.find(pr => owned.has(pr.number)) : null;
  return {
    ok: true, op: 'redo', ref, now, newAttempt, steps, keepBranch: keep,
    branch: entry.expectedBranch, archiveBase: base, closePrs: keep ? [] : openPrs.map(pr => pr.number),
    // The PR numbers that belong to this entry, and what each PR looked like when the plan was made: the run re-checks both before it closes or deletes anything.
    ownedPrs: [...owned], closeExpect: Object.fromEntries(openPrs.map(pr => [pr.number, { isDraft: pr.isDraft === true }])),
    claimId: entry.claimId ?? null, currentAttempt: entry.attempt,
    notes: decision.skipped ? ['未核对人工决定（approvals.mjs 不存在）'] : [],
    event: { command: 'redo', ref, from: entry.status, to: 'pending', attempt: newAttempt, reason: opts.reason },
    apply(current) {
      const next = structuredClone(current);
      const index = next.modules.findIndex(item => item.ref === ref);
      const restarted = startAttempt(next.modules[index], { project: next.project, batch: next.batch, now });
      if (decision.note) restarted.decisionNote = decision.note;
      if (keptPr) {
        restarted.resumeOf = { pr: keptPr.number, head: facts.remoteHead, branch: restarted.expectedBranch };
        restarted.resumes = (restarted.resumes ?? 0) + 1;
      } else {
        delete restarted.resumes; // 从头做：新的 PR，续做次数重新算
      }
      next.modules[index] = restarted;
      reviveDownstream(next, ref);
      if (extend !== undefined) next.dispatchUntil = new Date(Date.parse(now) + extend * 3600 * 1000).toISOString();
      next.pendingOp = null;
      next.updatedAt = now;
      appendEvent(next, { at: now, ...this.event });
      return next;
    },
  };
}

const branchFamily = entry => new RegExp('^(?:' + (entry.expectedBranch ? entry.expectedBranch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '|' : '') +
  'fix/' + entry.id + '-[1-9][0-9]*)$');

export function planAdopt(ledger, ref, facts, opts = {}) {
  if (ledger.closedAt || ledger.completedAt) return refuse('批次已经收尾：先运行 ledger.sh reopen。');
  const entry = findEntry(ledger, ref);
  if (!entry) return refuse('账本里没有这个条目：' + ref);
  const conflict = otherPendingOp(ledger, 'adopt', ref);
  if (conflict) return refuse(conflict);
  if (!['module', 'repair', 'child'].includes(entry.kind)) return refuse(ref + ' 不是板块、返修或子任务条目，不能收养。');
  if (['merged', 'submitting', 'running', 'external'].includes(entry.status)) return refuse(ref + ' 现在是 ' + entry.status + '，不能收养。');
  const pr = facts.pr;
  if (!pr || pr.number !== opts.pr) return refuse('读不到 PR #' + opts.pr + '。');
  if (pr.isCrossRepository !== false) return refuse('PR #' + pr.number + ' 来自别的仓库，不收养。');
  if (pr.baseRefName !== ledger.deliveryBase) return refuse('PR #' + pr.number + ' 的目标是 ' + pr.baseRefName + '，不是交付分支 ' + ledger.deliveryBase + '。');
  if (!branchFamily(entry).test(pr.headRefName ?? '')) return refuse('PR #' + pr.number + ' 的头分支 ' + pr.headRefName + ' 不属于 ' + ref + '。');
  const decision = decisionCheck(entry, facts, opts);
  if (!decision.ok) return refuse(decision.error);
  const now = facts.now;
  let outcome;
  let settled = null;
  if (pr.state === 'MERGED') {
    if (!shaPattern.test(opts.sha ?? '')) return refuse('已合并的 PR 要给 --sha <40 位合并提交>。');
    if (opts.sha !== pr.mergeCommit?.oid) return refuse('--sha 与 PR 的合并提交不一致。');
    if (facts.onDelivery !== true) return refuse('合并提交不在交付分支 ' + ledger.deliveryBase + ' 上，不收养。');
    if (ledger.deliveryBase === 'main' && (!facts.evidence || facts.evidence.why === 'unreadable')) {
      return refuse('现在读不到合并凭据（网络或限流），稍后重试。');
    }
    settled = settleMerged(entry, {
      prNumber: pr.number, mergeSha: opts.sha, result: facts.evidence ?? null, source: 'adopt', now, deliveryBase: ledger.deliveryBase,
    });
    if (settled === null) return refuse('现在读不到合并凭据，稍后重试。');
    outcome = settled.status;
  } else if (pr.state === 'OPEN') {
    if (!shaPattern.test(opts.head ?? '')) return refuse('还开着的 PR 要给 --head <40 位头提交>。');
    if (opts.head !== pr.headRefOid) return refuse('--head 与 PR 当前的头提交不一致。');
    outcome = 'external';
  } else {
    return refuse('PR #' + pr.number + ' 已关闭且没有合并，不收养。');
  }
  const steps = [
    { n: 0, text: '备份台账' },
    ...(entry.claimId ? [{ n: 6, text: '在认领看板释放旧认领（' + entry.claimId + '）' }] : []),
    { n: 7, text: '改台账：' + ref + ' → ' + (outcome === 'reconcile' ? 'reconcile（待核对）' : outcome) },
  ];
  const message = outcome === 'reconcile'
    ? '已收养，但合并时必过检查没有全绿（' + settled.reconcileReason.slice(evidencePrefix.length).trim() +
      '），条目是待核对，依赖它的板块继续等；你核对后用 amend --accept-evidence 认可。'
    : null;
  return {
    ok: true, op: 'adopt', ref, now, steps, outcome, message, claimId: entry.claimId ?? null, notes: decision.skipped ? ['未核对人工决定（approvals.mjs 不存在）'] : [],
    event: { command: 'adopt', ref, from: entry.status, to: outcome, attempt: entry.attempt, reason: opts.reason },
    apply(current) {
      const next = structuredClone(current);
      const target = findEntry(next, ref);
      const record = {
        attempt: target.attempt, key: target.key ?? null, runId: target.runId ?? null, prNumber: target.prNumber ?? null,
        headSha: target.headSha ?? null, mergeSha: target.mergeSha ?? null, status: target.status,
        reason: target.reason ?? target.reconcileReason ?? null, endedAt: now,
      };
      const history = [...(target.history ?? []), record];
      let result;
      if (outcome === 'external') {
        result = { ...target, history, status: 'external', prNumber: pr.number, headSha: pr.headRefOid, externalSince: now, adopted: true };
        for (const field of clearedOnResolve) delete result[field];
      } else {
        const done = settleMerged({ ...target, history }, {
          prNumber: pr.number, mergeSha: opts.sha, result: facts.evidence ?? null, source: 'adopt', now, deliveryBase: next.deliveryBase,
        });
        result = { ...done, adopted: true };
        for (const field of clearedOnResolve) if (field !== 'reconcileReason' && field !== 'reconcileSince') delete result[field];
        if (result.status === 'merged') for (const field of ['reconcileReason', 'reconcileSince']) delete result[field];
      }
      const list = next.modules.includes(target) ? next.modules : next.repairs;
      list[list.indexOf(target)] = result;
      if (result.status === 'merged' && result.kind === 'module') reviveDownstream(next, ref);
      next.pendingOp = null;
      next.updatedAt = now;
      appendEvent(next, { at: now, ...this.event });
      return next;
    },
  };
}

export function planReopen(ledger, opts = {}, facts = {}) {
  if (!ledger.closedAt && !ledger.completedAt) return refuse('批次没有收尾（没有 closedAt、completedAt），不用 reopen。');
  const conflict = otherPendingOp(ledger, 'reopen', null);
  if (conflict) return refuse(conflict);
  const now = facts.now;
  return {
    ok: true, op: 'reopen', ref: null, now, notes: [],
    steps: [
      { n: 0, text: '备份台账' },
      { n: 7, text: '改台账：删 closedAt、completedAt、quiescentAt；报告移进 reportHistory；删 complete 与 quiet- 通知键；摘要改名为 <批次>-summary.closed-<时间>.md' },
    ],
    renameSummary: true,
    event: { command: 'reopen', ref: null, from: 'closed', to: 'open', attempt: null, reason: opts.reason },
    apply(current) {
      const next = structuredClone(current);
      for (const field of ['closedAt', 'completedAt', 'quiescentAt']) delete next[field];
      if (next.report) {
        next.reportHistory = [...(next.reportHistory ?? []), next.report];
      }
      next.report = null;
      if (next.notices) {
        delete next.notices.complete;
        for (const key of Object.keys(next.notices)) if (key.startsWith('quiet-')) delete next.notices[key];
      }
      next.pendingOp = null;
      next.updatedAt = now;
      appendEvent(next, { at: now, ...this.event });
      return next;
    },
  };
}

const amendFrom = new Set(['pending', 'parked', 'reconcile', 'blocked', 'skipped']);
const amendTo = new Set(['skipped', 'blocked', 'parked']);

export function planAmend(ledger, ref, opts = {}, facts = {}) {
  const now = facts.now;
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (!reason) return refuse('amend 必须写 --reason "<一句话>"。');
  if (opts.batch) {
    const conflict = opts.clearOp ? null : otherPendingOp(ledger, 'amend', null);
    if (conflict) return refuse(conflict);
    if (opts.clearOp) {
      if (!ledger.pendingOp) return refuse('没有要放弃的 pendingOp。');
      return {
        ok: true, op: 'amend', ref: null, now, notes: [], steps: [{ n: 0, text: '备份台账' }, { n: 7, text: '删除 pendingOp（' + ledger.pendingOp.op + ' ' + (ledger.pendingOp.ref ?? '') + '）' }],
        event: { command: 'amend', ref: null, from: 'pendingOp', to: 'cleared', attempt: null, reason },
        apply(current) {
          const next = structuredClone(current);
          next.pendingOp = null;
          next.updatedAt = now;
          appendEvent(next, { at: now, ...this.event });
          return next;
        },
      };
    }
    const value = /^dispatchUntil=(.+)$/.exec(opts.set ?? '')?.[1];
    if (!value || !Number.isFinite(Date.parse(value)) || !/^\d{4}-\d\d-\d\dT/.test(value)) return refuse('--set dispatchUntil=<ISO 时间>，例如 2026-12-20T08:00:00Z。');
    const iso = new Date(value).toISOString();
    return {
      ok: true, op: 'amend', ref: null, now, notes: [], steps: [{ n: 0, text: '备份台账' }, { n: 7, text: 'dispatchUntil → ' + iso }],
      event: { command: 'amend', ref: null, from: ledger.dispatchUntil, to: iso, attempt: null, reason },
      apply(current) {
        const next = structuredClone(current);
        next.dispatchUntil = iso;
        next.updatedAt = now;
        appendEvent(next, { at: now, ...this.event });
        return next;
      },
    };
  }
  const conflict = otherPendingOp(ledger, 'amend', ref);
  if (conflict) return refuse(conflict);
  const entry = findEntry(ledger, ref);
  if (!entry) return refuse('账本里没有这个条目：' + ref);

  if (opts.acceptEvidence) {
    if (entry.status !== 'reconcile' || !String(entry.reconcileReason ?? '').startsWith(evidencePrefix)) return refuse(ref + ' 不是待核对（合并凭据）的条目。');
    if (!Number.isSafeInteger(entry.prNumber) || !shaPattern.test(entry.mergeSha ?? '')) return refuse(ref + ' 没有 PR 编号或 40 位合并提交，不能认可。');
    const pr = facts.pr;
    if (pr?.state !== 'MERGED' || pr.mergeCommit?.oid !== entry.mergeSha) return refuse('PR #' + entry.prNumber + ' 已不是"已合并且合并提交相同"：不能认可。');
    if (facts.onDelivery !== true) return refuse('合并提交不在交付分支 ' + ledger.deliveryBase + ' 上：不能认可。');
    return {
      ok: true, op: 'amend', ref, now, notes: [], claimId: entry.claimId ?? null,
      steps: [{ n: 0, text: '备份台账' }, ...(entry.claimId ? [{ n: 6, text: '在认领看板释放旧认领（' + entry.claimId + '）' }] : []),
        { n: 7, text: ref + ' → merged（mergeEvidence.source = maintainer）并恢复连带跳过的下游' }],
      event: { command: 'amend', ref, from: 'reconcile', to: 'merged', attempt: entry.attempt, reason },
      apply(current) {
        const next = structuredClone(current);
        const target = findEntry(next, ref);
        target.status = 'merged';
        target.mergeEvidence = { source: 'maintainer', reason, at: now };
        for (const field of ['reconcileReason', 'reconcileSince', 'waitReason']) delete target[field];
        if (target.kind === 'module') reviveDownstream(next, ref);
        next.updatedAt = now;
        appendEvent(next, { at: now, ...this.event });
        return next;
      },
    };
  }

  const target = /^status=(.+)$/.exec(opts.set ?? '')?.[1];
  if (!target) return refuse('用法：amend <ref> --set status=<skipped|blocked|parked>，或 --accept-evidence。');
  if (!amendTo.has(target)) return refuse('status 只能改成 skipped、blocked、parked。');
  if (!amendFrom.has(entry.status)) {
    return refuse(ref + ' 现在是 ' + entry.status + '，不能改状态' +
      (entry.status === 'external' ? '（外部 PR 要放弃就先在 GitHub 关掉它，下一轮会转为搁置）。' : '。'));
  }
  // 极简档里搁置的条目继续占着名额（批次串行，等你处理）；别的情形认领随条目结束。
  const releases = entry.claimId && !(target === 'parked' && ledger.deliveryBase === 'main') ? entry.claimId : null;
  return {
    ok: true, op: 'amend', ref, now, notes: [], claimId: releases,
    steps: [{ n: 0, text: '备份台账' }, ...(releases ? [{ n: 6, text: '在认领看板释放旧认领（' + releases + '）' }] : []),
      { n: 7, text: ref + ' ' + entry.status + ' → ' + target }],
    event: { command: 'amend', ref, from: entry.status, to: target, attempt: entry.attempt ?? null, reason },
    apply(current) {
      const next = structuredClone(current);
      const item = findEntry(next, ref);
      item.status = target;
      item.reason = reason;
      for (const field of ['reconcileReason', 'reconcileSince', 'waitReason']) delete item[field];
      if (target === 'skipped') item.skipCause = { kind: 'maintainer' };
      else delete item.skipCause;
      if (target === 'parked') item.parkedAt = now;
      else delete item.parkedAt;
      next.updatedAt = now;
      appendEvent(next, { at: now, ...this.event });
      return next;
    },
  };
}

// ───────── 执行 ─────────

function failure(message) {
  return { ok: false, exit: 1, error: message };
}

// store: { load(), save(ledger), backup(), verify(), restore(backup), renameSummary() }
export async function runPlan(plan, io, store) {
  if (!plan.ok) return failure(plan.error);
  let ledger = store.load();
  let backup = null;
  const op = plan.op === 'redo' ? (ledger.pendingOp?.op === 'redo' && ledger.pendingOp.ref === plan.ref ? ledger.pendingOp : null) : null;
  if (!op) {
    backup = store.backup();
    if (plan.op === 'redo') {
      ledger.pendingOp = {
        op: 'redo', ref: plan.ref, newAttempt: plan.newAttempt, keepBranch: plan.keepBranch === true, archived: null, localArchived: null, localHead: null, done: [0],
      };
      store.save(ledger);
    }
  }
  if (plan.op === 'redo') {
    const pending = ledger.pendingOp;
    const entry = ledger.modules.find(item => item.ref === plan.ref);
    const step = async (n, work) => {
      if (pending.done.includes(n)) return;
      await work();
      pending.done.push(n);
      store.save(ledger);
    };
    const branch = plan.branch;
    let rearchives = 0;
    const owned = new Set(plan.ownedPrs ?? []);
    const assertNoOpenPrs = () => {
      const open = io.listPrsForBranch ? io.listPrsForBranch(branch) : null;
      if (!Array.isArray(open)) throw new Error('读不到分支 ' + branch + ' 上的开放 PR，不删分支');
      const found = open.find(pr => pr.state === 'OPEN');
      if (found) {
        throw new Error('分支 ' + branch + ' 上现在有开放 PR #' + found.number + (owned.has(found.number) ? '（本条目的，被重新打开了）' : '（不属于本条目）') + '，不删分支；先弄清它');
      }
    };
    const archiveRemote = (head, base, push = false) => {
      for (const suffix of ['', '-2', '-3', '-4']) {
        const name = base + suffix;
        const existing = io.remoteTag(name);
        if (existing === head) return name;
        if (existing !== null) continue;
        let error = null;
        try {
          if (push) io.pushTag(name, head);
          else io.createTag(name, head);
        } catch (caught) {
          error = caught;
        }
        if (io.remoteTag(name) !== head) throw error ?? new Error('归档标签 ' + name + ' 没有建成');
        return name;
      }
      throw new Error('归档标签名都被占用了：' + base);
    };
    try {
      await step(1, async () => {
        const head = io.remoteBranchHead(branch);
        if (head === null) return;
        pending.archivedTag = archiveRemote(head, plan.archiveBase);
        pending.archived = head;
      });
      // localHead is the head at archive time, null when the branch did not exist; step 5 deletes only that exact state.
      // localCover is the archived commit (and its remote tag) that contains the local head: the proof that deleting it loses nothing.
      await step(2, async () => {
        const local = io.localBranchHead(branch);
        pending.localHead = local;
        pending.localCover = null;
        if (local === null) return;
        const remote = pending.archived;
        if (remote !== null && remote !== undefined && (local === remote || io.isAncestor(local, remote, branch))) {
          pending.localCover = { head: remote, tag: pending.archivedTag ?? null };
          return;
        }
        const tag = archiveRemote(local, plan.archiveBase + '-local', true);
        pending.localArchived = local;
        pending.localCover = { head: local, tag };
      });
      await step(3, async () => {
        for (const number of plan.closePrs) {
          const current = io.readPrState(number);
          if (current.state === 'CLOSED') continue;
          // The PR must still be the one the plan saw: same number, this repository, this branch, same draft flag. Anything else is somebody else's change.
          const expected = plan.closeExpect?.[number];
          if (!owned.has(number) || !expected || current.number !== number || current.state !== 'OPEN' ||
              current.headRefName !== branch || current.isCrossRepository !== false || (current.isDraft === true) !== expected.isDraft) {
            throw new Error('PR #' + number + ' 和计划时看到的不一样（编号、分支、仓库或草稿状态变了），不关它；重新核对后再跑');
          }
          let error = null;
          try {
            io.closePr(number, 'superseded by ledger redo: ' + ledger.batch + ' ' + plan.ref + ' attempt ' + plan.newAttempt);
          } catch (caught) {
            error = caught;
          }
          if (io.readPrState(number).state !== 'CLOSED') throw error ?? new Error('PR #' + number + ' 没有关闭');
        }
      });
      await step(4, async () => {
        if (plan.keepBranch) return;
        for (;;) {
          const head = io.remoteBranchHead(branch);
          if (head === null) return;
          // Nobody else may have an open PR on the branch right now: neither before deleting it nor before archiving a head that appeared after the first archive.
          assertNoOpenPrs();
          if (head === pending.archived) {
            let error = null;
            try {
              io.deleteRemoteBranchAt(branch, head);
            } catch (caught) {
              error = caught;
            }
            const after = io.remoteBranchHead(branch);
            if (after === null) return;
            if (after === head) throw error ?? new Error('远端分支 ' + branch + ' 没有删掉');
            continue;
          }
          if (rearchives >= 3) throw new Error('分支还在被推送：归档之后 ' + branch + ' 又有新提交，已重新归档 3 次');
          rearchives++;
          pending.archivedTag = archiveRemote(head, plan.archiveBase);
          pending.archived = head;
          store.save(ledger);
        }
      });
      await step(5, async () => {
        const holder = io.worktreeHolding(branch);
        if (holder) throw new Error('本地分支被工作树检出（' + holder + '）：先在驾驶舱清理该运行的工作树，或运行 bash .ai/bin/pool.sh audit');
        const local = io.localBranchHead(branch);
        // Absent when archived and present now (or the other way around, or a different head) is a change after the archive: keep the branch.
        if (local !== (pending.localHead ?? null)) throw new Error('本地分支 ' + branch + ' 在归档之后变了（归档时' + (pending.localHead ? '头是 ' + pending.localHead.slice(0, 12) : '不存在') + '），不删；重新核对后再跑');
        if (local === null) return;
        const cover = pending.localCover;
        if (!cover || !cover.tag || !shaPattern.test(cover.head ?? '') || io.remoteTag(cover.tag) !== cover.head) {
          throw new Error('本地分支 ' + branch + ' 的头 ' + local.slice(0, 12) + ' 没有找到已归档的证据，不删；用 ledger.sh redo 重做归档前先核对');
        }
        let error = null;
        try {
          io.deleteLocalBranchAt(branch, local);
        } catch (caught) {
          error = caught;
        }
        if (io.localBranchHead(branch) !== null) throw error ?? new Error('本地分支 ' + branch + ' 没有删掉');
      });
      await step(6, async () => {
        const claim = plan.claimId;
        if (!claim || !io.releaseClaim) return;
        let error = null;
        try {
          await io.releaseClaim(claim);
        } catch (caught) {
          error = caught;
        }
        if (io.claimExists && await io.claimExists(claim)) throw error ?? new Error('认领 ' + claim + ' 没有释放');
      });
    } catch (error) {
      return failure('停在第 ' + (Math.max(...pending.done) + 1) + ' 步附近：' + clip(error?.message ?? error, 300) +
        '。已完成的步骤（' + pending.done.join('、') + '）记在 pendingOp；修好原因后原样重跑同一条命令。');
    }
  }

  // adopt 与 amend：旧尝试的认领随条目结束而释放（redo 在第 6 步已做）。释放不掉就不改台账，原样重跑。
  if (plan.op !== 'redo' && plan.claimId && io.releaseClaim) {
    let error = null;
    try {
      await io.releaseClaim(plan.claimId);
    } catch (caught) {
      error = caught;
    }
    let still = false;
    try {
      still = io.claimExists ? await io.claimExists(plan.claimId) : false;
    } catch (caught) {
      error ??= caught;
      still = true;
    }
    if (still) return failure('认领 ' + plan.claimId + ' 没有释放' + (error ? '：' + clip(error?.message ?? error, 200) : '') + '。台账没有改，原样重跑同一条命令。');
  }

  const current = store.load();
  const next = plan.apply(current);
  store.save(next);
  try {
    store.verify();
  } catch (error) {
    if (backup) store.restore(backup);
    return failure('改完的台账读回校验没通过：' + clip(error?.message ?? error, 200) + (backup ? '。已用备份还原。' : ''));
  }
  if (plan.renameSummary) {
    try {
      store.renameSummary();
    } catch {
      // The summary file may not exist; the ledger is already updated.
    }
  }
  return { ok: true, exit: 0, ledger: next };
}

// ───────── 读取外部事实 ─────────

export async function gatherFacts(ledger, command, ref, opts, io, now) {
  const facts = { now };
  const entry = ref ? findEntry(ledger, ref) : null;
  if (command === 'redo' && entry) {
    try {
      facts.runs = await io.listRuns();
    } catch {
      facts.runs = null;
    }
    if (entry.expectedBranch) {
      facts.branchPrs = io.listPrsForBranch(entry.expectedBranch);
      facts.remoteHead = io.remoteBranchHead(entry.expectedBranch);
      facts.localHead = io.localBranchHead(entry.expectedBranch);
      facts.worktree = io.worktreeHolding(entry.expectedBranch);
      // --keep-branch：本地头已经在远端头里（推送过）才让出本地分支
      if (facts.localHead && facts.remoteHead && facts.localHead !== facts.remoteHead && io.isAncestor) {
        try {
          facts.localCovered = io.isAncestor(facts.localHead, facts.remoteHead, entry.expectedBranch);
        } catch {
          facts.localCovered = false;
        }
      }
    }
    facts.foreignClaim = io.foreignClaim ? await io.foreignClaim(entry, ledger) : null;
  }
  if ((command === 'redo' || command === 'adopt') && entry?.status === 'parked' && entry.prNumber) {
    facts.decision = io.readDecision ? await io.readDecision(entry.prNumber) : null;
  }
  if (command === 'adopt' && entry && Number.isSafeInteger(opts.pr)) {
    facts.pr = io.readPrState(opts.pr);
    if (facts.pr?.state === 'MERGED' && shaPattern.test(opts.sha ?? '') && opts.sha === facts.pr.mergeCommit?.oid) {
      facts.onDelivery = io.isOnDelivery(opts.sha, ledger.deliveryBase);
      if (facts.onDelivery && ledger.deliveryBase === 'main') {
        facts.evidence = entry.kind === 'child' ? await io.mergeEvidence(opts.pr, opts.sha, { guardExempt: true }) : await io.mergeEvidence(opts.pr, opts.sha);
      }
    }
  }
  if (command === 'amend' && opts.acceptEvidence && entry && Number.isSafeInteger(entry.prNumber)) {
    facts.pr = io.readPrState(entry.prNumber);
    if (shaPattern.test(entry.mergeSha ?? '')) facts.onDelivery = io.isOnDelivery(entry.mergeSha, ledger.deliveryBase);
  }
  return facts;
}

// ───────── 命令行 ─────────

const valueOptions = new Set(['--reason', '--extend-hours', '--pr', '--sha', '--head', '--set']);
const flagOptions = new Set(['--no-decision', '--assume-no-run', '--dry-run', '--json', '--accept-evidence', '--batch', '--clear-op', '--keep-branch']);

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['status', 'redo', 'adopt', 'reopen', 'amend'].includes(command)) throw new Error('用法：ledger.sh status|redo|adopt|reopen|amend …');
  const opts = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (valueOptions.has(arg)) {
      if (rest[i + 1] === undefined) throw new Error(arg + ' 需要一个值');
      const value = rest[++i];
      if (arg === '--reason') opts.reason = value;
      else if (arg === '--extend-hours') opts.extendHours = Number(value);
      else if (arg === '--pr') opts.pr = Number(value);
      else if (arg === '--sha') opts.sha = value;
      else if (arg === '--head') opts.head = value;
      else opts.set = value;
    } else if (flagOptions.has(arg)) {
      opts[{ '--no-decision': 'noDecision', '--assume-no-run': 'assumeNoRun', '--dry-run': 'dryRun', '--json': 'json',
        '--accept-evidence': 'acceptEvidence', '--batch': 'batch', '--clear-op': 'clearOp', '--keep-branch': 'keepBranch' }[arg]] = true;
    } else if (arg.startsWith('--')) {
      throw new Error('不认识的参数 ' + arg);
    } else {
      positional.push(arg);
    }
  }
  const needsRef = command === 'redo' || command === 'adopt' || (command === 'amend' && !opts.batch);
  if (needsRef ? positional.length !== 1 : positional.length !== 0) throw new Error('参数个数不对：' + command + (needsRef ? ' 需要一个 <ref>' : ' 不带 <ref>'));
  if (command !== 'status' && command !== 'amend' && !opts.reason) throw new Error(command + ' 必须写 --reason "<一句话>"');
  if (command === 'adopt' && (!Number.isSafeInteger(opts.pr) || opts.pr < 1)) throw new Error('adopt 需要 --pr <编号>');
  if (command === 'adopt' && Boolean(opts.sha) === Boolean(opts.head)) throw new Error('adopt 要给 --sha 或 --head 之一');
  return { command, ref: needsRef ? positional[0] : null, opts };
}

export function statusReport(ledger, now) {
  const note = entry => {
    if (entry.status === 'reconcile') {
      const text = String(entry.reconcileReason ?? '');
      return text.startsWith(evidencePrefix)
        ? '待核对：' + entry.ref + '，合并凭据缺：' + text.slice(evidencePrefix.length).trim().split(':')[0].trim()
        : '待对账：' + entry.ref + ' 第 ' + entry.attempt + ' 次尝试（' + text.slice(0, 80) + '）' +
          (entry.submitError ? '；提交时驾驶舱回：' + clip(entry.submitError, 160) : '');
    }
    if (entry.waitReason === 'provider-login') return '驾驶舱认不到 AI 登录，暂停提交：' + clip(entry.submitError, 160) + '（手册 3.5.1"驾驶舱认哪份登录"）';
    if (entry.status === 'external') return '外部处理中：' + entry.ref + ' 收养了外部 PR #' + entry.prNumber + '（自 ' + entry.externalSince + '）';
    return null;
  };
  return {
    version: ledger.version,
    dispatchUntil: ledger.dispatchUntil,
    quiescence: quiescence(ledger, now),
    pendingOp: ledger.pendingOp ?? null,
    entries: allEntries(ledger).map(entry => ({
      ref: entry.ref, kind: entry.kind, id: entry.id, status: entry.status,
      attempt: entry.kind === 'event' ? null : (entry.attempt ?? null),
      expectedBranch: entry.kind === 'module' || entry.kind === 'repair' ? (entry.expectedBranch ?? null) : null,
      runId: entry.runId ?? null, prNumber: entry.prNumber ?? null, waitReason: entry.waitReason ?? null, note: note(entry),
    })),
  };
}

function printStatus(report, out, json) {
  if (json) {
    out(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  out('停止派发时限 ' + report.dispatchUntil + '；批次 ' + { final: '可收尾', quiet: '静止（停在等你）', active: '进行中' }[report.quiescence] + '\n');
  if (report.pendingOp) out('未完成的操作：' + report.pendingOp.op + ' ' + (report.pendingOp.ref ?? '') + '（已完成步骤 ' + report.pendingOp.done.join(',') + '）\n');
  for (const entry of report.entries) {
    out([entry.ref, entry.kind, entry.status, entry.attempt === null ? '' : '第 ' + entry.attempt + ' 次',
      entry.prNumber ? 'PR #' + entry.prNumber : '', entry.waitReason ?? '', entry.note ?? ''].filter(Boolean).join('  ') + '\n');
  }
}

function lockProblem(env) {
  const fd = env.CEZAR_LEDGER_LOCK_FD;
  if (!/^[0-9]+$/.test(fd ?? '')) return true;
  try {
    const lock = join(env.HOME ?? homedir(), 'cezar-state', env.CEZAR_PROJECT_NAME, 'submit-modules.lock');
    return fs.realpathSync('/proc/self/fd/' + fd) !== fs.realpathSync(lock);
  } catch {
    return true;
  }
}

function makeStore(ledgerPath, summaryPath, now) {
  return {
    load: () => readLedger(ledgerPath),
    save: ledger => saveLedger(ledgerPath, ledger),
    backup() {
      for (let n = 0; ; n++) {
        const target = ledgerPath + '.bak-' + utcStamp(now) + (n ? '-' + n : '');
        try {
          fs.copyFileSync(ledgerPath, target, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(target, 0o600);
          return target;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
    },
    verify: () => validateLedger(JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))),
    restore: backup => fs.copyFileSync(backup, ledgerPath),
    renameSummary() {
      if (!fs.existsSync(summaryPath)) return;
      fs.renameSync(summaryPath, summaryPath.replace(/\.md$/, '') + '.closed-' + utcStamp(now) + '.md');
    },
  };
}

function realIo({ repo, ledger, address }) {
  const forge = openForge(repo, undefined, { deliveryBase: ledger.deliveryBase });
  const board = openBoardIo(invokeIn(repo));
  let cezar = null;
  const approvals = join(repo, '.ai', 'bin', 'approvals.mjs');
  return {
    ...forge,
    // 认领看板（claim.mjs）：释放旧尝试的认领、确认它没了、看别人是不是认领着这个板块。
    async releaseClaim(id) {
      await board.update(current => {
        const verdict = decideRelease(current, id, new Date().toISOString(), 'ledger');
        return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
      });
    },
    async claimExists(id) {
      return (await board.read()).board.claims.some(claim => claim.id === id);
    },
    async foreignClaim(entry, current) {
      const mine = 'cezar:' + current.project + '/' + current.batch;
      const other = (await board.read()).board.claims.find(claim => claim.module === entry.id && claim.id !== entry.claimId && claim.holder !== mine);
      return other ? other.holder : null;
    },
    async listRuns() {
      cezar ??= await openCezar(address, repo);
      return cezar.listRuns();
    },
    isAncestor(local, remote, branch) {
      try {
        forge.fetchBranch(branch);
      } catch {
        // Without the remote head the ancestry check below fails and the local commits get archived, which is the safe side.
      }
      try {
        return forge.isAncestorOf(local, remote);
      } catch {
        return false;
      }
    },
    readDecision(number) {
      if (!fs.existsSync(approvals)) return null;
      const result = spawnSync('node', [approvals, 'read-decision', '--pr', String(number)], { cwd: repo, encoding: 'utf8', timeout: 60000 });
      return { code: result.status ?? 1, text: result.stdout ?? '' };
    },
  };
}

export async function main(argv, { env = process.env, io = null, out = text => process.stdout.write(text), err = text => process.stderr.write(text), now = () => new Date().toISOString() } = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    err(error.message + '\n');
    return usageExit;
  }
  const { command, ref, opts } = parsed;
  const project = env.CEZAR_PROJECT_NAME;
  const repo = env.CEZAR_PROJECT_ROOT;
  const batch = env.CEZAR_BATCH;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project ?? '') || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(batch ?? '') || !repo) {
    err('缺 CEZAR_PROJECT_NAME、CEZAR_PROJECT_ROOT 或 CEZAR_BATCH：用 bash .ai/bin/ledger.sh 运行（它读 ~/cezar-state/<项目名>/submit-modules.env），或直接给出这三个变量（手册 3.5.3）。\n');
    return usageExit;
  }
  const readOnly = command === 'status' || opts.dryRun === true;
  if (!readOnly && lockProblem(env)) {
    err('写操作只能经 bash .ai/bin/ledger.sh 运行（它先拿提交服务那把锁）。\n');
    return usageExit;
  }
  const directory = join(env.HOME ?? homedir(), 'cezar-state', project);
  const ledgerPath = join(directory, batch + '.json');
  const summaryPath = join(directory, batch + '-summary.md');
  const stamp = now();
  let ledger;
  try {
    ledger = readOnly ? readLedger(ledgerPath) : loadLedgerForWrite(ledgerPath, stamp);
  } catch (error) {
    err('读不了台账 ' + ledgerPath + '：' + clip(error?.message, 200) + '\n');
    return 1;
  }
  if (command === 'status') {
    printStatus(statusReport(ledger, stamp), out, opts.json === true);
    return 0;
  }
  const useIo = io ?? realIo({ repo, ledger, address: env.CEZAR_API_URL || 'http://127.0.0.1:4321' });
  let plan;
  try {
    const facts = await gatherFacts(ledger, command, ref, opts, useIo, stamp);
    plan = command === 'redo' ? planRedo(ledger, ref, facts, opts)
      : command === 'adopt' ? planAdopt(ledger, ref, facts, opts)
        : command === 'reopen' ? planReopen(ledger, opts, facts)
          : planAmend(ledger, ref, opts, facts);
  } catch (error) {
    err('读取外部状态失败：' + clip(error?.message, 200) + '\n');
    return 1;
  }
  if (!plan.ok) {
    err(plan.error + '\n');
    return 1;
  }
  for (const note of plan.notes ?? []) out(note + '\n');
  if (opts.dryRun) {
    out('计划（干跑，没有改任何东西）：\n');
    for (const step of plan.steps) out('  ' + step.n + '. ' + step.text + '\n');
    const after = plan.apply(ledger);
    const entry = ref ? findEntry(after, ref) : null;
    if (entry) out('改后的条目：' + JSON.stringify(entry) + '\n');
    return 0;
  }
  const result = await runPlan(plan, useIo, makeStore(ledgerPath, summaryPath, stamp));
  if (!result.ok) {
    err(result.error + '\n');
    return result.exit;
  }
  if (plan.message) out(plan.message + '\n');
  out('已改。重新启动提交服务：systemctl --user start submit-modules@' + project + '（系统级服务用 sudo systemctl start submit-modules@' + project + '）\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
