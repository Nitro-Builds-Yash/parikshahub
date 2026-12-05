import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { sql } from "drizzle-orm";
import { db } from "../../shared/db.js";
import { getObject, putObject } from "../../shared/s3.js";
import { emit } from "../../shared/outbox.js";
import { hmac } from "../../shared/crypto.js";
import { config } from "../../shared/config.js";
import { SCHEMA } from "./schema.js";

export const cardToken = (candidateId: string, version: number) =>
  `${candidateId}.${version}.${hmac(config.qrSecret, `${candidateId}.${version}`).slice(0, 16)}`;

export function parseCardToken(token: string) {
  const [candidateId, v, sig] = token.split(".");
  const version = Number(v);
  if (!candidateId || !version || cardToken(candidateId, version) !== token) return null;
  return { candidateId, version, sig };
}

async function renderPdf(c: any, version: number): Promise<Buffer> {
  const photo = await getObject(c.photo_key).catch(() => null);
  // The QR opens the public check page (web UI), which asks allocation-api.
  const webBase = process.env.PUBLIC_WEB_URL ?? config.urls.public.replace(/\/api\/allocation\/?$/, "");
  const qr = await QRCode.toBuffer(`${webBase}/verify/${cardToken(c.id, version)}`, { width: 160 });
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  const chunks: Buffer[] = [];
  doc.on("data", (b) => chunks.push(b));
  const done = new Promise<Buffer>((r) => doc.on("end", () => r(Buffer.concat(chunks))));
  doc.fontSize(18).text("Saptagiri State Recruitment Board", { align: "center" });
  doc.fontSize(14).text(`Admit Card  (version ${version})`, { align: "center" }).moveDown();
  try {
    if (photo) doc.image(photo, 400, 120, { width: 100, height: 120 });
  } catch {
    // A damaged photo must not stop the card; the gate officer checks ID instead.
    doc.fontSize(9).text("Photo unavailable - bring photo ID", 400, 160, { width: 110 });
  }
  doc.image(qr, 400, 260, { width: 120 });
  doc.fontSize(11).text(`Roll / Application no: ${c.id}`, 50, 130);
  doc.text(`Name: ${c.name}`).text(`Date of birth: ${String(c.dob).slice(0, 10)}`);
  doc.text(`Centre: ${c.centre_name} (${c.centre_id}), district ${c.district}`);
  doc.text(`Shift: ${c.shift}   Seat: ${c.seat_no}${c.ground_floor ? " (ground floor)" : ""}`);
  if (c.needs_scribe) doc.text("Scribe: approved");
  doc.moveDown().fontSize(9).text("Scan the QR code to check this card is current. Older versions show as invalid.");
  doc.end();
  return done;
}

// Generate (or confirm) the current admit card for one candidate.
// Idempotent and crash-safe:
//  - the card's "fingerprint" is (seat, photo version). If the latest READY
//    card already has it, do nothing (re-running a batch makes no duplicates);
//  - a GENERATING row with the same fingerprint left by a crashed worker is
//    finished under the same version number (no gaps, no new version);
//  - (candidate, version) is the primary key, so two workers racing cannot
//    create two cards of the same version.
export async function generateCard(candidateId: string) {
  const { rows } = await db.execute(sql`
    select c.*, a.run_id, a.seat_id, s.shift, s.seat_no, s.ground_floor, s.centre_id, ce.name as centre_name, ce.district
    from allocation.candidates c
    join allocation.runs r on r.status = 'ACTIVE'
    join allocation.assignments a on a.run_id = r.id and a.candidate_id = c.id
    join allocation.seats s on s.id = a.seat_id
    join allocation.centres ce on ce.id = s.centre_id
    where c.id = ${candidateId}`);
  const c = rows[0] as any;
  if (!c) return { skipped: "no active seat" };

  const latest = (await db.execute(sql`select * from allocation.admit_cards where candidate_id = ${candidateId} order by version desc limit 1`)).rows[0] as any;
  const same = latest && latest.seat_id === c.seat_id && latest.photo_version === c.photo_version;
  if (same && latest.status === "READY") {
    await db.execute(sql`update allocation.candidates set card_dirty = false where id = ${candidateId} and photo_version = ${c.photo_version}`);
    return { skipped: "current" };
  }

  let version: number;
  if (same && latest.status === "GENERATING") version = latest.version;
  else {
    version = (latest?.version ?? 0) + 1;
    await db.execute(sql`insert into allocation.admit_cards (candidate_id, version, run_id, seat_id, photo_version, status)
      values (${candidateId}, ${version}, ${c.run_id}, ${c.seat_id}, ${c.photo_version}, 'GENERATING') on conflict do nothing`);
  }

  const key = `admit-cards/${candidateId}/v${version}.pdf`;
  await putObject(key, await renderPdf(c, version), "application/pdf");

  await db.transaction(async (tx) => {
    const u = await tx.execute(sql`update allocation.admit_cards set status = 'READY', object_key = ${key}, ready_at = now()
      where candidate_id = ${candidateId} and version = ${version} and status = 'GENERATING' returning version`);
    if (!u.rows.length) return; // someone else finished it
    // Invariant 8: everything older is invalid, everywhere (QR check reads this).
    await tx.execute(sql`update allocation.admit_cards set status = 'INVALID', invalid_reason = ${`replaced by version ${version}`}
      where candidate_id = ${candidateId} and version < ${version} and status <> 'INVALID'`);
    await tx.execute(sql`update allocation.candidates set card_dirty = false where id = ${candidateId} and photo_version = ${c.photo_version}`);
    await emit(tx, SCHEMA, "admit_card.issued", { candidateId, version, centreId: c.centre_id, shift: c.shift });
  });
  return { version };
}
