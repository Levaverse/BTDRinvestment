// 看门狗（只提醒，不停止）：提交服务每轮把台账和 Cezar 运行列表交给 watchRuns，运行满 90 分钟提醒一次、之后每 60 分钟一次，
// 正文写当前步骤、在这一步停了多久和 Cezar 报告的用量（读不到写"未知"）；设了用量阈值时，用量每跨过它的整数倍也提醒一次。
// 这里是纯函数：不连网、不改入参，不调用 Cezar 的任何写接口。要不要停由人在驾驶舱决定。
export const firstAlertMin = 90;
export const repeatAlertMin = 60;

const minutesBetween = (fromMs, toMs) => Math.max(0, Math.floor((toMs - fromMs) / 60000));
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

// 当前步骤：steps 是数组时取最后一个 running 的 id；否则取字符串 currentStep；都没有写"未知"。
function stepOf(run) {
  if (Array.isArray(run.steps)) {
    for (let index = run.steps.length - 1; index >= 0; index -= 1) {
      const step = run.steps[index];
      if (step?.status === 'running' && typeof step.id === 'string' && step.id) return step.id;
    }
  }
  return typeof run.currentStep === 'string' && run.currentStep ? run.currentStep : '未知';
}

function hoursText(minutes) {
  return Math.floor(minutes / 60) + ' 小时 ' + String(minutes % 60).padStart(2, '0') + ' 分';
}

// ledger: 台账（只读）；runs: Cezar 的运行列表（可能不是数组）；now: ISO 时间。
// options.tokenAlert: 正整数或 null；options.checkpoints: { <ref>: { sha, at } }（最近一个 wip: 提交，没有就不给）。
// 返回 { notices: [{ key, event: 'watch', text }], watch: { <ref>: { runId, step, stepSince } } }。
export function watchRuns(ledger, runs, now, { tokenAlert = null, checkpoints = {} } = {}) {
  const nowMs = Date.parse(now);
  const notices = [];
  const watch = {};
  if (!Number.isFinite(nowMs)) return { notices, watch };
  const entries = [...(ledger?.modules ?? []), ...(ledger?.repairs ?? [])];
  const threshold = Number.isSafeInteger(tokenAlert) && tokenAlert > 0 ? tokenAlert : null;
  for (const entry of entries) {
    if (entry?.status !== 'running' || typeof entry.runId !== 'string' || !entry.runId) continue;
    const ref = entry.ref ?? entry.id;
    const run = Array.isArray(runs) ? runs.find(candidate => candidate?.id === entry.runId) : undefined;
    const step = run ? stepOf(run) : '未知（Cezar 列表里没有这次运行）';
    const old = entry.watch;
    const keep = old && old.step === step && validTime(old.stepSince) && (old.runId == null || old.runId === entry.runId);
    const stepSince = keep ? old.stepSince : new Date(nowMs).toISOString();
    watch[ref] = { runId: entry.runId, step, stepSince };

    const tokens = Number.isFinite(run?.tokensUsed) ? run.tokensUsed : null;
    const label = ref + (Number.isSafeInteger(entry.attempt) && entry.attempt > 1 ? '（第 ' + entry.attempt + ' 次尝试）' : ' ');
    const tokenText = tokens === null ? '未知（Cezar 没有报告）' : String(tokens);
    const checkpoint = checkpoints?.[ref];
    const checkpointText = checkpoint && typeof checkpoint.sha === 'string' && checkpoint.sha
      ? checkpoint.sha.slice(0, 12) + (checkpoint.at ? ' ' + checkpoint.at : '') : '还没有检查点';
    const key = typeof entry.key === 'string' && entry.key ? entry.key : ref;

    const submitted = Date.parse(entry.submittedAt);
    if (Number.isFinite(submitted)) {
      const elapsed = minutesBetween(submitted, nowMs);
      if (elapsed >= firstAlertMin) {
        const started = validTime(run?.startedAt) ? minutesBetween(Date.parse(run.startedAt), nowMs) : null;
        const staying = minutesBetween(Date.parse(stepSince), nowMs);
        notices.push({
          key: 'watch-' + key + '-' + Math.floor((elapsed - firstAlertMin) / repeatAlertMin),
          event: 'watch',
          text: label + '自提交起 ' + hoursText(elapsed) + (started === null ? '' : '，其中实际运行 ' + started + ' 分钟') +
            '，当前步骤 ' + step + '（已停留 ' + staying + ' 分钟），用量 ' + tokenText + '，最近检查点 ' + checkpointText +
            '。只是提醒，不会自动停止；要停就在驾驶舱取消这次运行，再按 F2 处理（检查点提交在服务器副本的任务分支上，ledger.sh redo 会把它归档）。',
        });
      }
    }
    if (threshold !== null && tokens !== null && tokens >= threshold) {
      const times = Math.floor(tokens / threshold);
      notices.push({
        key: 'tokens-' + key + '-' + times,
        event: 'watch',
        text: label + '用量 ' + tokens + ' 已超过提醒线 ' + threshold + ' 的 ' + times + ' 倍，当前步骤 ' + step +
          '（已停留 ' + minutesBetween(Date.parse(stepSince), nowMs) + ' 分钟），最近检查点 ' + checkpointText +
          '。只是提醒，不会自动停止；要停就在驾驶舱取消这次运行，再按 F2 处理。',
      });
    }
  }
  return { notices, watch };
}

// 看门狗是否开启：CEZ_WATCH 为 0 关、1 开；没设（或别的值）时极简档（交付分支是 main）关，其余档位开（M6A-RD-18）。
export function watchEnabled(ledger, env = {}) {
  if (env.CEZ_WATCH === '0') return false;
  if (env.CEZ_WATCH === '1') return true;
  return ledger?.deliveryBase !== 'main';
}

// CEZ_MODULE_TOKEN_ALERT 必须是正整数，否则不启用用量提醒。
export function tokenAlertFrom(env = {}) {
  const raw = env.CEZ_MODULE_TOKEN_ALERT;
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

// 提交服务每轮在 deliverModules 之后调用一次。services.lastRuns 为 null（这一轮 listRuns 出错或还没取过）就什么也不做；
// 否则取各运行条目最近的 wip: 检查点（只读 git log），算出提醒与停留时间，把 watch 写回条目并存台账，再逐条 notifyOnce。
// 只读 services.forge.lastCheckpoint；不碰 cezar 对象。返回发出的提醒条数（没开或跳过时是 0）。
export function watchRound(ledger, services, { env = {}, notifyOnce } = {}) {
  if (!watchEnabled(ledger, env) || !Array.isArray(services?.lastRuns)) return 0;
  const entries = [...(ledger.modules ?? []), ...(ledger.repairs ?? [])];
  const checkpoints = {};
  for (const entry of entries) {
    if (entry?.status !== 'running' || typeof entry.expectedBranch !== 'string') continue;
    try {
      const found = services.forge?.lastCheckpoint?.(entry.expectedBranch);
      if (found) checkpoints[entry.ref] = found;
    } catch {
      // 读不到检查点只是少一行信息。
    }
  }
  const { notices, watch } = watchRuns(ledger, services.lastRuns, services.now, { tokenAlert: tokenAlertFrom(env), checkpoints });
  let changed = false;
  for (const entry of entries) {
    const next = watch[entry?.ref];
    if (next && JSON.stringify(entry.watch ?? null) !== JSON.stringify(next)) {
      entry.watch = next;
      changed = true;
    }
  }
  if (changed) services.save(ledger);
  for (const notice of notices) notifyOnce(ledger, notice.key, notice.event, notice.text, services);
  return notices.length;
}
