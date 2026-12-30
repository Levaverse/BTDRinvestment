import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { dec, iso, IsoTime, Scope } from "./common";

// Disclosure：disclosures 提供，facts 使用。没读全的不返回（W-06）。
export const DisclosureSchema = z.object({
  scope: Scope,
  accession: z.string().regex(/^\d{10}-\d{2}-\d{6}$/),
  form: z.string().min(1),
  filedAt: IsoTime.nullable(),
  url: z.string().nullable(),
  sourceHash: z.string().nullable(),
  complete: z.literal(true),
  documents: z.array(z.object({ name: z.string(), contentType: z.string().nullable(), bytes: z.number().int().nullable(), sha256: z.string().nullable() })).min(1),
});
export type Disclosure = z.infer<typeof DisclosureSchema>;

type Row = { accession: string; form: string; filed_at: unknown; url: string | null; source_hash: string | null };
type DocRow = { accession: string; name: string; content_type: string | null; bytes: unknown; sha256: string | null; complete: boolean };

export async function readComplete(db: Queryable, scope: string, accession?: string): Promise<Disclosure[]> {
  const found = await db.query<Row>(
    `select accession, form, filed_at, url, source_hash from disclosures where scope = $1 and complete and ($2::text is null or accession = $2) order by filed_at nulls last, accession`,
    [scope, accession ?? null],
  );
  if (found.rows.length === 0) return [];
  const docs = await db.query<DocRow>("select accession, name, content_type, bytes, sha256, complete from disclosure_documents where scope = $1 and accession = any($2::text[])", [
    scope,
    found.rows.map((r) => r.accession),
  ]);
  const out: Disclosure[] = [];
  for (const r of found.rows) {
    const mine = docs.rows.filter((d) => d.accession === r.accession);
    if (mine.length === 0 || mine.some((d) => !d.complete)) continue;
    out.push(
      DisclosureSchema.parse({
        scope,
        accession: r.accession,
        form: r.form,
        filedAt: iso(r.filed_at),
        url: r.url,
        sourceHash: r.source_hash,
        complete: true,
        documents: mine.map((d) => ({ name: d.name, contentType: d.content_type, bytes: d.bytes === null ? null : Number(dec(d.bytes)), sha256: d.sha256 })),
      }),
    );
  }
  return out;
}

// ── E1b 返修（l1）：G-g6-01 到 G-g6-09、G-g7-03 ──
// W-06 补充：后台任务（facts.extract）按运行范围和披露编号读完整正文。完整性判定与 readComplete 相同（披露标为读全、
// 至少一个附件、每个附件都读全）；另外每个附件都要有正文（body 不为 null），缺一份正文就整份不返回——
// plan 4.3"引用必须在原文里逐字找到"，缺正文的附件核对不了引用。正文原样返回（不裁剪、不改写空白），由调用方当作数据处理。
// 只给后台任务用：网页不读正文（调试读回照旧遮盖 body）。
export const DisclosureDocumentWithBody = z.object({ name: z.string(), contentType: z.string().nullable(), bytes: z.number().int().nullable(), sha256: z.string().nullable(), body: z.string() });
export const DisclosureWithBodiesSchema = DisclosureSchema.extend({ documents: z.array(DisclosureDocumentWithBody).min(1) });
export type DisclosureWithBodies = z.infer<typeof DisclosureWithBodiesSchema>;

type BodyRow = DocRow & { body: string | null };

export async function readCompleteWithBodies(db: Queryable, scope: string, accession?: string): Promise<DisclosureWithBodies[]> {
  const headers = await readComplete(db, scope, accession);
  if (headers.length === 0) return [];
  const docs = await db.query<BodyRow>(
    "select accession, name, content_type, bytes, sha256, complete, body from disclosure_documents where scope = $1 and accession = any($2::text[]) order by accession, name",
    [scope, headers.map((h) => h.accession)],
  );
  const out: DisclosureWithBodies[] = [];
  for (const h of headers) {
    const mine = docs.rows.filter((d) => d.accession === h.accession);
    // readComplete 与这次查询之间附件有变（另一事务改了完整性或删了附件）：按读不全处理，不拿半份。
    if (mine.length === 0 || mine.length !== h.documents.length || mine.some((d) => !d.complete || typeof d.body !== "string")) continue;
    out.push(
      DisclosureWithBodiesSchema.parse({
        ...h,
        documents: mine.map((d) => ({ name: d.name, contentType: d.content_type, bytes: d.bytes === null ? null : Number(dec(d.bytes)), sha256: d.sha256, body: d.body })),
      }),
    );
  }
  return out;
}
