import pg from "pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { config } from "../src/shared/config.js";

// Scenario tooling. Talks to services ONLY through their public HTTP APIs and
// the simulators' control endpoints. The one exception is invariants.ts and
// reset(), which read/clean databases directly, as an auditor would.
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
export const one = async (text: string, params: unknown[] = []) => (await q(text, params))[0];

export const U = config.urls;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function api(method: string, url: string, body?: unknown, token?: string) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(300_000),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}

const tokens: Record<string, string> = {};
export async function staff(role: "controller" | "expert" | "hub" | "finance" | "department") {
  if (!tokens[role]) tokens[role] = (await api("POST", `${U.registration}/auth/staff`, { username: role, password: `${role}-demo` })).body.token;
  return tokens[role];
}
export async function candidateToken(id: string) {
  const a = await one(`select dob::text from registration.applicants where id = $1`, [id]);
  return (await api("POST", `${U.registration}/auth/candidate`, { applicantId: id, dob: a.dob })).body.token as string;
}

export async function waitFor<T>(label: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 120_000, everyMs = 500): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// Simulator control endpoints need a controller token.
export const sim = async (method: string, path: string, body?: unknown) => api(method, `${U.simulators}${path}`, body, await staff("controller"));

export const kill = (service: string) => redis.set(`chaos:kill:${service}`, "1");
export const setClock = (iso: string | null) => sim("POST", "/control/clock", { now: iso });

const QUEUES = ["registration-reconcile", "registration-refunds", "allocation", "admit-cards", "scoring", "notify-plan", "notify-sms", "notify-whatsapp", "notify-sweep", "dead-letter"];

// Clean slate for a scenario: empty every service schema, queues and streams.
export async function reset() {
  for (const name of QUEUES) {
    const qq = new Queue(name, { connection: redis });
    await waitFor(`queue ${name} idle`, async () => (await qq.getActiveCount()) === 0, 120_000);
    await qq.drain(false); // waiting jobs only; keep job schedulers' delayed jobs
    for (const j of await qq.getDelayed(0, 100_000)) if (!String(j.id).startsWith("repeat:")) await j.remove().catch(() => {});
    await qq.clean(0, 1_000_000, "completed");
    await qq.clean(0, 1_000_000, "failed");
    await qq.close();
  }
  for (const k of await redis.keys("ev:*")) await redis.xtrim(k, "MAXLEN", 0);
  for (const pat of ["res:*", "alloc:*", "chaos:*"]) for (const k of await redis.keys(pat)) await redis.del(k);
  await setClock(null);
  const tables = await q(`select table_schema, table_name from information_schema.tables
    where table_schema in ('registration','allocation','scoring','results','notifications') and table_type = 'BASE TABLE'`);
  await q(`truncate ${tables.map((t) => `${t.table_schema}.${t.table_name}`).join(", ")} restart identity cascade`);
  await q(`alter sequence registration.applicant_no_seq restart with 1`);
  for (const p of ["/gateway/control/reset", "/sms/control/reset", "/whatsapp/control/reset", "/departments/control/reset"]) await sim("POST", p);
}

// Baseline world: n fee-waived applicants, centres, an active allocation.
export async function baseline(n: number, seed: number, opts: { cards?: boolean } = {}) {
  const ct = await staff("controller");
  await api("POST", `${U.registration}/admin/seed`, { count: n, seed }, ct);
  await waitFor("candidates propagated", async () => {
    const a = await one(`select (select count(*) from allocation.candidates)::int a, (select count(*) from scoring.candidates)::int s`);
    return a.a === n && a.s === n;
  });
  // ~1.75 seats per candidate across 30 districts x 2 centres x 3 shifts
  const per = Math.max(10, Math.ceil((n * 1.75) / (30 * 2 * 3)));
  await api("POST", `${U.allocation}/admin/centres/seed`, { seed, districts: 30, centresPerDistrict: 2, minSeats: Math.ceil(per * 0.6), maxSeats: Math.ceil(per * 1.4) }, ct);
  const run = (await api("POST", `${U.allocation}/admin/allocation/runs`, { mode: "ACTIVATE" }, ct)).body.runId;
  await waitFor("allocation active", async () => (await api("GET", `${U.allocation}/admin/allocation/runs/${run}`, undefined, ct)).body.status === "ACTIVE");
  if (opts.cards) await waitForCards(n);
  return { runId: run };
}

export async function waitForCards(n: number, timeoutMs = 600_000) {
  return waitFor("all admit cards ready", async () => (await one(`select count(distinct candidate_id)::int n from allocation.admit_cards where status = 'READY'`)).n >= n, timeoutMs, 1000);
}

export async function uploadAllSheets(seed: number, faults: Record<string, unknown> = {}) {
  const r = await sim("POST", "/hub/run", { hubId: "HUB-1", batchId: `B-${seed}`, seed, faults });
  if (r.status !== 200) throw new Error(`hub run failed: ${JSON.stringify(r.body)}`);
  return r.body;
}

export async function publishKeys(stage: "PROVISIONAL" | "FINAL", mutate?: (shift: number, items: any[]) => void) {
  const et = await staff("expert");
  const ids: number[] = [];
  for (const shift of [1, 2, 3]) {
    const items = (await api("GET", `${U.simulators}/hub/paper/${shift}`)).body;
    mutate?.(shift, items);
    const r = await api("POST", `${U.scoring}/admin/keys`, { shift, stage, reason: `${stage.toLowerCase()} key`, items }, et);
    ids.push(r.body.id);
  }
  return ids;
}

export async function waitScored(keyIds: number[], timeoutMs = 300_000) {
  return waitFor("all READ sheets scored against keys", async () => {
    const r = await one(`select count(*)::int n from scoring.sheets s join scoring.keys k on k.shift = s.shift and k.id = any($1::int[])
      where s.status = 'READ' and not exists (select 1 from scoring.marks m where m.serial = s.serial and m.key_id = k.id)`, [keyIds]);
    return r.n === 0;
  }, timeoutMs, 1000);
}

// Before checking invariants, let in-flight work finish (e.g. notifications
// still going out at 100/s after a publication). Invariants are about the
// state the system converges to; this waits for it, up to a limit.
// "Settled" must not be decided before the work exists: right after a publication
// minute, the notifications may not have been planned yet (they follow the
// results.revision_published event). So: every announced revision must have its
// notifications planned, nothing may be undelivered, and that must stay true
// for 5 consecutive checks.
export async function settle(timeoutMs = 300_000) {
  let quiet = 0;
  await waitFor("notifications settled", async () => {
    const r = await one(`select
      (select count(*)::int from notifications.notifications x
         where not exists (select 1 from notifications.deliveries d where d.notification_id = x.id and d.status = 'DELIVERED')) as undelivered,
      (select count(*)::int from results.revisions v where v.announced_at is not null
         and not exists (select 1 from notifications.notifications n where n.kind = 'RESULT' and n.ref = v.revision::text)) as unplanned`);
    quiet = r.undelivered === 0 && r.unplanned === 0 ? quiet + 1 : 0;
    return quiet >= 5;
  }, timeoutMs, 1000).catch(() => {});
  // Card generation runs in the background after an allocation is activated; on a
  // slow host it can still be going when a short scenario ends. Let it finish
  // (every seated candidate holds a READY card) before checking the QR read model.
  await waitFor("admit card generation idle", async () => (await one(`select
      (select count(*)::int from allocation.admit_cards where status = 'GENERATING') +
      (select count(*)::int from allocation.runs r join allocation.assignments a on a.run_id = r.id where r.status = 'ACTIVE'
         and not exists (select 1 from allocation.admit_cards ac where ac.candidate_id = a.candidate_id and ac.status = 'READY')) as n`)).n === 0, 180_000, 1000).catch(() => {});
  await waitFor("QR check read model caught up", async () => (await one(`select count(*)::int n from allocation.admit_cards ac left join results.card_checks rc on rc.candidate_id = ac.candidate_id and rc.version = ac.version
    where ac.status in ('READY', 'INVALID') and ((ac.status = 'READY') is distinct from (rc.status = 'VALID'))`)).n === 0, 60_000, 1000).catch(() => {});
  await waitFor("refunds settled", async () => (await one(`select count(*)::int n from registration.refunds where status = 'PENDING'`)).n === 0, 60_000, 1000).catch(() => {});
}
