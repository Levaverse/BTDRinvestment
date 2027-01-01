// 认领看板：谁在写哪个板块、哪个分支、合并锁在谁手里。看板是 GitHub 上 ops-board 分支的一份 board.json，用内容接口的带 SHA 条件写入做原子更新。
// 看板是协调约定，不是安全边界：有写权限的人都能改它，也能绕开合并入口直接合并（硬关卡仍是规则集、守卫和 merge-gate.mjs）。
//
// node .ai/bin/claim.mjs claim --kind module|fix --module <板块ID> | --kind other --branch <分支>  --holder <session:名|goal:批次|cezar:项目/批次> [--ref <幂等身份>] [--paths a,b] [--lease-min 360]
//   成功时标准输出一行 JSON：{"claimId","branch","base","expiresAt","reused"}
// node .ai/bin/claim.mjs heartbeat --id <claimId> [--lease-min 360]
// node .ai/bin/claim.mjs release --id <claimId> [--reason "<一句话>"]
// node .ai/bin/claim.mjs reap --id <claimId>     # 只对已过期的：分支上没有开放 PR、远端分支头的提交时间早于 heartbeatAt 才释放；否则退出 1 报"需对账"
// node .ai/bin/claim.mjs list [--json]            # 只读；看板还没建时打印"看板还没建，没有认领"
// node .ai/bin/claim.mjs count [--json]           # 只读：{"used","cap","stale"}
// node .ai/bin/claim.mjs lock-merge --base <分支> --pr <编号> --holder <名> --head <40 位>   # 成功时标准输出 token
// node .ai/bin/claim.mjs check-lock --base <分支> --token <token>
// node .ai/bin/claim.mjs unlock-merge --base <分支> --token <token>
//
// 退出码：0 成功；3 被占、名额满或锁忙（claim、lock-merge）、锁已失效（check-lock）；1 出错（标准错误第一行写错误类：
// permission、rule、busy、unreachable、format，档位读不出时是 tier）；2 用法错。只读命令（list、count、check-lock）从不写入，看板还没建时也不建。
// 导入本文件没有副作用：外部调用都经可注入的 invoke，命令行入口用 pathToFileURL 判断。
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const BOARD_BRANCH = 'ops-board';
export const BOARD_FILE = 'board.json';
export const DEFAULT_LEASE_MIN = 360;
export const LOCK_LEASE_MIN = 10;
export const MAX_WRITERS = 3;
// 用环境变量 CLAIM_MAX_WRITERS 可以调到的最大写入者数（默认仍是 MAX_WRITERS）。
export const MAX_WRITERS_CEILING = 5;
const MAX_RELEASED = 100;
const TIMESTAMP_SEQUENCE_FLOOR = 100000;
const LOCK_BASES = ['integration', 'main'];
const KINDS = ['module', 'fix', 'other'];
const moduleId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const otherBranch = /^(d1|skin|approval|sync|report)\/[a-z0-9][a-z0-9./-]*$/;
const holderPattern = /^(?:(?:session|goal):[A-Za-z0-9][A-Za-z0-9._-]{0,60}|cezar:[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)$/;
const refPattern = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,160}$/;
const sha40 = /^[0-9a-f]{40}$/;

// ───────── 错误 ─────────

export class BoardError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}
export class BoardFormatError extends BoardError {
  constructor(message = 'board.json does not have the expected shape') { super('format', message); }
}
export class BoardPermissionError extends BoardError {
  constructor(message = 'The token cannot read or write the ops-board branch') { super('permission', message); }
}
export class BoardReadError extends BoardError {
  constructor(message = 'GitHub could not be reached') { super('unreachable', message); }
}
export class BoardRuleError extends BoardError {
  constructor(message = '仓库规则集拦住了 ops-board 分支：在规则集里排除它') { super('rule', message); }
}
export class BoardBusyError extends BoardError {
  constructor(message = 'Board is busy') { super('busy', message); }
}

// ───────── 看板的形状 ─────────

export function emptyBoard() {
  return { version: 1, lastOp: null, claims: [], released: [], seq: {}, mergeLocks: { integration: null, main: null } };
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const minutesAfter = (iso, minutes) => new Date(Date.parse(iso) + minutes * 60000).toISOString();
const expired = (entry, now) => !(Date.parse(entry.expiresAt) > Date.parse(now));

export function validateBoard(board) {
  const bad = () => { throw new BoardFormatError(); };
  if (!isObject(board) || board.version !== 1 || !Array.isArray(board.claims) || !Array.isArray(board.released) ||
      !isObject(board.seq) || !isObject(board.mergeLocks)) bad();
  const ids = new Set();
  for (const claim of board.claims) {
    if (!isObject(claim) || ![claim.id, claim.ref, claim.module, claim.branch, claim.holder].every(value => typeof value === 'string' && value !== '') ||
        !KINDS.includes(claim.kind) || ![claim.startedAt, claim.heartbeatAt, claim.expiresAt].every(isTime) ||
        !Array.isArray(claim.paths) || ids.has(claim.id)) bad();
    ids.add(claim.id);
  }
  for (const entry of board.released) if (!isObject(entry) || typeof entry.id !== 'string') bad();
  for (const value of Object.values(board.seq)) if (!Number.isSafeInteger(value) || value < 0) bad();
  for (const base of LOCK_BASES) {
    const lock = board.mergeLocks[base] ?? null;
    if (lock !== null && (!isObject(lock) || typeof lock.token !== 'string' || typeof lock.holder !== 'string' || !isTime(lock.expiresAt))) bad();
  }
  return board;
}

// ───────── 上限 ─────────

// 极简档 1（本地会话与人开的会话同样受它限制）；其余 min(3, CLAIM_MAX_WRITERS)，环境变量只能调低（1 到 3 之间的整数，其余忽略）。
export function effectiveCap(tier, env = process.env) {
  if (tier === 'minimal') return 1;
  const raw = env?.CLAIM_MAX_WRITERS;
  if (typeof raw === 'string' && /^[1-9]$/.test(raw.trim())) return Math.min(MAX_WRITERS_CEILING, Number(raw.trim()));
  return MAX_WRITERS;
}

// ───────── 纯函数：都不改入参 ─────────

const newClaimId = () => 'c-' + randomBytes(6).toString('hex');
const newToken = () => randomBytes(16).toString('hex');

// req = { kind, module | branch, holder, ref, paths, leaseMin, base }。返回 { ok: true, board, claim, reused, changed } 或 { ok: false, code, detail }。
// code：usage（用法错）、held（同板块有人在做）、stale（同板块的认领过期了没释放：先 reap）、cap（写入者满了）。
export function decideClaim(board, req, now, { cap = MAX_WRITERS, remoteNumbers = [], newId = newClaimId } = {}) {
  const usage = detail => ({ ok: false, code: 'usage', detail });
  if (!KINDS.includes(req?.kind)) return usage('kind must be module, fix or other');
  if (typeof req.holder !== 'string' || !holderPattern.test(req.holder)) return usage('holder must be session:<name>, goal:<batch> or cezar:<project>/<batch>');
  const leaseMin = req.leaseMin ?? DEFAULT_LEASE_MIN;
  if (!Number.isSafeInteger(leaseMin) || leaseMin < 1 || leaseMin > 1440) return usage('lease-min must be an integer between 1 and 1440');
  let module;
  if (req.kind === 'other') {
    if (typeof req.branch !== 'string' || !otherBranch.test(req.branch)) return usage('branch must be d1/…, skin/…, approval/…, sync/… or report/…');
    module = req.branch;
  } else {
    if (typeof req.module !== 'string' || !moduleId.test(req.module)) return usage('module must be a module ID');
    // 保留字 foundation（地基修订）只能配 fix：分支 fix/foundation-<n>。
    if (req.kind === 'module' && req.module === 'foundation') return usage('foundation can only be claimed with --kind fix');
    module = req.module;
  }
  const ref = req.ref ?? req.holder + ':' + module;
  if (!refPattern.test(ref)) return usage('ref has unsupported characters');

  // 1. 同一 holder、同一 ref 的认领：拿回它（返修与板块共用一次认领，中断后重跑拿回同一条）；过期了就续上。
  const existing = board.claims.find(claim => claim.holder === req.holder && claim.ref === ref);
  if (existing) {
    if (existing.module !== module || existing.kind !== req.kind) return usage('this ref already belongs to another claim');
    if (!expired(existing, now)) return { ok: true, board, claim: existing, reused: true, changed: false };
    const next = structuredClone(board);
    const claim = next.claims.find(item => item.id === existing.id);
    claim.heartbeatAt = now;
    claim.expiresAt = minutesAfter(now, leaseMin);
    return { ok: true, board: next, claim, reused: true, changed: true };
  }

  // 3. 同一 module 有别的没释放的认领：没过期是 held，过期了是 stale（提示 reap，不自动夺取）。
  const holding = board.claims.find(claim => claim.module === module);
  if (holding) {
    const detail = { id: holding.id, holder: holding.holder, branch: holding.branch, expiresAt: holding.expiresAt };
    return { ok: false, code: expired(holding, now) ? 'stale' : 'held', detail };
  }

  // 4. 没释放的认领数（过期的也算）达到上限。
  if (board.claims.length >= cap) return { ok: false, code: 'cap', detail: { used: board.claims.length, cap } };

  // 5. 分支名。
  const next = structuredClone(board);
  let branch;
  if (req.kind === 'fix') {
    const key = 'fix/' + module;
    // 远端大于等于 100000 的数字是 M1-A 9.2 过渡期的时间戳序号，不参与。
    const remote = (remoteNumbers ?? []).filter(number => Number.isSafeInteger(number) && number > 0 && number < TIMESTAMP_SEQUENCE_FLOOR);
    const n = 1 + Math.max(next.seq[key] ?? 0, ...remote, 0);
    next.seq[key] = n;
    branch = key + '-' + n;
  } else if (req.kind === 'module') {
    branch = 'module/' + module;
  } else {
    branch = req.branch;
  }

  // 6. 追加认领。
  const claim = {
    id: newId(), ref, module, kind: req.kind, branch, holder: req.holder,
    base: sha40.test(req.base ?? '') ? req.base : null, paths: Array.isArray(req.paths) ? req.paths : [],
    startedAt: now, heartbeatAt: now, expiresAt: minutesAfter(now, leaseMin), pr: null,
  };
  next.claims.push(claim);
  return { ok: true, board: next, claim, reused: false, changed: true };
}

// 没有这条认领时返回 { ok: true, already: true }（看板不变）。
export function decideRelease(board, id, now, reason = '') {
  const index = board.claims.findIndex(claim => claim.id === id);
  if (index < 0) return { ok: true, already: true, changed: false, board };
  const next = structuredClone(board);
  const [claim] = next.claims.splice(index, 1);
  next.released.push({
    id: claim.id, module: claim.module, branch: claim.branch, holder: claim.holder, releasedAt: now,
    reason: String(reason ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 200),
  });
  next.released = next.released.slice(-MAX_RELEASED);
  return { ok: true, already: false, changed: true, board: next, claim };
}

// 只在剩余租期不到一半时才真正写入（减少看板提交）。
export function decideHeartbeat(board, id, now, leaseMin = DEFAULT_LEASE_MIN) {
  const claim = board.claims.find(item => item.id === id);
  if (!claim) return { ok: false, code: 'missing', detail: 'No claim ' + id };
  if (!Number.isSafeInteger(leaseMin) || leaseMin < 1 || leaseMin > 1440) return { ok: false, code: 'usage', detail: 'lease-min must be an integer between 1 and 1440' };
  const remaining = Date.parse(claim.expiresAt) - Date.parse(now);
  if (remaining >= leaseMin * 60000 / 2) return { ok: true, changed: false, board, claim };
  const next = structuredClone(board);
  const target = next.claims.find(item => item.id === id);
  target.heartbeatAt = now;
  target.expiresAt = minutesAfter(now, leaseMin);
  return { ok: true, changed: true, board: next, claim: target };
}

// 锁空、或同一 holder 与 pr 重入、或已过 expiresAt（记 takenOverFrom）时成功，返回新 token；否则 { ok: false, code: 'busy', holder, expiresAt }。
export function decideLock(board, base, { pr, holder, headSha }, now, { newToken: makeToken = newToken, leaseMin = LOCK_LEASE_MIN } = {}) {
  if (!LOCK_BASES.includes(base)) return { ok: false, code: 'usage', detail: 'base must be integration or main' };
  if (!Number.isSafeInteger(pr) || pr < 1 || typeof holder !== 'string' || holder === '' || !sha40.test(headSha ?? '')) {
    return { ok: false, code: 'usage', detail: 'lock needs a PR number, a holder and a 40-hex head' };
  }
  const lock = board.mergeLocks?.[base] ?? null;
  const reentrant = lock !== null && lock.holder === holder && lock.pr === pr;
  const lapsed = lock !== null && expired(lock, now);
  if (lock !== null && !lapsed && !reentrant) return { ok: false, code: 'busy', holder: lock.holder, expiresAt: lock.expiresAt };
  const next = structuredClone(board);
  next.mergeLocks ??= { integration: null, main: null };
  const token = makeToken();
  const takenOverFrom = lock !== null && lapsed && !reentrant ? lock.holder : null;
  next.mergeLocks[base] = {
    holder, pr, headSha, token, since: now, expiresAt: minutesAfter(now, leaseMin), ...(takenOverFrom ? { takenOverFrom } : {}),
  };
  return { ok: true, board: next, token, takenOverFrom };
}

// token 相等且没过期才为真。
export function checkLock(board, base, token, now) {
  const lock = board.mergeLocks?.[base] ?? null;
  return lock !== null && typeof token === 'string' && token !== '' && lock.token === token && !expired(lock, now);
}

// 只解自己的锁；别人的锁（含接管之后的新锁）不动。
export function decideUnlock(board, base, token) {
  const lock = board.mergeLocks?.[base] ?? null;
  if (!LOCK_BASES.includes(base) || lock === null || lock.token !== token) return { ok: true, changed: false, board };
  const next = structuredClone(board);
  next.mergeLocks[base] = null;
  return { ok: true, changed: true, board: next };
}

// cezarClaims：持有者以 cezar:<项目>/ 开头的没释放认领；others：其余没释放的认领。cezarActive（提交服务传入项目里所有活动运行的数目，
// 含别的批次、报告、驾驶舱手动返修）给了时 used = max(cezarActive, cezarClaims) + others，否则 used = cezarClaims + others；stale 是过期没释放的。
export function countWriters(board, now, { project = null, cezarActive = null, cap = MAX_WRITERS } = {}) {
  const prefix = project === null ? null : 'cezar:' + project + '/';
  const cezarClaims = prefix === null ? 0 : board.claims.filter(claim => claim.holder.startsWith(prefix)).length;
  const others = board.claims.length - cezarClaims;
  const used = (Number.isSafeInteger(cezarActive) ? Math.max(cezarActive, cezarClaims) : cezarClaims) + others;
  return { used, cap, stale: board.claims.filter(claim => expired(claim, now)).length };
}

// ───────── 读写 ─────────

// gh 的错误文字里带 "(HTTP 409)"；超时或起不了进程时没有状态码。
export function httpStatus(error) {
  const text = String(error?.stderr ?? '') + '\n' + String(error?.message ?? '');
  const found = /\(HTTP (\d{3})\)/.exec(text);
  return found ? Number(found[1]) : null;
}

// The real gh and git calls. `cwd` is the repository: gh fills {owner}/{repo} from it and git ls-remote reads its origin, so a caller whose
// own working directory is not the repository (the submit service started by systemd) passes it.
export function invokeIn(cwd) {
  return (file, args, options = {}) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete env.GH_REPO;
    return execFileSync(file, args, {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 8 * 1024 * 1024, env,
      ...(cwd ? { cwd } : {}), ...(options.input === undefined ? {} : { input: options.input }),
    }).trim();
  };
}
const defaultInvoke = invokeIn(null);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// invoke(file, args, { input? }) 同 batch-io.mjs 的写法（同步或返回 Promise 都行），可注入；测试注入内存里的假接口。
export function openBoardIo(invoke = defaultInvoke, { sleep = wait, random = Math.random, newOpId = randomUUID } = {}) {
  const slug = 'repos/{owner}/{repo}';
  const run = async (file, args, input) => invoke(file, args, input === undefined ? undefined : { input });
  const json = async (args, input) => JSON.parse(await run('gh', args, input));
  const classify = (error, fallback) => {
    const status = httpStatus(error);
    if (status === 401 || status === 403) return new BoardPermissionError();
    if (status === 422) return new BoardRuleError();
    return fallback ?? new BoardReadError();
  };

  async function read() {
    let text;
    try {
      text = await run('gh', ['api', slug + '/contents/' + BOARD_FILE + '?ref=' + BOARD_BRANCH]);
    } catch (error) {
      const status = httpStatus(error);
      if (status === 404) return { board: emptyBoard(), sha: null, exists: false };
      if (status === 401 || status === 403) throw new BoardPermissionError();
      throw new BoardReadError();
    }
    let data;
    let board;
    try {
      data = JSON.parse(text);
      if (data?.encoding !== 'base64' || typeof data.content !== 'string' || typeof data.sha !== 'string') throw new Error('shape');
      board = JSON.parse(Buffer.from(data.content.replace(/\s/g, ''), 'base64').toString('utf8'));
    } catch {
      throw new BoardFormatError();
    }
    return { board: validateBoard(board), sha: data.sha, exists: true };
  }

  // 第一次写的时候才建 ops-board 分支（只读命令从不建）。别人刚建好（Reference already exists）当作成功。
  async function init() {
    try {
      await run('gh', ['api', slug]);
    } catch (error) {
      throw classify(error);
    }
    const body = JSON.stringify(emptyBoard(), null, 2) + '\n';
    let created;
    try {
      const blob = await json(['api', '--method', 'POST', slug + '/git/blobs', '-f', 'content=' + body, '-f', 'encoding=utf-8']);
      const tree = await json(['api', '--method', 'POST', slug + '/git/trees', '--input', '-'],
        JSON.stringify({ tree: [{ path: BOARD_FILE, mode: '100644', type: 'blob', sha: blob.sha }] }));
      created = await json(['api', '--method', 'POST', slug + '/git/commits', '--input', '-'],
        JSON.stringify({ message: 'ops-board: create the claim board', tree: tree.sha, parents: [] }));
    } catch (error) {
      throw classify(error);
    }
    try {
      await json(['api', '--method', 'POST', slug + '/git/refs', '--input', '-'],
        JSON.stringify({ ref: 'refs/heads/' + BOARD_BRANCH, sha: created.sha }));
    } catch (error) {
      if (httpStatus(error) === 422 && /Reference already exists/i.test(String(error?.stderr ?? '') + String(error?.message ?? ''))) return;
      throw classify(error);
    }
  }

  // 'ok' | 'conflict' | 'unknown'。sha 为 null 时不带 -f sha=（文件还不存在时建文件）。
  async function write(board, sha, opId) {
    const content = Buffer.from(JSON.stringify(board, null, 2) + '\n', 'utf8').toString('base64');
    const args = ['api', '--method', 'PUT', slug + '/contents/' + BOARD_FILE, '-f', 'message=ops-board: ' + opId,
      '-f', 'content=' + content, ...(sha ? ['-f', 'sha=' + sha] : []), '-f', 'branch=' + BOARD_BRANCH];
    try {
      await run('gh', args);
      return 'ok';
    } catch (error) {
      const status = httpStatus(error);
      const text = String(error?.stderr ?? '') + '\n' + String(error?.message ?? '');
      if (status === 409 || (status === 422 && /does not match/i.test(text))) return 'conflict';
      if (status === 401 || status === 403) throw new BoardPermissionError();
      if (status === 422) throw new BoardRuleError();
      if (status === 404) throw new BoardReadError();
      return 'unknown';
    }
  }

  // mutate(board) → { board?, result }：没有 board 表示不用改。两个写入者同时改，GitHub 只接受基于最新 SHA 的那一次，
  // 另一次读到新内容后按新内容重新判定；冲突时随机等一会儿重来，最多重来 6 次。
  async function update(mutate) {
    for (let attempt = 0; attempt <= 6; attempt++) {
      let state = await read();
      if (!state.exists) {
        await init();
        state = await read();
      }
      const outcome = await mutate(structuredClone(state.board), state);
      if (!outcome?.board) return { result: outcome?.result, wrote: false };
      const opId = newOpId();
      const next = { ...outcome.board, lastOp: opId };
      let verdict = await write(next, state.exists ? state.sha : null, opId);
      if (verdict === 'unknown') {
        // 超时或没有状态码：写进去了没有？重读，lastOp 是本次操作编号就是成功了，否则按冲突重来。
        const again = await read();
        verdict = again.exists && again.board.lastOp === opId ? 'ok' : 'conflict';
      }
      if (verdict === 'ok') return { result: outcome.result, wrote: true, board: next };
      if (attempt < 6) await sleep(200 + Math.floor(random() * 600));
    }
    throw new BoardBusyError();
  }

  async function remoteNumbers(id) {
    let text;
    try {
      text = await run('git', ['ls-remote', 'origin', 'refs/heads/fix/' + id + '-*']);
    } catch {
      throw new BoardReadError('git ls-remote origin failed');
    }
    const pattern = new RegExp('^refs/heads/fix/' + id.replace(/[^a-z0-9-]/g, '') + '-([0-9]+)$');
    return text.split('\n').map(line => pattern.exec(line.split('\t')[1] ?? '')?.[1]).filter(Boolean).map(Number);
  }

  async function remoteHead(branch) {
    let text;
    try {
      text = await run('git', ['ls-remote', 'origin', 'refs/heads/' + branch]);
    } catch {
      throw new BoardReadError('git ls-remote origin failed');
    }
    const line = text.split('\n').find(entry => entry.endsWith('\trefs/heads/' + branch));
    const sha = line?.split('\t')[0];
    return sha40.test(sha ?? '') ? sha : null;
  }

  // 'created' | 'exists'
  async function createBranch(branch, sha) {
    try {
      await json(['api', '--method', 'POST', slug + '/git/refs', '--input', '-'], JSON.stringify({ ref: 'refs/heads/' + branch, sha }));
      return 'created';
    } catch (error) {
      if (httpStatus(error) === 422 && /Reference already exists/i.test(String(error?.stderr ?? '') + String(error?.message ?? ''))) return 'exists';
      throw classify(error);
    }
  }

  async function openPrs(branch) {
    try {
      return await json(['pr', 'list', '--head', branch, '--state', 'open', '--limit', '5', '--json', 'number']);
    } catch {
      throw new BoardReadError('gh pr list failed');
    }
  }

  // 远端分支头的提交时间：{ sha, at } 或 null（远端没有这个分支）。
  async function remoteHeadTime(branch) {
    const sha = await remoteHead(branch);
    if (sha === null) return null;
    try {
      const commit = await json(['api', slug + '/commits/' + sha]);
      const at = commit?.commit?.committer?.date ?? commit?.commit?.author?.date;
      if (!isTime(at)) throw new Error('no date');
      return { sha, at };
    } catch {
      throw new BoardReadError('Could not read the commit time of ' + branch);
    }
  }

  return { read, init, write, update, remoteNumbers, remoteHead, createBranch, openPrs, remoteHeadTime };
}

// ───────── 命令行 ─────────

class UsageError extends Error {}

const commandOptions = {
  claim: { value: ['--kind', '--module', '--branch', '--holder', '--ref', '--paths', '--lease-min'], flag: [] },
  heartbeat: { value: ['--id', '--lease-min'], flag: [] },
  release: { value: ['--id', '--reason'], flag: [] },
  reap: { value: ['--id'], flag: [] },
  list: { value: [], flag: ['--json'] },
  count: { value: [], flag: ['--json'] },
  'lock-merge': { value: ['--base', '--pr', '--holder', '--head'], flag: [] },
  'check-lock': { value: ['--base', '--token'], flag: [] },
  'unlock-merge': { value: ['--base', '--token'], flag: [] },
};

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = commandOptions[command];
  if (!spec) throw new UsageError('Usage: claim.mjs claim|heartbeat|release|reap|list|count|lock-merge|check-lock|unlock-merge …');
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (spec.flag.includes(arg)) {
      opts[arg.slice(2)] = true;
    } else if (spec.value.includes(arg)) {
      const value = rest[++i];
      if (value === undefined || (value.startsWith('--') && arg !== '--reason')) throw new UsageError(arg + ' needs a value');
      if (Object.hasOwn(opts, arg.slice(2))) throw new UsageError(arg + ' was given twice');
      opts[arg.slice(2)] = value;
    } else {
      throw new UsageError('Unknown argument ' + arg);
    }
  }
  return { command, opts };
}

const positiveInt = (text, name) => {
  if (!/^[1-9][0-9]{0,8}$/.test(text ?? '')) throw new UsageError(name + ' must be a positive integer');
  return Number(text);
};

async function defaultReadDelivery() {
  const { deliveryBase } = await import(new URL('./delivery-base.mjs', import.meta.url).href);
  return deliveryBase({ root: process.cwd() });
}

const clip = text => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 300);

// 返回退出码。io、readDelivery、now、env、out、err 都可注入。
export async function main(argv, {
  io = null, env = process.env, now = () => new Date().toISOString(),
  readDelivery = defaultReadDelivery, out = text => process.stdout.write(text), err = text => process.stderr.write(text),
  newId = newClaimId, newLockToken = newToken,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(error.message + '\n');
    return 2;
  }
  const { command, opts } = parsed;
  const board = io ?? openBoardIo();
  const stamp = now();
  const tierOf = async () => {
    try {
      const found = await readDelivery();
      if (!['main', 'integration'].includes(found?.base)) throw new Error('no delivery branch');
      return found;
    } catch {
      throw new BoardError('tier', 'The development tier could not be read from main');
    }
  };
  try {
    return await run(command, opts);
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message + '\n');
      return 2;
    }
    if (error instanceof BoardError) {
      err(error.kind + '\n' + clip(error.message) + '\n');
      return 1;
    }
    throw error;
  }

  async function run(name, o) {
    if (name === 'claim') return claim(o);
    if ((name === 'heartbeat' || name === 'release') && !o.id) throw new UsageError(name + ' needs --id');
    if (name === 'heartbeat') {
      const lease = o['lease-min'] === undefined ? DEFAULT_LEASE_MIN : positiveInt(o['lease-min'], '--lease-min');
      const { result } = await board.update(current => {
        const verdict = decideHeartbeat(current, o.id, stamp, lease);
        return verdict.ok && verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
      });
      if (!result.ok && result.code === 'usage') throw new UsageError(result.detail);
      if (!result.ok) {
        err('missing\n' + result.detail + '\n');
        return 1;
      }
      out(JSON.stringify({ claimId: o.id, expiresAt: result.claim.expiresAt, renewed: result.changed }) + '\n');
      return 0;
    }
    if (name === 'release') {
      const { result } = await board.update(current => {
        const verdict = decideRelease(current, o.id, stamp, o.reason ?? '');
        return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
      });
      out(JSON.stringify({ claimId: o.id, released: !result.already }) + '\n');
      return 0;
    }
    if (name === 'reap') return reap(o);
    if (name === 'list') {
      const state = await board.read();
      if (!state.exists) {
        out(o.json ? JSON.stringify({ exists: false, claims: [] }) + '\n' : '看板还没建，没有认领\n');
        return 0;
      }
      if (o.json) {
        out(JSON.stringify({ exists: true, claims: state.board.claims, mergeLocks: state.board.mergeLocks }) + '\n');
        return 0;
      }
      if (state.board.claims.length === 0) out('没有认领\n');
      for (const item of state.board.claims) {
        out([item.id, item.kind, item.module, item.branch, item.holder, '到期 ' + item.expiresAt + (expired(item, stamp) ? '（已过期，未释放）' : '')].join('  ') + '\n');
      }
      return 0;
    }
    if (name === 'count') {
      const { tier } = await tierOf();
      const state = await board.read();
      const counted = countWriters(state.board, stamp, { cap: effectiveCap(tier, env) });
      out(o.json ? JSON.stringify(counted) + '\n' : '写入者 ' + counted.used + '/' + counted.cap + '，过期未释放 ' + counted.stale + '\n');
      return 0;
    }
    if (name === 'lock-merge') return lockMerge(o);
    if (name === 'check-lock') {
      if (!LOCK_BASES.includes(o.base) || !o.token) throw new UsageError('check-lock needs --base integration|main and --token');
      const state = await board.read();
      return checkLock(state.board, o.base, o.token, stamp) ? 0 : 3;
    }
    if (name === 'unlock-merge') {
      if (!LOCK_BASES.includes(o.base) || !o.token) throw new UsageError('unlock-merge needs --base integration|main and --token');
      await board.update(current => {
        const verdict = decideUnlock(current, o.base, o.token);
        return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
      });
      return 0;
    }
    throw new UsageError('Unknown command');
  }

  async function claim(o) {
    if (!o.kind || !o.holder) throw new UsageError('claim needs --kind and --holder');
    const leaseMin = o['lease-min'] === undefined ? DEFAULT_LEASE_MIN : positiveInt(o['lease-min'], '--lease-min');
    const request = {
      kind: o.kind, module: o.module, branch: o.branch, holder: o.holder, ref: o.ref,
      paths: o.paths ? o.paths.split(',').map(item => item.trim()).filter(Boolean) : [], leaseMin,
    };
    // 先在内存里按同样的规则检查用法，免得用法错的请求去读看板。
    const trial = decideClaim(emptyBoard(), request, stamp, { cap: MAX_WRITERS, newId });
    if (!trial.ok && trial.code === 'usage') throw new UsageError(trial.detail);
    const { base, tier } = await tierOf();
    const cap = effectiveCap(tier, env);
    const cezar = o.holder.startsWith('cezar:');
    const makesBranch = o.kind === 'fix' && !cezar;
    let baseSha = null;
    if (!cezar) {
      baseSha = await board.remoteHead(base).catch(error => {
        if (makesBranch) throw error;
        return null;
      });
      if (makesBranch && baseSha === null) throw new BoardReadError('origin/' + base + ' was not found');
    }
    request.base = baseSha;
    for (let round = 0; round < 3; round++) {
      const numbers = o.kind === 'fix' ? await board.remoteNumbers(o.module) : [];
      const { result } = await board.update(current => {
        const verdict = decideClaim(current, request, stamp, { cap, remoteNumbers: numbers, newId });
        return verdict.ok && verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
      });
      if (!result.ok) {
        if (result.code === 'usage') throw new UsageError(result.detail);
        const text = result.code === 'held' ? 'held: ' + result.detail.holder + ' holds ' + o.module + ' until ' + result.detail.expiresAt
          : result.code === 'stale' ? 'stale: the claim of ' + result.detail.holder + ' expired without a release; run claim.mjs reap --id ' + result.detail.id
            : 'cap: ' + result.detail.used + ' of ' + result.detail.cap + ' writers are already claimed';
        err(text + '\n');
        return 3;
      }
      const item = result.claim;
      if (makesBranch) {
        const created = await board.createBranch(item.branch, baseSha);
        if (created === 'exists' && !result.reused) {
          // 看板之外有人建了同名分支：释放这条，序号加一重来。
          await board.update(current => {
            const verdict = decideRelease(current, item.id, stamp, 'branch name already taken');
            return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
          });
          continue;
        }
      }
      out(JSON.stringify({ claimId: item.id, branch: item.branch, base: item.base, expiresAt: item.expiresAt, reused: result.reused }) + '\n');
      return 0;
    }
    throw new BoardRuleError('The branch name kept being taken outside the board; try again');
  }

  async function reap(o) {
    if (!o.id) throw new UsageError('reap needs --id');
    const state = await board.read();
    const item = state.board.claims.find(entry => entry.id === o.id);
    if (!item) {
      out(JSON.stringify({ claimId: o.id, released: false, already: true }) + '\n');
      return 0;
    }
    if (!expired(item, stamp)) {
      err('not expired: ' + o.id + ' still holds ' + item.module + ' until ' + item.expiresAt + '\n');
      return 1;
    }
    const prs = await board.openPrs(item.branch);
    if (Array.isArray(prs) && prs.length > 0) {
      err('需对账：' + item.branch + ' 上还有开放的 PR #' + prs[0].number + '，先弄清它再放开\n');
      return 1;
    }
    const head = await board.remoteHeadTime(item.branch);
    if (head !== null && Date.parse(head.at) >= Date.parse(item.heartbeatAt)) {
      err('需对账：远端分支 ' + item.branch + ' 在最后一次心跳之后还有新提交（' + head.at + '）\n');
      return 1;
    }
    await board.update(current => {
      const verdict = decideRelease(current, o.id, stamp, 'reaped');
      return verdict.changed ? { board: verdict.board, result: verdict } : { result: verdict };
    });
    out(JSON.stringify({ claimId: o.id, released: true, reason: 'reaped' }) + '\n');
    return 0;
  }

  async function lockMerge(o) {
    if (!LOCK_BASES.includes(o.base) || !o.holder || !sha40.test(o.head ?? '')) throw new UsageError('lock-merge needs --base integration|main, --pr, --holder and --head <40 hex>');
    const pr = positiveInt(o.pr, '--pr');
    const { result } = await board.update(current => {
      const verdict = decideLock(current, o.base, { pr, holder: o.holder, headSha: o.head }, stamp, { newToken: newLockToken });
      return verdict.ok ? { board: verdict.board, result: verdict } : { result: verdict };
    });
    if (!result.ok) {
      if (result.code === 'usage') throw new UsageError(result.detail);
      err('busy: ' + result.holder + ' holds the merge lock of ' + o.base + ' until ' + result.expiresAt + '\n');
      return 3;
    }
    out(result.token + '\n');
    return 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
