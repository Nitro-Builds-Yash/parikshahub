import { sql } from "drizzle-orm";
import { createApp, listen, HttpError } from "../../shared/http.js";
import { db, runMigrations } from "../../shared/db.js";
import { auth, principal } from "../../shared/auth.js";
import { startClock } from "../../shared/clock.js";
import { SCHEMA } from "./schema.js";
import { receipt } from "./send.js";

await runMigrations(SCHEMA);
await startClock();
const app = createApp();

// Delivery receipts from the vendors (they may arrive late, twice, or never).
app.post("/webhooks/sms", async (req, res) => { await receipt("SMS", String(req.body.ref), String(req.body.status)); res.json({ ok: true }); });
app.post("/webhooks/whatsapp", async (req, res) => { await receipt("WHATSAPP", String(req.body.ref), String(req.body.status)); res.json({ ok: true }); });

// Pull API for departments: everything since a revision, so a department that
// was down can always catch up, even without the push.
app.get("/departments/:id/messages", auth("department", "controller"), async (req, res) => {
  const id = String(req.params.id);
  const p = principal(req);
  if (p.role === "department" && p.sub !== "department" && p.sub !== id) throw new HttpError(403, "forbidden");
  const since = Number(req.query.since ?? 0);
  const { rows } = await db.execute(sql`select id, revision, payload, status, created_at from notifications.dept_messages where department = ${id} and revision > ${since} order by revision`);
  res.json(rows);
});

app.get("/admin/notifications/summary", auth("controller"), async (_req, res) => {
  const d = (await db.execute(sql`select channel, status, count(*)::int n from notifications.deliveries group by 1, 2 order by 1, 2`)).rows;
  const n = (await db.execute(sql`select count(*)::int total, count(*) filter (where exists (select 1 from notifications.deliveries d where d.notification_id = x.id and d.status = 'DELIVERED'))::int reached from notifications.notifications x`)).rows[0];
  const dept = (await db.execute(sql`select department, revision, status, attempts, last_error from notifications.dept_messages order by revision, department`)).rows;
  res.json({ notifications: n, deliveries: d, departments: dept });
});

app.get("/candidates/:id/notifications", auth("candidate", "controller"), async (req, res) => {
  const id = String(req.params.id);
  const p = principal(req);
  if (p.role === "candidate" && p.sub !== id) throw new HttpError(403, "forbidden");
  const { rows } = await db.execute(sql`select n.kind, n.ref, n.text, n.created_at, coalesce(json_agg(json_build_object('channel', d.channel, 'status', d.status) order by d.channel) filter (where d.channel is not null), '[]') as channels
    from notifications.notifications n left join notifications.deliveries d on d.notification_id = n.id where n.candidate_id = ${id} group by n.id order by n.created_at`);
  res.json(rows);
});

listen(app, "notifications");
