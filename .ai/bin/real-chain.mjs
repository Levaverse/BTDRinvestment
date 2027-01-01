// 用法：node .ai/bin/real-chain.mjs --sha <受测提交 40 位> --pilot-pr <试点 PR 编号> [--via manual-test] [--allow-secret <密钥名>]...
//       node .ai/bin/real-chain.mjs --prepare <受测提交 40 位> [--via manual-test]
//   --prepare：在联调分支上做一个"包装提交"再推上去：内容（树）与受测提交一模一样，父提交是联调分支原来的头和受测提交，不用强推。
//   联调分支因此永远不和 integration 停在同一个提交上：Vercel 每推一次都部署，这个部署不会被当成 integration 的集成 e2e，
//   按这个提交号也只找得到联调分支的部署。再运行一次就再部署一次。
// E3 的"最小真实链路"运行器（标准、高保障档）：在仓库根目录运行（需要 gh 已登录），只读 GitHub，只对核验过的联调分支部署发 HTTP 请求。
// 顺序：参数与输出目录核对 → 机械前提（集成头、试点 PR、计划里的"最小真实链路"一节、联调分支部署核验、凭据、适配器文件、版本）
// 全部通过才发第一个业务请求 → 从受测提交取出地基交付的适配器，放进没有密钥环境的子进程 → 逐项判定（查询走地基端点 /api/debug/real-chain）
// → 证据只写白名单字段到 local/e3/real-chain-<sha>-<runId>.json，打印摘要行。
// 退出码 0：全部通过或计划写明不适用；1：有失败项；2：参数、前提或输出目录不满足（打印 PRECHECK <原因>），没有发业务请求。
// 适配器拿到的 ctx：ctx.runId；await ctx.request(path, { method, headers, body }) → { status, headers, text(), json() }（text、json 返回 Promise）；
// await ctx.secret(name)（name 必须在适配器导出的 secrets 里，而且在固定允许列表里：默认只有 CALLBACK_SIGNING_SECRET，别的名字要你在命令行用 --allow-secret <名> 点名；
// 值来自 .env.local）；ctx.newSession() → Cookie 表为空的新 ctx（相当于换个浏览器）。
// 适配器在 Node 权限模型（--permission）的子进程里运行：只能读自己的目录、临时目录和运行器脚本，读不到 .env.local 与工作区其余部分，不能写别处、不能起子进程；
// Node 24 没有网络权限开关，所以联网只做到"尽力封"（去掉 fetch、拦下网络类内置模块），残留限制见 runIsolated 上的注释。
// 导入本文件没有副作用；外部调用都经可注入的参数，命令行入口用 pathToFileURL 判断。
import { readDotenv } from './dotenv.mjs';
import { execFileSync, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import * as moduleApi from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { MIGRATIONS_DIR } from '../../.github/scripts/change-classes.mjs';
import { previewConfigFromEnv, validateDeployment } from '../../.github/scripts/preview-evidence.mjs';
import { openForge } from './batch-io.mjs';
import { main as integrationHeadMain } from './integration-head.mjs';

const SHA = /^[0-9a-f]{40}$/;
const VIA = /^[a-z0-9][a-z0-9._-]{0,60}$/;
const PROTECTED_VIA = /^(?:main|master|integration|production|stage-0(?:-.*)?|release.*)$/;
const ID = /^[A-Za-z0-9._:-]{1,80}$/;
const NAME = /^[A-Za-z0-9._-]{1,60}$/;
const SESSION = /^[A-Za-z0-9._-]{1,60}$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
// 适配器的 secrets 只能点这个固定列表里的名字（E3 约定的回调签名密钥）；别的测试密钥要运行者在命令行用 --allow-secret <名> 逐个点名，
// 适配器自己说了不算。令牌、放行密钥和平台变量永远不给适配器。
export const ADAPTER_SECRETS = Object.freeze(['CALLBACK_SIGNING_SECRET']);
const NEVER_SECRET = /^(REAL_CHAIN_|VERCEL_|GITHUB_|GH_|NEXT_PUBLIC_|SUPABASE_)|^(PATH|HOME|USERPROFILE)$/;
const MODULE_BRANCH = /^module\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/;
const TOKEN_HEADER = 'x-real-chain-token';
const ENDPOINT = '/api/debug/real-chain';
const MAX_BODY = 110 * 1024 * 1024;
const MAX_RESPONSE = 20 * 1024 * 1024;
const SECRET_LOOKING = /(sk|rk|pk)_(live|test)_|gh[pousr]_|github_pat_|eyJ[A-Za-z0-9_-]{10,}\.|-----BEGIN/;
const CONTRACT = ['sendCallback', 'upload', 'triggerFailure', 'externalRoundtrip', 'readBack'];
export const DEFAULT_TIMING = { pollMs: 3000, pollMaxMs: 60000, settleMs: 10000, callMs: 120000 };
const USAGE = 'Usage: real-chain.mjs --sha <40 hex> --pilot-pr <number> [--via <branch>] [--allow-secret <NAME>]...\n       real-chain.mjs --prepare <40 hex> [--via <branch>]';

const safeToken = (value) => String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
const safeCode = (value) => String(value ?? '').replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 80);
const oneLine = (value, max = 200) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max);

// ───────────────────────── 计划里的"最小真实链路"一节 ─────────────────────────

const PLAN_KEYS = ['callback', 'upload', 'failure', 'external', 'topology'];

// 找恰为 `## 最小真实链路` 的标题行，读到下一个 `## ` 为止；五个键各恰好一行。值以"做"（单独一个字，或"做；"后接说明）为需要；
// "不适用：" 后至少 4 个字为不适用；其余写法为无效。返回 { callback, upload, failure, external, topology } 或 { error: 'missing' | 'invalid:<键>' }。
export function parsePlanSection(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex((line) => line === '## 最小真实链路');
  if (start < 0) return { error: 'missing' };
  let end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  if (end < 0) end = lines.length;
  const found = new Map();
  for (const line of lines.slice(start + 1, end)) {
    const match = /^- (callback|upload|failure|external|topology)：(.+)$/.exec(line);
    if (match) found.set(match[1], [...(found.get(match[1]) ?? []), match[2]]);
  }
  const out = {};
  for (const key of PLAN_KEYS) {
    const values = found.get(key);
    if (!values || values.length !== 1) return { error: 'invalid:' + key };
    const value = values[0];
    const entry = { need: false, reason: '' };
    if (value === '做' || value.startsWith('做；')) {
      entry.need = true;
      const parts = value.split('；').slice(1).map((part) => part.trim());
      if (key === 'upload') {
        const bytes = parts.map((part) => /^下限 (\d+) 字节$/.exec(part)).find(Boolean);
        const minBytes = bytes ? Number(bytes[1]) : 0;
        if (!Number.isSafeInteger(minBytes) || minBytes < 1 || minBytes > 104857600) return { error: 'invalid:upload' };
        entry.minBytes = minBytes;
        entry.mime = parts.map((part) => /^类型 (\S+)$/.exec(part)).find(Boolean)?.[1] ?? null;
        entry.method = parts.map((part) => /^方式 (经应用|直传)$/.exec(part)).find(Boolean)?.[1] ?? null;
      }
      if (key === 'external') {
        const provider = parts.map((part) => /^服务 (.+)$/.exec(part)).find(Boolean)?.[1]?.trim();
        if (!provider) return { error: 'invalid:external' };
        entry.provider = provider;
      }
    } else if (value.startsWith('不适用：') && [...value.slice(4).trim()].length >= 4) {
      entry.reason = oneLine(value.slice(4).trim());
    } else {
      return { error: 'invalid:' + key };
    }
    out[key] = entry;
  }
  return out;
}

// ───────────────────────── 合成素材 ─────────────────────────

function crc32(buffer) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// 合法 PNG（8 位 RGB，宽 1024）；像素来自固定的线性同余序列，同一 seed 逐字节相同；IDAT 不压缩，所以体积不小于 minBytes。
export function synthPng(minBytes, seed = 1) {
  if (!Number.isSafeInteger(minBytes) || minBytes < 1 || minBytes > 104857600) throw new Error('synthPng needs 1 to 104857600 bytes');
  const width = 1024;
  const height = Math.ceil(minBytes / (width * 3 + 1)) + 1;
  const raw = Buffer.alloc(height * (1 + width * 3));
  let x = seed >>> 0;
  for (let row = 0; row < height; row += 1) {
    const base = row * (1 + width * 3);
    raw[base] = 0;
    for (let index = 1; index <= width * 3; index += 1) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      raw[base + index] = x >>> 24;
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ───────────────────────── HTTP 与适配器的 ctx ─────────────────────────

// 适配器自己带的这些头一律丢掉：放行头与令牌只由运行器加。
const ADAPTER_FORBIDDEN_HEADERS = new Set(['host', 'cookie', 'content-length', 'connection', 'transfer-encoding', 'x-vercel-protection-bypass', TOKEN_HEADER]);

function checkPath(path) {
  if (typeof path !== 'string' || !/^\/(?!\/)[^\s\u0000-\u001f\u007f\\]*$/.test(path)) throw new Error('A request path must start with a single / and have no spaces');
}

function bodyLength(body) {
  if (body === undefined) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  throw new Error('A request body must be a string or bytes');
}

function withoutForbidden(headers) {
  const kept = {};
  for (const [key, value] of Object.entries(headers ?? {})) if (!ADAPTER_FORBIDDEN_HEADERS.has(String(key).toLowerCase())) kept[key] = value;
  return kept;
}

// 只发往 origin；不跟随重定向；30 秒超时；按会话保存 Cookie；有放行密钥时加放行头。返回 { status, headers, body: Buffer }。
export function createHttp({ origin, bypass, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  const base = new URL(origin);
  const jars = new Map();
  return async function http({ path, method = 'GET', headers = {}, body, session = 'main' }) {
    checkPath(path);
    if (!SESSION.test(session)) throw new Error('Invalid session name');
    if (bodyLength(body) > MAX_BODY) throw new Error('The request body is too large');
    const sent = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
      const lower = String(key).toLowerCase();
      if (['host', 'cookie', 'content-length', 'connection', 'transfer-encoding', 'x-vercel-protection-bypass'].includes(lower)) continue;
      sent[lower] = String(value);
    }
    if (bypass) sent['x-vercel-protection-bypass'] = bypass;
    const jar = jars.get(session) ?? new Map();
    jars.set(session, jar);
    const cookie = [...jar].map(([name, value]) => name + '=' + value).join('; ');
    if (cookie) sent.cookie = cookie;
    const url = new URL(path, base.origin + '/');
    if (url.origin !== base.origin) throw new Error('The request would leave the verified origin');
    const response = await fetchImpl(url.href, { method, headers: sent, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair, ...attributes] = line.split(';');
      const at = pair.indexOf('=');
      if (at < 1) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const expired = attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute));
      if (expired || value === '') jar.delete(name);
      else jar.set(name, value);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_RESPONSE) throw new Error('The response is too large');
    return { status: response.status, headers: Object.fromEntries(response.headers), body: bytes };
  };
}

const wrapResponse = (response) => ({
  status: response.status,
  headers: response.headers,
  text: async () => Buffer.from(response.body).toString('utf8'),
  json: async () => JSON.parse(Buffer.from(response.body).toString('utf8')),
});

// 进程内的 ctx 工厂（测试与运行器自己用）：请求经 http，密钥经 readSecret，只有 declared 里点名的才给。ctx.request 与 ctx.secret 都返回 Promise。
export function makeCtxFactory({ http, declared = [], readSecret }) {
  let counter = 0;
  const build = (runId, session) => ({
    runId,
    sessionId: session,
    async request(path, init = {}) {
      return wrapResponse(await http({ path, method: init.method ?? 'GET', headers: withoutForbidden(init.headers), body: init.body, session }));
    },
    newSession() {
      counter += 1;
      return build(runId, 'n' + counter);
    },
    async secret(name) {
      if (!declared.includes(name)) throw new Error('secret not declared: ' + name);
      const value = readSecret(name);
      if (typeof value !== 'string' || value === '') throw new Error('secret missing: ' + name);
      return value;
    },
  });
  return (runId) => build(runId, 'main');
}

// 把终端输出里的密钥与主机名遮掉：点名的密钥值、令牌、放行密钥 → ***，预览主机 → <preview>，中转主机 → <relay>。
export function makeRedactor({ secrets = [], previewHost, relayHosts = [] } = {}) {
  const pairs = [];
  for (const value of secrets) if (typeof value === 'string' && value !== '') pairs.push([value, '***']);
  const hosts = (host, label) => {
    if (!host) return;
    pairs.push([host, label]);
    const name = host.replace(/:\d+$/, '');
    if (name !== host) pairs.push([name, label]);
  };
  hosts(previewHost, '<preview>');
  for (const host of relayHosts) hosts(host, '<relay>');
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text) => pairs.reduce((out, [from, to]) => out.split(from).join(to), String(text ?? ''));
}

// ───────────────────────── 逐项判定 ─────────────────────────

class CheckFail extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// 拓扑夹具的格式：缺 version、cases 为空、entry 取值不对、有 relay 例而 relayOrigin 不是 https: 或等于 PRODUCTION_ORIGIN、没有任何拒绝例 → 'fixture-invalid'。
function validateTopology(fixture, productionOrigin) {
  const bad = 'fixture-invalid';
  if (!fixture || typeof fixture !== 'object' || fixture.version !== 1 || !Array.isArray(fixture.cases) || fixture.cases.length === 0 || fixture.cases.length > 50) return bad;
  const names = new Set();
  let refusal = false;
  let relay = false;
  for (const item of fixture.cases) {
    if (!item || typeof item !== 'object' || !NAME.test(item.name ?? '') || names.has(item.name)) return bad;
    names.add(item.name);
    if (item.entry !== 'direct' && item.entry !== 'relay') return bad;
    if (item.entry === 'relay') relay = true;
    const headers = item.headers ?? {};
    if (typeof headers !== 'object' || Array.isArray(headers) || Object.keys(headers).length > 20 ||
      Object.entries(headers).some(([key, value]) => !/^[A-Za-z0-9-]{1,60}$/.test(key) || typeof value !== 'string' || value.length > 300)) return bad;
    const expect = item.expect;
    if (!expect || typeof expect !== 'object') return bad;
    if (expect.status !== undefined && !(Number.isInteger(expect.status) && expect.status >= 100 && expect.status <= 599)) return bad;
    if (expect.echo !== undefined && (typeof expect.echo !== 'object' || expect.echo === null || Array.isArray(expect.echo))) return bad;
    if (expect.echo?.trusted === false || (expect.status ?? 200) >= 400) refusal = true;
  }
  if (!refusal) return bad;
  if (relay) {
    let url;
    try {
      url = new URL(fixture.relayOrigin);
    } catch {
      return bad;
    }
    if (url.protocol !== 'https:' || url.username || url.password) return bad;
    if (productionOrigin) {
      try {
        if (url.origin === new URL(productionOrigin).origin) return bad;
      } catch {
        return bad;
      }
    }
  }
  return null;
}

export function makeRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return 'rc' + stamp + randomBytes(2).toString('hex');
}

// adapter：{ secrets, sendCallback, upload, triggerFailure, externalRoundtrip, readBack }（进程内的模块，或子进程代理）；
// ctxFactory(runId) → ctx；http 是查询与版本核对用的 http（带放行头，令牌由本函数加）；topology = { fixture, productionOrigin, httpFor(origin, { bypass }) }。
export async function runChain({ adapter, plan, http, ctxFactory, timing = {}, runId = makeRunId(), token = '', log = () => {}, redact = (text) => text, topology = null }) {
  const time = { ...DEFAULT_TIMING, ...timing };
  const ctx = ctxFactory(runId);
  const results = [];
  const add = (check, verdict, code = null, ids = [], naReason = null) => {
    results.push({ check, verdict, code, ids: ids.filter((id) => ID.test(id)), naReason });
  };
  const pass = (check, ids = []) => add(check, 'pass', null, ids);
  const fail = (check, code, ids = []) => add(check, 'fail', safeCode(code), ids);
  const na = (check, reason) => add(check, 'n/a', null, [], oneLine(reason));
  const blocked = (check) => fail(check, 'prerequisite-failed');

  const call = async (fn, arg, fresh = false) => {
    if (typeof adapter?.[fn] !== 'function') throw new CheckFail('adapter-missing:' + fn);
    try {
      return await adapter[fn](fresh ? ctx.newSession() : ctx, arg);
    } catch (error) {
      log('adapter-error:' + fn + ': ' + redact(oneLine(error?.message ?? error, 300)));
      throw new CheckFail('adapter-error:' + fn);
    }
  };
  const lookup = async (kind, id) => {
    const response = await http({ path: ENDPOINT + '?op=lookup&kind=' + kind + '&id=' + encodeURIComponent(id), headers: { [TOKEN_HEADER]: token }, session: 'runner' });
    if (response.status !== 200) throw new CheckFail('lookup-failed:' + response.status);
    try {
      const data = JSON.parse(response.body.toString('utf8'));
      if (data && typeof data === 'object') return data;
    } catch {
      // fall through
    }
    throw new CheckFail('lookup-invalid');
  };
  const poll = async (read, done) => {
    const end = Date.now() + time.pollMaxMs;
    for (;;) {
      const value = await read();
      if (done(value) || Date.now() >= end) return value;
      await sleep(time.pollMs);
    }
  };
  const run = async (check, body) => {
    try {
      await body();
    } catch (error) {
      if (error instanceof CheckFail) fail(check, error.code);
      else {
        log('internal error in ' + check + ': ' + redact(oneLine(error?.message ?? error, 300)));
        fail(check, 'runner-error');
      }
    }
  };
  const state = {};

  // 0 endpoint：不带令牌拿不到东西；从没创建过的编号查不到
  await run('endpoint', async () => {
    const open = await http({ path: ENDPOINT + '?op=revision', session: 'runner' });
    if (![401, 403, 404].includes(open.status)) return void fail('endpoint', 'endpoint-unauthenticated:' + open.status);
    if ((await lookup('callback', runId + '-never')).found !== false) return void fail('endpoint', 'lookup-always-true');
    return void pass('endpoint');
  });
  const endpointOk = results.at(-1).verdict === 'pass';

  // 1 callback-signature、2 callback-dedupe
  const cb1 = runId + '-cb1';
  const cbBad = runId + '-cb-bad';
  if (!plan.callback.need) {
    na('callback-signature', plan.callback.reason);
    na('callback-dedupe', plan.callback.reason);
  } else if (!endpointOk) {
    blocked('callback-signature');
    blocked('callback-dedupe');
  } else {
    await run('callback-signature', async () => {
      const ids = [cb1, cbBad];
      if ((await lookup('callback', cb1)).found !== false) throw new CheckFail('lookup-always-true');
      const a = await call('sendCallback', { eventId: cb1, valid: true });
      const b = await call('sendCallback', { eventId: cbBad, valid: false });
      const sa = Number(a?.status);
      const sb = Number(b?.status);
      if (!(sa >= 200 && sa < 300)) return void fail('callback-signature', 'valid-rejected:' + safeToken(a?.status), ids);
      if (![400, 401, 403].includes(sb)) return void fail('callback-signature', 'invalid-accepted:' + safeToken(b?.status), ids);
      const seen = await poll(() => lookup('callback', cb1), (data) => data.found === true);
      if (seen.found !== true) return void fail('callback-signature', 'valid-not-recorded', ids);
      if ((await lookup('callback', cbBad)).found !== false) return void fail('callback-signature', 'invalid-recorded', ids);
      state.callbackOk = true;
      return void pass('callback-signature', ids);
    });
    if (!state.callbackOk) blocked('callback-dedupe');
    else {
      await run('callback-dedupe', async () => {
        const c = await call('sendCallback', { eventId: cb1, valid: true });
        const status = Number(c?.status);
        if (!((status >= 200 && status < 300) || status === 409)) return void fail('callback-dedupe', 'redelivery-status:' + safeToken(c?.status), [cb1]);
        await sleep(time.settleMs);
        const data = await lookup('callback', cb1);
        if (data.count !== 1) return void fail('callback-dedupe', 'count:' + safeToken(data.count), [cb1]);
        return void pass('callback-dedupe', [cb1]);
      });
    }
  }

  // 3 upload-real-size
  if (!plan.upload.need) na('upload-real-size', plan.upload.reason);
  else if (!endpointOk) blocked('upload-real-size');
  else {
    await run('upload-real-size', async () => {
      const bytes = synthPng(plan.upload.minBytes);
      const u = await call('upload', { bytes, mime: 'image/png', name: runId + '.png' });
      const status = Number(u?.status);
      if (!(status >= 200 && status < 300)) return void fail('upload-real-size', 'upload-status:' + safeToken(u?.status));
      if (typeof u?.id !== 'string' || !ID.test(u.id)) return void fail('upload-real-size', 'upload-id');
      if (!(Number(u.sentBytes) >= plan.upload.minBytes)) return void fail('upload-real-size', 'sent-too-small', [u.id]);
      const data = await poll(() => lookup('upload', u.id), (value) => value.found === true);
      if (data.found !== true) return void fail('upload-real-size', 'upload-missing', [u.id]);
      if (!(Number(data.bytes) >= plan.upload.minBytes)) return void fail('upload-real-size', 'stored-too-small', [u.id]);
      state.uploadId = u.id;
      return void pass('upload-real-size', [u.id]);
    });
  }

  // 4 failure-lookup
  if (!plan.failure.need) na('failure-lookup', plan.failure.reason);
  else if (!endpointOk) blocked('failure-lookup');
  else {
    await run('failure-lookup', async () => {
      const f = await call('triggerFailure', { runId });
      if (typeof f?.id !== 'string' || !ID.test(f.id)) return void fail('failure-lookup', 'failure-id');
      const data = await poll(() => lookup('failure', f.id), (value) => value.found === true);
      if (data.found !== true) return void fail('failure-lookup', 'failure-not-found', [f.id]);
      if (data.status !== 'failed') return void fail('failure-lookup', 'failure-status:' + safeToken(data.status), [f.id]);
      const reason = typeof data.reason === 'string' ? data.reason : '';
      if (reason.length < 1 || reason.length > 200 || SECRET_LOOKING.test(reason)) return void fail('failure-lookup', 'failure-reason', [f.id]);
      return void pass('failure-lookup', [f.id]);
    });
  }

  // 5 persistence：只对第 1、3 项里通过了的那几条，换一个新会话读回；另对一个从没创建过的编号读一次
  if (!plan.callback.need && !plan.upload.need) {
    na('persistence', 'callback：' + (plan.callback.reason || '不适用') + '；upload：' + (plan.upload.reason || '不适用'));
  } else {
    const targets = [];
    if (state.callbackOk) targets.push({ kind: 'callback', id: cb1 });
    if (state.uploadId) targets.push({ kind: 'upload', id: state.uploadId });
    if (targets.length === 0) blocked('persistence');
    else {
      await run('persistence', async () => {
        const ids = targets.map((target) => target.id);
        for (const target of targets) {
          const back = await call('readBack', target, true);
          if (back?.found !== true) return void fail('persistence', 'lost:' + target.kind, ids);
        }
        const never = await call('readBack', { kind: targets[0].kind, id: runId + '-never' }, true);
        if (never?.found !== false) return void fail('persistence', 'readback-always-true', ids);
        return void pass('persistence', ids);
      });
    }
  }

  // 6 external-roundtrip
  if (!plan.external.need) na('external-roundtrip', plan.external.reason);
  else if (!endpointOk) blocked('external-roundtrip');
  else {
    await run('external-roundtrip', async () => {
      const r = await call('externalRoundtrip', { runId });
      if (r?.ok !== true) return void fail('external-roundtrip', 'external-failed');
      if (typeof r.ref !== 'string' || !ID.test(r.ref)) return void fail('external-roundtrip', 'external-ref');
      const data = await poll(() => lookup('external', r.ref), (value) => value.found === true);
      if (data.found !== true) return void fail('external-roundtrip', 'external-not-recorded', [r.ref]);
      return void pass('external-roundtrip', [r.ref]);
    });
  }

  // 7 topology：夹具取自受测提交；direct 例发往核验过的部署（带放行头与令牌），relay 例发往 relayOrigin（只带令牌，不带放行头，也不加 relayAdds）
  if (!plan.topology.need) na('topology', plan.topology.reason);
  else if (!endpointOk) blocked('topology');
  else {
    await run('topology', async () => {
      const fixture = topology?.fixture;
      if (validateTopology(fixture, topology?.productionOrigin) !== null) return void fail('topology', 'fixture-invalid');
      const ids = [];
      for (const item of fixture.cases) {
        ids.push(item.name);
        const target = item.entry === 'relay' ? topology.httpFor(fixture.relayOrigin, { bypass: false }) : http;
        const response = await target({ path: ENDPOINT + '?op=echo', headers: { ...(item.headers ?? {}), [TOKEN_HEADER]: token }, session: 'topology' });
        const wanted = item.expect.status ?? 200;
        if (response.status !== wanted) return void fail('topology', 'case:' + item.name + ':status:' + response.status, ids);
        let echo = {};
        try {
          echo = JSON.parse(response.body.toString('utf8')) ?? {};
        } catch {
          echo = {};
        }
        for (const [field, value] of Object.entries(item.expect.echo ?? {})) {
          if (echo[field] !== value) return void fail('topology', 'case:' + item.name + ':' + field, ids);
        }
      }
      return void pass('topology', ids);
    });
  }

  for (const item of results) if (item.verdict === 'fail') log('FAIL ' + item.check + ' ' + item.code);
  return { ok: results.every((item) => item.verdict !== 'fail'), runId, results };
}

// ───────────────────────── 证据 ─────────────────────────

// 只写白名单字段：不写地址、密钥、请求或响应正文、适配器的错误消息。返回 { file, summary }（同一提交跑两次留两份，文件名含运行编号）。
export function writeEvidence(dir, record) {
  if (!SHA.test(record.sha ?? '') || !ID.test(record.runId ?? '')) throw new Error('Invalid evidence identity');
  const results = (record.results ?? []).map((item) => ({
    check: safeToken(item.check),
    verdict: ['pass', 'fail', 'n/a'].includes(item.verdict) ? item.verdict : 'fail',
    code: item.code === null || item.code === undefined ? null : safeCode(item.code),
    ids: (item.ids ?? []).filter((id) => typeof id === 'string' && ID.test(id)),
    naReason: item.naReason === null || item.naReason === undefined ? null : oneLine(item.naReason),
  }));
  const pilot = record.pilot ?? {};
  const body = {
    version: 2,
    sha: record.sha,
    pilot: { pr: Number(pilot.pr), id: safeToken(pilot.id), mergeSha: SHA.test(pilot.mergeSha ?? '') ? pilot.mergeSha : '' },
    via: safeToken(record.via),
    deploymentId: Number.isSafeInteger(Number(record.deploymentId)) ? Number(record.deploymentId) : null,
    deployedCommit: SHA.test(record.deployedCommit ?? '') ? record.deployedCommit : null,
    runId: record.runId,
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    headMovedDuringRun: record.headMovedDuringRun === true,
    results,
  };
  const file = join(dir, 'real-chain-' + record.sha + '-' + record.runId + '.json');
  writeFileSync(file, JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
  const count = (verdict) => results.filter((item) => item.verdict === verdict).length;
  const summary = ['REAL-CHAIN sha=' + record.sha.slice(0, 12) + ' run=' + record.runId + ' pass=' + count('pass') + ' fail=' + count('fail') + ' na=' + count('n/a'),
    ...results.map((item) => item.check + '=' + item.verdict)].join('\n');
  return { file, summary };
}

// ───────────────────────── 联调分支的包装提交 ─────────────────────────

// 联调分支的头 wrapper 是不是为受测提交 sha 做的包装提交：树与 sha 一模一样，sha 是它的父提交之一。git 同 precheck。
export function wrapsTested(git, wrapper, sha) {
  if (!SHA.test(wrapper ?? '') || !SHA.test(sha ?? '') || wrapper === sha) return false;
  const parents = git('rev-list', '--parents', '-n', '1', wrapper).split(/\s+/).slice(1);
  return parents.includes(sha) && git('rev-parse', wrapper + '^{tree}') === git('rev-parse', sha + '^{tree}');
}

// --prepare：读远端联调分支的头（没有就只以受测提交为父），做包装提交，按快进推上去。返回 { wrapper, previous }。
export function prepareManualTest({ sha, via, git }) {
  if (!SHA.test(sha ?? '') || !VIA.test(via ?? '')) throw new Error('Invalid --prepare arguments');
  // 只推联调分支：交付、生产和地基分支的名字一律拒绝（有越过权限的账号打错一个字，就会把它们的内容换成受测提交的树）。
  if (PROTECTED_VIA.test(via)) throw new Error('--via ' + via + ' is a delivery or production branch, not a manual testing branch');
  if (git('cat-file', '-t', sha) !== 'commit') throw new Error('The tested commit is not in this clone: git fetch origin first');
  let previous = null;
  try {
    git('fetch', 'origin', '+refs/heads/' + via + ':refs/remotes/origin/' + via);
    previous = git('rev-parse', '--verify', 'refs/remotes/origin/' + via + '^{commit}');
  } catch {
    previous = null;
  }
  const tree = git('rev-parse', sha + '^{tree}');
  const parents = previous && previous !== sha ? ['-p', previous, '-p', sha] : ['-p', sha];
  // A fresh server clone may have no committer identity: fall back to a fixed one, as merge-pr.sh does for approval records.
  const configured = (key, fallback) => {
    try {
      return git('config', key) || fallback;
    } catch {
      return fallback;
    }
  };
  const identity = ['-c', 'user.name=' + configured('user.name', 'real-chain'), '-c', 'user.email=' + configured('user.email', 'real-chain@localhost')];
  const wrapper = git(...identity, 'commit-tree', tree, ...parents, '-m', 'manual-test: deploy ' + sha + '\n\nSame tree as ' + sha + ' (real-chain.mjs --prepare).');
  if (!SHA.test(wrapper)) throw new Error('git commit-tree did not return a commit id');
  git('push', 'origin', wrapper + ':refs/heads/' + via);
  return { wrapper, previous };
}

// ───────────────────────── 机械前提 ─────────────────────────

const REQUIRED_VARIABLES = ['TEST_VERCEL_PROJECT_ID', 'TEST_VERCEL_DEPLOYMENT_ENV', 'TEST_VERCEL_ACTOR_ID', 'TEST_VERCEL_PROJECT_SLUG', 'TEST_VERCEL_PREVIEW_SUFFIX'];

// 仓库根下 .env.local：按"名=值"逐行解析，# 开头与空行忽略，不改 process.env。
// .env.local 按 dotenv 的规则读（多行、带引号的值整段取，见 dotenv.mjs）。
export function readEnvLocal(root) {
  return readDotenv(join(root, '.env.local'));
}

// 按顺序，第一条不成立即返回 { ok: false, reason }；第 7 步之前不发任何 HTTP 请求、不导入适配器。
// git(...args) → 去掉首尾空白的标准输出（失败抛错，错误带 status）；gh(args) → 标准输出文本；ihMain 是 integration-head 的 main；
// httpFor(origin) → http（第 7 步用）；env 只取 VERCEL_AUTOMATION_BYPASS_SECRET（可以没有）。
export async function precheck({ sha, pilotPr, via, root, git, forge, gh, ihMain = integrationHeadMain, now = Date.now(), httpFor, env = process.env }) {
  try {
    // 1 集成头
    const lines = [];
    const code = await ihMain([], { forge, now, out: (line) => lines.push(line), err: (line) => lines.push(String(line)) });
    let head = {};
    try {
      head = JSON.parse(lines.filter((line) => line.startsWith('{')).at(-1) ?? '{}');
    } catch {
      head = {};
    }
    if (code !== 0) return { ok: false, reason: 'integration-head:' + code + ':' + safeToken(head.reason ?? 'unknown') };
    if (head.tip !== sha) return { ok: false, reason: 'head-moved' };

    const isAncestor = (ancestor, tip) => {
      try {
        git('merge-base', '--is-ancestor', ancestor, tip);
        return true;
      } catch (error) {
        if (error?.status === 1) return false;
        throw error;
      }
    };

    // 2 试点
    const pr = forge.readPr(pilotPr);
    if (pr?.state !== 'MERGED' || pr.isCrossRepository !== false || pr.baseRefName !== 'integration') return { ok: false, reason: 'pilot-not-merged' };
    const owner = MODULE_BRANCH.exec(pr.headRefName ?? '')?.[1];
    let modules = [];
    try {
      modules = JSON.parse(git('show', 'origin/main:docs/modules.json')).modules.map((item) => item.id);
    } catch {
      modules = [];
    }
    if (!owner || owner === 'foundation' || !modules.includes(owner)) return { ok: false, reason: 'pilot-not-module' };
    const merge = pr.mergeCommit?.oid;
    if (!SHA.test(merge ?? '') || !isAncestor(merge, sha)) return { ok: false, reason: 'pilot-not-in-head' };
    const added = git('diff', '--no-renames', '--name-only', '--diff-filter=A', merge + '^1', merge, '--', MIGRATIONS_DIR).split('\n').filter(Boolean);
    if (!added.some((file) => file.split('/').pop().split('_')[1] === owner)) return { ok: false, reason: 'pilot-has-no-own-migration' };
    const pilot = { pr: pilotPr, id: owner, mergeSha: merge };

    // 3 计划
    let planText = '';
    try {
      planText = git('show', 'origin/main:docs/plan.md');
    } catch {
      planText = '';
    }
    const plan = parsePlanSection(planText);
    if (plan.error === 'missing') return { ok: false, reason: 'plan-section-missing' };
    if (plan.error) return { ok: false, reason: 'plan-section-' + plan.error };
    if (!plan.callback.need && !plan.upload.need && !plan.failure.need && !plan.external.need) return { ok: false, reason: 'plan-nothing-to-verify' };

    // 4 部署：联调分支的头必须是为受测提交做的包装提交（--prepare），部署按它的提交号找（Vercel 原生记录的 ref 就是提交号，这个提交只在联调分支上）。
    //   仓库 Actions 变量 → previewConfigFromEnv；GitHub 部署记录经 validateDeployment 核验（本仓库、测试项目、部署身份、非生产、不可变地址、提交号）
    const prepareHint = '先运行 node .ai/bin/real-chain.mjs --prepare ' + sha + (via === 'manual-test' ? '' : ' --via ' + via) + '，等联调分支部署完成再跑';
    let wrapper = null;
    try {
      git('fetch', 'origin', '+refs/heads/' + via + ':refs/remotes/origin/' + via);
      wrapper = git('rev-parse', '--verify', 'refs/remotes/origin/' + via + '^{commit}');
    } catch {
      wrapper = null;
    }
    if (!wrapper) return { ok: false, reason: 'via-missing:' + via, hint: prepareHint };
    if (!wrapsTested(git, wrapper, sha)) {
      return { ok: false, reason: wrapper === sha ? 'via-is-tested-commit' : 'via-not-prepared', hint: prepareHint +
        (wrapper === sha ? '（联调分支停在受测提交本身时，它的部署会被当成 integration 的集成 e2e，还会顶掉那次结果）' : '') };
    }
    const variables = {};
    for (const name of [...REQUIRED_VARIABLES, 'PRODUCTION_ORIGIN']) {
      try {
        const value = JSON.parse(gh(['api', 'repos/{owner}/{repo}/actions/variables/' + name])).value;
        if (typeof value === 'string' && value !== '') variables[name] = value;
      } catch {
        // a missing variable is reported below
      }
      if (variables[name] === undefined && name !== 'PRODUCTION_ORIGIN') return { ok: false, reason: 'preview-config-missing:' + name };
    }
    const cfg = { ...previewConfigFromEnv(variables), sha: wrapper };
    const deployments = JSON.parse(gh(['api', 'repos/{owner}/{repo}/deployments?sha=' + wrapper + '&per_page=20'])).sort((a, b) => b.id - a.id);
    let deployment = null;
    // Vercel 的原生记录（ref 是提交号、没有项目编号）：同一提交的每次部署（重新部署也算）都只往同一条记录上追加一条状态，分支名读不到。
    // 这里按包装提交的提交号查，包装提交只在联调分支上；仍收下每条核验通过的 success 状态作候选，第 7 步逐个用令牌确认：
    // REAL_CHAIN_TOKEN 只配在联调分支上，别的部署不会对它回 200（757d47a）。
    const native = [];
    for (const item of deployments) {
      const statuses = JSON.parse(gh(['api', 'repos/{owner}/{repo}/deployments/' + item.id + '/statuses?per_page=10'])).sort((a, b) => b.id - a.id);
      if (item.ref === item.sha && item.payload?.projectId === undefined) {
        for (const status of statuses) {
          if (status?.state !== 'success') continue;
          const checked = validateDeployment(item, status, cfg);
          if (checked && !native.some((seen) => seen.origin === checked.origin)) native.push({ origin: checked.origin, id: checked.id, ref: checked.ref, commit: wrapper, native: true });
        }
        continue;
      }
      // 只看最新的一条状态，它本身必须是 success：最新已经是 failure/error/inactive 的部署，不能靠更早的 success 通过。
      const status = statuses[0];
      if (status?.state !== 'success') continue;
      const checked = validateDeployment(item, status, cfg);
      if (checked && (checked.ref === via || checked.ref === wrapper)) {
        deployment = { origin: checked.origin, id: checked.id, ref: checked.ref, commit: wrapper };
        break;
      }
    }
    if (!deployment && native.length === 0) return { ok: false, reason: 'deployment-not-found:' + via, hint: '联调分支的 ' + wrapper.slice(0, 12) + ' 还没有成功的部署：等 Vercel 部署完成再跑；部署失败就看 Vercel 的构建日志，修好后再 --prepare 一次' };

    // 5 凭据
    const token = readEnvLocal(root).get('REAL_CHAIN_TOKEN');
    if (!token) return { ok: false, reason: 'secret-missing:REAL_CHAIN_TOKEN' };

    // 6 适配器文件
    const listed = git('ls-tree', '-r', '--name-only', sha, '--', 'scripts/real-chain-adapter.mjs', 'scripts/real-chain').split('\n').filter(Boolean);
    if (!listed.includes('scripts/real-chain-adapter.mjs')) {
      return { ok: false, reason: 'adapter-missing', hint: '缺 scripts/real-chain-adapter.mjs：地基没交付最小真实链路适配器（附录 B.2），按 F2"缺共享契约"修订' };
    }
    let topologyFile = null;
    if (plan.topology.need) {
      topologyFile = git('ls-tree', '-r', '--name-only', sha, '--', 'e2e/support/topology.json').split('\n').filter(Boolean)[0] ?? null;
      if (!topologyFile) return { ok: false, reason: 'topology-fixture-missing' };
    }

    // 7 版本：第一个 HTTP 请求，只发往核验过的部署地址
    const probe = async (target) => {
      const http = httpFor(target.origin, { bypass: Boolean(env.VERCEL_AUTOMATION_BYPASS_SECRET) });
      const response = await http({ path: ENDPOINT + '?op=revision', headers: { [TOKEN_HEADER]: token }, session: 'runner' });
      let data = null;
      try {
        data = JSON.parse(response.body.toString('utf8'));
      } catch {
        data = null;
      }
      if (response.status === 404) return { ok: false, reason: 'endpoint-missing' };
      if (response.status === 401 || response.status === 403 || data === null) {
        return { ok: false, reason: 'preview-protected', hint: '预览挡在保护层外：在这个终端 export VERCEL_AUTOMATION_BYPASS_SECRET=… 后重跑' };
      }
      if (response.status !== 200) return { ok: false, reason: 'endpoint-error:' + response.status };
      // 部署跑的是包装提交（内容与受测提交一模一样），应用报的版本是它的提交号。
      if (data.revision !== wrapper) return { ok: false, reason: 'preview-revision-mismatch' };
      return { ok: true };
    };
    if (!deployment) {
      // 原生记录：逐个候选试令牌，第一个回 200 且版本对的就是联调分支的部署；都不回就报最后一个原因。
      let last = null;
      for (const candidate of native) {
        last = await probe(candidate);
        if (last.ok) {
          deployment = { origin: candidate.origin, id: candidate.id, ref: candidate.ref, commit: candidate.commit };
          break;
        }
      }
      if (!deployment) return last;
    } else {
      const checked = await probe(deployment);
      if (!checked.ok) return checked;
    }
    return { ok: true, pilot, plan, deployment, adapterFiles: listed, topologyFile, productionOrigin: variables.PRODUCTION_ORIGIN };
  } catch (error) {
    return { ok: false, reason: 'precheck-error:' + safeToken(error?.message ?? error) };
  }
}

// ───────────────────────── 适配器子进程 ─────────────────────────

// 子进程的环境只有这几个：不带令牌、放行密钥和任何别的变量。
function childEnvironment(tmp) {
  const env = {};
  for (const name of ['PATH', 'SystemRoot']) if (process.env[name] !== undefined) env[name] = process.env[name];
  env.TEMP = tmp;
  env.TMP = tmp;
  return env;
}

// 适配器子进程的 Node 权限：只读 cwd（受测提交里取出的适配器与夹具）、适配器所在目录、临时目录、本脚本所在的 .ai/bin 与 .github/scripts
// （子进程要加载本脚本和它的导入）；只写临时目录；不给子进程、线程、原生扩展、WASI、调试器。.env.local 与工作区其余部分读不到。
function sandboxArgs({ cwd, scratch, adapterPath }) {
  const here = dirname(fileURLToPath(import.meta.url));
  const reads = [...new Set([cwd, dirname(adapterPath), scratch, here, join(here, '..', '..', '.github', 'scripts')].map((path) => resolve(path)))];
  for (const path of [...reads, resolve(scratch)]) if (/[,*]/.test(path)) throw new Error('A sandbox path must not contain "," or "*"');
  return ['--permission', ...reads.map((path) => '--allow-fs-read=' + path), '--allow-fs-write=' + resolve(scratch)];
}

// 走真实子进程：子进程 import() 适配器；适配器的请求与密钥经父进程转交（目标只有 http 的那个来源）。返回 runChain 的结果。
// 适配器是受测提交里的代码，所以子进程隔离分三层：①环境变量只有 PATH/SystemRoot/TEMP/TMP；②Node 权限模型（--permission，见 sandboxArgs）：
// 读不到 .env.local 与工作区其余部分，写不了临时目录之外，起不了子进程；③secrets 只认固定允许列表（ADAPTER_SECRETS 加 allowSecrets），
// 不在里面就整个适配器拒绝（错误带 precheck: true，消息 adapter-secret-not-allowed:<名>），父进程只在这之后才发业务请求。
// 残留限制（写进手册 E3 动作 3 与附录 B.2）：Node 24 没有网络权限开关，子进程仍是同一个系统用户，所以直连外网只能"尽力封"——
// 去掉 fetch/WebSocket/EventSource，拦下 net/http/https/http2/tls/dns/dgram 等内置模块（见 lockdownChild），不是操作系统层的隔离；
// 彻底隔离要另一个系统账号或容器，留项目三。适配器子进程的标准输出与标准错误直接进终端，不经脱敏。
export async function runIsolated({ adapterPath, cwd, tmp, plan, http, readSecret, timing = {}, runId = makeRunId(), token = '', log = () => {}, redact = (text) => text, topology = null, allowSecrets = [] }) {
  const time = { ...DEFAULT_TIMING, ...timing };
  const extra = allowSecrets.filter((name) => typeof name === 'string');
  if (extra.some((name) => !SECRET_NAME.test(name) || NEVER_SECRET.test(name))) throw new Error('allow-secret-invalid');
  const allowed = new Set([...ADAPTER_SECRETS, ...extra]);
  const scratch = tmp ?? join(cwd, '..', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const child = fork(fileURLToPath(import.meta.url), ['--child', adapterPath], {
    cwd, env: childEnvironment(scratch), execArgv: sandboxArgs({ cwd, scratch, adapterPath }), stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced',
  });
  const pending = new Map();
  let sequence = 0;
  let declared = [];
  let functions = [];
  let exited = false;
  let readySeen = false; // 只认第一条 ready；密钥声明校验通过之前不处理任何业务请求或取密钥消息
  let validated = false;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });
  child.on('exit', () => {
    exited = true;
    for (const waiter of pending.values()) waiter.reject(new Error('adapter process exited'));
    pending.clear();
    readyReject(new Error('adapter process exited'));
  });
  child.on('error', (error) => readyReject(error));
  const reply = (message) => {
    if (!exited && child.connected) child.send(message);
  };
  child.on('message', async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.op === 'ready') {
      if (readySeen) return;
      readySeen = true;
      const names = Array.isArray(message.secrets) ? message.secrets : [];
      const refused = names.find((name) => typeof name !== 'string' || !allowed.has(name));
      if (names.length > 20 || refused !== undefined) {
        readyReject(Object.assign(new Error('adapter-secret-not-allowed:' + (refused === undefined ? 'too-many' : safeCode(refused))), { precheck: true }));
        return;
      }
      declared = names;
      functions = (Array.isArray(message.functions) ? message.functions : []).filter((name) => CONTRACT.includes(name));
      validated = true;
      readyResolve();
    } else if (message.op === 'fatal') {
      readyReject(new Error('adapter could not be loaded: ' + oneLine(message.message, 200)));
    } else if ((message.op === 'request' || message.op === 'secret') && (!validated || pending.size === 0)) {
      // 密钥声明校验通过之前（含校验失败后），或没有对应的在途适配器调用时：不发任何 http 请求、不给密钥，回明确的错误。
      reply({ id: message.id, ok: false, error: validated ? 'no-call-in-flight' : 'adapter-not-validated' });
    } else if (message.op === 'request') {
      try {
        const init = message.init ?? {};
        const value = await http({ path: message.path, method: typeof init.method === 'string' ? init.method : 'GET', headers: withoutForbidden(init.headers), body: init.body, session: message.session });
        reply({ id: message.id, ok: true, value: { status: value.status, headers: value.headers, body: new Uint8Array(value.body) } });
      } catch (error) {
        reply({ id: message.id, ok: false, error: oneLine(error?.message ?? error, 300) });
      }
    } else if (message.op === 'secret') {
      const name = message.name;
      if (typeof name !== 'string' || !declared.includes(name)) reply({ id: message.id, ok: false, error: 'secret not declared: ' + oneLine(name, 80) });
      else {
        const value = readSecret(name);
        if (typeof value !== 'string' || value === '') reply({ id: message.id, ok: false, error: 'secret missing: ' + name });
        else reply({ id: message.id, ok: true, value });
      }
    } else if (typeof message.id === 'number' && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(new Error(String(message.error ?? 'adapter error')));
    }
  });
  const timer = setTimeout(() => readyReject(new Error('adapter did not start in time')), 30000);
  try {
    await ready;
    clearTimeout(timer);
    const invoke = (fn, arg, session) => new Promise((resolveCall, rejectCall) => {
      sequence += 1;
      const id = sequence;
      const guard = setTimeout(() => {
        pending.delete(id);
        rejectCall(new Error('adapter call timed out'));
      }, time.callMs);
      pending.set(id, { resolve: (value) => { clearTimeout(guard); resolveCall(value); }, reject: (error) => { clearTimeout(guard); rejectCall(error); } });
      reply({ id, op: 'call', fn, arg, session, runId });
    });
    const proxy = { secrets: declared };
    for (const fn of functions) proxy[fn] = (ctx, arg) => invoke(fn, arg, ctx.sessionId);
    let counter = 0;
    const makeCtx = (session) => ({ runId, sessionId: session, newSession() { counter += 1; return makeCtx('n' + counter); } });
    return await runChain({ adapter: proxy, plan, http, ctxFactory: () => makeCtx('main'), timing, runId, token, log, redact, topology });
  } finally {
    clearTimeout(timer);
    if (!exited) child.kill();
  }
}

// 适配器代码加载之前，在子进程里尽力封掉联网（Node 24 的权限模型没有网络开关）：去掉 fetch、WebSocket、EventSource、process.getBuiltinModule、
// process.binding，并注册一个同步解析钩子，拦下网络类与能绕开权限的内置模块（import 与 require 都经它）。同一系统用户下做不到更多。
const BLOCKED_BUILTINS = new Set(['net', 'http', 'https', 'http2', 'tls', 'dns', 'dns/promises', 'dgram', 'cluster', 'inspector', 'inspector/promises',
  'child_process', 'worker_threads', 'module', 'vm', 'repl', 'v8', 'wasi', 'trace_events']);

export function lockdownChild(api = moduleApi, scope = globalThis, proc = process) {
  if (typeof api.registerHooks !== 'function') throw new Error('sandbox-unavailable:hooks');
  api.registerHooks({
    resolve(specifier, context, nextResolve) {
      const name = String(specifier).startsWith('node:') ? String(specifier).slice(5) : String(specifier);
      if (BLOCKED_BUILTINS.has(name)) throw Object.assign(new Error('The built-in module ' + specifier + ' is not available to the adapter'), { code: 'REAL_CHAIN_BLOCKED' });
      return nextResolve(specifier, context);
    },
  });
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) delete scope[name];
  for (const name of ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen']) {
    try {
      delete proc[name];
    } catch {
      // not removable here; the permission model still blocks addons and bindings
    }
  }
}

// 子进程入口：import 适配器、按父进程的指令调它的函数、把 ctx.request / ctx.secret 转给父进程。
// 没有权限模型（--permission）或封网失败就不加载适配器（fatal），所以单独运行 --child 不会得到一个不设防的适配器环境。
async function childMain(adapterPath) {
  if (typeof process.send !== 'function') {
    console.error('real-chain.mjs --child only runs as an IPC child');
    return 2;
  }
  try {
    if (!process.permission || process.permission.has('fs.write', resolve('/')) || process.permission.has('child')) throw new Error('sandbox-unavailable:permission');
    lockdownChild();
  } catch (error) {
    process.send({ op: 'fatal', message: String(error?.message ?? error) });
    return 1;
  }
  const waiting = new Map();
  let sequence = 0;
  const ask = (message) => new Promise((resolveAsk, rejectAsk) => {
    sequence += 1;
    waiting.set(sequence, { resolve: resolveAsk, reject: rejectAsk });
    process.send({ ...message, id: sequence });
  });
  let sessions = 0;
  const makeCtx = (runId, session) => ({
    runId,
    request: async (path, init = {}) => {
      checkPath(path);
      const value = await ask({ op: 'request', session, path, init: { method: init.method, headers: init.headers, body: init.body } });
      return wrapResponse({ status: value.status, headers: value.headers, body: value.body });
    },
    newSession: () => {
      sessions += 1;
      return makeCtx(runId, 'c' + sessions);
    },
    secret: (name) => ask({ op: 'secret', name }),
  });
  let adapter;
  try {
    adapter = await import(pathToFileURL(adapterPath).href);
  } catch (error) {
    process.send({ op: 'fatal', message: String(error?.message ?? error) });
    return 1;
  }
  process.on('message', async (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.op === 'call') {
      try {
        if (!CONTRACT.includes(message.fn) || typeof adapter[message.fn] !== 'function') throw new Error('adapter function not available: ' + message.fn);
        const arg = message.arg ?? {};
        if (arg.bytes instanceof Uint8Array) arg.bytes = Buffer.from(arg.bytes.buffer, arg.bytes.byteOffset, arg.bytes.byteLength);
        const value = await adapter[message.fn](makeCtx(String(message.runId ?? ''), String(message.session ?? 'main')), arg);
        process.send({ id: message.id, ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) });
      } catch (error) {
        process.send({ id: message.id, ok: false, error: String(error?.message ?? error).slice(0, 300) });
      }
    } else if (typeof message.id === 'number' && waiting.has(message.id)) {
      const waiter = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(new Error(String(message.error ?? 'request failed')));
    }
  });
  process.send({
    op: 'ready',
    secrets: Array.isArray(adapter.secrets) ? adapter.secrets.slice(0, 100) : [], // 父进程核对（不是字符串、不在允许列表里都拒绝）
    functions: CONTRACT.filter((name) => typeof adapter[name] === 'function'),
  });
  return null;
}

// ───────────────────────── 命令行 ─────────────────────────

function parseArgs(argv) {
  if (argv[0] === '--prepare') {
    const rest = argv.slice(2);
    const via = rest.length === 0 ? 'manual-test' : rest.length === 2 && rest[0] === '--via' ? rest[1] : null;
    return SHA.test(argv[1] ?? '') && via !== null && VIA.test(via) ? { prepare: true, sha: argv[1], via } : null;
  }
  const out = { via: 'manual-test', allowSecrets: [] };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--allow-secret' && value !== undefined) {
      if (!SECRET_NAME.test(value) || NEVER_SECRET.test(value) || out.allowSecrets.includes(value) || out.allowSecrets.length >= 10) return null;
      out.allowSecrets.push(value);
      continue;
    }
    if (!['--sha', '--pilot-pr', '--via'].includes(flag) || seen.has(flag) || value === undefined) return null;
    seen.add(flag);
    if (flag === '--sha') out.sha = value;
    if (flag === '--pilot-pr') out.pilotPr = value;
    if (flag === '--via') out.via = value;
  }
  if (!SHA.test(out.sha ?? '') || !/^[1-9][0-9]{0,9}$/.test(out.pilotPr ?? '') || !VIA.test(out.via)) return null;
  out.pilotPr = Number(out.pilotPr);
  return out;
}

const within = (parent, path) => {
  const rel = relative(parent, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

// 返回 null，或 PRECHECK 的原因：仓库根必须就是当前目录；local 与 local/e3 不是符号链接、真实路径在仓库之内。
function prepareOutput(root) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (relative(realpathSync.native(top), root) !== '' || !existsSync(join(root, '.ai', 'bin', 'real-chain.mjs'))) return 'not-repo-root';
  } catch {
    return 'not-repo-root';
  }
  try {
    for (const path of [join(root, 'local'), join(root, 'local', 'e3')]) {
      if (!existsSync(path) && !lstatSyncSafe(path)) mkdirSync(path);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isDirectory() || !within(root, realpathSync.native(path))) return 'out-dir';
    }
  } catch {
    return 'out-dir';
  }
  return null;
}

function lstatSyncSafe(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

// 受测提交里的适配器与它的目录、拓扑夹具，逐个 git show 写进 dir（不读工作树，不读别的分支；只收普通文件）。
function extractTree(root, sha, files, dir) {
  const wanted = files.filter((file) => file === 'scripts/real-chain-adapter.mjs' || /^scripts\/real-chain\/[A-Za-z0-9_./-]+$/.test(file) || file === 'e2e/support/topology.json');
  const listing = execFileSync('git', ['-C', root, 'ls-tree', '-r', sha, '--', ...wanted], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const line of listing) {
    const match = /^(100644|100755) blob [0-9a-f]{40}\t(.+)$/.exec(line);
    if (!match || match[2].split('/').includes('..')) throw new Error('Unexpected entry in the adapter tree');
    const target = join(dir, match[2]);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync('git', ['-C', root, 'show', sha + ':' + match[2]], { maxBuffer: 64 * 1024 * 1024 }));
  }
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  if (argv[0] === '--child') return childMain(argv[1]);
  const args = parseArgs(argv);
  if (!args) {
    err(USAGE);
    return 2;
  }
  let root;
  try {
    root = realpathSync.native(process.cwd());
  } catch {
    err('PRECHECK not-repo-root');
    return 2;
  }
  const problem = prepareOutput(root);
  if (problem) {
    err('PRECHECK ' + problem);
    return 2;
  }
  const git = (...gitArgs) => execFileSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (args.prepare) {
    try {
      const { wrapper, previous } = prepareManualTest({ sha: args.sha, via: args.via, git });
      out('MANUAL-TEST ' + args.via + '=' + wrapper + ' tests ' + args.sha + (previous ? ' (after ' + previous.slice(0, 12) + ')' : ''));
      out('等 Vercel 给 ' + args.via + ' 部署完成（GitHub 提交页上 ' + wrapper.slice(0, 12) + ' 的 Vercel 状态变绿），再运行 real-chain.mjs --sha ' + args.sha + ' --pilot-pr <试点 PR>');
      return 0;
    } catch (error) {
      err('PREPARE ' + oneLine(error?.message ?? error, 200));
      return 2;
    }
  }
  const gh = (ghArgs) => execFileSync('gh', ghArgs, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: (({ GH_REPO, ...rest }) => rest)(process.env) }).trim();
  const startedAt = new Date().toISOString();
  const runId = makeRunId();
  try {
    git('fetch', 'origin', 'refs/heads/main:refs/remotes/origin/main');
    git('fetch', 'origin', 'refs/heads/integration:refs/remotes/origin/integration');
  } catch {
    err('PRECHECK fetch-failed');
    return 2;
  }
  const forge = openForge(root);
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET || undefined;
  const httpFor = (origin, { bypass: use = true } = {}) => createHttp({ origin, bypass: use ? bypass : undefined });
  const checked = await precheck({ sha: args.sha, pilotPr: args.pilotPr, via: args.via, root, git, forge, gh, httpFor, env: process.env });
  if (!checked.ok) {
    err('PRECHECK ' + checked.reason);
    if (checked.hint) err(checked.hint);
    return 2;
  }
  const env = readEnvLocal(root);
  const token = env.get('REAL_CHAIN_TOKEN');
  const runDir = join(root, 'local', 'e3', 'run-' + runId);
  const tmp = join(runDir, 'tmp');
  mkdirSync(tmp, { recursive: true });
  extractTree(root, args.sha, [...checked.adapterFiles, ...(checked.topologyFile ? [checked.topologyFile] : [])], join(runDir, 'tree'));
  let fixture = null;
  if (checked.topologyFile) {
    try {
      fixture = JSON.parse(readFileSync(join(runDir, 'tree', checked.topologyFile), 'utf8'));
    } catch {
      fixture = null;
    }
  }
  const origin = new URL(checked.deployment.origin);
  let relayHost;
  try {
    relayHost = new URL(fixture?.relayOrigin).host;
  } catch {
    relayHost = undefined;
  }
  // 终端输出里：.env.local 的值（足够长的）、令牌、放行密钥换成 ***，预览主机换成 <preview>，中转主机换成 <relay>。
  const redactor = makeRedactor({ secrets: [token, bypass, ...[...env.values()].filter((value) => value.length >= 6)], previewHost: origin.host, relayHosts: relayHost ? [relayHost] : [] });
  const http = createHttp({ origin: origin.origin, bypass });
  let refusal = null;
  const result = await runIsolated({
    adapterPath: join(runDir, 'tree', 'scripts', 'real-chain-adapter.mjs'), cwd: join(runDir, 'tree'), tmp, plan: checked.plan, http, runId, token,
    readSecret: (name) => (ADAPTER_SECRETS.includes(name) || args.allowSecrets.includes(name) ? env.get(name) : undefined),
    allowSecrets: args.allowSecrets, log: (line) => err(redactor(line)), redact: redactor,
    topology: { fixture, productionOrigin: checked.productionOrigin, httpFor },
  }).catch((error) => {
    if (error?.precheck) {
      refusal = oneLine(error.message, 120);
      return null;
    }
    err('RUN-ERROR ' + redactor(oneLine(error?.message ?? error, 300)));
    return null;
  });
  if (refusal) {
    err('PRECHECK ' + refusal);
    err('适配器声明的密钥名不在允许列表里：只有 ' + ADAPTER_SECRETS.join('、') + '，别的要你自己确认后在命令行加 --allow-secret <名>');
    return 2;
  }
  if (!result) return 1;
  let moved = false;
  try {
    moved = forge.branchTip('integration') !== args.sha;
  } catch {
    moved = true;
  }
  if (moved) err('结果属于 ' + args.sha + '；E3 结论写这个提交，F1 前对新头重跑 integration-head');
  const written = writeEvidence(join(root, 'local', 'e3'), {
    sha: args.sha, pilot: checked.pilot, via: args.via, deploymentId: checked.deployment.id, deployedCommit: checked.deployment.commit, runId, startedAt, finishedAt: new Date().toISOString(),
    headMovedDuringRun: moved, results: result.results,
  });
  out(written.summary);
  out('证据文件：' + relative(root, written.file).replace(/\\/g, '/'));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await main();
  if (code !== null && code !== undefined) process.exit(code);
}
