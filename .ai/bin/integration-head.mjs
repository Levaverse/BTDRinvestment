// 用法：node .ai/bin/integration-head.mjs [--branch integration|main] [--schema-only]
// 在仓库根目录运行（需要 gh 已登录）。核对交付分支当前头：integration-schema 是否可信为绿，
// 以及同一提交的集成全量 e2e（只对 integration；--branch main 时自动只看 schema，供诊断）。
// 输出一行 JSON：{ branch, tip, schema: {state, trusted, run, reason}, fullE2e, e2eRun, code, reason, rerun }
// rerun：只要把同一次运行重跑一遍的两种红（e2e 的 deploy 作业没等到 integration-schema；schema 运行拉不到生成类型的镜像），给出那条 gh run rerun 命令，否则为 null。
// 退出码 0：通过；3：还在出结果，过几分钟重跑；1：红了、不可信，或合并一小时后仍没结果；2：参数或读取错误，不要当作通过。
// 只读：只发 GET，只更新本地远程跟踪引用。导入本文件没有副作用；外部调用都经可注入的 forge，命令行入口用 pathToFileURL 判断。
import { pathToFileURL } from 'node:url';
import { openForge } from './batch-io.mjs';

export const STALE_MINUTES = 60;

const USAGE = 'Usage: integration-head.mjs [--branch integration|main] [--schema-only]';

// 按顺序取第一条成立的（表见 M4-A 2.30）。ageMinutes 是头提交的年龄（分钟）；tipAfter 是读完证据后再读到的头。
export function decide({ schema, fullE2e, e2eRun, schemaOnly, ageMinutes, tipAfter }) {
  const stale = ageMinutes >= STALE_MINUTES;
  if (tipAfter !== schema.tip) return { code: 3, reason: 'head-moved' };
  if (schema.state === 'missing' || schema.state === 'pending') {
    return stale ? { code: 1, reason: 'schema-stale' } : { code: 3, reason: 'schema-pending' };
  }
  if (!schema.trusted) return { code: 1, reason: 'schema-' + schema.state + (schema.reason ? ':' + schema.reason : '') };
  if (schemaOnly) return { code: 0, reason: 'ok' };
  if (fullE2e?.sha === schema.tip && fullE2e.outcome === 'green') return { code: 0, reason: 'ok' };
  if (fullE2e?.sha === schema.tip && fullE2e.outcome === 'red') return { code: 1, reason: 'e2e-red' };
  if (e2eRun === 'deploy-failed') return { code: 1, reason: 'e2e-deploy-failed' };
  if (stale) return { code: 1, reason: 'e2e-stale' };
  return { code: 3, reason: 'e2e-pending' };
}

// 新建台账前的开跑闸门（云端提交服务用）：极简档（base 不是 integration）与 E3 批次（批次名以 e3 开头）不做，也不读 schema；
// 其余只看 integration-schema 是否可信为绿（全量 e2e 由 F1 那一条核对，提交服务不因 e2e 还在跑而拒绝）。
export function startGate({ batch, base = 'integration', readSchema }) {
  if (base !== 'integration') return { ok: true, skipped: 'minimal' };
  if (/^e3/.test(batch ?? '')) return { ok: true, skipped: 'e3' };
  const schema = readSchema();
  return schema.trusted ? { ok: true } : { ok: false, reason: 'schema-' + schema.state };
}

function parseArgs(argv) {
  let branch = 'integration';
  let schemaOnly = false;
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (seen.has(arg)) return null;
    seen.add(arg);
    if (arg === '--schema-only') schemaOnly = true;
    else if (arg === '--branch') {
      const value = argv[index + 1];
      if (value !== 'integration' && value !== 'main') return null;
      branch = value;
      index += 1;
    } else return null;
  }
  return { branch, schemaOnly: schemaOnly || branch === 'main' };
}

export function main(argv, { forge, now = Date.now(), out = console.log, err = console.error } = {}) {
  const args = parseArgs(argv);
  if (!args) {
    err(USAGE);
    return 2;
  }
  const { branch, schemaOnly } = args;
  try {
    const schema = forge.integrationSchema(branch);
    let fullE2e = null;
    let e2eRun;
    let e2eRunId = null;
    if (!schemaOnly) {
      const proof = forge.integrationProof([]);
      fullE2e = proof.tip === schema.tip ? proof.fullE2e : null;
      if (fullE2e?.outcome !== 'green' && fullE2e?.outcome !== 'red') {
        const run = typeof forge.e2eRun === 'function' ? forge.e2eRun(schema.tip) : { state: forge.e2eRunState(schema.tip), id: null };
        e2eRun = run.state;
        e2eRunId = Number.isSafeInteger(run.id) ? run.id : null;
      }
    }
    const tipAfter = forge.branchTip(branch);
    const ageMinutes = Math.floor((now / 1000 - schema.tipTime) / 60);
    const { code, reason } = decide({ schema, fullE2e, e2eRun, schemaOnly, ageMinutes, tipAfter });
    // Two reds that only need the same run again (the cloud submit service does it by itself, once per run): the e2e deploy job gave up
    // waiting before integration-schema turned green, or the schema run could not pull the types image ("infrastructure:" in its status).
    const rerunId = reason === 'e2e-deploy-failed' ? e2eRunId
      : reason.startsWith('schema-failure:infrastructure') && Number.isSafeInteger(schema.failedRun) ? schema.failedRun : null;
    out(JSON.stringify({
      branch, tip: schema.tip,
      schema: { state: schema.state, trusted: schema.trusted, run: schema.run, reason: schema.reason },
      fullE2e: schemaOnly ? 'skipped' : fullE2e, e2eRun: e2eRun ?? null, code, reason,
      rerun: rerunId ? 'gh run rerun ' + rerunId + ' --failed' : null,
    }));
    return code;
  } catch (error) {
    err(String(error?.message ?? error));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2), { forge: openForge(process.cwd()) }));
}
