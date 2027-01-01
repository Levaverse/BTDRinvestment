import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { FINAL, agingAlertHours, reconcile, reserve, workingParents, writeBatchFile } from './batch-state.mjs';
import { runPrNumber } from './batch-evidence.mjs';
import { loginNotice, loginPaused, readLedgerDirectory, refusalDetail, refusedForLogin } from './batch-io.mjs';
import { buildFacts, collectEvidence, countAiDecisions, normalizeCloudLedger, renderFacts } from './run-report.mjs';

const active = new Set(['queued', 'running', 'waiting']);
const reportPreflightReason = 'The report branch or task already exists';
const evidencePrefix = 'merge-evidence:';

const labels = {
  merged: '已合并', blocked: '熔断', parked: '搁置，等你决定', external: '外部处理中',
  skipped: '跳过', pending: '尚未启动', submitting: '正在对账接单状态',
  running: '仍在运行', reconcile: '待人工对账',
};

// 停因码 ai-deferred：宏观判断定了"先往前走"，把这一块推迟到下一批（下一批新建台账时没合并的板块都会带上）。不用你回：摘要、通知里照实这样写，
// 不说"等你决定"，也不每 24 小时提醒。
const aiDeferred = entry => entry.status === 'parked' && entry.parkCause === 'ai-deferred';
// 搁置后开了子任务、子任务还在做（workingParents）：AI 还在处理，不算等你，不每 24 小时提醒。子任务待对账、派发停了就照实算搁置。
const labelOf = (entry, working = new Set()) => (aiDeferred(entry) ? 'AI 已决定推迟到下一批（不用你回）'
  : working.has(entry.ref) ? '搁置，子任务 ' + entry.handling.slice('child:'.length) + ' 在做（不用你回）' : labels[entry.status]);
// 批次停着，只是因为推迟到下一批的板块（和排在它们后面、在等它们的）：派发时限没到，每个待开工的都在等上游或串行名额。
function onlyDeferredLeft(ledger, entries, now) {
  const waiting = entries.filter(entry => !FINAL.has(entry.status));
  const open = Date.parse(now) < Date.parse(ledger.dispatchUntil ?? '');
  return open && waiting.some(aiDeferred) && waiting.every(entry => aiDeferred(entry) ||
    (entry.status === 'pending' && /^(?:upstream|serial):/.test(entry.waitReason ?? '')));
}

const waitTexts = {
  'dispatch-stopped': '已过停止派发时限',
  'integration-stuck': '集成卡住',
  'integration-red': '等集成测试变绿',
  'integration-evidence': '等集成测试结果',
  waivers: '有未关闭的豁免',
  'waivers-unreadable': '豁免文件读不了',
  capacity: '等名额',
  'claim-error': '认领看板读不了',
  'infra-paused': '基础设施暂停',
  'claim-stale': '认领过期没释放，等你 reap',
  'provider-login': '驾驶舱认不到 AI 登录（手册 3.5.1）',
  'resume-retry': '续做前的核对一时没读到，下一轮再试',
  serial: '等上一个板块',
};

function waitText(entry) {
  const reason = entry.waitReason;
  if (typeof reason !== 'string' || reason === '') return null;
  if (reason.startsWith('upstream:')) return '等上游 ' + reason.slice('upstream:'.length);
  if (reason.startsWith('serial:')) return '等上一个板块 ' + reason.slice('serial:'.length);
  if (reason.startsWith('claim:')) return '等认领 ' + reason.slice('claim:'.length);
  return waitTexts[reason] ?? reason;
}

const allEntries = ledger => [...ledger.modules, ...(ledger.repairs ?? [])];
const byRef = (a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

// Is the pending entry waiting on something only a person (or the closed dispatch window) can change?
function quietPending(entry, ledger, now, entries, seen) {
  if (Date.parse(now) >= Date.parse(ledger.dispatchUntil)) return true;
  const reason = entry.waitReason ?? '';
  if (reason === 'dispatch-stopped' || reason === 'integration-stuck' || reason === 'waivers' || reason === 'waivers-unreadable' || reason === 'claim-stale' || reason === 'provider-login') return true;
  const link = /^(?:upstream|serial):(.+)$/.exec(reason);
  if (!link) return false;
  return chainEndQuiet(link[1], ledger, now, entries, seen);
}

// Follow an `upstream:<ref>` link to the end of the chain; a cycle counts as "can move" (not quiet).
function chainEndQuiet(ref, ledger, now, entries, seen) {
  if (seen.has(ref)) return false;
  seen.add(ref);
  const target = entries.get(ref);
  if (!target) return false;
  if (target.status === 'parked' || target.status === 'reconcile') return true;
  if (target.status === 'pending') return quietPending(target, ledger, now, entries, seen);
  return false;
}

// 'final': every entry is merged, blocked or skipped. 'quiet': the rest all wait for a person or a closed dispatch window.
// 'active': something can still move on its own.
export function quiescence(ledger, now) {
  const entries = new Map(allEntries(ledger).map(entry => [entry.ref, entry]));
  const open = allEntries(ledger).filter(entry => !FINAL.has(entry.status));
  if (open.length === 0) return 'final';
  for (const entry of open) {
    if (entry.status === 'parked' || entry.status === 'reconcile') continue;
    if (entry.status === 'pending' && quietPending(entry, ledger, now, entries, new Set([entry.ref]))) continue;
    return 'active';
  }
  return 'quiet';
}

// Changes whenever the set of waiting entries changes, so each new stop is announced once.
export function quietFingerprint(ledger) {
  const text = allEntries(ledger).sort(byRef).map(entry => entry.ref + ':' + entry.status + ':' + (entry.attempt ?? 0)).join(',');
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

const clip = (text, length) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length);

function entryReason(entry) {
  if (typeof entry.reconcileReason === 'string' && entry.reconcileReason.startsWith(evidencePrefix)) return entry.reconcileReason;
  return entry.reason ?? entry.reconcileReason ?? null;
}

function privatePrLink(entry) {
  const url = entry.prUrl;
  if (typeof url !== 'string' || !Number.isSafeInteger(entry.prNumber)) return null;
  const match = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/([1-9][0-9]*)$/.exec(url);
  return match && Number(match[1]) === entry.prNumber ? url : null;
}

function summary(ledger, forge, state, now = new Date().toISOString()) {
  const entries = allEntries(ledger).sort(byRef);
  const working = workingParents(ledger);
  const waiting = entries.filter(entry => ['parked', 'reconcile', 'external'].includes(entry.status) && !aiDeferred(entry) && !working.has(entry.ref)).length;
  const first = state === 'final' ? '本批板块和返修均已到终态。'
    : state === 'quiet' && onlyDeferredLeft(ledger, entries, now)
      ? '本批能做的都做完了：标"AI 已决定推迟到下一批"的板块（和排在它们后面的）留到下一批，不用你回。放量条件满足时开下一批就会带上它们。'
    : state === 'quiet'
      ? '批次停在等你：下面标"搁置""待对账""外部处理中"的 ' + waiting + ' 项要你处理，其余在等它们。处理后用 ledger.sh 续做本批，不用换批次名。'
      : '批次仍在进行。';
  const lines = [
    '# 批次摘要 ' + ledger.batch, '', first,
    '', '计划提交 `' + ledger.planSha + '`', '', '## 板块和返修', '',
  ];
  for (const entry of entries) {
    const link = privatePrLink(entry);
    const prText = link ? ' [PR #' + entry.prNumber + '](' + link + ')' : (entry.prNumber ? ' PR #' + entry.prNumber : '');
    const source = entry.headSha ?? entry.mergeSha;
    let decisions = '未读取';
    if (source) {
      const content = forge.readDecisionRecord(source, entry.id);
      if (typeof content === 'string') {
        decisions = String(content.split('\n').filter(line => /^\s*(?:[-*]\s+|#{1,6}\s+)?(?:\*\*)?AI 代(?:决|你决定)(?:\b|[\s：:*（(])/u.test(line)).length);
      }
    }
    const repair = entry.failedSha ? '，集成返修 `' + entry.failedSha.slice(0, 12) + '`' : '';
    const attempt = Number.isSafeInteger(entry.attempt) && entry.attempt > 1 ? '（第 ' + entry.attempt + ' 次尝试）' : '';
    lines.push('- ' + entry.ref + ' · ' + labelOf(entry, working) + attempt + repair + prText + ' · AI 代决 ' + decisions);
    const reason = entryReason(entry);
    if (reason) lines.push('  - ' + reason);
    const wait = entry.status === 'pending' ? waitText(entry) : null;
    if (wait) lines.push('  - ' + wait);
    if (entry.runId) lines.push('  - Cezar ' + entry.runId);
  }
  return lines.join('\n') + '\n';
}

export function notifyOnce(ledger, key, event, text, { save, notify, now }) {
  ledger.notices ??= {};
  if (Object.hasOwn(ledger.notices, key)) return;
  ledger.notices[key] = { status: 'sending', at: now };
  save(ledger);
  try {
    notify(event, text);
    ledger.notices[key].status = 'sent';
  } catch {
    // A timed-out response might still have delivered the message.
    ledger.notices[key].status = 'uncertain';
  }
  save(ledger);
}

const shanghaiDate = iso => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(iso));
const inFlight = report => Boolean(report) && !['done', 'failed'].includes(report.status);

function reportEntry(ledger, version, trigger, fingerprint, now) {
  return {
    version, trigger, fingerprint, createdAt: now, status: 'pending',
    key: 'Cezar batch ' + ledger.project + '/' + ledger.batch + ' final report v' + version,
    expectedBranch: null, runId: null, prNumber: null,
  };
}

function isOpenReportDraft(pr, branch, base) {
  return pr?.state === 'OPEN' && pr.isDraft === true && pr.isCrossRepository === false &&
    pr.baseRefName === base && pr.headRefName === branch;
}

const snapshotFile = (ledger, version, summaryPath) => join(dirname(summaryPath), ledger.batch + '-facts-v' + version + '.md');

// One immutable facts snapshot per report version: the ledgers of this project (this batch from memory), PRs, delivery branch, decisions.
function writeSnapshot(ledger, services, version, now) {
  const file = snapshotFile(ledger, version, services.summaryPath);
  if (fs.existsSync(file)) return file;
  const { forge } = services;
  let text;
  try {
    const others = (services.readLedgers ? services.readLedgers() : readLedgerDirectory(dirname(services.summaryPath)).map(item => item.data))
      .filter(data => data?.project === ledger.project && data?.batch !== ledger.batch);
    const ledgers = [];
    for (const data of [...others, ledger]) {
      try {
        ledgers.push(normalizeCloudLedger(data));
      } catch {
        // A ledger file that cannot be read does not stop the report.
      }
    }
    const evidence = collectEvidence(ledgers, {
      readPr: number => {
        const pr = forge.readPr(number);
        return { state: pr.state, mergeSha: pr.mergeCommit?.oid ?? null };
      },
      isOnDelivery: sha => forge.isOnDelivery(sha, ledger.deliveryBase),
      decisionLines: (id, sha) => countAiDecisions(forge.readDecisionRecord(sha, id)),
      moduleIds: planSha => forge.readModuleIds(planSha),
    }, ledger.planSha);
    text = renderFacts(buildFacts({
      entries: ledgers.flatMap(item => item.entries), modules: evidence.modules, prs: evidence.prs,
      onDelivery: evidence.onDelivery, decisions: evidence.decisions,
      meta: { at: now, planSha: ledger.planSha, batches: ledgers.map(item => item.batch) },
    }));
  } catch {
    text = renderFacts(buildFacts({ entries: [], modules: [], prs: null, meta: { at: now, planSha: ledger.planSha, batches: [ledger.batch] } }));
  }
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return file;
}

function createVersion(ledger, services, trigger) {
  const { now } = services;
  ledger.reportHistory ??= [];
  if (ledger.report) ledger.reportHistory.push(ledger.report);
  const version = ledger.reportHistory.length + 1;
  ledger.report = reportEntry(ledger, version, trigger, quietFingerprint(ledger), now);
  writeSnapshot(ledger, services, version, now);
  services.save(ledger);
}

// Hands the version to Cezar once its branch (report/<today, Shanghai>) is free; otherwise waits for a later day.
async function submitReport(ledger, services, runs) {
  const { cezar, forge, save, now, summaryPath, commonDir } = services;
  const report = ledger.report;
  const workflow = 'final-report';
  // Cezar refused a submit for a CLI login under 10 minutes ago (batch-io.mjs loginPaused): try again later, as the modules do.
  if (loginPaused(ledger, now)) return false;
  const candidates = runs.filter(run => typeof run?.workflow !== 'string' || !run.workflow || run.workflow === workflow);
  if (candidates.some(run => typeof run?.task === 'string' && run.task.split('\n', 1)[0] === report.key)) {
    report.status = 'reconcile';
    report.reconcileReason = 'The report task already exists before this batch recorded an attempt';
    report.reconcileSince ??= now;
    save(ledger);
    return false;
  }
  if (!candidates.every(run => typeof run?.task === 'string' && run.task)) {
    report.status = 'reconcile';
    report.reconcileReason = reportPreflightReason;
    report.reconcileSince ??= now;
    save(ledger);
    return false;
  }
  const date = shanghaiDate(now);
  const branch = 'report/' + date;
  const openPrs = forge.listOpenPrs(branch);
  if (!Array.isArray(openPrs)) throw new Error('Unexpected open report PRs response');
  if (forge.remoteBranchHead(branch) !== null || openPrs.length > 0) {
    report.status = 'waiting-branch';
    report.expectedBranch = branch;
    save(ledger);
    notifyOnce(ledger, 'report-branch-' + branch + '-v' + report.version, 'blocked',
      '报告分支 ' + branch + ' 已被占用（多半是今天的另一份报告），第二天自动再交。', services);
    return false;
  }
  let factsLine = [];
  if (commonDir) {
    const source = snapshotFile(ledger, report.version, summaryPath);
    const target = join(commonDir, 'cezar-report', date + '.md');
    fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, target);
    factsLine = ['Facts file: ' + target];
  }
  report.status = 'pending';
  report.expectedBranch = branch;
  delete report.reconcileReason;
  delete report.reconcileSince;
  reserve(report, now);
  save(ledger);
  let accepted;
  try {
    accepted = await cezar.submit(workflow, [
      report.key,
      'Task branch: ' + branch,
      'Read this batch summary: ' + summaryPath,
      ...factsLine,
      'Produce only docs/run-report.md following .ai/prompts/final-report.md.',
    ].join('\n'));
  } catch (error) {
    // Refused for a CLI login: not accepted, so back to pending (the same version is submitted again after the pause). Anything else
    // may hide an acceptance and is resolved by a later read, as before.
    if (refusedForLogin(error)) {
      const detail = refusalDetail(error.message);
      report.status = 'pending';
      delete report.submittedAt;
      report.submitError = detail;
      ledger.loginPause = { since: now, detail };
      save(ledger);
      notifyOnce(ledger, 'provider-login-' + now.slice(0, 13), 'blocked', loginNotice(detail), services);
    }
    return false;
  }
  delete report.submitError;
  delete ledger.loginPause;
  report.runId = accepted.id;
  report.status = 'running';
  save(ledger);
  return false;
}

// Moves the version in ledger.report one step. Returns true once it is done or failed.
async function advanceReport(ledger, services) {
  const { cezar, forge, save, now } = services;
  const report = ledger.report;
  const workflow = 'final-report';
  if (['done', 'failed'].includes(report.status)) return true;
  const runs = await cezar.listRuns();
  const unsubmitted = report.submittedAt == null && report.runId == null && report.prNumber == null;
  if (['pending', 'waiting-branch'].includes(report.status) ||
      (report.status === 'reconcile' && unsubmitted && report.reconcileReason === reportPreflightReason)) {
    return submitReport(ledger, services, runs);
  }
  if (!report.submittedAt || !reconcile(report, runs, workflow, now)) {
    save(ledger);
    return false;
  }
  const run = runs.find(candidate => candidate.id === report.runId);
  if (active.has(run.status)) {
    save(ledger);
    return false;
  }
  if (['done', 'review'].includes(run.status)) {
    const number = runPrNumber(run);
    const pr = number ? forge.readPr(number) : null;
    if (isOpenReportDraft(pr, report.expectedBranch, ledger.deliveryBase)) {
      report.prNumber = number;
      report.status = 'done';
      save(ledger);
      return true;
    }
  }
  report.status = 'failed';
  save(ledger);
  return true;
}

function writeSummary(ledger, forge, state, summaryPath, now) {
  const text = summary(ledger, forge, state, now);
  if (fs.existsSync(summaryPath) && fs.readFileSync(summaryPath, 'utf8') === text) return;
  writeBatchFile(summaryPath, text);
}

// Every 24 hours a waiting entry is announced again (key: ref and the number of the 24-hour period).
function announceAging(ledger, services) {
  const nowMs = Date.parse(services.now);
  const working = workingParents(ledger);
  for (const entry of allEntries(ledger)) {
    if (aiDeferred(entry) || working.has(entry.ref)) continue;
    const since = entry.status === 'parked' ? entry.parkedAt : entry.status === 'reconcile' ? entry.reconcileSince
      : entry.status === 'external' ? entry.externalSince : null;
    if (!since || !Number.isFinite(Date.parse(since))) continue;
    const periods = Math.floor((nowMs - Date.parse(since)) / (agingAlertHours * 60 * 60 * 1000));
    for (let n = 1; n <= periods; n++) {
      notifyOnce(ledger, 'aging-' + entry.ref + '-' + n, 'aging',
        entry.ref + ' ' + labels[entry.status] + '已超过 ' + n * agingAlertHours + ' 小时。', services);
    }
  }
}

// Every round: the version in flight moves one step; a new version starts when the batch goes quiet (the stop changed) or closes
// (the final report). Returns true once the final report is done or failed.
async function progressReport(ledger, services, state) {
  if (inFlight(ledger.report)) await advanceReport(ledger, services);
  if (!inFlight(ledger.report)) {
    const latest = ledger.report;
    let created = false;
    if (state === 'final' && latest?.trigger !== 'final') {
      createVersion(ledger, services, 'final');
      created = true;
    } else if (state === 'quiet' && (!latest || latest.fingerprint !== quietFingerprint(ledger))) {
      createVersion(ledger, services, 'quiet');
      created = true;
    }
    if (created) await advanceReport(ledger, services);
  }
  return state === 'final' && ledger.report?.trigger === 'final' && !inFlight(ledger.report);
}

export async function finishBatch(ledger, services) {
  const { save, forge, now, summaryPath } = services;
  if (ledger.completedAt) return true;
  const state = ledger.closedAt ? 'final' : quiescence(ledger, now);
  const entries = allEntries(ledger).sort(byRef);
  announceAging(ledger, services);

  if (state === 'final') {
    if (!ledger.closedAt || !fs.existsSync(summaryPath)) {
      writeSummary(ledger, forge, 'final', summaryPath, now);
      ledger.closedAt ??= now;
    }
    delete ledger.quiescentAt;
    save(ledger);
    const notice = [
      '批次 ' + ledger.batch + ' 全部结束',
      ...entries.map(entry => entry.ref + ' · ' + labels[entry.status] + (entry.prNumber ? ' · PR #' + entry.prNumber : '')),
      '详细摘要已保存在服务器。',
    ].join('\n');
    notifyOnce(ledger, 'complete', 'complete', notice, services);
    if (!await progressReport(ledger, services, 'final')) return false;
    ledger.completedAt = now;
    try {
      services.archiveInfraEvents?.();
    } catch {
      // The archive is housekeeping; the batch is complete either way.
    }
    save(ledger);
    return true;
  }

  if (state === 'quiet') {
    writeSummary(ledger, forge, 'quiet', summaryPath, now);
    ledger.quiescentAt ??= now;
    save(ledger);
    const waiting = entries.filter(entry => !FINAL.has(entry.status));
    // 停着的只有推迟到下一批的（和在等它们的）：只是提醒，不算要你处理
    const onlyDeferred = onlyDeferredLeft(ledger, entries, now);
    const text = [
      '批次 ' + ledger.batch + (onlyDeferred ? ' 能做的都做完了：剩下的板块 AI 已决定推迟到下一批，不用你回' : ' 停在等你'),
      ...waiting.map(entry => entry.ref + ' · ' + labelOf(entry) + (entryReason(entry) ? ' · ' + clip(entryReason(entry), 80)
        : waitText(entry) ? ' · ' + waitText(entry) : '')),
      onlyDeferred ? '放量条件满足时开下一批就会带上它们；推迟的理由在各自 PR 的"人工单"里，要改主意就用 ledger.sh 在本批续做。' : '处理后用 ledger.sh 续做本批；详细摘要在服务器。',
    ].join('\n');
    notifyOnce(ledger, 'quiet-' + quietFingerprint(ledger), onlyDeferred ? 'aging' : 'needs-human', text, services);
    await progressReport(ledger, services, 'quiet');
    return false;
  }

  if (ledger.quiescentAt) {
    delete ledger.quiescentAt;
    save(ledger);
  }
  await progressReport(ledger, services, 'active');
  return false;
}
