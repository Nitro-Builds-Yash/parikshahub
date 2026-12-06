import { checkInvariants } from "./invariants.js";
import { api, sim, U, q, one, staff, candidateToken, waitFor, kill, setClock, baseline, waitForCards, uploadAllSheets, publishKeys, waitScored, sleep, redis } from "./lib.js";

// A different valid 1x1 PNG (white) for the photo-update scenario.
const NEW_PHOTO = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAG7buVgAAAABJRU5ErkJggg==";
type Ctx = { seed: number; n: number; log: (...a: unknown[]) => void };
export type Scenario = { id: string; title: string; run: (c: Ctx) => Promise<string> };
const assert = (cond: unknown, msg: string) => { if (!cond) throw new Error(`assertion failed: ${msg}`); };
const gw = (path: string, body?: unknown) => (path.startsWith("/control") ? sim("POST", `/gateway${path}`, body) : api("POST", `${U.simulators}/gateway${path}`, body));

export const scenarios: Scenario[] = [
  {
    id: "s01",
    title: "Gateway times out, then sends the success callback twice, one an hour late",
    async run({ log }) {
      const a = (await api("POST", `${U.registration}/applicants`, { name: "Pay Test", dob: "1999-03-04", email: "pay@example.test", phone: "9000012345", districtPrefs: ["D01", "D02", "D03"] })).body;
      await gw("/control/faults", { timeoutNext: 1, duplicateCallback: true });
      const first = await api("POST", `${U.registration}/applicants/${a.applicantId}/fee/pay`, {}, a.token);
      log("first pay call (gateway timed out):", first.body.status);
      assert(first.body.status === "PENDING", "a timed-out charge must stay PENDING, not be retried");
      // The impatient applicant clicks Pay again: must not create a second charge.
      const again = await api("POST", `${U.registration}/applicants/${a.applicantId}/fee/pay`, {}, a.token);
      log("second click:", again.body.status);
      await waitFor("fee PAID", async () => (await one(`select fee_status from registration.applicants where id = $1`, [a.applicantId])).fee_status === "PAID", 30_000);
      // "One of them an hour late": replay the callback now.
      const order = await one(`select id from registration.payment_orders where applicant_id = $1`, [a.applicantId]);
      await gw("/control/replay-callback", { orderId: order.id });
      await sleep(1000);
      const ledger = (await sim("GET", "/gateway/control/ledger")).body;
      const caps = ledger.captures.filter((c: any) => c.orderId === order.id).length;
      const events = await one(`select count(*)::int n from registration.outbox where type = 'payment.confirmed' and envelope->'data'->>'orderId' = $1`, [order.id]);
      assert(caps === 1, `exactly one capture at the gateway (got ${caps})`);
      assert(events.n === 1, `exactly one payment.confirmed event (got ${events.n})`);
      // Extra: the gateway double-captures with no callback at all; settlement reconciliation must refund it once.
      await gw("/control/faults", { duplicateCaptureNext: 1, dropCallbacks: true });
      await api("POST", `${U.simulators}/gateway/charge`, { orderId: order.id, amountPaise: 50000, callbackUrl: `${U.registration}/webhooks/gateway` });
      await waitFor("duplicate capture refunded", async () => (await one(`select count(*)::int n from registration.refunds where order_id = $1 and status = 'DONE'`, [order.id])).n === 1, 60_000, 1000);
      return `1 capture kept, 3 callbacks absorbed, 1 forced double-capture refunded once`;
    },
  },
  {
    id: "s02",
    title: "Allocation: no overfill, accessibility met, re-run gives identical result",
    async run({ seed, n, log }) {
      const { runId } = await baseline(n, seed);
      const ct = await staff("controller");
      const v = (await api("POST", `${U.allocation}/admin/allocation/runs`, { mode: "VERIFY" }, ct)).body.runId;
      const r = await waitFor("verify run done", async () => { const x = (await api("GET", `${U.allocation}/admin/allocation/runs/${v}`, undefined, ct)).body; return ["VERIFIED", "MISMATCH"].includes(x.status) && x; });
      const act = (await api("GET", `${U.allocation}/admin/allocation/runs/${runId}`, undefined, ct)).body;
      log(`active output hash ${act.output_hash.slice(0, 12)}, re-run hash ${r.output_hash.slice(0, 12)}`);
      assert(r.status === "VERIFIED", "re-run must match the active run exactly");
      const gf = await one(`select count(*)::int n from allocation.candidates where needs_ground_floor or needs_scribe`);
      return `${act.allocated} seated, ${act.unallocated} unallocated, ${gf.n} accessibility candidates; re-run VERIFIED`;
    },
  },
  {
    id: "s03",
    title: "A centre cancels days before the exam: only its candidates move, cards reissued, old cards invalid",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await waitForCards(n);
      const ct = await staff("controller");
      const centre = (await one(`select s.centre_id, count(*)::int k from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
        where r.status = 'ACTIVE' group by 1 order by 2 desc limit 1`)).centre_id;
      const before = new Map((await q(`select a.candidate_id, a.seat_id, s.centre_id, s.shift from allocation.runs r join allocation.assignments a on a.run_id = r.id
        join allocation.seats s on s.id = a.seat_id where r.status = 'ACTIVE'`)).map((r: any) => [r.candidate_id, r]));
      const affected = [...before.values()].filter((r: any) => r.centre_id === centre).map((r: any) => r.candidate_id);
      const runId = (await api("POST", `${U.allocation}/admin/centres/${centre}/cancel`, {}, ct)).body.runId;
      await waitFor("cancellation run active", async () => (await api("GET", `${U.allocation}/admin/allocation/runs/${runId}`, undefined, ct)).body.status === "ACTIVE");
      const after = new Map((await q(`select a.candidate_id, a.seat_id, s.shift from allocation.runs r join allocation.assignments a on a.run_id = r.id
        join allocation.seats s on s.id = a.seat_id where r.status = 'ACTIVE'`)).map((r: any) => [r.candidate_id, r]));
      let unmovedChanged = 0, shiftKept = 0;
      for (const [cid, b] of before as Map<string, any>) {
        if (affected.includes(cid)) { if (after.get(cid)?.shift === b.shift) shiftKept++; continue; }
        if (after.get(cid)?.seat_id !== b.seat_id) unmovedChanged++;
      }
      assert(unmovedChanged === 0, `nobody outside ${centre} moved (${unmovedChanged})`);
      await waitFor("reissued cards ready", async () => (await one(`select count(*)::int n from allocation.admit_cards where version = 2 and status = 'READY'`)).n === affected.filter((c) => after.has(c)).length, 120_000);
      const old = (await api("GET", `${U.allocation}/verify/${await tokenFor(affected[0], 1)}`)).body;
      assert(old.valid === false, "old card QR shows invalid");
      const others = await one(`select count(*)::int n from allocation.admit_cards where version > 1 and not (candidate_id = any($1::text[]))`, [affected]);
      assert(others.n === 0, "no unaffected candidate got a new card");
      const moved = affected.filter((c) => after.has(c)).length;
      await waitFor("moved candidates notified", async () => (await one(`select count(*)::int n from notifications.notifications n where kind = 'ADMIT_CARD'
        and exists (select 1 from notifications.deliveries d where d.notification_id = n.id and d.status = 'DELIVERED')`)).n === moved, 120_000, 1000);
      const notified = await one(`select count(*)::int n, count(distinct candidate_id)::int c from notifications.notifications where kind = 'ADMIT_CARD'`);
      assert(notified.n === moved && notified.c === moved, `each moved candidate notified exactly once (${notified.n}/${moved})`);
      log(`${affected.length} moved out of ${centre}; ${shiftKept} kept their shift; ${notified.n} notified`);
      // The public QR check is a read model in another service: it must give the same answers
      // with the allocation service stopped, and be rebuildable from history.
      const probe = affected.filter((c) => after.has(c)).slice(0, 10);
      await waitFor("QR read model caught up", async () => {
        const r = await Promise.all(probe.map(async (c) => [(await api("GET", `${U.results}/cards/verify/${await tokenFor(c, 1)}`)).body.valid, (await api("GET", `${U.results}/cards/verify/${await tokenFor(c, 2)}`)).body.valid]));
        return r.every(([v1, v2]) => v1 === false && v2 === true);
      }, 60_000, 1000);
      await redis.set("chaos:down:allocation-api", "1"); await redis.set("chaos:down:allocation-worker", "1");
      let allocDown = false, answered = 0;
      try {
        await sleep(2500);
        allocDown = await api("GET", `${U.allocation}/health`).then((r) => r.status !== 200, () => true);
        if (process.env.CHAOS_ENABLED === "1") assert(allocDown, "allocation-api is stopped for this part");
        for (const c of probe) {
          const [o, nw] = [(await api("GET", `${U.results}/cards/verify/${await tokenFor(c, 1)}`)).body, (await api("GET", `${U.results}/cards/verify/${await tokenFor(c, 2)}`)).body];
          assert(o.valid === false && nw.valid === true, `${c}: old card not valid, new card valid, with allocation stopped`);
          answered += 2;
        }
        // "Where is my admit card" and the PDF itself, also with allocation stopped.
        for (const c of probe.slice(0, 3)) {
          const t = await candidateToken(c);
          const st = (await api("GET", `${U.results}/cards/status/${c}`, undefined, t)).body;
          assert(st.status === "READY" && st.version === 2, `${c}: card status from the read model is the new card`);
          const pdf = await fetch(`${U.results}/cards/pdf/${c}`, { headers: { authorization: `Bearer ${t}` } });
          assert(pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, `${c}: card PDF served without allocation`);
        }
      } finally {
        await redis.del("chaos:down:allocation-api"); await redis.del("chaos:down:allocation-worker");
      }
      const { cardChecksHash, rebuildCardChecks } = await import("../src/services/results/cardchecks.js");
      const before2 = await cardChecksHash();
      await q(`delete from results.card_checks`);
      const rebuilt = await rebuildCardChecks();
      assert(rebuilt.hash === before2.hash && rebuilt.rows === before2.rows, "QR check read model rebuilt from history is identical");
      await waitFor("allocation back", async () => api("GET", `${U.allocation}/health`).then((r) => r.status === 200, () => false), 120_000, 1000);
      return `${affected.length} moved (${shiftKept} same shift), ${before.size - affected.length} untouched, cards v2, old QR invalid, each moved candidate notified once; ${answered} QR checks answered with allocation ${allocDown ? "stopped" : "running (no chaos here)"}; QR read model rebuilt from ${rebuilt.replayed} events, identical`;
    },
  },
  {
    id: "s04",
    title: "Admit card generation: a worker is killed halfway, run finishes with no gaps or duplicates",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await waitFor("a third of cards ready", async () => (await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`)).n > n / 3, 300_000);
      await kill("allocation-worker");
      log("killed allocation-worker mid-run");
      await waitForCards(n);
      const v = await one(`select count(*)::int cards, count(distinct candidate_id)::int cands, max(version) maxv from allocation.admit_cards`);
      const assigned = await one(`select count(*)::int n from allocation.runs r join allocation.assignments a on a.run_id = r.id where r.status = 'ACTIVE'`);
      assert(v.cands === assigned.n, `every seated candidate has a card (${v.cands}/${assigned.n})`);
      assert(v.cards === v.cands && v.maxv === 1, `one card version per candidate, no duplicates (cards ${v.cards}, max version ${v.maxv})`);
      return `${v.cards} cards for ${assigned.n} seated candidates, all version 1`;
    },
  },
  {
    id: "s05",
    title: "Photo updated after card generated: only that card regenerates, ahead of the bulk run",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await waitFor("some cards ready", async () => (await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`)).n > 20, 120_000);
      const target = (await one(`select candidate_id from allocation.admit_cards where status = 'READY' order by ready_at limit 1`)).candidate_id;
      const t = await candidateToken(target);
      const before = await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`);
      const up = await api("PUT", `${U.registration}/applicants/${target}/photo`, { imageBase64: NEW_PHOTO }, t);
      log("photo update:", up.status, JSON.stringify(up.body));
      const v2 = await waitFor("v2 card ready", async () => one(`select * from allocation.admit_cards where candidate_id = $1 and version = 2 and status = 'READY'`, [target]), 60_000, 200);
      const during = await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`);
      log(`bulk progress when v2 was ready: ${during.n}/${n} (was ${before.n} at photo update)`);
      assert(during.n < n, "urgent card finished before the bulk run");
      const v1 = (await api("GET", `${U.allocation}/verify/${await tokenFor(target, 1)}`)).body;
      assert(v1.valid === false && v1.status === "INVALID", "old card's QR shows invalid");
      const others = await one(`select count(*)::int n from allocation.admit_cards where version > 1 and candidate_id <> $1`, [target]);
      assert(others.n === 0, "no other card regenerated");
      await waitForCards(n);
      return `v2 ready while bulk at ${during.n}/${n}; v1 QR reports INVALID; no other card touched`;
    },
  },
  {
    id: "s07",
    title: "Hub upload breaks halfway then resumes; another upload of the same batch",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      const half = Math.floor(n / 2);
      const r1 = await uploadAllSheets(seed, { breakAfter: half });
      log("first attempt:", r1);
      assert(r1.broken, "upload broke halfway");
      const r2 = (await sim("POST", "/hub/resume", { batchId: r1.batchId })).body;
      log("resume uploaded:", r2.uploaded);
      assert(r2.uploaded === r1.sheets - half, `resume sends only the missing sheets (${r2.uploaded})`);
      const r3 = await uploadAllSheets(seed, { duplicateBatch: true });
      log("duplicate batch: server said missing =", r3.serverSaidMissing);
      await waitFor("all sheets read", async () => (await one(`select count(*)::int n from scoring.sheets where status = 'RECEIVED'`)).n === 0, 120_000);
      const s = await one(`select count(*)::int n from scoring.sheets`);
      assert(s.n === r1.sheets, `one sheet row per physical sheet (${s.n}/${r1.sheets})`);
      return `${s.n} sheets stored once; resume sent ${r2.uploaded}; duplicate batch stored nothing new`;
    },
  },
  {
    id: "s08",
    title: "Sheets the machine cannot read go to people; scoring of the rest does not wait; publication does",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      const k = Math.max(5, Math.floor(n * 0.0033)); // ~3,000 of 9 lakh
      const prov = await publishKeys("PROVISIONAL");
      await uploadAllSheets(seed, { unreadable: k });
      await waitFor("readable sheets scored without waiting", async () => (await one(`select count(*)::int n from scoring.marks where key_id = any($1::int[])`, [prov])).n === n - k, 120_000, 500);
      const ct = await staff("controller");
      const queue = (await api("GET", `${U.scoring}/admin/review-queue`, undefined, ct)).body;
      assert(queue.length === k, `${k} sheets in the review queue`);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      let ready = (await api("GET", `${U.scoring}/admin/readiness`, undefined, ct)).body;
      assert(!ready.ready && ready.blockers.some((b: string) => b.includes("NEEDS_REVIEW")), "publication waits for people (normalisation needs every sheet)");
      for (const sh of queue) {
        const answers = sh.answers.map((a: any, i: number) => ((sh.unreadable ?? []).includes(i + 1) ? "A" : a));
        await api("POST", `${U.scoring}/admin/review/${sh.serial}`, { answers }, ct);
      }
      await waitScored(fin);
      ready = (await api("GET", `${U.scoring}/admin/readiness`, undefined, ct)).body;
      assert(ready.ready, "ready once people have read them");
      log(`${k} reviewed by people`);
      return `${n - k} sheets scored straight away; ${k} read by people; publication waited only for them`;
    },
  },
  {
    id: "s09",
    title: "Objections filed and paid (Rs 100/question); upheld ones refunded exactly once",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const prov = await publishKeys("PROVISIONAL");
      await waitScored(prov);
      // Shift-1 candidates object: some to questions the final key will change (10, 20, 30, 40), some to one it won't (55).
      const cands = (await q(`select a.candidate_id from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
        where r.status = 'ACTIVE' and s.shift = 1 order by a.candidate_id limit 120`)).map((r: any) => r.candidate_id as string);
      const QS = [10, 20, 30, 40, 55];
      // Gateway misbehaves throughout: duplicate callbacks; one charge times out.
      await gw("/control/faults", { duplicateCallback: true, timeoutNext: 1 });
      let filed = 0;
      for (let i = 0; i < cands.length; i++) {
        const t = await candidateToken(cands[i]);
        for (const qn of [QS[i % 5], QS[(i + 2) % 5]]) {
          await api("POST", `${U.registration}/applicants/${cands[i]}/objections`, { shift: 1, question: qn }, t);
          filed++;
        }
        // An impatient candidate submits the same objection again: must not be charged twice.
        if (i % 10 === 0) await api("POST", `${U.registration}/applicants/${cands[i]}/objections`, { shift: 1, question: QS[i % 5] }, t);
      }
      await waitFor("all objections recorded", async () => (await one(`select count(*)::int n from scoring.objections`)).n === filed, 120_000, 1000);
      log(`${filed} objections filed and paid`);
      const fin = await publishKeys("FINAL", (shift, items) => {
        if (shift !== 1) return;
        for (const qn of [10, 20, 30]) items[qn - 1].accept = [({ A: "B", B: "C", C: "D", D: "A" } as any)[items[qn - 1].accept[0]]];
        items[39].dropped = true;
      });
      await waitScored(fin);
      const upheld = (await one(`select count(*)::int n from scoring.objections where status = 'UPHELD'`)).n;
      await waitFor("upheld objections refunded", async () => (await one(`select count(*)::int n from registration.refunds where reason = 'objection upheld' and status = 'DONE'`)).n === upheld, 120_000, 1000);
      // Replay every objection decision event: still exactly one refund each.
      for (const [, f] of (await redis.xrange("ev:objection.decided", "-", "+")) as [string, string[]][]) await redis.xadd("ev:objection.decided", "*", "e", f[1]);
      await sleep(3000);
      const ledger = (await sim("GET", "/gateway/control/ledger")).body;
      const byTxn = new Map<string, number>();
      for (const r of ledger.refunds) byTxn.set(r.txnId, (byTxn.get(r.txnId) ?? 0) + 1);
      const objRefunds = await q(`select r.txn_id from registration.refunds r where reason = 'objection upheld'`);
      assert(objRefunds.length === upheld && objRefunds.every((r: any) => byTxn.get(r.txn_id) === 1), "each upheld objection refunded once at the gateway");
      const rejectedRefunded = await one(`select count(*)::int n from scoring.objections o join registration.refunds r on r.order_id::text = o.order_id where o.status = 'REJECTED' and r.reason = 'objection upheld'`);
      assert(rejectedRefunded.n === 0, "no rejected objection refunded");
      const orders = await one(`select count(*)::int n from registration.payment_orders where purpose like 'OBJECTION:%'`);
      assert(orders.n === filed, "a repeated objection did not create a second order");
      return `${filed} objections paid; ${upheld} upheld and refunded exactly once (events replayed); ${filed - upheld} rejected, none refunded`;
    },
  },
  {
    id: "s10",
    title: "Revised key changes 3 answers and drops 1: affected sheets re-scored, re-normalised, explained",
    async run({ seed, n }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const prov = await publishKeys("PROVISIONAL");
      await waitScored(prov);
      const fin = await publishKeys("FINAL", (shift, items) => {
        if (shift !== 1) return;
        for (const qn of [10, 20, 30]) items[qn - 1].accept = [{ A: "B", B: "C", C: "D", D: "A" }[items[qn - 1].accept[0] as "A"]];
        items[39].dropped = true;
      });
      await waitScored(fin);
      const ct = await staff("controller");
      const publishAt = new Date(Date.now() + 60_000).toISOString();
      await api("POST", `${U.scoring}/admin/publications`, { publishAt, reason: "Final result" }, ct);
      await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
      await setClock(publishAt);
      await sleep(1500);
      const c = (await one(`select s.candidate_id from scoring.sheets s join scoring.marks m on m.serial = s.serial where s.shift = 1 and m.key_id = $1 and substr(m.detail, 10, 1) <> 'B' limit 1`, [fin[0]])).candidate_id;
      const res = (await api("GET", `${U.results}/results/${c}`, undefined, await candidateToken(c))).body;
      const qs = res.provisionalToFinal.changedQuestions.map((x: any) => x.q);
      assert(qs.includes(40), "dropped question 40 explained");
      assert(res.lineage.keyVersion === 2, "marks trace to final key version 2");
      const sh1 = await one(`select count(*)::int n from scoring.sheets where shift = 1 and status = 'READ'`);
      const rescored = await one(`select count(*)::int n from scoring.marks where key_id = $1`, [fin[0]]);
      assert(sh1.n === rescored.n, "every shift-1 sheet re-scored");
      return `${rescored.n} shift-1 sheets re-scored; candidate ${c} sees changes on questions ${qs.join(", ")}`;
    },
  },
  {
    id: "s11",
    title: "A scoring worker crashes halfway through re-scoring",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const prov = await publishKeys("PROVISIONAL");
      await waitScored(prov);
      const fin = await publishKeys("FINAL");
      await waitFor("re-scoring under way", async () => (await one(`select count(*)::int n from scoring.marks where key_id = any($1::int[])`, [fin])).n > 0, 60_000, 50);
      await kill("scoring-worker");
      log("killed scoring-worker during re-scoring");
      await waitScored(fin);
      const d = await one(`select count(*)::int n from (select serial, key_id from scoring.marks group by 1, 2 having count(*) > 1) x`);
      const total = await one(`select count(*)::int n from scoring.marks where key_id = any($1::int[])`, [fin]);
      assert(d.n === 0, "no sheet scored twice");
      return `${total.n} sheets re-scored after crash, none twice`;
    },
  },
  {
    id: "s12",
    title: "Results go live at the announced minute for everyone; lookups need only the read model",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      const ct = await staff("controller");
      const publishAt = new Date(Date.now() + 3600_000).toISOString().slice(0, 16) + ":00.000Z";
      await api("POST", `${U.scoring}/admin/publications`, { publishAt, reason: "Final result" }, ct);
      await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
      const ids = (await q(`select candidate_id from results.result_rows limit 20`)).map((r: any) => r.candidate_id);
      const toks = await Promise.all(ids.map(candidateToken));
      await setClock(new Date(new Date(publishAt).getTime() - 2000).toISOString());
      await sleep(1200);
      const early = await Promise.all(ids.map((id, i) => api("GET", `${U.results}/results/${id}`, undefined, toks[i])));
      assert(early.every((r) => r.status === 404), "nobody sees results before the minute");
      await setClock(publishAt);
      await sleep(1200);
      const on = await Promise.all(ids.map((id, i) => api("GET", `${U.results}/results/${id}`, undefined, toks[i])));
      assert(on.every((r) => r.status === 200), "everyone sees results at the minute");
      const peek = await api("GET", `${U.results}/results/${ids[1]}`, undefined, toks[0]);
      assert(peek.status === 403, "a candidate cannot read another candidate's result");
      // Stop the scoring services and keep looking results up: the read model must not need them.
      await redis.set("chaos:down:scoring-api", "1"); await redis.set("chaos:down:scoring-worker", "1");
      let scoringDown = false, ok = 0, lookups = 0;
      try {
        await sleep(2500);
        scoringDown = await api("GET", `${U.scoring}/health`).then((r) => r.status !== 200, () => true);
        if (process.env.CHAOS_ENABLED === "1") assert(scoringDown, "scoring-api is stopped for this part");
        for (let round = 0; round < 10; round++) {
          const rs = await Promise.all(ids.map((id, i) => api("GET", `${U.results}/results/${id}`, undefined, toks[i])));
          lookups += rs.length; ok += rs.filter((r) => r.status === 200).length;
        }
      } finally {
        await redis.del("chaos:down:scoring-api"); await redis.del("chaos:down:scoring-worker");
      }
      assert(ok === lookups, `every lookup answered while scoring was down (${ok}/${lookups})`);
      await waitFor("scoring back", async () => api("GET", `${U.scoring}/health`).then((r) => r.status === 200, () => false), 120_000, 1000);
      return `20/20 hidden at T-2s, 20/20 visible at T; cross-candidate read refused (403); ${ok}/${lookups} lookups answered with scoring ${scoringDown ? "stopped" : "running (no chaos here)"}`;
    },
  },
  {
    id: "s13",
    title: "9 lakh-style SMS run: 100/s vendor drops 2% silently; unreached candidates get WhatsApp; no duplicates",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      const publishAt = new Date(Date.now() + 60_000).toISOString();
      await api("POST", `${U.scoring}/admin/publications`, { publishAt, reason: "Final result" }, await staff("controller"));
      await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
      await setClock(publishAt);
      await waitFor("notifications created", async () => (await one(`select count(*)::int n from notifications.notifications`)).n === n, 120_000, 1000);
      const t0 = Date.now();
      await waitFor("half the SMS sent", async () => (await one(`select count(*)::int n from notifications.deliveries where channel = 'SMS' and status <> 'QUEUED'`)).n > n / 2, 120_000, 200);
      await kill("notifications-worker");
      log("killed notifications-worker mid-run");
      await waitFor("every candidate reached", async () => (await one(`select count(*)::int n from notifications.notifications x
        where not exists (select 1 from notifications.deliveries d where d.notification_id = x.id and d.status = 'DELIVERED')`)).n === 0, 300_000, 1000);
      const secs = (Date.now() - t0) / 1000;
      const sms = (await sim("GET", "/sms/control/stats")).body;
      const wa = (await sim("GET", "/whatsapp/control/stats")).body;
      log(`SMS refs ${sms.refs}, dropped ${sms.dropped}, rate-limited ${sms.rateLimited}; WhatsApp ${wa.refs}; ${secs.toFixed(0)}s`);
      assert(sms.duplicateRefs === 0 && wa.duplicateRefs === 0, "no duplicate on any channel");
      assert(wa.refs === sms.dropped, `exactly the dropped SMS went to WhatsApp (${wa.refs} vs ${sms.dropped})`);
      assert(sms.refs / secs <= 110, "SMS sent at no more than ~100/s");
      return `${n} notified in ${secs.toFixed(0)}s: ${sms.refs - sms.dropped} by SMS, ${wa.refs} silently-dropped SMS recovered via WhatsApp, 0 duplicates, worker killed mid-run`;
    },
  },
  {
    id: "s14",
    title: "Wrong normalisation found after publication: corrected revision, ranks change, departments notified (one down for a day)",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      const ct = await staff("controller");
      const t1 = new Date(Date.now() + 60_000).toISOString();
      // Revision 1 is published with a sign error in shift 2's normalisation (the injected mistake).
      await api("POST", `${U.scoring}/admin/publications`, { publishAt: t1, reason: "Final result", normalisation: { faultInvertShifts: [2] } }, ct);
      await waitFor("revision 1 imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
      await setClock(t1);
      await waitFor("revision 1 delivered to departments", async () => {
        const r = await one(`select count(*)::int n, count(*) filter (where status = 'DELIVERED')::int d from notifications.dept_messages where revision = 1`);
        return r.n > 0 && r.n === r.d;
      }, 60_000, 1000);
      // Selection QR codes issued in revision 1 (invariant 8 is checked after the correction).
      const sel1 = new Map<string, any>();
      for (const r of await q(`select candidate_id from results.result_rows where revision = 1 order by rank, candidate_id limit 60`)) {
        const body = (await api("GET", `${U.results}/results/${r.candidate_id}`, undefined, await candidateToken(r.candidate_id))).body;
        if (body?.selection?.token) sel1.set(r.candidate_id, body.selection);
      }
      // Every department goes down; one stays down for a day.
      const depts = [...Array(8)].map((_, i) => `DEPT-0${i + 1}`);
      await sim("POST", "/departments/control/down", { departments: depts, down: true });
      const t2 = new Date(new Date(t1).getTime() + 3600_000).toISOString();
      await api("POST", `${U.scoring}/admin/publications`, { publishAt: t2, reason: "Correction: shift 2 normalisation had a sign error" }, ct);
      await waitFor("revision 2 imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 2, 120_000);
      await setClock(t2);
      const affected = await waitFor("revision 2 announced", async () => {
        const r = await q(`select department from notifications.dept_messages where revision = 2 order by department`);
        return r.length > 0 && r.map((x: any) => x.department as string);
      }, 180_000, 1000);
      const stuck = affected[0];
      // Invariant 8 for selections: a revision-1 selection that revision 2 withdrew or moved shows as not valid,
      // on the candidate's page and in its QR check; one that still stands stays valid.
      let withdrawn = 0, kept = 0;
      for (const [cid, s1] of sel1) {
        const chk = (await api("GET", `${U.results}/selection/verify/${s1.token}`)).body;
        const now2 = (await api("GET", `${U.results}/results/${cid}`, undefined, await candidateToken(cid))).body.selection;
        if (now2.status === "SELECTED" && now2.department === s1.department) { assert(chk.valid, `${cid}: unchanged selection still valid`); kept++; }
        else { assert(!chk.valid, `${cid}: withdrawn/moved selection shows as not valid in its QR`); assert(now2.status !== "SELECTED" || now2.department !== s1.department, "candidate page shows the change"); withdrawn++; }
      }
      log(`selection QR codes from revision 1: ${kept} still valid, ${withdrawn} now not valid`);
      await sim("POST", "/departments/control/down", { departments: depts.filter((d) => d !== stuck), down: false });
      log(`departments affected by revision 2: ${affected.join(", ")}; ${stuck} stays down`);
      await waitFor("others delivered", async () => (await one(`select count(*)::int n from notifications.dept_messages where revision = 2 and status <> 'DELIVERED'`)).n === 1, 60_000, 1000);
      // A day passes (virtual clock). Retries keep failing with back-off, then the department returns.
      for (let h = 1; h <= 24; h += 6) { await setClock(new Date(new Date(t2).getTime() + h * 3600_000).toISOString()); await sleep(4000); }
      await sim("POST", "/departments/control/down", { departments: [stuck], down: false });
      await setClock(new Date(new Date(t2).getTime() + 26 * 3600_000).toISOString());
      const m = await waitFor("stuck department delivered", async () => one(`select * from notifications.dept_messages where revision = 2 and department = $1 and status = 'DELIVERED'`, [stuck]), 60_000, 1000);
      const st = (await sim("GET", "/departments/control/state")).body;
      const dup = Object.values(st.received as Record<string, any[]>).flat().filter((x: any) => x.times > 1).length;
      assert(st.badSignatures === 0 && dup === 0, "every delivery signed and received once");
      const pulled = (await api("GET", `${U.notifications}/departments/${stuck}/messages?since=1`, undefined, await staff("department"))).body;
      assert(pulled.length === 1, "department can also pull the revision it missed");
      const changed = await one(`select count(*)::int n from results.result_rows a join results.result_rows b on b.candidate_id = a.candidate_id and b.revision = 2 where a.revision = 1 and a.rank <> b.rank`);
      const c = (await one(`select candidate_id from notifications.notifications where kind = 'RESULT' and ref = '2' limit 1`)).candidate_id;
      const res = (await api("GET", `${U.results}/results/${c}`, undefined, await candidateToken(c))).body;
      assert(res.revisions.length === 2 && res.revisions[1].reason.startsWith("Correction"), "candidate sees both revisions with the reason");
      await waitFor("changed candidates notified", async () => (await one(`select count(*)::int n from notifications.notifications x where ref = '2'
        and not exists (select 1 from notifications.deliveries d where d.notification_id = x.id and d.status = 'DELIVERED')`)).n === 0, 180_000, 1000);
      return `${changed.n} ranks changed; ${affected.length} departments notified; ${stuck} delivered after ${m.attempts} attempts across a day; candidates see revision history; withdrawn selections show NOT VALID`;
    },
  },
  {
    id: "s15",
    title: "Attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const prov = await publishKeys("PROVISIONAL");
      await waitScored(prov);
      const ht = await staff("hub");
      const centre = (await one(`select s.centre_id, s.shift from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
        where r.status = 'ACTIVE' group by 1, 2 having count(*) > 5 order by 1 limit 1`));
      const ids = (await q(`select a.candidate_id from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id
        where r.status = 'ACTIVE' and s.centre_id = $1 and s.shift = $2 order by 1`, [centre.centre_id, centre.shift])).map((r: any) => r.candidate_id as string);
      const absent = ids.slice(0, 3);
      // The centre was offline: hours pass, then seq 2 (corrected: 3 absent) arrives BEFORE seq 1 (everyone present).
      await setClock(new Date(Date.now() + 5 * 3600_000).toISOString());
      const url = `${U.scoring}/centres/${centre.centre_id}/attendance`;
      const r2 = (await api("POST", url, { shift: centre.shift, seq: 2, records: ids.map((c) => ({ candidateId: c, present: !absent.includes(c) })) }, ht)).body;
      const r1 = (await api("POST", url, { shift: centre.shift, seq: 1, records: ids.map((c) => ({ candidateId: c, present: true })) }, ht)).body;
      const r2again = (await api("POST", url, { shift: centre.shift, seq: 2, records: ids.map((c) => ({ candidateId: c, present: !absent.includes(c) })) }, ht)).body;
      log("seq 2:", JSON.stringify(r2), "late seq 1:", JSON.stringify(r1), "seq 2 again:", JSON.stringify(r2again));
      assert(r1.applied === 0 && r2again.applied === 0, "stale or repeated attendance changes nothing");
      const flagged = await q(`select candidate_id from scoring.sheets where status = 'FLAGGED' order by 1`);
      assert(flagged.length === 3 && flagged.every((f: any) => absent.includes(f.candidate_id)), "exactly the 3 absent candidates' sheets flagged");
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      const ready = (await api("GET", `${U.scoring}/admin/readiness`, undefined, await staff("controller"))).body;
      assert(ready.ready && ready.withheld === 3, "the rest can publish; 3 withheld");
      const scoredFlagged = await one(`select count(*)::int n from scoring.marks m join scoring.sheets s on s.serial = m.serial where s.status = 'FLAGGED' and m.key_id = any($1::int[])`, [fin]);
      assert(scoredFlagged.n === 0, "flagged sheets not scored against the final key");
      return `stale/out-of-order records ignored; 3 sheets of absent candidates flagged and not scored; publication not blocked (3 withheld)`;
    },
  },
  {
    id: "s06",
    title: "Thousands ask where their admit card is while generation runs; they see their status and nothing falls over",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      const ids = (await q(`select candidate_id from allocation.assignments order by random() limit 200`)).map((r: any) => r.candidate_id as string);
      const toks = await Promise.all(ids.map(candidateToken));
      const lat: number[] = [];
      let errors = 0, total = 0;
      const statuses = new Map<string, number>();
      const ready0 = (await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`)).n;
      for (let round = 0; round < 10; round++) {
        await Promise.all(Array.from({ length: 300 }, async (_, i) => {
          const k = (round * 300 + i) % ids.length;
          const t0 = performance.now();
          const r = await api("GET", `${U.allocation}/candidates/${ids[k]}/admit-card`, undefined, toks[k]).catch(() => ({ status: 0, body: null as any }));
          lat.push(performance.now() - t0);
          total++;
          if (r.status !== 200) errors++;
          else statuses.set(r.body.status, (statuses.get(r.body.status) ?? 0) + 1);
        }));
      }
      const ready1 = (await one(`select count(*)::int n from allocation.admit_cards where status = 'READY'`)).n;
      lat.sort((a, b) => a - b);
      const p99 = lat[Math.floor(lat.length * 0.99)];
      log(`${total} status requests, errors ${errors}, p50 ${lat[Math.floor(lat.length / 2)].toFixed(0)}ms p99 ${p99.toFixed(0)}ms; statuses ${JSON.stringify(Object.fromEntries(statuses))}; cards ${ready0} -> ${ready1} meanwhile`);
      assert(errors === 0, "no failed status requests");
      assert(ready1 > ready0, "generation kept going under the load");
      await waitForCards(n);
      return `${total} concurrent status checks during generation, 0 errors, p99 ${p99.toFixed(0)} ms; generation progressed ${ready0} -> ${ready1}`;
    },
  },
  {
    id: "s17",
    title: "An event changes shape; consumers on the old and new versions run side by side and nothing breaks",
    async run({ seed, log }) {
      const { subscribe } = await import("../src/shared/consumer.js");
      const { makeEnvelope } = await import("../src/shared/events.js");
      const seen = { legacy: [] as string[], current: [] as string[], waited: 0 };
      const handler = (who: "legacy" | "current") => async (_tx: any, e: any) => { seen[who].push(`${e.data.applicantId}:v${e.version}:${"phone" in e.data ? "phone" : "no-phone"}`); };
      // Two replicas of one consumer group: one built when applicant.ready was v1, one current (v2).
      const stopA = subscribe({ schema: "scoring", group: `s17-${seed}`, consumerName: "legacy-v1", known: { "applicant.ready": 1 }, handlers: { "applicant.ready": handler("legacy") } });
      const stopB = subscribe({ schema: "scoring", group: `s17-${seed}`, consumerName: "current-v2", handlers: { "applicant.ready": handler("current") } });
      // Registration (current) emits v2 events with minReader 1: additive, safe for old readers.
      for (let i = 0; i < 6; i++)
        await api("POST", `${U.registration}/applicants`, { name: `Version ${i}`, dob: "2001-01-01", email: `v${i}@example.test`, phone: `900000000${i}`, districtPrefs: ["D01", "D02", "D03"], feeWaiver: true });
      // And one breaking v3 that only a newer build may read (minReader 3) is published by hand.
      const env = { ...makeEnvelope("applicant.ready", { applicantId: "APP-BREAKING", name: "x", dob: "2001-01-01", districtPrefs: ["D01", "D02", "D03"], needsGroundFloor: false, needsScribe: false, appliedAt: new Date().toISOString(), photoKey: "photos/default.png", photoVersion: 1, phone: null, email: null }), version: 3, minReader: 3 };
      await redis.xadd("ev:applicant.ready", "*", "e", JSON.stringify(env));
      await waitFor("6 compatible events handled once each", async () => seen.legacy.length + seen.current.length >= 6, 60_000, 500);
      await sleep(5000);
      stopA(); stopB();
      const all = [...seen.legacy, ...seen.current];
      log(`legacy handled ${seen.legacy.length}, current handled ${seen.current.length}: ${all.join(", ")}`);
      assert(all.filter((x) => x.startsWith("APP-BREAKING")).length === 0, "nobody misread the breaking v3 event (left pending for a v3 build)");
      assert(all.length === 6 && new Set(all.map((x) => x.split(":")[0])).size === 6, "every compatible event handled exactly once across both versions");
      const realOk = await one(`select count(*)::int n from allocation.candidates where name like 'Version %'`);
      assert(realOk.n === 6, "real services kept consuming the new shape");
      return `v2 events (additive) read by both v1 and v2 replicas, each once; breaking v3 left pending for an upgraded build; services unaffected`;
    },
  },
  {
    id: "s16",
    title: "A corrupt sheet image does not block anything behind it, and someone is told",
    async run({ seed, n }) {
      await baseline(n, seed);
      await uploadAllSheets(seed, { corrupt: 3, unreadable: 4 });
      await waitFor("everything else read", async () => (await one(`select count(*)::int n from scoring.sheets where status = 'RECEIVED'`)).n === 0, 120_000);
      const st = Object.fromEntries((await q(`select status, count(*)::int n from scoring.sheets group by 1`)).map((r: any) => [r.status, r.n]));
      const alerts = await one(`select count(*)::int n from scoring.outbox where type = 'alert.raised' and envelope->'data'->>'kind' = 'corrupt_sheet'`);
      assert(st.CORRUPT === 3 && alerts.n === 3, "3 corrupt sheets flagged with alerts");
      assert(st.READ === n - 7 && st.NEEDS_REVIEW === 4, "every other sheet processed; 4 smudged sheets in the review queue");
      const ready = (await api("GET", `${U.scoring}/admin/readiness`, undefined, await staff("controller"))).body;
      assert(!ready.ready, "publication blocked until the corrupt/unreadable sheets are resolved");
      await sim("POST", "/hub/rescan", {});
      await waitFor("rescans read", async () => (await one(`select count(*)::int n from scoring.sheets where status in ('CORRUPT','RECEIVED')`)).n === 0, 60_000);
      return `3 corrupt flagged + alerted, ${st.READ} others read without waiting, 4 queued for people; rescans recovered`;
    },
  },
  {
    id: "s18",
    title: "The merit list is deleted and rebuilt from history; it matches the published one exactly",
    async run({ seed, n, log }) {
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      const ct = await staff("controller");
      await api("POST", `${U.scoring}/admin/publications`, { publishAt: new Date(Date.now() + 1000).toISOString(), reason: "Final result" }, ct);
      await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
      const { meritHash, rebuildFromHistory } = await import("../src/services/results/rebuild.js");
      const before = await meritHash();
      await q(`delete from results.result_rows`); // "the merit list is deleted"
      log(`deleted ${before.rows} merit rows`);
      const after = await rebuildFromHistory();
      assert(after.hash === before.hash && after.rows === before.rows, "rebuilt merit list identical to published one");
      return `${after.rows} rows rebuilt from ${after.replayed} event(s); hash ${after.hash.slice(0, 12)} identical`;
    },
  },
  {
    id: "s19",
    title: "Result day deadline: 9 lakh told within 30 minutes although SMS takes only 100/s (overflow goes WhatsApp-first)",
    async run({ seed, n, log }) {
      // Scale the 30-minute window by the same factor as the candidate count (9 lakh -> n).
      const deadlineS = Math.max(1, (30 * 60 * n) / 900_000);
      const budget = Math.floor(100 * deadlineS * 0.8);
      await baseline(n, seed);
      await uploadAllSheets(seed);
      const fin = await publishKeys("FINAL");
      await waitScored(fin);
      await redis.set("notify:deadline_s", String(deadlineS));
      try {
        const publishAt = new Date(Date.now() + 60_000).toISOString();
        await api("POST", `${U.scoring}/admin/publications`, { publishAt, reason: "Final result" }, await staff("controller"));
        await waitFor("revision imported", async () => (await one(`select count(*)::int n from results.revisions`)).n === 1, 120_000);
        await setClock(publishAt);
        await waitFor("notifications created", async () => (await one(`select count(*)::int n from notifications.notifications`)).n === n, 120_000, 1000);
        // Each notification's first channel is its earliest delivery (a fallback adds a second one later).
        const first = await one(`select count(*) filter (where channel = 'SMS')::int sms, count(*) filter (where channel = 'WHATSAPP')::int wa
          from (select distinct on (notification_id) notification_id, channel from notifications.deliveries order by notification_id, queued_at, channel) f`);
        log(`deadline scaled to ${deadlineS.toFixed(1)}s -> SMS budget ${budget}; planned ${first.sms} SMS-first, ${first.wa} WhatsApp-first`);
        assert(first.sms <= budget, `SMS-first stays inside what the vendor can send before the deadline (${first.sms} <= ${budget})`);
        assert(first.sms + first.wa === n, "every candidate has exactly one first channel");
        await waitFor("every candidate reached", async () => (await one(`select count(*)::int n from notifications.notifications x
          where not exists (select 1 from notifications.deliveries d where d.notification_id = x.id and d.status = 'DELIVERED')`)).n === 0, 300_000, 1000);
        const sms = (await sim("GET", "/sms/control/stats")).body;
        const wa = (await sim("GET", "/whatsapp/control/stats")).body;
        assert(sms.duplicateRefs === 0 && wa.duplicateRefs === 0, "no duplicate on any channel");
        return `budget ${budget} SMS for a ${deadlineS.toFixed(1)}s window; ${first.wa} went WhatsApp-first; all ${n} reached, 0 duplicates`;
      } finally {
        await redis.del("notify:deadline_s");
      }
    },
  },
  {
    id: "s20",
    title: "Random action sequences from the seed: invariants 2-4 hold under cancellations, re-runs, broken/duplicate/resumed uploads and worker kills",
    async run({ seed, n, log }) {
      // Seeded PRNG: the same seed replays the same sequence of actions.
      let st = seed >>> 0;
      const rnd = () => { st = (st + 0x6d2b79f5) >>> 0; let t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
      const holds = async (ids: string[], after: string) => {
        const checks = await checkInvariants();
        for (const id of ids) { const c = checks.find((x) => x.id.startsWith(id + " ")); assert(c?.ok, `${id} after ${after}: ${c?.detail}`); }
      };
      await baseline(n, seed);
      const ct = await staff("controller");
      const done: string[] = [];
      // Phase 1, before the exam: invariants 2 and 3.
      let cancels = 0;
      for (let step = 0; step < 6; step++) {
        const action = pick(cancels < 2 ? ["verify", "cancel", "kill-allocation", "verify"] : ["verify", "kill-allocation"]);
        if (action === "verify") {
          const v = (await api("POST", `${U.allocation}/admin/allocation/runs`, { mode: "VERIFY" }, ct)).body.runId;
          const r = await waitFor("verify run done", async () => { const x = (await api("GET", `${U.allocation}/admin/allocation/runs/${v}`, undefined, ct)).body; return ["VERIFIED", "MISMATCH"].includes(x.status) && x; });
          assert(r.status === "VERIFIED", `re-run on the same data gives the same seats (step ${step})`);
        } else if (action === "cancel") {
          const centres = await q(`select distinct s.centre_id from allocation.runs r join allocation.assignments a on a.run_id = r.id join allocation.seats s on s.id = a.seat_id where r.status = 'ACTIVE' order by 1`);
          const centre = pick(centres.map((c: any) => c.centre_id as string));
          const runId = (await api("POST", `${U.allocation}/admin/centres/${centre}/cancel`, {}, ct)).body.runId;
          await waitFor("cancellation run active", async () => (await api("GET", `${U.allocation}/admin/allocation/runs/${runId}`, undefined, ct)).body.status === "ACTIVE");
          cancels++;
        } else {
          await kill("allocation-worker");
          await sleep(1500);
        }
        done.push(action);
        await holds(["I2", "I3"], `${action} (step ${step})`);
      }
      // Phase 2, after the exam: invariant 4.
      const batch = `B-${seed}`;
      let started = false;
      for (let step = 0; step < 8; step++) {
        const action = pick(started ? ["upload-breaks", "resume", "duplicate-batch", "kill-scoring", "resume"] : ["upload-breaks", "duplicate-batch"]);
        if (action === "upload-breaks") await uploadAllSheets(seed, { breakAfter: 1 + Math.floor(rnd() * n) });
        else if (action === "duplicate-batch") await uploadAllSheets(seed, { duplicateBatch: true });
        else if (action === "resume") await sim("POST", "/hub/resume", { batchId: batch });
        else { await kill("scoring-worker"); await sleep(1500); }
        started = true;
        done.push(action);
        await holds(["I4"], `${action} (upload step ${step})`);
      }
      await sim("POST", "/hub/resume", { batchId: batch });
      await waitFor("all sheets read", async () => (await one(`select count(*)::int n from scoring.sheets where status = 'RECEIVED'`)).n === 0, 180_000, 1000);
      const s = await one(`select count(*)::int n from scoring.sheets`);
      const seated = await one(`select count(*)::int n from allocation.runs r join allocation.assignments a on a.run_id = r.id where r.status = 'ACTIVE'`);
      assert(s.n === seated.n, `every seated candidate's sheet stored exactly once (${s.n}/${seated.n})`);
      await holds(["I2", "I3", "I4"], "the whole sequence");
      log("actions:", done.join(", "));
      return `${done.length} random actions (${done.join(", ")}); I2-I4 held after every step; ${s.n} sheets stored once`;
    },
  },
];

async function tokenFor(candidateId: string, version: number) {
  const { cardToken } = await import("../src/shared/tokens.js");
  return cardToken(candidateId, version);
}
void redis;
