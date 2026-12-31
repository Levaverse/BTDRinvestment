// 总报告里的事实表：从台账（云端 JSON、本地 Markdown）和 GitHub 确定性生成，同样的输入逐字节得到同样的输出。
//   node .ai/bin/run-report.mjs --ledger <文件> [--ledger <文件> …] [--at <ISO>] [--out <文件>|-] [--json]
// .json 按云端台账读（v1 先升级），.md 按本地台账读。先 git fetch origin --prune；PR 与合并提交用 gh、git 核对；交付分支取 delivery-base.mjs 的输出（读不出时退回台账里记的）。
// 退出码：0 写出；1 读不了任何台账；2 用法错。外部调用都经可注入的 io。
// 事实表不抄决策文件和 PR 正文，只数决策文件里"AI 代决"开头的行（judge.mjs 记的"AI 代你决定"也算）；原因文字只取台账里的原因。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { upgradeLedger } from './batch-state.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
export const FACTS_START = '<!-- run-report:facts:start v1 -->';
export const FACTS_END = '<!-- run-report:facts:end -->';

const localStatuses = {
  待开工: 'pending', 进行中: 'running', 已合并: 'merged', 熔断: 'blocked', 搁置: 'parked',
  外部处理中: 'external', 跳过: 'skipped', 待对账: 'reconcile',
};
const statusSet = new Set(['pending', 'submitting', 'running', 'reconcile', 'parked', 'external', 'merged', 'blocked', 'skipped', 'unparsed']);

const outcomeText = {
  merged: '已合并', blocked: '熔断', skipped: '跳过', parked: '搁置，等你决定', reconcile: '待人工对账',
  external: '外部处理中', pending: '尚未启动', submitting: '正在对账接单状态', running: '仍在运行', unparsed: '台账行解析不出',
};

// 去控制字符和换行，竖线统一写成 \|（已经写成 \| 的不重复转义），截 80 字。
export function cleanReason(text) {
  if (typeof text !== 'string') return null;
  const flat = text.replace(/\\\|/g, '|').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return flat === '' ? null : flat.replace(/\|/g, '\\|');
}

const cell = text => String(text).replace(/\\\|/g, '|').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
const isoOrNull = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

// ── 本地台账（module.md 第三节的 Markdown 表） ──

function splitRow(line) {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map(part => part.trim());
}

export function parseLocalLedger(text, batch, mtimeIso) {
  const lines = String(text).split(/\r?\n/);
  const startedAt = isoOrNull(/开始：\s*(\S+)/.exec(lines.find(line => line.includes('开始：')) ?? '')?.[1]);
  const planSha = /计划提交：\s*([a-f0-9]{40})/.exec(text)?.[1] ?? null;
  const headerIndex = lines.findIndex(line => line.trim().startsWith('|') && line.includes('任务'));
  if (headerIndex < 0) throw new Error('The local ledger has no table header');
  const header = splitRow(lines[headerIndex]);
  const column = name => header.indexOf(name);
  for (const required of ['任务', '状态', 'PR', '合并提交']) {
    if (column(required) < 0) throw new Error('The local ledger table lacks the column ' + required);
  }
  const updatedAt = isoOrNull(mtimeIso) ?? startedAt;
  const entries = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (!line.trim().startsWith('|') || /^\|\s*:?-{2,}/.test(line.trim())) continue;
    const cells = splitRow(line);
    const ref = (cells[column('任务')] ?? '').trim();
    if (ref === '') continue;
    const status = localStatuses[(cells[column('状态')] ?? '').trim()] ?? 'unparsed';
    const attemptText = column('尝试') >= 0 ? (cells[column('尝试')] ?? '').trim() : '1';
    const attempt = /^[1-9][0-9]*$/.test(attemptText) ? Number(attemptText) : 1;
    const prText = (cells[column('PR')] ?? '').replace('#', '').trim();
    const mergeText = (cells[column('合并提交')] ?? '').trim();
    entries.push({
      ref, batch, status, attempt,
      prNumber: /^[1-9][0-9]*$/.test(prText) ? Number(prText) : null,
      mergeSha: shaPattern.test(mergeText) ? mergeText : null,
      reason: column('备注') >= 0 ? cleanReason(cells[column('备注')]) : null,
      startedAt, updatedAt,
    });
  }
  return { batch, startedAt, updatedAt, planSha, deliveryBase: 'integration', entries };
}

// ── 云端台账（v1 先升级） ──

export function normalizeCloudLedger(json) {
  const ledger = json?.version === 1 ? upgradeLedger(json, json.updatedAt ?? json.startedAt) : json;
  if (ledger?.version !== 2 || !Array.isArray(ledger.modules)) throw new Error('Invalid batch ledger');
  const startedAt = isoOrNull(ledger.startedAt);
  const updatedAt = isoOrNull(ledger.updatedAt) ?? startedAt;
  const entries = [...ledger.modules, ...(ledger.repairs ?? [])].map(entry => ({
    ref: String(entry.ref ?? entry.id ?? '').trim(),
    batch: ledger.batch,
    status: statusSet.has(entry.status) ? entry.status : 'unparsed',
    attempt: Number.isSafeInteger(entry.attempt) ? entry.attempt : 1,
    prNumber: Number.isSafeInteger(entry.prNumber) && entry.prNumber > 0 ? entry.prNumber : null,
    mergeSha: shaPattern.test(entry.mergeSha ?? '') ? entry.mergeSha : null,
    reason: cleanReason(entry.reason ?? entry.reconcileReason ?? entry.waitReason ?? null),
    headSha: shaPattern.test(entry.headSha ?? '') ? entry.headSha : null,
    id: entry.id,
    startedAt, updatedAt,
  }));
  return { batch: ledger.batch, startedAt, updatedAt, planSha: ledger.planSha ?? null, deliveryBase: ledger.deliveryBase ?? 'integration', entries };
}

// 同一 ref：取 updatedAt 最晚的台账里的那条；同一时刻取尝试号大的，再按批次名。结果按 ref 的字典序。
export function latestAttempts(entries) {
  const best = new Map();
  const time = entry => Date.parse(entry.updatedAt ?? entry.startedAt ?? '') || 0;
  const better = (a, b) => {
    if (time(a) !== time(b)) return time(a) > time(b);
    if ((a.attempt ?? 1) !== (b.attempt ?? 1)) return (a.attempt ?? 1) > (b.attempt ?? 1);
    return String(a.batch) > String(b.batch);
  };
  for (const entry of entries) {
    const current = best.get(entry.ref);
    if (!current || better(entry, current)) best.set(entry.ref, entry);
  }
  return [...best.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

export function countAiDecisions(text) {
  if (typeof text !== 'string') return null;
  return text.split('\n').filter(line => /^\s*(?:[-*]\s+|#{1,6}\s+)?(?:\*\*)?AI 代(?:决|你决定)(?:\b|[\s：:*（(])/u.test(line)).length;
}

const waitingStates = new Set(['parked', 'reconcile', 'external', 'unparsed']);

// entries 已按 latestAttempts 之前的原始条目给；prs: PR 号 → { state, mergeSha }（null 表示 GitHub 整体读不了）；
// onDelivery: 合并提交 → true/false/null；decisions: 板块 ID 或 ref → 行数或 null。
export function buildFacts({ entries, modules = [], prs, onDelivery = {}, decisions = {}, meta = {} }) {
  const latest = latestAttempts(entries);
  const known = new Set(latest.map(entry => entry.id ?? entry.ref));
  const rows = [];
  const gaps = [];
  const gap = (ref, text) => gaps.push({ ref, text });
  for (const entry of latest) {
    const attemptText = entry.attempt > 1 ? '（第 ' + entry.attempt + ' 次尝试）' : '';
    const parts = [];
    if (entry.prNumber) parts.push('PR #' + entry.prNumber);
    if (entry.status === 'merged') {
      if (entry.mergeSha) parts.push('合并 `' + entry.mergeSha.slice(0, 12) + '`');
      const state = onDelivery[entry.mergeSha];
      if (state === true) parts.push('在交付分支上');
      if (prs === null) {
        // GitHub 整体读不了：下面统一写一条缺证据。
      } else if (!entry.prNumber || !entry.mergeSha) {
        gap(entry.ref, '台账记已合并，但没有 PR 编号或合并提交');
      } else if (!prs[entry.prNumber]) {
        gap(entry.ref, '台账记已合并，GitHub 读不到 PR #' + entry.prNumber);
      } else if (prs[entry.prNumber].mergeSha !== entry.mergeSha) {
        gap(entry.ref, '合并提交与台账不同');
      } else if (state === false) {
        gap(entry.ref, '合并提交不在交付分支上');
      } else if (state !== true) {
        gap(entry.ref, '无法确认合并提交在交付分支上');
      }
    } else if (entry.prNumber && prs !== null && !prs[entry.prNumber]) {
      gap(entry.ref, '台账记有 PR #' + entry.prNumber + '，GitHub 读不到');
    }
    if (entry.status === 'unparsed') gap(entry.ref, '台账行解析不出');
    const count = decisions[entry.id ?? entry.ref] ?? decisions[entry.ref];
    if (entry.status === 'merged' || entry.prNumber) parts.push('AI 代决 ' + (Number.isSafeInteger(count) ? count : '未读取'));
    if (entry.reason && entry.status !== 'merged') parts.push('原因：' + entry.reason);
    rows.push({ ref: entry.ref, status: entry.status, outcome: outcomeText[entry.status] + attemptText, evidence: parts.join(' · ') || '—' });
  }
  for (const id of [...modules].sort()) {
    if (known.has(id)) continue;
    rows.push({ ref: id, status: 'pending', outcome: outcomeText.pending, evidence: '没有任何台账记过它' });
  }
  rows.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const unreadable = prs === null;
  const finalGaps = unreadable ? [{ ref: '全部条目', text: 'GitHub 读不了' }] : gaps;
  const count = predicate => rows.filter(row => predicate(row.status)).length;
  return {
    meta,
    rows,
    gaps: finalGaps,
    counts: {
      total: rows.length,
      merged: count(status => status === 'merged'),
      waiting: count(status => waitingStates.has(status)),
      blocked: count(status => status === 'blocked'),
      skipped: count(status => status === 'skipped'),
      active: count(status => ['pending', 'submitting', 'running'].includes(status)),
    },
  };
}

export function renderFacts(facts) {
  const { meta, rows, gaps, counts } = facts;
  const batches = (meta.batches ?? []).length > 0 ? [...meta.batches].sort().join('，') : '（无）';
  const lines = [
    FACTS_START,
    '## 事实表（脚本生成，不要手改）',
    '',
    '> 来源：计划提交 `' + (meta.planSha ? meta.planSha.slice(0, 12) : '未知') + '` 的全部板块；台账 ' + batches + '；生成于 ' + (meta.at ?? '未知') + '。同一板块按最新一次尝试计。',
    '> 共 ' + counts.total + ' 项：已合并 ' + counts.merged + '，等你 ' + counts.waiting + '，熔断 ' + counts.blocked + '，跳过 ' + counts.skipped + '，进行中 ' + counts.active + '。',
    '',
    '| 板块 | 结局 | 证据 |',
    '|---|---|---|',
    ...rows.map(row => '| ' + cell(row.ref) + ' | ' + cell(row.outcome) + ' | ' + cell(row.evidence) + ' |'),
    '',
    '### 缺证据（' + gaps.length + '）',
    ...(gaps.length === 0 ? ['无'] : gaps.map(item => '- ' + cell(item.ref) + '：' + cell(item.text))),
    FACTS_END,
  ];
  return lines.join('\n') + '\n';
}

// ── 命令行与外部读取 ──

function defaultIo(cwd = process.cwd()) {
  const run = (file, args) => execFileSync(file, args, { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    git: args => run('git', args).trim(),
    gh: args => run('gh', args).trim(),
    show: spec => run('git', ['show', spec]),
    mtime: file => fs.statSync(file).mtime.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    read: file => fs.readFileSync(file, 'utf8'),
    // 交付分支：delivery-base.mjs 的输出（只从 origin/main 的档位读，读不到就抛错，由调用方退回台账里记的那一个）。
    deliveryBase: () => run(process.execPath, [fileURLToPath(new URL('./delivery-base.mjs', import.meta.url))]).trim(),
  };
}

export function readLedgerFile(file, io) {
  const text = io.read(file);
  if (file.endsWith('.json')) return normalizeCloudLedger(JSON.parse(text));
  return parseLocalLedger(text, basename(file).replace(/-ledger\.md$/, '').replace(/\.md$/, ''), io.mtime(file));
}

// adapter: { readPr(number) → { state, mergeSha }（读不到就抛错）, isOnDelivery(sha) → true | false | null, decisionLines(id, sha) → 行数或 null,
//   moduleIds(planSha) → 板块 ID 数组 }。云端快照（batch-finish.mjs）和命令行共用。
export function collectEvidence(ledgers, adapter, planSha) {
  const latest = latestAttempts(ledgers.flatMap(ledger => ledger.entries));
  const prs = {};
  let attempted = 0;
  let failed = 0;
  for (const entry of latest) {
    if (!entry.prNumber || Object.hasOwn(prs, entry.prNumber)) continue;
    attempted++;
    try {
      prs[entry.prNumber] = adapter.readPr(entry.prNumber);
    } catch {
      failed++;
    }
  }
  const onDelivery = {};
  for (const entry of latest) {
    if (entry.status !== 'merged' || !entry.mergeSha || Object.hasOwn(onDelivery, entry.mergeSha)) continue;
    try {
      onDelivery[entry.mergeSha] = adapter.isOnDelivery(entry.mergeSha);
    } catch {
      onDelivery[entry.mergeSha] = null;
    }
  }
  const decisions = {};
  for (const entry of latest) {
    const source = entry.headSha ?? entry.mergeSha;
    const id = entry.id ?? entry.ref;
    if (!source || !/^[a-z][a-z0-9-]*$/.test(id) || Object.hasOwn(decisions, id)) continue;
    try {
      decisions[id] = adapter.decisionLines(id, source);
    } catch {
      decisions[id] = null;
    }
  }
  let modules = [];
  try {
    modules = planSha ? adapter.moduleIds(planSha).filter(id => id !== 'foundation') : [];
  } catch {
    modules = [];
  }
  return { prs: attempted > 0 && failed === attempted ? null : prs, onDelivery, decisions, modules };
}

function cliAdapter(io, deliveryBase) {
  return {
    readPr(number) {
      const view = JSON.parse(io.gh(['pr', 'view', String(number), '--json', 'state,mergeCommit']));
      return { state: view.state, mergeSha: view.mergeCommit?.oid ?? null };
    },
    isOnDelivery(sha) {
      try {
        io.git(['merge-base', '--is-ancestor', sha, 'origin/' + deliveryBase]);
        return true;
      } catch (error) {
        return error.status === 1 ? false : null;
      }
    },
    decisionLines(id, sha) {
      try {
        return countAiDecisions(io.show(sha + ':docs/decisions/' + id + '.md'));
      } catch {
        return null;
      }
    },
    moduleIds: planSha => JSON.parse(io.show(planSha + ':docs/modules.json')).modules.map(module => module.id),
  };
}

export function main(argv = process.argv.slice(2), { io = defaultIo(), out = text => process.stdout.write(text), err = text => process.stderr.write(text) } = {}) {
  const files = [];
  let at = null;
  let target = '-';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ledger' && argv[i + 1]) files.push(argv[++i]);
    else if (arg === '--at' && argv[i + 1]) at = argv[++i];
    else if (arg === '--out' && argv[i + 1]) target = argv[++i];
    else if (arg === '--json') json = true;
    else {
      err('Usage: run-report.mjs --ledger <file> [--ledger <file> ...] [--at <ISO>] [--out <file>|-] [--json]\n');
      return 2;
    }
  }
  if (files.length === 0 || (at !== null && !isoOrNull(at))) {
    err('Usage: run-report.mjs --ledger <file> [--ledger <file> ...] [--at <ISO>] [--out <file>|-] [--json]\n');
    return 2;
  }
  const ledgers = [];
  for (const file of files) {
    try {
      ledgers.push(readLedgerFile(file, io));
    } catch (error) {
      err('Could not read ' + file + ': ' + String(error.message).slice(0, 120) + '\n');
    }
  }
  if (ledgers.length === 0) return 1;
  const newest = [...ledgers].sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0))[0];
  let deliveryBase = newest.deliveryBase ?? 'integration';
  if (typeof io.deliveryBase === 'function') {
    try {
      const read = io.deliveryBase();
      if (read === 'main' || read === 'integration') deliveryBase = read;
    } catch {
      // 档位读不出时用台账里记的交付分支（只影响事实表里"在不在交付分支上"的核对）。
    }
  }
  let fetched = true;
  try {
    io.git(['fetch', 'origin', '--prune']);
  } catch {
    fetched = false;
  }
  const evidence = fetched ? collectEvidence(ledgers, cliAdapter(io, deliveryBase), newest.planSha)
    : { prs: null, onDelivery: {}, decisions: {}, modules: [] };
  const latestTime = Math.max(...ledgers.map(ledger => Date.parse(ledger.updatedAt ?? ledger.startedAt ?? '') || 0));
  const facts = buildFacts({
    entries: ledgers.flatMap(ledger => ledger.entries), modules: evidence.modules, prs: evidence.prs,
    onDelivery: evidence.onDelivery, decisions: evidence.decisions,
    meta: { at: at ?? new Date(latestTime).toISOString(), planSha: newest.planSha, batches: ledgers.map(ledger => ledger.batch) },
  });
  const text = json ? JSON.stringify(facts, null, 2) + '\n' : renderFacts(facts);
  if (target === '-') out(text);
  else fs.writeFileSync(target, text, 'utf8');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
