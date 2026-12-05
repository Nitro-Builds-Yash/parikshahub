import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db } from "../../shared/db.js";
import { redis } from "../../shared/redis.js";
import { streamKey, upcast, type Envelope } from "../../shared/events.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Apply one event to the card check read model. Order-independent: a newer
// version always invalidates older ones, whichever arrives first, and a
// withdrawal sticks even if the issue event is replayed afterwards.
export async function applyCardEvent(tx: Tx, e: Envelope<any>) {
  const d = e.data;
  if (e.type === "admit_card.issued") {
    await tx.execute(sql`insert into results.card_checks (candidate_id, version, centre_id, shift, seat_no, masked_name, status, event_id)
      values (${d.candidateId}, ${d.version}, ${d.centreId}, ${d.shift}, ${d.seatNo ?? null}, ${d.maskedName ?? null},
        case when exists (select 1 from results.card_checks x where x.candidate_id = ${d.candidateId} and x.version > ${d.version}) then 'INVALID' else 'VALID' end, ${e.id})
      on conflict (candidate_id, version) do update set centre_id = excluded.centre_id, shift = excluded.shift, seat_no = excluded.seat_no, masked_name = excluded.masked_name`);
    await tx.execute(sql`update results.card_checks set status = 'INVALID', reason = ${`replaced by version ${d.version}`}
      where candidate_id = ${d.candidateId} and version < ${d.version} and status = 'VALID'`);
    // A newer version that is already known invalidates this one.
    await tx.execute(sql`update results.card_checks c set status = 'INVALID', reason = 'replaced by version ' || (select max(version) from results.card_checks m where m.candidate_id = c.candidate_id)
      where c.candidate_id = ${d.candidateId} and c.version = ${d.version} and c.status = 'VALID'
        and exists (select 1 from results.card_checks x where x.candidate_id = c.candidate_id and x.version > c.version)`);
  } else if (e.type === "admit_card.withdrawn") {
    // The withdrawal may arrive before its issue event (different streams): keep a placeholder row.
    await tx.execute(sql`insert into results.card_checks (candidate_id, version, centre_id, shift, status, reason, event_id)
      values (${d.candidateId}, ${d.version}, '', 0, 'INVALID', ${d.reason}, ${e.id})
      on conflict (candidate_id, version) do update set status = 'INVALID', reason = ${d.reason}`);
  }
}

export async function cardChecksHash() {
  const { rows } = await db.execute(sql`select candidate_id, version, centre_id, shift, seat_no, status, reason from results.card_checks order by candidate_id, version`);
  const h = createHash("sha256");
  for (const r of rows as any[]) h.update(`${r.candidate_id}|${r.version}|${r.centre_id}|${r.shift}|${r.seat_no}|${r.status}|${r.reason}\n`);
  return { rows: rows.length, hash: h.digest("hex") };
}

// Rebuild from the broker's history (backed by the allocation outbox).
export async function rebuildCardChecks() {
  const read = async (type: string) => ((await redis().xrange(streamKey(type as any), "-", "+")) as [string, string[]][]).map(([, f]) => upcast(JSON.parse(f[1]) as Envelope));
  const events = [...(await read("admit_card.issued")), ...(await read("admit_card.withdrawn"))]
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  await db.transaction(async (tx) => {
    await tx.execute(sql`truncate results.card_checks`);
    for (const e of events) await applyCardEvent(tx, e);
  });
  return { replayed: events.length, ...(await cardChecksHash()) };
}
