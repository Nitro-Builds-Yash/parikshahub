import { Router } from "express";
import { config } from "../shared/config.js";
import { sha256 } from "../shared/crypto.js";
import { rng } from "../shared/seed.js";
import { httpJson } from "../shared/http.js";

// Scanning-hub simulator. Prints (generates) answer sheets for candidates who
// hold seats, then uploads them over a "poor network": it can break halfway,
// resume, or upload the same batch twice. Some sheets are smudged (need a
// person) and some images are corrupt.
export const hubRouter = Router();

const OPTIONS = ["A", "B", "C", "D"] as const;
// The "true" answers of each shift's paper (what the printed paper intended).
export const paperAnswer = (shift: number, q: number) => OPTIONS[(q * 7 + shift * 3) % 4];
export const paperKey = (shift: number) => Array.from({ length: 150 }, (_, i) => ({ q: i + 1, accept: [paperAnswer(shift, i + 1)] }));

const batches = new Map<string, { hubId: string; sheets: Map<string, Buffer> }>();
const originals = new Map<string, { hubId: string; body: Buffer }>(); // good scans of sheets whose first image was corrupt

async function hubToken() {
  const r = await httpJson(`${config.urls.registration}/auth/staff`, { body: { username: "hub", password: "hub-demo" } });
  return r.body.token as string;
}

function makeSheet(r: () => number, serial: string, candidateId: string, shift: number, smudged: number[]) {
  const ability = 0.35 + r() * 0.55;
  const answers = Array.from({ length: 150 }, (_, i) => {
    const x = r();
    if (x < ability) return paperAnswer(shift, i + 1);
    if (x < ability + 0.1) return null; // left blank
    if (x > 0.995) return "*"; // two bubbles
    return OPTIONS[Math.floor(r() * 4)];
  });
  return Buffer.from("PHSHEET1\n" + JSON.stringify({ serial, candidateId, shift, answers, smudged }));
}

async function upload(batchId: string, token: string, limit = Infinity) {
  const b = batches.get(batchId)!;
  const status = await httpJson(`${config.urls.scoring}/hubs/${b.hubId}/batches/${batchId}`, { headers: { authorization: `Bearer ${token}` } });
  let uploaded = 0;
  for (const serial of status.body.missing as string[]) {
    if (uploaded >= limit) return { uploaded, broken: true };
    const res = await fetch(`${config.urls.scoring}/hubs/${b.hubId}/batches/${batchId}/sheets/${serial}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: new Uint8Array(b.sheets.get(serial)!),
    });
    if (!res.ok) throw new Error(`upload ${serial} failed: ${res.status} ${await res.text()}`);
    uploaded++;
  }
  return { uploaded, broken: false };
}

hubRouter.get("/paper/:shift", (req, res) => res.json(paperKey(Number(req.params.shift))));

hubRouter.post("/run", async (req, res) => {
  const { hubId = "HUB-D01", batchId = `B-${Date.now()}`, seed = 1, centreIds, faults = {} } = req.body ?? {};
  const token = await hubToken();
  const asg = await httpJson(`${config.urls.allocation}/admin/assignments`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 120000 });
  const rows = (asg.body as any[]).filter((a) => !centreIds || centreIds.includes(a.centre_id));
  const r = rng(seed);
  const sheets = new Map<string, Buffer>();
  rows.forEach((a, i) => {
    const serial = `SH${a.shift}-${a.candidate_id.slice(3)}`;
    const smudged = i < (faults.unreadable ?? 0) ? [1 + (i % 150), 1 + ((i * 7) % 150)] : [];
    let img = makeSheet(r, serial, a.candidate_id, a.shift, smudged);
    if (i >= (faults.unreadable ?? 0) && i < (faults.unreadable ?? 0) + (faults.corrupt ?? 0)) {
      originals.set(serial, { hubId, body: img });
      img = Buffer.from("\x89PNG garbage " + serial + " " + "x".repeat(50));
    }
    sheets.set(serial, img);
  });
  const manifest = [...sheets].map(([serial, b]) => ({ serial, sha256: sha256(b) }));
  // A hub sends at most 5000 sheets per batch; bigger runs become parts.
  const parts: string[] = [];
  for (let i = 0; i < manifest.length; i += 5000) {
    const part = i === 0 ? batchId : `${batchId}-p${i / 5000}`;
    const slice = manifest.slice(i, i + 5000);
    batches.set(part, { hubId, sheets: new Map(slice.map((m) => [m.serial, sheets.get(m.serial)!])) });
    await httpJson(`${config.urls.scoring}/hubs/${hubId}/batches`, { body: { batchId: part, sheets: slice }, headers: { authorization: `Bearer ${token}` } });
    parts.push(part);
  }
  let uploaded = 0;
  for (const p of parts) {
    const out = await upload(p, token, faults.breakAfter !== undefined ? faults.breakAfter - uploaded : Infinity);
    uploaded += out.uploaded;
    if (out.broken) return res.json({ batchId, parts, sheets: sheets.size, uploaded, broken: true });
  }
  if (faults.duplicateBatch) {
    // Same sheets, new batch id: the hub thinks it never sent them.
    const dupId = `${batchId}-again`;
    batches.set(dupId, { hubId, sheets: new Map(sheets) });
    await httpJson(`${config.urls.scoring}/hubs/${hubId}/batches`, { body: { batchId: dupId, sheets: manifest.slice(0, 5000) }, headers: { authorization: `Bearer ${token}` } });
    const st = await httpJson(`${config.urls.scoring}/hubs/${hubId}/batches/${dupId}`, { headers: { authorization: `Bearer ${token}` } });
    // Force a full re-send of every sheet regardless of what the server says.
    for (const [serial, body] of [...sheets].slice(0, 5000)) {
      await fetch(`${config.urls.scoring}/hubs/${hubId}/batches/${dupId}/sheets/${serial}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: new Uint8Array(body) });
    }
    return res.json({ batchId, parts, sheets: sheets.size, uploaded, duplicateBatch: dupId, serverSaidMissing: st.body.missing.length });
  }
  res.json({ batchId, parts, sheets: sheets.size, uploaded, broken: false });
});

// Rescan corrupt sheets: upload a good image of the same serial in a new batch.
hubRouter.post("/rescan", async (req, res) => {
  const token = await hubToken();
  const list = [...originals].filter(([serial]) => !req.body?.serials || req.body.serials.includes(serial));
  if (!list.length) return res.json({ rescanned: 0 });
  const batchId = `RESCAN-${Date.now()}`;
  const hubId = list[0][1].hubId;
  batches.set(batchId, { hubId, sheets: new Map(list.map(([s, o]) => [s, o.body])) });
  await httpJson(`${config.urls.scoring}/hubs/${hubId}/batches`, { body: { batchId, sheets: list.map(([serial, o]) => ({ serial, sha256: sha256(o.body) })) }, headers: { authorization: `Bearer ${token}` } });
  for (const [serial, o] of list) {
    const r = await fetch(`${config.urls.scoring}/hubs/${hubId}/batches/${batchId}/sheets/${serial}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body: new Uint8Array(o.body) });
    if (!r.ok) throw new Error(await r.text());
    originals.delete(serial);
  }
  res.json({ rescanned: list.length, batchId });
});

hubRouter.post("/resume", async (req, res) => {
  const { batchId } = req.body;
  const token = await hubToken();
  const parts = [...batches.keys()].filter((k) => k === batchId || k.startsWith(`${batchId}-p`));
  let uploaded = 0;
  for (const p of parts) uploaded += (await upload(p, token)).uploaded;
  res.json({ batchId, uploaded });
});
