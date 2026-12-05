import { Router } from "express";
import { randomUUID, createHash } from "node:crypto";
import { hmacOk, hmac } from "../shared/crypto.js";
import { now } from "../shared/clock.js";
import { log } from "../shared/logger.js";

// SMS and WhatsApp vendor simulators.
// SMS: 100 messages/second (429 above that) and ~2% silently dropped: the API
// says OK but no message and no receipt ever arrive. WhatsApp: reliable but
// receipts arrive late. Both count every send per reference so tests can prove
// nobody got the same notification twice on a channel.
function vendor(name: string, defaults: { dropPct: number; receiptDelayMs: number; ratePerSec: number }) {
  const r = Router();
  const cfg = { ...defaults, down: false };
  const byRef = new Map<string, { msgId: string; to: string; sends: number; dropped: boolean; delivered: boolean }>();
  let windowStart = 0, inWindow = 0, rateLimited = 0;
  const dropFor = (ref: string) => createHash("sha256").update(ref).digest()[0] < (cfg.dropPct / 100) * 256;

  r.post("/send", (req, res) => {
    if (cfg.down) return res.status(503).json({ error: "vendor unavailable" });
    const t = Date.now();
    if (t - windowStart >= 1000) { windowStart = t; inWindow = 0; }
    if (++inWindow > cfg.ratePerSec) { rateLimited++; return res.status(429).json({ error: "rate limit" }); }
    const { to, ref, receiptUrl } = req.body;
    const prev = byRef.get(ref);
    const rec = prev ?? { msgId: `${name}-${randomUUID().slice(0, 8)}`, to, sends: 0, dropped: dropFor(ref), delivered: false };
    rec.sends++;
    byRef.set(ref, rec);
    if (!rec.dropped && receiptUrl) {
      setTimeout(async () => {
        rec.delivered = true;
        await fetch(receiptUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ msgId: rec.msgId, ref, status: "DELIVERED" }) }).catch(() => {});
      }, cfg.receiptDelayMs);
    }
    res.json({ msgId: rec.msgId, status: "ACCEPTED" }); // a dropped message looks exactly the same
  });
  r.get("/lookup", (req, res) => {
    const rec = byRef.get(String(req.query.ref));
    return rec ? res.json({ msgId: rec.msgId }) : res.status(404).json({ error: "unknown ref" });
  });
  r.post("/control/faults", (req, res) => { Object.assign(cfg, req.body); res.json(cfg); });
  r.post("/control/reset", (_req, res) => { byRef.clear(); rateLimited = 0; Object.assign(cfg, defaults, { down: false }); res.json({ ok: true }); });
  r.get("/control/stats", (_req, res) => {
    const all = [...byRef.values()];
    res.json({ refs: all.length, sends: all.reduce((a, b) => a + b.sends, 0), duplicateRefs: all.filter((x) => x.sends > 1).length, dropped: all.filter((x) => x.dropped).length, delivered: all.filter((x) => x.delivered).length, rateLimited, config: cfg });
  });
  r.get("/control/refs", (_req, res) => res.json(Object.fromEntries([...byRef].map(([k, v]) => [k, { sends: v.sends, dropped: v.dropped, delivered: v.delivered }]))));
  return r;
}

export const smsRouter = vendor("sms", { dropPct: 2, receiptDelayMs: 300, ratePerSec: 100 });
export const whatsappRouter = vendor("wa", { dropPct: 0, receiptDelayMs: 3000, ratePerSec: 1000 });

// Recruiting-department endpoints. Each verifies the HMAC signature and the
// timestamp, dedupes by message id, and can be switched "down" (HTTP 503).
export const departmentsRouter = Router();
const deptSecret = (d: string) => hmac(process.env.DEPT_SECRET ?? "dev-dept-secret", d);
const down = new Set<string>();
const inbox = new Map<string, Map<string, { revision: number; times: number }>>();
let badSignatures = 0;
departmentsRouter.post("/:id/inbox", (req, res) => {
  const id = String(req.params.id);
  if (down.has(id)) return res.status(503).json({ error: "department server down" });
  const ts = req.header("x-timestamp") ?? "";
  const raw = JSON.stringify(req.body);
  if (!hmacOk(deptSecret(id), `${ts}.${raw}`, req.header("x-signature")) || Math.abs(now().getTime() - Number(ts)) > 5 * 60_000) {
    badSignatures++;
    return res.status(401).json({ error: "bad signature or stale timestamp" });
  }
  const box = inbox.get(id) ?? new Map();
  inbox.set(id, box);
  const m = box.get(req.body.id) ?? { revision: req.body.revision, times: 0 };
  m.times++;
  box.set(req.body.id, m);
  log.info({ dept: id, revision: req.body.revision, times: m.times }, "department received notification");
  res.json({ ok: true });
});
departmentsRouter.post("/control/down", (req, res) => {
  for (const d of req.body.departments ?? []) req.body.down ? down.add(d) : down.delete(d);
  res.json({ down: [...down] });
});
departmentsRouter.get("/control/state", (_req, res) => {
  res.json({ down: [...down], badSignatures, received: Object.fromEntries([...inbox].map(([d, b]) => [d, [...b.values()]])) });
});
departmentsRouter.post("/control/reset", (_req, res) => { down.clear(); inbox.clear(); badSignatures = 0; res.json({ ok: true }); });
