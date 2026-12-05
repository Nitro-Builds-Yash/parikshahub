import { sql } from "drizzle-orm";
import type { Tx } from "../../shared/db.js";
import { getObject } from "../../shared/s3.js";
import { sha256 } from "../../shared/crypto.js";

// Import one published snapshot as a new revision, atomically. Re-delivery of
// the same event is harmless (publication_id is unique; inbox also dedupes).
export async function importSnapshot(tx: Tx, d: { publicationId: number; normVersion: number; publishAt: string; reason: string; objectKey: string; sha256: string; rows: number }) {
  const body = await getObject(d.objectKey);
  if (sha256(body) !== d.sha256) throw new Error(`snapshot ${d.objectKey} checksum mismatch`);
  const rev = (await tx.execute(sql`insert into results.revisions (publication_id, norm_version, publish_at, reason, object_key, sha256, rows)
    values (${d.publicationId}, ${d.normVersion}, ${d.publishAt}, ${d.reason}, ${d.objectKey}, ${d.sha256}, ${d.rows})
    on conflict (publication_id) do nothing returning revision`)).rows[0] as any;
  if (!rev) return null;
  const lines = body.toString().split("\n").filter(Boolean);
  if (lines.length !== d.rows) throw new Error("snapshot row count mismatch");
  for (let i = 0; i < lines.length; i += 2000) {
    const chunk = lines.slice(i, i + 2000).map((l) => JSON.parse(l));
    await tx.execute(sql`insert into results.result_rows (revision, candidate_id, rank, data)
      select ${rev.revision}, x->>'candidateId', (x->>'rank')::int, x from jsonb_array_elements(${JSON.stringify(chunk)}::jsonb) x`);
  }
  return rev.revision as number;
}
