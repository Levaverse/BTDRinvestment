import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 审查 r1 F3（地基修订 r17 之后）：锁定用例按夹具原文自己算内容哈希，再和调试读回按库里存的正文算的哈希比（src/lib/debug/redact.ts）。

type Scenario = { mocks?: { edgar?: Record<string, { rawBody?: unknown }> } };

/** 夹具场景里 EDGAR Mock 给某份披露文件返回的原文（rawBody 原样）；夹具里没有这份文件或原文为空就抛错。 */
export function fixtureDocument(scenario: string, accession: string, name: string): string {
  const s = JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios", `${scenario}.json`), "utf8")) as Scenario;
  const raw = s.mocks?.edgar?.[`GET /document/${accession}/${name}`]?.rawBody;
  if (typeof raw !== "string" || raw === "") throw new Error(`fixture ${scenario} has no document ${accession}/${name}`);
  return raw;
}

/** 文字按 UTF-8 的 SHA-256（十六进制小写）。 */
export const sha256Hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
