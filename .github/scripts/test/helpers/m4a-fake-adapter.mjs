// 按附录 B.2 的契约实现的假适配器（M4A 2.1b）：全部经 ctx.request 访问模拟应用；密钥只经 ctx.secret。
// 命名导出供子进程 import；makeAdapter(overrides) 供进程内测试替换任一函数或 secrets；默认导出是未改动的一份。
import { createHmac } from "node:crypto";

export const secrets = ["CALLBACK_SIGNING_SECRET"];

export async function sendCallback(ctx, { eventId, valid }) {
  const body = JSON.stringify({ eventId });
  const key = valid ? await ctx.secret("CALLBACK_SIGNING_SECRET") : "wrong-key";
  const signature = createHmac("sha256", key).update(body).digest("hex");
  const response = await ctx.request("/cb", { method: "POST", headers: { "content-type": "application/json", "x-sig": signature }, body });
  return { status: response.status };
}

export async function upload(ctx, { bytes, mime, name }) {
  const response = await ctx.request("/upload", { method: "POST", headers: { "content-type": mime, "x-name": name }, body: bytes });
  const data = response.status < 300 ? await response.json() : {};
  return { status: response.status, id: data.id, sentBytes: bytes.length };
}

export async function triggerFailure(ctx, { runId }) {
  const response = await ctx.request("/fail", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId }) });
  return { id: (await response.json()).id };
}

export async function externalRoundtrip(ctx, { runId }) {
  const response = await ctx.request("/ext", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId }) });
  return await response.json();
}

export async function readBack(ctx, { kind, id }) {
  const response = await ctx.request("/read?kind=" + encodeURIComponent(kind) + "&id=" + encodeURIComponent(id));
  return { found: (await response.json()).found === true };
}

export function makeAdapter(overrides = {}) {
  const adapter = { secrets, sendCallback, upload, triggerFailure, externalRoundtrip, readBack };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) delete adapter[name];
    else adapter[name] = value;
  }
  return adapter;
}

export default makeAdapter();
