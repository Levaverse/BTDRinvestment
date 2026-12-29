// 最小真实链路适配器（附录 B.2，E3 动作 3 由 node .ai/bin/real-chain.mjs 在受限子进程里调用）。
// 所有请求只经 ctx.request，密钥只经 ctx.secret；不直连外网、不读文件、不读环境变量。
// 本项目的计划（docs/plan.md"最小真实链路"）：external 做（服务 SEC EDGAR）、failure 做；callback、upload、topology 不适用。
// 用法：node .ai/bin/real-chain.mjs --sha <受测提交> --pilot-pr <试点 PR> --allow-secret DEBUG_TOKEN
//   DEBUG_TOKEN 不在运行器的默认允许列表里，要运行者在命令行点名；适配器用它经 /api/debug/run 触发样板任务。

export const secrets = ["DEBUG_TOKEN"];

const scopeOf = (id) => "e2e-" + String(id).toLowerCase().replace(/[^a-z0-9-]/g, "-");

async function debugCall(ctx, body) {
  const token = await ctx.secret("DEBUG_TOKEN");
  const response = await ctx.request("/api/debug/run", { method: "POST", headers: { "content-type": "application/json", "x-debug-token": token }, body: JSON.stringify(body) });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function runSample(ctx, id, scenario) {
  const scope = scopeOf(id);
  const reg = await debugCall(ctx, { action: "register", scope });
  if (reg.status !== 201) return { ok: false, scope, step: "register" };
  const run = await debugCall(ctx, { action: "run", scope, scenario, data: { runId: id } });
  const job = run.data?.cycles?.[0]?.jobs?.[0];
  return { ok: run.status === 200 && !!job, status: job?.status ?? null, job: job?.job ?? null, scope, step: run.status === 200 ? "job" : "run" };
}

/** 按运行范围读回（GET /api/debug/run?scope=…）：任务记录与这次写入的真实链路记录。 */
async function readScope(ctx, scope) {
  const token = await ctx.secret("DEBUG_TOKEN");
  const response = await ctx.request(`/api/debug/run?scope=${encodeURIComponent(scope)}`, { method: "GET", headers: { "x-debug-token": token } });
  if (response.status !== 200) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function sendCallback() {
  throw new Error("callback 不适用：本项目没有外部回调");
}

export async function upload() {
  throw new Error("upload 不适用：本项目没有上传入口");
}

/** 与 src/features/foundation/samples.ts#EDGAR_MISSING_FILE_REASON 相同：EDGAR 适配器把上游 404 记作 http-404。 */
const MISSING_FILE_REASON = "http-404";

/**
 * 只影响测试数据的失败：请求一个不存在的文件编号，记录状态为失败和简短原因。
 * 交出编号之前先核对（第四次审查 F30）：登记成功、样板任务跑完（任务本身记 ok，表示它按计划记下了失败）、
 * 读回的任务记录里 details.edgar 是 "real"、details.recorded 是 "failed"，并且这次运行写了一条状态为失败、带原因的 failure 记录。
 * 原因必须是上游答复"没有这个文件"（http-404）：超时、被拦截、服务端错误都不是"请求了不存在的文件"的证据（第 10 轮审查 F2）。
 * 任何一步不对就抛错：Mock 的 EDGAR、注册返回 500、任务没跑，都不能当成"这次真的请求了不存在的文件"。
 */
export async function triggerFailure(ctx, { runId }) {
  const id = `${runId}-f`;
  const r = await runSample(ctx, id, "edgar-failure");
  if (!r.ok) throw new Error(`failure 样板没有跑成：${r.step}`);
  if (r.job !== "foundation.edgar-failure" || r.status !== "ok") throw new Error("failure 样板的任务结果不对");
  const back = await readScope(ctx, r.scope);
  if (!back) throw new Error("failure 样板读不回");
  const jobs = Array.isArray(back?.tables?.job_runs) ? back.tables.job_runs : [];
  const job = jobs.find((j) => j?.job === "foundation.edgar-failure" && j?.status === "ok");
  if (job?.details?.edgar !== "real") throw new Error("failure 样板没有用真实 EDGAR");
  if (job?.details?.recorded !== "failed") throw new Error("failure 样板没有记下失败");
  if (job?.details?.reason !== MISSING_FILE_REASON) throw new Error("failure 样板没有得到文件不存在的答复");
  const records = Array.isArray(back?.tables?.real_chain_records) ? back.tables.real_chain_records : [];
  const record = records.find((x) => x?.run_id === id && x?.kind === "failure");
  if (record?.status !== "failed" || typeof record?.reason !== "string" || record.reason === "") throw new Error("failure 记录不对");
  if (record.reason !== MISSING_FILE_REASON) throw new Error("failure 记录的原因不是文件不存在");
  return { id };
}

/**
 * 对 SEC EDGAR 做一次真实往返，应用写进 real_chain_records。
 * manual-test 部署要设 ADAPTER_MODE=sandbox（EDGAR 走真实）和 SEC_CONTACT_EMAIL；Mock 的 EDGAR 也能让样板任务成功，
 * 所以只看任务状态不够：还要读回这次的任务记录，details.edgar 必须是 "real"，并且这次运行写了一条带披露编号的记录。
 */
export async function externalRoundtrip(ctx, { runId }) {
  const r = await runSample(ctx, runId, "edgar-sample");
  if (!r.ok || r.status !== "ok") return { ok: false, ref: runId };
  const back = await readScope(ctx, r.scope);
  const jobs = Array.isArray(back?.tables?.job_runs) ? back.tables.job_runs : [];
  const job = jobs.find((j) => j?.job === "foundation.edgar-sample" && j?.status === "ok");
  const records = Array.isArray(back?.tables?.real_chain_records) ? back.tables.real_chain_records : [];
  const record = records.find((x) => x?.run_id === runId && x?.kind === "external" && x?.status === "ok");
  const real = job?.details?.edgar === "real";
  const accession = typeof record?.external_ref === "string" && /^\d{10}-\d{2}-\d{6}$/.test(record.external_ref);
  return { ok: real && accession, ref: runId };
}

/**
 * 读回（persistence 一项）：本项目 callback、upload 都不适用，real-chain 脚本不会调用它。
 * manual-test 用 Privy 真实登录（plan"最小真实链路"），没有 Mock 会话可开，脚本也不该替人登录；
 * /debug 上的读回由发起人按 docs/acceptance-script.md"真实读取披露"一步用 Privy 登录后核对（审查返修 R2-F7）。
 */
export async function readBack() {
  throw new Error("readBack 不适用：本项目 persistence 不适用；/debug 的读回由发起人用 Privy 登录后人工核对");
}
