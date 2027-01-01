import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readPlan, newLedger, readLedger, loadLedgerForWrite, saveLedger, carryOver, ledgerIdentity, assertSameIdentity } from './batch-state.mjs';
import { deliverModules, infraWindowMs } from './batch-cycle.mjs';
import { deliveryBase as readDeliveryBase } from './delivery-base.mjs';
import { startGate } from './integration-head.mjs';
import { effectiveCap, invokeIn, openBoardIo } from './claim.mjs';
import { finishBatch, notifyOnce } from './batch-finish.mjs';
import { watchRound } from './batch-watch.mjs';
import { assertNoOpenWaivers, cachedAssert } from './waivers-check.mjs';
import { maybeNotifyDigest, listPending, openApprovalsIo } from './approvals.mjs';
import {
  GITHUB_LOGIN_PROBLEM, LOGIN_PROBLEM, appendInfraEvent, checkGithubLogin, archiveInfraEvents, classifyIntegrationRed, gitCommonDir, infraSummary, listProjectLedgers, openCezar, openForge,
  readAgents, readInfraEvents, verifyCarried, verifyResumable } from './batch-io.mjs';

// Errors the operator has to fix; restarting every 15 seconds cannot help (exit code 78, see .ai/systemd/submit-modules@.service).
const configurationErrors = new Set([
  'The ledger belongs to a different batch',
  'Integration does not contain the main baseline for this batch',
  'The integration head has no trusted integration-schema success',
  'The Cezar project is missing the verified integration branch naming settings',
  'Required integration rules are missing',
  'Required main rules are missing',
  'The main rules do not require verify and guard',
  'The required Cezar workflows are not loaded',
  'The development tier could not be read from main',
  'The tier changed during this batch',
  'Cannot read docs/tier.md from origin/main',
  'The first batch must include its dependencies',
  'CEZAR_BATCH_ONLY lists unknown modules',
]);

const name = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const [batch] = process.argv.slice(2);
const project = process.env.CEZAR_PROJECT_NAME;
const repo = process.env.CEZAR_PROJECT_ROOT;
const address = process.env.CEZAR_API_URL || 'http://127.0.0.1:4321';
if (!name.test(project ?? '') || !name.test(batch ?? '') || !repo) {
  console.error('A project checkout and safe project/batch names are required.');
  process.exit(1);
}

const directory = join(homedir(), 'cezar-state', project);
const ledgerPath = join(directory, batch + '.json');
const summaryPath = join(directory, batch + '-summary.md');
const notify = (event, text) => {
  const result = spawnSync('bash', [join(homedir(), 'cezar-bin', 'notify.sh'), project, event], {
    input: text.slice(0, 3200), timeout: 30000, stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, CEZ_RUN_ID: batch, CEZ_BATCH_NOTICE: '1' },
  });
  if (result.status !== 0) throw new Error('Notification could not be confirmed');
};

const mtimeOf = () => fs.statSync(ledgerPath).mtimeMs;
let lastMtime = null;
let outsideEdit = null;
// Writes the ledger and remembers its modification time. If someone changed the file since our last write (without the lock),
// stop this round: the caller re-reads the file and announces it.
function save(data) {
  if (lastMtime !== null && fs.existsSync(ledgerPath) && mtimeOf() !== lastMtime) {
    outsideEdit = mtimeOf();
    throw new Error('The ledger was changed outside the submit service');
  }
  data.updatedAt = new Date().toISOString();
  saveLedger(ledgerPath, data);
  lastMtime = mtimeOf();
}

async function runBatch() {
  const existed = fs.existsSync(ledgerPath);
  let ledger = existed ? loadLedgerForWrite(ledgerPath, new Date().toISOString()) : null;
  if (ledger && (ledger.project !== project || ledger.batch !== batch)) {
    throw new Error('The ledger belongs to a different batch');
  }
  if (ledger) lastMtime = mtimeOf();
  if (ledger?.completedAt) return;

  // CEZAR_BATCH_ONLY limits a first batch to a few modules (comma separated; empty means not set). It is also part of the identity the
  // E3 waiver exception is bound to (see `launch` below and waivers-check.mjs waiversGateApplies).
  const rawOnly = process.env.CEZAR_BATCH_ONLY;
  const only = rawOnly === undefined || rawOnly === '' ? null : rawOnly.split(',').map(id => id.trim());

  // The delivery branch comes from the tier on origin/main (the server checkout is clean main, so this code is trusted); an unreadable
  // tier stops the service (never a default), and a batch cannot change tier half way (finish it first).
  // The GitHub account first: everything below reads GitHub, and the claim board is written with this login.
  checkGithubLogin(process.env.CEZAR_GITHUB_LOGIN, repo);
  const { base, tier } = await readDeliveryBase({ root: repo });
  if (ledger && ledger.deliveryBase !== base) throw new Error('The tier changed during this batch');
  const forge = openForge(repo, undefined, { deliveryBase: base });
  forge.fetchRefs();
  if (!ledger) {
    const plan = readPlan(repo);
    // The minimal tier has no integration branch: there is no foundation to look for there.
    // Integration must carry this main: an ancestor, or (after a --make-sync or a release) the same "main first" files. Never a two-parent
    // merge of main into integration: the release chain only accepts single squash commits there (manual B.2).
    const synced = base === 'integration' ? forge.mainSync(plan.sha) : { ok: true };
    if (!synced.ok) {
      throw new Error('Integration does not contain the main baseline for this batch: ' + (synced.how === 'unrelated'
        ? 'main and integration share no history'
        : synced.differing.slice(0, 5).join(', ') + (synced.differing.length > 5 ? ', …' : '') +
          ' differ from main; sync them with node .github/scripts/release-preview.mjs --make-sync <n> (manual B.2)'));
    }
    // New batches only: the head of integration needs a trusted integration-schema success (E3 batches and the minimal tier are skipped inside startGate).
    const gate = startGate({ batch, base, readSchema: () => forge.integrationSchema('integration') });
    if (!gate.ok) throw new Error('The integration head has no trusted integration-schema success');
    // Modules an earlier batch of this project already merged are carried over after GitHub and the delivery branch confirm them; a
    // module that cannot be read stops the service (exit 1, retried) instead of being built again.
    const { ledgers, unreadable } = listProjectLedgers(directory, batch);
    for (const file of unreadable) console.error('Not a readable ledger, ignored for carry-over: ' + file);
    const proposed = carryOver(ledgers, plan);
    const { carried, rejected } = await verifyCarried(proposed.carried, forge, base);
    for (const { id, why } of [...proposed.skipped, ...rejected]) console.error('Not carried over: ' + id + ' (' + why + ')');
    // Modules the last batch deferred to this one, whose draft PR is still open: resumed on their branch (manual 3.5.3 续做).
    const resumed = await verifyResumable(proposed.resumable ?? [], forge, base);
    for (const { id, why } of resumed.rejected) console.error('Not resumed: ' + id + ' (' + why + ')');
    ledger = newLedger({ project, batch, plan, now: new Date().toISOString(), deliveryBase: base, only, carried, resumable: resumed.resumable });
    save(ledger);
  }
  forge.verifyDeliveryRules(base);

  const cezar = await openCezar(address, repo);
  const config = await cezar.configuration();
  const local = JSON.parse(fs.readFileSync(join(repo, '.ai/cezar/config.json'), 'utf8'));
  const { worker, reviewer } = readAgents(repo); // 开发用哪款：.ai/cezar/agents.json
  if (![base, 'origin/' + base].includes(config.baseBranch) || config.defaultRunner !== worker ||
      !config.branchNaming?.includes('Task branch:') || !local.namerModels?.[worker]) {
    throw new Error('The Cezar project is missing the verified integration branch naming settings'); // 默认 runner 和命名模型都要是 agents.json 的 worker
  }
  // 可选的子任务图（搁置后自动处理）：没加载就不开子任务，搁置的板块照旧等你（老项目同步模板之前就是这样）。
  const optional = await cezar.verifyWorkflows();
  const childGraph = Array.isArray(optional) && optional.includes('foundation-revision');
  if (!childGraph) console.log('The foundation-revision workflow is not loaded: parked modules wait for the maintainer (no child tasks).');
  // 图里两款命令行驾驶舱都要认得登录，否则它拒收运行（HTTP 409）。只读；读不到状态时不拦，提交时的 409 仍会说清楚（手册 3.5.1）。
  const logins = await cezar.agentLogins([worker, reviewer]);
  if (logins.length > 0) throw Object.assign(new Error(LOGIN_PROBLEM + ': ' + logins.join('; ')), { clis: logins.map(line => line.split(' ', 1)[0]) });

  const commonDir = gitCommonDir(repo);
  // Who this service is: every re-read of the ledger file must still show the same project, batch and scope (a changed one stops the
  // service, exit 78), and the E3 waiver exception holds only while the ledger scope equals what this process was started with.
  const identity = ledgerIdentity(ledger);
  const services = {
    cezar, forge, save, notify, summaryPath, commonDir, now: new Date().toISOString(), launch: { batch, only },
    board: openBoardIo(invokeIn(repo)), claimCap: effectiveCap(tier, process.env),
    // 搁置后自动处理：档位、子任务图在不在、main 上的策略表和板块表（最多 10 分钟读一次，读失败下一轮再读）。
    tier, childGraph,
    parkFiles: cachedAssert(async () => forge.readMainFiles(['docs/ops/authorizations.md', 'docs/modules.json'])),
    // Read at most once per 10 minutes, and only when a new task is about to be submitted; deliverModules skips it for E3 batches.
    assertNoOpenWaivers: cachedAssert(() => assertNoOpenWaivers({ root: repo })),
    infraSummary: now => infraSummary(readInfraEvents(commonDir), now, infraWindowMs),
    classifyIntegrationRed: workflowRun => classifyIntegrationRed(workflowRun),
    recordInfraEvent: event => appendInfraEvent(commonDir, event),
    archiveInfraEvents: () => archiveInfraEvents(commonDir, join(directory, batch + '-infra-events-' +
      new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '.jsonl')),
  };
  const invocation = process.env.INVOCATION_ID;
  if (existed && /^[a-f0-9]{32}$/.test(invocation ?? '')) {
    notifyOnce(ledger, 'restart-' + invocation, 'restart', '批次 ' + batch + ' 已从台账恢复。', services);
  }
  const reread = () => {
    ledger = readLedger(ledgerPath);
    lastMtime = mtimeOf();
    assertSameIdentity(ledger, identity);
    if (outsideEdit !== null) {
      const edited = outsideEdit;
      outsideEdit = null;
      try {
        notifyOnce(ledger, 'outside-edit-' + edited, 'blocked', '台账被提交服务以外的进程改过，已重读；改账本请用 ledger.sh。', services);
      } catch {
        // Announcing is best effort; the next round retries.
      }
      return true;
    }
    return false;
  };
  for (;;) {
    services.now = new Date().toISOString();
    let skipDispatch = false;
    try {
      await deliverModules(ledger, services);
    } catch (error) {
      console.error('Batch reconciliation is temporarily unavailable.' + (error?.cezarStatus ? ' ' + error.message : ''));
      // Read the durable state before retrying. An accepted submission or
      // partial in-memory update must never become a new "pending" attempt.
      skipDispatch = reread();
    }
    if (!skipDispatch) {
      try {
        for (const entry of [...ledger.modules, ...(ledger.repairs ?? [])]) {
          const ref = entry.ref;
          if (entry.failedSha) notifyOnce(ledger, 'e2e-' + entry.failedSha, 'blocked',
            ref + ' 集成 e2e 未通过，见批次 ' + batch + ' 台账。', services);
          if (entry.status === 'reconcile') notifyOnce(ledger, 'reconcile-' + (entry.key ?? ref), 'blocked',
            ref + ' 的运行与 PR 需要对账，见批次 ' + batch + ' 台账。', services);
          if (entry.integrationNotice) notifyOnce(ledger, 'wait-' + ref + '-' + entry.integrationNotice, 'blocked',
            ref + ' 已等集成测试超过一小时（基础设施故障的时段不计），仍在等。', services);
          if (entry.waitReason === 'integration-stuck') notifyOnce(ledger, 'stuck-' + ref + '-' + entry.integrationWaitSince, 'blocked',
            ref + ' 集成卡住：集成测试长期不绿，返修也已结束，需要你处理。', services);
        }
        for (const [sha, cls] of Object.entries(ledger.integrationClasses ?? {})) {
          if (cls.startsWith('infra-')) notifyOnce(ledger, 'infra-red-' + sha, 'blocked',
            '集成红灯是基础设施类（' + cls + '），不建返修，等它恢复。', services);
        }
        await maybeNotifyDigest(ledger, { ...services, notifyOnce, env: process.env,
          listItems: async () => {
            const io = openApprovalsIo(repo);
            try {
              return await listPending({ executor: 'cloud', ledger, io });
            } finally {
              io.close();
            }
          } }).catch(() => {});
      } catch {
        reread();
      }
    }
    // Watchdog: a reminder only, never a stop. A failed round just means fewer reminders.
    if (services.lastRuns !== null) {
      try {
        watchRound(ledger, services, { env: process.env, notifyOnce });
      } catch {
        reread();
      }
    }
    services.now = new Date().toISOString();
    try {
      if (await finishBatch(ledger, services)) return;
    } catch {
      console.error('Batch finalization is temporarily unavailable.');
      reread();
    }
    await delay(ledger.quiescentAt ? 300000 : 30000);
  }
}

await runBatch().catch(error => {
  // agents.json 读不到或写错也是要使用者改的：重启救不了
  // A message may carry details after a colon ("Required integration rules are missing: Vercel has no source (integration_id)").
  const configuration = configurationErrors.has(error.message) || configurationErrors.has(error.message.split(': ', 1)[0]) ||
    error.message.includes('.ai/cezar/agents.json') ||
    error.message.startsWith(LOGIN_PROBLEM) || error.message.startsWith(GITHUB_LOGIN_PROBLEM);
  // What Cezar answered is safe to print (refusalDetail cleaned it); other failures may carry command text, so they stay generic.
  console.error(configuration ? error.message : 'The batch service could not safely start.' + (error.cezarStatus ? ' ' + error.message : ''));
  if (configuration) {
    try {
      // The login check's message carries what Cezar showed; the notification only names the CLIs.
      notify('blocked', '提交服务拒绝启动：' + (error.clis ? '驾驶舱显示 ' + error.clis.join('、') +
        ' 的登录没连上，按手册 3.5.1"驾驶舱认哪份登录"处理后重启提交服务。'
        : error.message.startsWith(GITHUB_LOGIN_PROBLEM) ? '它的 GitHub 登录不对（令牌失效，或不是设置文件里写的开发账号），按手册 3.5.3"提交服务的设置"检查 github.env 后重启。'
        : error.message));
    } catch {
      // The exit code is what matters.
    }
    process.exitCode = 78;
  } else {
    process.exitCode = 1;
  }
});
