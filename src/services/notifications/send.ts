import { sql } from "drizzle-orm";
import { db } from "../../shared/db.js";
import { now } from "../../shared/clock.js";
import { config } from "../../shared/config.js";
import { httpJson } from "../../shared/http.js";
import { hmac } from "../../shared/crypto.js";
import { enqueue, queue } from "../../shared/queue.js";
import { getObject } from "../../shared/s3.js";
import { sha256 } from "../../shared/crypto.js";
import { log } from "../../shared/logger.js";
import { redis } from "../../shared/redis.js";

// How long to wait for an SMS delivery receipt before falling back to WhatsApp.
// The vendor drops ~2% silently, so "no receipt" is the only signal we get.
export const RECEIPT_TIMEOUT_MS = Number(process.env.SMS_RECEIPT_TIMEOUT_MS ?? 30_000);
const VENDOR = { SMS: `${config.urls.simulators}/sms`, WHATSAPP: `${config.urls.simulators}/whatsapp` } as const;
export const deptSecret = (dept: string) => hmac(process.env.DEPT_SECRET ?? "dev-dept-secret", dept);

// Result day: 9 lakh people must be told within 30 minutes, but the SMS vendor
// takes only 100 a second (9 lakh would take 2.5 hours). So each wave gets an SMS
// budget: what the vendor can send inside the deadline, minus the SMS backlog
// already queued. Anyone beyond the budget goes to WhatsApp first (costs more,
// reliable, late receipts); either channel falls back to the other if it fails.
// One setting for both the queue limiter and the result-day SMS budget.
export const SMS_PER_SECOND = Number(process.env.SMS_RATE_PER_SEC ?? 100);
export const NOTIFY_DEADLINE_S = Number(process.env.NOTIFY_DEADLINE_S ?? 30 * 60);
export const smsBudget = (backlog: number, rate = SMS_PER_SECOND, deadlineS = NOTIFY_DEADLINE_S, headroom = 0.8) =>
  Math.max(0, Math.floor(rate * deadlineS * headroom) - backlog);

// Create notifications (+ one QUEUED primary delivery each) and queue the jobs.
// Idempotent: unique keys make a second run insert nothing new.
export async function createNotifications(items: { candidateId: string; kind: string; ref: string; text: string }[]) {
  const backlog = Number(((await db.execute(sql`select count(*)::int n from notifications.deliveries where channel = 'SMS' and status in ('QUEUED','SENDING')`)).rows[0] as any).n);
  // The deadline can be scaled down for a scaled-down test run (scenario s19).
  const scaled = Number(await redis().get("notify:deadline_s"));
  let budget = smsBudget(backlog, SMS_PER_SECOND, scaled > 0 ? scaled : NOTIFY_DEADLINE_S);
  for (let i = 0; i < items.length; i += 2000) {
    const chunk = items.slice(i, i + 2000);
    // One statement: the notification and its first delivery are created together
    // (a crash cannot leave a notification with no channel). The first `budget`
    // go SMS-first, the rest WhatsApp-first.
    const ins = await db.execute(sql`
      with x as (select * from jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb) as x("candidateId" text, kind text, ref text, text text)),
      n as (insert into notifications.notifications (candidate_id, kind, ref, text) select "candidateId", kind, ref, text from x
            on conflict (candidate_id, kind, ref) do nothing returning id, candidate_id),
      d as (insert into notifications.deliveries (notification_id, channel)
            select id, case when row_number() over (order by candidate_id) <= ${budget} then 'SMS' else 'WHATSAPP' end from n
            on conflict do nothing returning notification_id, channel)
      select notification_id, channel from d`);
    const rows = ins.rows as any[];
    const sms = rows.filter((r) => r.channel === "SMS").map((r) => r.notification_id as string);
    const wa = rows.filter((r) => r.channel === "WHATSAPP").map((r) => r.notification_id as string);
    budget = Math.max(0, budget - sms.length);
    for (const [q, pre, list] of [["notify-sms", "sms", sms], ["notify-whatsapp", "wa", wa]] as const)
      for (let j = 0; j < list.length; j += 1000)
        await queue(q).addBulk(list.slice(j, j + 1000).map((id) => ({ name: "send", data: { notificationId: id }, opts: { jobId: `${pre}_${id}` } })));
    if (wa.length) log.info({ sms: sms.length, whatsapp: wa.length }, "SMS budget for the deadline used up; rest go WhatsApp-first");
  }
}

// Send one message on one channel, at most once.
//  - QUEUED -> SENDING is a compare-and-set: only one worker proceeds.
//  - A worker that crashed after SENDING may or may not have reached the
//    vendor. The retry asks the vendor by our reference instead of resending.
export async function sendOne(notificationId: string, channel: "SMS" | "WHATSAPP") {
  const row = (await db.execute(sql`select d.status, n.text, r.phone from notifications.deliveries d join notifications.notifications n on n.id = d.notification_id
    left join notifications.recipients r on r.candidate_id = n.candidate_id where d.notification_id = ${notificationId} and d.channel = ${channel}`)).rows[0] as any;
  if (!row || ["SENT", "DELIVERED", "FAILED"].includes(row.status)) return { skipped: row?.status };
  const ref = `${notificationId}:${channel}`;
  if (row.status === "SENDING") {
    const look = await httpJson(`${VENDOR[channel]}/lookup?ref=${encodeURIComponent(ref)}`);
    if (look.status === 200) {
      await db.execute(sql`update notifications.deliveries set status = 'SENT', vendor_msg_id = ${look.body.msgId}, sent_at = ${now().toISOString()} where notification_id = ${notificationId} and channel = ${channel} and status = 'SENDING'`);
      return { recovered: true };
    }
  } else {
    const c = await db.execute(sql`update notifications.deliveries set status = 'SENDING' where notification_id = ${notificationId} and channel = ${channel} and status = 'QUEUED' returning 1`);
    if (!c.rows.length) return { skipped: "raced" };
  }
  if (!row.phone) {
    await db.execute(sql`update notifications.deliveries set status = 'FAILED', error = 'no phone number' where notification_id = ${notificationId} and channel = ${channel}`);
    return { failed: "no phone" };
  }
  const res = await httpJson(`${VENDOR[channel]}/send`, { body: { to: row.phone, text: row.text, ref, receiptUrl: `${config.urls.notifications}/webhooks/${channel.toLowerCase()}` } });
  if (res.status === 429 || res.status >= 500) {
    // Vendor busy: put it back and back off (back-pressure, nothing lost).
    await db.execute(sql`update notifications.deliveries set status = 'QUEUED' where notification_id = ${notificationId} and channel = ${channel} and status = 'SENDING'`);
    throw Object.assign(new Error(`${channel} vendor ${res.status}`), { vendorBusy: res.status === 429 });
  }
  if (res.status !== 200) {
    await db.execute(sql`update notifications.deliveries set status = 'FAILED', error = ${`vendor ${res.status}`} where notification_id = ${notificationId} and channel = ${channel}`);
    return { failed: res.status };
  }
  await db.execute(sql`update notifications.deliveries set status = 'SENT', vendor_msg_id = ${res.body.msgId}, sent_at = ${now().toISOString()}
    where notification_id = ${notificationId} and channel = ${channel} and status = 'SENDING'`);
  return { sent: res.body.msgId };
}

export async function receipt(channel: "SMS" | "WHATSAPP", ref: string, status: string) {
  const [notificationId] = ref.split(":");
  if (status !== "DELIVERED") return;
  await db.execute(sql`update notifications.deliveries set status = 'DELIVERED', delivered_at = ${now().toISOString()}
    where notification_id = ${notificationId} and channel = ${channel} and status in ('SENDING','SENT')`);
}

// Fallback: SMS with no receipt after the timeout (or failed outright) gets a
// WhatsApp delivery, once (primary key), unless some channel already delivered.
export async function fallbackSweep() {
  const cutoff = new Date(now().getTime() - RECEIPT_TIMEOUT_MS).toISOString();
  const ins = await db.execute(sql`insert into notifications.deliveries (notification_id, channel)
    select d.notification_id, 'WHATSAPP' from notifications.deliveries d
    where d.channel = 'SMS' and ((d.status = 'SENT' and d.sent_at < ${cutoff}) or d.status = 'FAILED')
      and not exists (select 1 from notifications.deliveries w where w.notification_id = d.notification_id and w.channel = 'WHATSAPP')
    limit 5000
    on conflict do nothing returning notification_id`);
  const ids = (ins.rows as any[]).map((r) => r.notification_id);
  for (let j = 0; j < ids.length; j += 1000)
    await queue("notify-whatsapp").addBulk(ids.slice(j, j + 1000).map((id: string) => ({ name: "send", data: { notificationId: id }, opts: { jobId: `wa_${id}` } })));
  // WhatsApp-first deliveries the vendor refused fall back to SMS, once.
  const back = await db.execute(sql`insert into notifications.deliveries (notification_id, channel)
    select d.notification_id, 'SMS' from notifications.deliveries d
    where d.channel = 'WHATSAPP' and d.status = 'FAILED'
      and not exists (select 1 from notifications.deliveries s where s.notification_id = d.notification_id and s.channel = 'SMS')
    limit 5000
    on conflict do nothing returning notification_id`);
  for (const r of back.rows as any[]) await enqueue("notify-sms", "send", { notificationId: r.notification_id }, { jobId: `sms_${r.notification_id}` });
  // Re-queue anything still QUEUED a minute later: its job was lost (crash
  // between commit and enqueue) or gave up after retries. A fresh job id per
  // minute, because BullMQ ignores an add whose id is still in its failed list.
  const lost = await db.execute(sql`select notification_id, channel from notifications.deliveries where status = 'QUEUED' and queued_at < now() - interval '60 seconds' limit 2000`);
  const bucket = Math.floor(Date.now() / 60_000);
  for (const r of lost.rows as any[]) await enqueue(r.channel === "SMS" ? "notify-sms" : "notify-whatsapp", "send", { notificationId: r.notification_id }, { jobId: `${r.channel === "SMS" ? "sms" : "wa"}_${r.notification_id}_r${bucket}` });
  return { fallback: ids.length };
}

// Import a published revision's notify file: candidate notifications + department messages.
export async function planRevision(d: { revision: number; reason: string; notifyKey: string; sha256: string }) {
  const body = await getObject(d.notifyKey);
  if (sha256(body) !== d.sha256) throw new Error("notify file checksum mismatch");
  const f = JSON.parse(body.toString());
  const items = (f.candidates as any[]).map((c) => ({
    candidateId: c.candidate_id, kind: "RESULT", ref: String(d.revision),
    text: c.prev_rank ? `Your result was revised (revision ${d.revision}: ${d.reason}). Rank ${c.prev_rank} -> ${c.rank}. Details on the portal.` : `Your result is published. Rank ${c.rank}, normalised marks ${c.normalised}. Details on the portal.`,
  }));
  await createNotifications(items);
  for (const [dept, v] of Object.entries(f.departments as Record<string, any>)) {
    await db.execute(sql`insert into notifications.dept_messages (department, revision, payload, next_attempt_at)
      values (${dept}, ${d.revision}, ${JSON.stringify({ department: dept, revision: d.revision, reason: d.reason, ...v })}::jsonb, ${now().toISOString()})
      on conflict (department, revision) do nothing`);
  }
  return { candidates: items.length, departments: Object.keys(f.departments).length };
}

// Department delivery: signed, retried with back-off (30 s doubling, max 1 h)
// for as long as it takes. A department that was down catches up when it
// returns, and can also pull GET /departments/:id/messages?since=.
export async function deptSweep() {
  const due = (await db.execute(sql`select * from notifications.dept_messages where status = 'PENDING' and next_attempt_at <= ${now().toISOString()} order by created_at limit 50`)).rows as any[];
  for (const m of due) {
    const body = JSON.stringify({ id: m.id, ...m.payload });
    const ts = String(now().getTime());
    let ok = false, err = "";
    try {
      const r = await fetch(`${config.urls.simulators}/departments/${m.department}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-timestamp": ts, "x-signature": hmac(deptSecret(m.department), `${ts}.${body}`) },
        body, signal: AbortSignal.timeout(5000),
      });
      ok = r.ok;
      err = ok ? "" : `HTTP ${r.status}`;
    } catch (e: any) { err = e.message; }
    if (ok) await db.execute(sql`update notifications.dept_messages set status = 'DELIVERED', delivered_at = ${now().toISOString()}, attempts = attempts + 1 where id = ${m.id}`);
    else {
      const delay = Math.min(30_000 * 2 ** m.attempts, 3_600_000);
      await db.execute(sql`update notifications.dept_messages set attempts = attempts + 1, last_error = ${err}, next_attempt_at = ${new Date(now().getTime() + delay).toISOString()} where id = ${m.id}`);
      log.warn({ dept: m.department, revision: m.revision, attempt: m.attempts + 1, err }, "department delivery failed; will retry");
    }
  }
  return { tried: due.length };
}
