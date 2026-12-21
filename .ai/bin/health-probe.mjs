// 判红前的健康探针（M6A 2.22a）：wait-checks.sh 在 e2e 红时调用，把"额度用完"和"代码坏了"分开。
//   node .ai/bin/health-probe.mjs <PR> <40 位提交号>
// 永远退出 0，标准输出一个词：ok、db_quota、db_unreachable 或 unavailable。它只影响 classify-failure.mjs 的分类（基础设施类不扣修复次数、
// 等待后重跑），不会把红变绿；探针自己出任何问题都是 unavailable，调用方不传 --probe。
// 请求前先核验"这是本仓库、本 PR 当前头的测试预览部署"（与 .github/scripts/preview-evidence.mjs 同一套规则，直接导入它的 validateDeployment）：
// 核验不通过一次请求都不发，放行密钥只会发给核验通过的那个预览地址。
// 配置（执行器环境变量，都不是密钥）：CEZ_PREVIEW_PROJECT_ID、CEZ_PREVIEW_ENV、CEZ_PREVIEW_ACTOR_ID、CEZ_PREVIEW_SLUG、CEZ_PREVIEW_SUFFIX，
// 可选 CEZ_PRODUCTION_ORIGIN；取值与 GitHub 变量 TEST_VERCEL_*、PRODUCTION_ORIGIN 相同。缺任何一项就是 unavailable。
// 放行密钥的隔离（M6A 批 3 审查修复）：
//   - 密钥不进任何环境变量：本文件只从"仅本人可读的文件"读它（CEZ_PROBE_SECRET_FILE，缺省 ~/.config/cezar/probe-secret），读完只留在本进程内存里，
//     只在核验通过之后、作为请求头发给那个预览地址；环境变量 VERCEL_AUTOMATION_BYPASS_SECRET 一律不读（旧版手册让人 export 它，现在 wait-checks.sh 启动时会把它清掉）；
//   - 本文件必须从 main 上固定提交的可信副本运行（wait-checks.sh 用 trusted-export.mjs 导出再运行），不能从任务工作树加载——工作树里的同名文件任务可以改；
//   - 启动 gh 子进程时显式传一份不含放行密钥相关变量的环境（scrubbedEnv），不继承本进程环境。
// 残留限制：任务进程与探针是同一个操作系统账号，任务代码若主动去读那个密钥文件仍读得到；本修复只保证密钥不会"顺着环境变量被继承"进
// AI 会话、wait-checks.sh、gh 等子进程，也不会写进它们的日志。要彻底隔离需要另一个操作系统账号持有该文件（项目三再评估）。Windows 上读不到文件权限位，
// 不做"仅本人可读"检查，只做"普通文件、不是符号链接、内容合规"的检查。
// 不打印密钥、地址和响应原文。外部调用经可注入的 io（gh、fetch、secret）。
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDeployment } from '../../.github/scripts/preview-evidence.mjs';

export { validateDeployment };

const WORDS = new Set(['ok', 'db_quota', 'db_unreachable']);
const shaPattern = /^[0-9a-f]{40}$/;
const maxBody = 64 * 1024;

// 响应 -> 一个词。200 只认 ok，503 只认 db_quota 与 db_unreachable，其余（401、403、404、重定向、非 JSON、别的词）都是 unavailable。
export function parseHealth(status, bodyText) {
  try {
    if (typeof bodyText !== 'string' || bodyText.length > maxBody) return 'unavailable';
    const word = JSON.parse(bodyText)?.status;
    if (!WORDS.has(word)) return 'unavailable';
    if (word === 'ok') return status === 200 ? 'ok' : 'unavailable';
    return status === 503 ? word : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

// 六项配置里的五项必填；缺任何一项返回 null。
export function configFromEnv(env = process.env) {
  const cfg = {
    projectId: env.CEZ_PREVIEW_PROJECT_ID,
    env: env.CEZ_PREVIEW_ENV,
    actorId: env.CEZ_PREVIEW_ACTOR_ID,
    slug: env.CEZ_PREVIEW_SLUG,
    suffix: env.CEZ_PREVIEW_SUFFIX,
    productionOrigin: env.CEZ_PRODUCTION_ORIGIN || undefined,
  };
  return [cfg.projectId, cfg.env, cfg.actorId, cfg.slug, cfg.suffix].every(value => typeof value === 'string' && value !== '') ? cfg : null;
}

// 交给 gh 子进程的环境：复制 env，去掉名字里带放行密钥字样的变量（VERCEL_AUTOMATION_BYPASS_SECRET、CEZ_PROBE_SECRET* 等）。
// 密钥本来就不在环境里（见上），这一层是防止别人又把它 export 回来。
export function scrubbedEnv(env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (/BYPASS_SECRET|PROBE_SECRET/i.test(name)) continue;
    out[name] = value;
  }
  return out;
}

// 密钥文件的位置：CEZ_PROBE_SECRET_FILE（路径，不是密钥），缺省 ~/.config/cezar/probe-secret。
export function secretFilePath(env = process.env, home = homedir()) {
  return env.CEZ_PROBE_SECRET_FILE || join(home, '.config', 'cezar', 'probe-secret');
}

// 文件元数据是否合格：普通文件、不是符号链接、不超过 4 KiB；非 Windows 还要属主是本进程用户、组和其他人没有任何权限位。
export function secretFileOk(stat, { platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (!stat || typeof stat.isFile !== 'function' || !stat.isFile() || stat.isSymbolicLink?.() || !(stat.size > 0 && stat.size <= 4096)) return false;
  if (platform === 'win32') return true;
  return stat.uid === uid && (stat.mode & 0o077) === 0;
}

// 读密钥：文件不合格或内容不是 1 到 512 个可见 ASCII 字符（去掉首尾空白后）→ null（探针照常请求，只是不带放行头）。从不抛错。
export function readProbeSecret({ env = process.env, lstat = lstatSync, readFile = readFileSync, platform = process.platform, uid } = {}) {
  try {
    const file = secretFilePath(env);
    if (!secretFileOk(lstat(file), { platform, ...(uid === undefined ? {} : { uid }) })) return null;
    const text = String(readFile(file, 'utf8')).trim();
    return /^[\x21-\x7e]{1,512}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

export function defaultIo({ exec = execFileSync, env = process.env } = {}) {
  return {
    gh: args => exec('gh', args, { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: scrubbedEnv(env) }),
    fetch: (url, init) => fetch(url, init),
    secret: () => readProbeSecret({ env }),
  };
}

const slug = 'repos/{owner}/{repo}';

// 返回 ok、db_quota、db_unreachable、unavailable 之一，从不抛错。
export async function probe(pr, sha, { env = process.env, io = defaultIo({ env }) } = {}) {
  try {
    if (!/^[1-9][0-9]*$/.test(String(pr)) || !shaPattern.test(sha ?? '')) return 'unavailable';
    const cfg = configFromEnv(env);
    if (!cfg) return 'unavailable';

    const view = JSON.parse(io.gh(['pr', 'view', String(pr), '--json', 'headRefOid,state,isCrossRepository']));
    if (view?.state !== 'OPEN' || view.isCrossRepository !== false || view.headRefOid !== sha) return 'unavailable';

    const deployments = JSON.parse(io.gh(['api', slug + '/deployments?sha=' + sha + '&per_page=10']));
    if (!Array.isArray(deployments)) return 'unavailable';
    let target = null;
    for (const deployment of [...deployments].sort((a, b) => (b?.id ?? 0) - (a?.id ?? 0))) {
      if (!Number.isSafeInteger(deployment?.id)) continue;
      const statuses = JSON.parse(io.gh(['api', slug + '/deployments/' + deployment.id + '/statuses?per_page=10']));
      if (!Array.isArray(statuses)) continue;
      const latest = [...statuses].filter(status => status?.state === 'success').sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
      if (!latest) continue;
      const found = validateDeployment(deployment, latest, { ...cfg, sha });
      if (found) {
        target = found;
        break;
      }
    }
    if (!target) return 'unavailable';

    const headers = { accept: 'application/json' };
    // 密钥此刻才读：部署核验已经通过，下面的请求只发往 target.origin。只认 io.secret()（密钥文件），不读环境变量。
    let secret = null;
    try {
      secret = typeof io.secret === 'function' ? io.secret() : null;
    } catch {
      secret = null;
    }
    if (typeof secret === 'string' && secret !== '') headers['x-vercel-protection-bypass'] = secret;
    const response = await io.fetch(target.origin + '/api/health?deep=1', {
      redirect: 'manual', signal: AbortSignal.timeout(10000), headers,
    });
    return parseHealth(response.status, await response.text());
  } catch {
    return 'unavailable';
  }
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const [pr, sha] = process.argv.slice(2);
  process.stdout.write(await probe(pr, sha) + '\n');
  process.exitCode = 0;
}
