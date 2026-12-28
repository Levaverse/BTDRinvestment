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
