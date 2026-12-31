/** 提交指令的正文上限：最大的合法正文不到 1 KB，留足余量。 */
export const MAX_BODY_BYTES = 8 * 1024;

/** 读正文，超过上限就停下、返回 null（先看 content-length，再按实际收到的字节数算；不先整个读进内存，也不先解析）。 */
export async function readLimitedText(request: Request, max = MAX_BODY_BYTES): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? "0") > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
