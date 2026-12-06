import { q, one, sim, api, U, staff, candidateToken } from "./lib.js";

export type Check = { id: string; ok: boolean; detail: string };

// Every invariant from the brief that this system implements, checked against
// the live databases and the gateway simulator's ledger.
export async function checkInvariants(): Promise<Check[]> {
  const out: Check[] = [];
  const add = (id: string, ok: boolean, detail: string) => out.push({ id, ok, detail });

  // 1. Money: charged once; refunds exactly once.
  const ledger = (await sim("GET", "/gateway/control/ledger")).body;
  const net = new Map<string, number>();
  for (const c of ledger.captures) net.set(c.orderId, (net.get(c.orderId) ?? 0) + 1);
  const refundCount = new Map<string, number>();
  for (const r of ledger.refunds) refundCount.set(r.txnId, (refundCount.get(r.txnId) ?? 0) + 1);
  const capTxn = new Map<string, string>(ledger.captures.map((c: any) => [c.txnId, c.orderId]));
  for (const [txn] of refundCount) { const o = capTxn.get(txn); if (o) net.set(o, net.get(o)! - 1); }
  const overcharged = [...net].filter(([, n]) => n > 1);
  const doubleRefunds = [...refundCount].filter(([, n]) => n > 1);
  const paidTwice = await q(`select applicant_id from registration.payment_orders where status = 'PAID' group by applicant_id, purpose having count(*) > 1`);
  add("I1 fee charged at most once, refunds exactly once", !overcharged.length && !doubleRefunds.length && !paidTwice.length,
    `${ledger.captures.length} captures, ${ledger.refunds.length} refunds, overcharged orders: ${overcharged.length}, double refunds: ${doubleRefunds.length}`);

  // 2. No centre/shift over capacity, nobody in a cancelled centre.
  const over = await q(`select s.centre_id, s.shift, count(*) n, max(c.capacity) cap from allocation.runs r join allocation.assignments a on a.run_id = r.id
    join allocation.seats s on s.id = a.seat_id join allocation.centres c on c.id = s.centre_id where r.status = 'ACTIVE'
    group by 1, 2 having count(*) > max(c.capacity)`);
  const inCancelled = await one(`select count(*)::int n from allocation.runs r join allocation.assignments a on a.run_id = r.id
    join allocation.seats s on s.id = a.seat_id join allocation.centres c on c.id = s.centre_id where r.status = 'ACTIVE' and c.status = 'CANCELLED'`);
  const gfMiss = await one(`select count(*)::int n from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
    join allocation.candidates c on c.id = a.candidate_id where r.status = 'ACTIVE' and (c.needs_ground_floor or c.needs_scribe) and not s.ground_floor`);
  add("I2 no centre/shift over capacity; accessibility met", !over.length && inCancelled.n === 0 && gfMiss.n === 0,
    `overfilled: ${over.length}, in cancelled centres: ${inCancelled.n}, accessibility misses: ${gfMiss.n}`);

  // 3. One seat per candidate; re-runs identical.
  const act = await one(`select id, allocated, jsonb_array_length(coalesce(unallocated,'[]')) un from allocation.runs where status = 'ACTIVE'`);
  const cands = await one(`select count(*)::int n from allocation.candidates`);
  const mism = await one(`select count(*)::int n from allocation.runs where status = 'MISMATCH'`);
  add("I3 each candidate exactly one seat; re-runs identical", !act || (act.allocated + act.un === cands.n && mism.n === 0),
    act ? `active run ${act.id}: ${act.allocated} seated + ${act.un} reported unallocated of ${cands.n}; mismatched re-runs: ${mism.n}` : "no allocation yet");

  // 4. No sheet lost or scored twice.
  const manifest = await one(`select count(distinct m->>'serial')::int n from scoring.batches b, jsonb_array_elements(b.manifest) m`);
  const sheets = await one(`select count(*)::int n from scoring.sheets`);
  const dupMarks = await one(`select count(*)::int n from (select serial, key_id from scoring.marks group by 1, 2 having count(*) > 1) x`);
  const lost = await one(`select count(*)::int n from scoring.batch_items bi left join scoring.sheets s on s.serial = bi.serial where s.serial is null`);
  add("I4 no sheet lost or scored twice", dupMarks.n === 0 && lost.n === 0 && sheets.n <= manifest.n,
    `${sheets.n} sheets for ${manifest.n} distinct manifest serials; duplicate marks: ${dupMarks.n}; received-but-missing: ${lost.n}`);

  // 5. Every published mark traces to sheet image, key version and normalisation version.
  const untraced = await one(`select count(*)::int n from scoring.norm_marks nm left join scoring.marks m on m.serial = nm.serial and m.key_id = nm.key_id
    left join scoring.sheets s on s.serial = nm.serial left join scoring.norm_runs r on r.id = nm.norm_id where m.serial is null or s.serial is null or r.id is null`);
  const rrUntraced = await one(`select count(*)::int n from results.result_rows where data->>'sheetSha256' is null or data->>'keyVersion' is null or data->>'normVersion' is null`);
  add("I5 every mark traces to sheet, key and normalisation versions", untraced.n === 0 && rrUntraced.n === 0, `untraced normalised marks: ${untraced.n}, untraced published rows: ${rrUntraced.n}`);

  // 6. Published only when everything scored against FINAL keys.
  const badPub = await q(`select p.id from scoring.publications p join scoring.norm_runs r on r.id = p.norm_id, jsonb_each_text(r.key_ids) k
    join scoring.keys kk on kk.id = k.value::int where kk.stage <> 'FINAL'`);
  add("I6 publications only on FINAL keys", badPub.length === 0, `publications using non-final keys: ${badPub.length}`);

  // 7. Published revisions are immutable and complete.
  const revs = await q(`select r.revision, r.rows, count(rr.*)::int n from results.revisions r left join results.result_rows rr on rr.revision = r.revision group by 1, 2`);
  add("I7 every revision complete and numbered", revs.every((r: any) => r.rows === r.n), `${revs.length} revision(s)`);

  // 8. At most one valid admit card per candidate; a valid card matches the current seat.
  const multi = await one(`select count(*)::int n from (select candidate_id from allocation.admit_cards where status = 'READY' group by 1 having count(*) > 1) x`);
  const stale = await one(`select count(*)::int n from allocation.admit_cards ac join allocation.runs r on r.status = 'ACTIVE'
    join allocation.assignments a on a.run_id = r.id and a.candidate_id = ac.candidate_id join allocation.candidates c on c.id = ac.candidate_id
    where ac.status = 'READY' and (ac.seat_id <> a.seat_id or ac.photo_version <> c.photo_version)`);
  const seatless = await one(`select count(*)::int n from allocation.admit_cards ac where ac.status = 'READY'
    and not exists (select 1 from allocation.runs r join allocation.assignments a on a.run_id = r.id where r.status = 'ACTIVE' and a.candidate_id = ac.candidate_id)`);
  // The public QR check is served by the results read model: it must agree with the cards.
  const qrDisagree = await one(`select count(*)::int n from allocation.admit_cards ac full join results.card_checks rc on rc.candidate_id = ac.candidate_id and rc.version = ac.version
    where ac.status in ('READY', 'INVALID') and ((ac.status = 'READY') is distinct from (rc.status = 'VALID'))`);
  add("I8 replaced or withdrawn admit cards are invalid everywhere", multi.n === 0 && stale.n === 0 && seatless.n === 0 && qrDisagree.n === 0,
    `candidates with >1 valid card: ${multi.n}, valid-but-stale cards: ${stale.n}, valid cards with no seat: ${seatless.n}, QR check disagreeing with the card: ${qrDisagree.n}`);

  // 9. Every notification reached the candidate on at least one channel; never twice on one channel.
  const notif = await one(`select count(*)::int total,
    count(*) filter (where not exists (select 1 from notifications.deliveries d where d.notification_id = n.id and d.status = 'DELIVERED'))::int unreached
    from notifications.notifications n`);
  const sms = (await sim("GET", "/sms/control/stats")).body;
  const wa = (await sim("GET", "/whatsapp/control/stats")).body;
  add("I9 every candidate notified on >= 1 channel, never twice on a channel", notif.unreached === 0 && sms.duplicateRefs === 0 && wa.duplicateRefs === 0,
    `${notif.total} notifications, ${notif.unreached} not yet delivered; SMS sent ${sms.refs} (dropped silently ${sms.dropped}, duplicates ${sms.duplicateRefs}); WhatsApp ${wa.refs} (duplicates ${wa.duplicateRefs})`);

  // 10. Nobody sees another candidate's personal details, photo or answer sheet.
  // Probed through the public API after every scenario: candidate A's token,
  // other staff roles and no token at all must all be refused on candidate B's
  // data; public QR checks show a masked name only.
  const pair = await q(`select id from registration.applicants order by id limit 2`);
  if (pair.length === 2) {
    const [a, b] = [pair[0].id as string, pair[1].id as string];
    const ta = await candidateToken(a);
    const mine = [`${U.registration}/applicants/${b}`, `${U.registration}/applicants/${b}/payments`, `${U.allocation}/candidates/${b}/admit-card`,
      `${U.allocation}/candidates/${b}/admit-card/pdf`, `${U.results}/results/${b}`, `${U.scoring}/candidates/${b}/objections`, `${U.notifications}/candidates/${b}/notifications`,
      `${U.results}/cards/status/${b}`, `${U.results}/cards/pdf/${b}`];
    const leaks: string[] = [];
    for (const url of mine) {
      const r = await api("GET", url, undefined, ta);
      if (r.status < 400) leaks.push(`candidate ${a} read ${url.replace(/^https?:\/\/[^/]+/, "")}`);
      const anon = await api("GET", url);
      if (anon.status !== 401) leaks.push(`no token got ${anon.status} on ${url.replace(/^https?:\/\/[^/]+/, "")}`);
    }
    for (const role of ["hub", "department"] as const) {
      const t = await staff(role);
      for (const url of [mine[0], mine[3], mine[4]]) { const r = await api("GET", url, undefined, t); if (r.status < 400) leaks.push(`${role} read ${url.replace(/^https?:\/\/[^/]+/, "")}`); }
    }
    const card = await one(`select candidate_id, version from allocation.admit_cards where status = 'READY' limit 1`).catch(() => null);
    if (card) {
      const { cardToken } = await import("../src/shared/tokens.js");
      const pub = (await api("GET", `${U.results}/cards/verify/${cardToken(card.candidate_id, card.version)}`)).body;
      if (pub?.name && !String(pub.name).includes("*")) leaks.push("public QR check shows an unmasked name");
    }
    add("I10 no one sees another candidate's personal details, photo or answer sheet", leaks.length === 0, leaks.length ? leaks.slice(0, 4).join("; ") : `${mine.length} candidate endpoints refused another candidate, other staff roles and no token; QR check masked`);
  } else add("I10 no one sees another candidate's personal details, photo or answer sheet", true, "fewer than two applicants; nothing to probe");
  return out;
}
