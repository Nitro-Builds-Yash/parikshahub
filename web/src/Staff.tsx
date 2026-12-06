import { useEffect, useState, useCallback } from "react";
import { call, inr, when, type Session } from "./api";
import { Bubble } from "./omr";
import { CountUp, Rings, SplitWords } from "./fx";

const count = (rows: any[] | undefined, k: string) => rows?.find((r) => r.status === k)?.n ?? 0;
const n = (x: number | undefined) => (x ?? 0).toLocaleString("en-IN");

export function Staff({ s }: { s: NonNullable<Session> }) {
  const [st, setSt] = useState<any>({});
  const [log, setLog] = useState<string[]>([]);
  const [size, setSize] = useState(300);
  const [busy, setBusy] = useState("");
  const [tab, setTab] = useState<"pipeline" | "review" | "faults" | "scenarios">("pipeline");
  const t = s.token;

  const load = useCallback(async () => {
    const [reg, alloc, sc, res, nt, ready, clock] = await Promise.all([
      call("/registration/admin/stats", { token: t }), call("/allocation/admin/stats", { token: t }), call("/scoring/admin/stats", { token: t }),
      call("/results/admin/stats", { token: t }), call("/notifications/admin/notifications/summary", { token: t }), call("/scoring/admin/readiness", { token: t }),
      call("/simulators/control/clock", { token: t }),
    ]);
    setSt({ reg: reg.body, alloc: alloc.body, sc: sc.body, res: res.body, nt: nt.body, ready: ready.body, clock: clock.body?.now });
  }, [t]);
  useEffect(() => { load(); const i = setInterval(load, 2000); return () => clearInterval(i); }, [load]);

  const act = async (label: string, fn: () => Promise<any>) => {
    setBusy(label);
    try {
      const r = await fn();
      setLog((l) => [`${new Date().toLocaleTimeString("en-IN")}  ${label}: ${typeof r === "string" ? r : JSON.stringify(r)}`, ...l].slice(0, 40));
    } finally { setBusy(""); load(); }
  };
  const keys = (stage: "PROVISIONAL" | "FINAL", revise: boolean) => act(stage === "FINAL" ? "Final keys published" : "Provisional keys published", async () => {
    const out = [];
    for (const shift of [1, 2, 3]) {
      const items = (await call(`/simulators/hub/paper/${shift}`)).body;
      if (revise && shift === 1) { for (const q of [10, 20, 30]) items[q - 1].accept = [({ A: "B", B: "C", C: "D", D: "A" } as any)[items[q - 1].accept[0]]]; items[39].dropped = true; }
      const r = await call("/scoring/admin/keys", { body: { shift, stage, reason: revise && shift === 1 ? "after objections: Q10, Q20, Q30 corrected, Q40 dropped" : `${stage.toLowerCase()} key`, items }, token: t });
      out.push(`shift ${shift} v${r.body.version}`);
    }
    return out.join(", ");
  });

  const a = st.alloc ?? {}, r = st.reg ?? {}, sc = st.sc ?? {}, rs = st.res ?? {}, nt = st.nt ?? {};
  const cardsReady = count(a.cards, "READY"), seated = a.activeRun?.allocated ?? 0;
  const sheets = (k: string) => count(sc.sheets, k);
  const totalSheets = (sc.sheets ?? []).reduce((x: number, y: any) => x + y.n, 0);
  const lastPub = sc.publications?.at(-1);
  const lastRev = rs.revisions?.at(-1);
  const smsDelivered = nt.deliveries?.find((d: any) => d.channel === "SMS" && d.status === "DELIVERED")?.n ?? 0;
  const waDelivered = nt.deliveries?.find((d: any) => d.channel === "WHATSAPP" && d.status === "DELIVERED")?.n ?? 0;
  const done = (b: boolean) => (b ? "filled" : "empty");

  const stages = [
    { t: "Applications", p: r.applicants?.total ? 1 : 0, m: n(r.applicants?.total), d: `${n(r.applicants?.paid)} paid, ${n(r.applicants?.waived)} fee waived, ${n(r.orders?.pending)} payments awaiting the bank`, ok: r.applicants?.total > 0,
      a: <button className="btn ghost" disabled={!!busy} onClick={() => act(`Seeded ${size} applicants`, async () => (await call("/registration/admin/seed", { body: { count: size, seed: 42 }, token: t })).body)}>Add {size} applicants</button> },
    { t: "Money", p: r.applicants?.total ? (r.applicants.paid + r.applicants.waived) / r.applicants.total : 0, m: inr(r.orders?.collected_paise ?? 0), d: `${n(r.refunds?.done)} refunds paid (${inr(r.refunds?.refunded_paise ?? 0)}), ${n(r.orders?.objections_paid)} objections paid`, ok: (r.orders?.collected_paise ?? 0) > 0 || r.applicants?.waived > 0 },
    { t: "Centres", p: a.centres ? 1 : 0, m: n(a.centres), d: `${n(a.seats)} seats across 3 shifts${a.cancelled_centres ? `, ${a.cancelled_centres} cancelled` : ""}`, ok: a.centres > 0,
      a: <button className="btn ghost" disabled={!!busy} onClick={() => act("Centres added", async () => (await call("/allocation/admin/centres/seed", { body: { seed: 42, districts: 30, centresPerDistrict: 2, minSeats: Math.ceil(size / 150), maxSeats: Math.ceil(size / 70) }, token: t })).body)}>Add centres</button> },
    { t: "Seat allocation", p: a.candidates ? seated / a.candidates : 0, m: n(seated), d: a.activeRun ? `run ${a.activeRun.id}, ${a.activeRun.unallocated} unplaced; re-runs verified: ${count(a.verifyRuns, "VERIFIED")}, mismatched: ${count(a.verifyRuns, "MISMATCH")}` : "No allocation yet", ok: !!a.activeRun,
      a: <div className="row"><button className="btn ghost" disabled={!!busy} onClick={() => act("Allocation run", async () => (await call("/allocation/admin/allocation/runs", { body: { mode: "ACTIVATE" }, token: t })).body)}>Allocate</button>
        <button className="btn ghost" disabled={!!busy || !a.activeRun} onClick={() => act("Re-run to verify", async () => (await call("/allocation/admin/allocation/runs", { body: { mode: "VERIFY" }, token: t })).body)}>Re-run to verify</button></div> },
    { t: "Admit cards", p: seated ? cardsReady / seated : 0, m: `${n(cardsReady)} / ${n(seated)}`, d: `${count(a.cards, "GENERATING")} being generated, ${count(a.cards, "INVALID")} replaced and invalid`, ok: seated > 0 && cardsReady >= seated, bar: seated ? cardsReady / seated : 0 },
    { t: "Answer sheets", p: seated ? Math.min(1, sheets("READ") / seated) : 0, m: n(totalSheets), d: `${n(sheets("READ"))} read, ${sheets("NEEDS_REVIEW")} need a person, ${sheets("CORRUPT")} corrupt, ${sheets("FLAGGED")} flagged absent`, ok: totalSheets > 0 && sheets("READ") === totalSheets - sheets("FLAGGED"),
      a: <div className="row"><button className="btn ghost" disabled={!!busy || !seated} onClick={() => act("Hubs uploaded sheets", async () => (await call("/simulators/hub/run", { body: { hubId: "HUB-1", batchId: `B-${Date.now()}`, seed: 42, faults: { unreadable: 3, corrupt: 2, breakAfter: Math.floor(seated / 2) } }, token: t })).body)}>Upload (breaks halfway)</button>
        <button className="btn ghost" disabled={!!busy} onClick={() => act("Upload resumed", async () => { const b = log.find((l) => l.includes("Hubs uploaded"))?.match(/"batchId":"([^"]+)"/)?.[1]; return (await call("/simulators/hub/resume", { body: { batchId: b }, token: t })).body; })}>Resume</button>
        <button className="btn ghost" disabled={!!busy} onClick={() => act("Rescan requested", async () => (await call("/simulators/hub/rescan", { body: {}, token: t })).body)}>Rescan corrupt</button></div> },
    { t: "Answer keys", p: (() => { const fin = new Set((sc.keys ?? []).filter((k: any) => k.stage === "FINAL").map((k: any) => k.shift)).size; const any = new Set((sc.keys ?? []).map((k: any) => k.shift)).size; return any ? (fin ? fin / 3 : 0.34) : 0; })(), m: (sc.keys ?? []).length ? `v${Math.max(...sc.keys.map((k: any) => k.version))}` : "none", d: (sc.keys ?? []).filter((k: any, i: number, arr: any[]) => arr.findLast((x: any) => x.shift === k.shift) === k).map((k: any) => `shift ${k.shift}: v${k.version} ${k.stage.toLowerCase()}, ${n(k.scored)} scored`).join("; ") || "Experts have not published a key", ok: (sc.keys ?? []).some((k: any) => k.stage === "FINAL"),
      a: <div className="row"><button className="btn ghost" disabled={!!busy} onClick={() => keys("PROVISIONAL", false)}>Provisional</button><button className="btn ghost" disabled={!!busy} onClick={() => keys("FINAL", true)}>Final (revised)</button></div> },
    { t: "Results", p: lastRev?.announced_at ? 1 : lastRev ? 0.5 : 0, m: lastRev ? `rev ${lastRev.revision}` : st.ready?.ready ? "ready" : "blocked", d: lastRev ? `${lastRev.announced_at ? "Live since" : "Goes live"} ${when(lastRev.publish_at)}: ${lastRev.reason}` : (st.ready?.blockers ?? []).join("; ") || "", ok: !!lastRev?.announced_at,
      a: <div className="row"><button className="btn ghost" disabled={!!busy || !st.ready?.ready} onClick={() => act("Publication scheduled", async () => (await call("/scoring/admin/publications", { body: { publishAt: new Date(Date.parse(st.clock ?? new Date().toISOString()) + 120_000).toISOString(), reason: lastRev ? "Correction" : "Final result" }, token: t })).body)}>Publish in 2 minutes</button>
        {lastRev && !lastRev.announced_at && <button className="btn ghost" onClick={() => act("Clock moved to publication minute", async () => (await call("/simulators/control/clock", { body: { now: lastRev.publish_at }, token: t })).body)}>Skip to that minute</button>}</div> },
    { t: "Notifications", p: nt.notifications?.total ? nt.notifications.reached / nt.notifications.total : 0, m: `${n(nt.notifications?.reached)} / ${n(nt.notifications?.total)}`, d: `${n(smsDelivered)} by SMS, ${n(waDelivered)} rescued by WhatsApp; ${(nt.departments ?? []).filter((x: any) => x.status === "DELIVERED").length} of ${(nt.departments ?? []).length} department notices delivered`, ok: nt.notifications?.total > 0 && nt.notifications?.reached === nt.notifications?.total,
      bar: nt.notifications?.total ? nt.notifications.reached / nt.notifications.total : 0 },
  ];

  const nextIdx = stages.findIndex((x) => !x.ok && x.t !== "Money");
  const advice: Record<string, string> = {
    Applications: "Add applicants to start the exam cycle.",
    Centres: "Add exam centres and their seats.",
    "Seat allocation": "Allocate seats. Re-run it to prove the result is identical.",
    "Admit cards": "Admit cards are being generated in the background. Watch them fill.",
    "Answer sheets": "After the exam, district hubs upload answer sheets. Try a broken upload, then resume it.",
    "Answer keys": "Publish the provisional key, take objections, then the final key.",
    Results: st.ready?.ready ? "Every sheet is scored against the final key. Schedule the publication." : `Publication is blocked: ${(st.ready?.blockers ?? []).join("; ")}.`,
    Notifications: "Candidates are being told by SMS; anyone the SMS misses gets WhatsApp.",
  };
  const next = stages[nextIdx];

  return (
    <>
      <section className="band"><div className="band-in">
        <div className="eyebrow-free">Exam clock {when(st.clock)}<span className="live">Live</span></div>
        <div className="band-rings">
          <div>
            <h1><SplitWords text="Exam control room" /></h1>
            <p className="lede">Live from the services themselves, every two seconds. Run the exam left to right, or break things on purpose and watch it hold.</p>
          </div>
          <Rings size={280} rings={[
            { label: "Seated", value: a.candidates ? seated / a.candidates : 0, color: "#ffffff" },
            { label: "Admit cards", value: seated ? cardsReady / seated : 0, color: "#bfbfbf" },
            { label: "Sheets read", value: seated ? Math.min(1, sheets("READ") / seated) : 0, color: "#808080" },
            { label: "Told", value: nt.notifications?.total ? nt.notifications.reached / nt.notifications.total : 0, color: "#4d4d4d" },
          ]} />
        </div>
        <div className="stats">
          {[
            ["Applicants", r.applicants?.total ?? 0, 1],
            ["Seated", seated, a.candidates ? seated / a.candidates : 0],
            ["Admit cards", cardsReady, seated ? cardsReady / seated : 0],
            ["Sheets scored", sheets("READ"), seated ? sheets("READ") / seated : 0],
            ["Told by SMS/WhatsApp", nt.notifications?.reached ?? 0, nt.notifications?.total ? nt.notifications.reached / nt.notifications.total : 0],
          ].map(([l, v, w]) => (
            <div className="stat" key={l as string}><b><CountUp value={Number(v)} /></b><span>{l}</span><i style={{ ["--w" as any]: `${Math.round(100 * Math.min(1, Number(w)))}%` }} /></div>
          ))}
        </div>
        <div className="tabs" role="tablist">
          {(["pipeline", "review", "faults", "scenarios"] as const).map((k) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{({ pipeline: "Pipeline", review: "Review queue", faults: "Fault switches", scenarios: "Run scenarios" } as const)[k]}</button>)}
        </div>
      </div></section>
      <div className="sheet">

      {tab === "pipeline" && (
        <>
          <div className="now" role="status">
            <Bubble state={next ? "half" : "filled"}>{next ? nextIdx + 1 : "✓"}</Bubble>
            <div><b>{next ? `Next: ${next.t.toLowerCase()}` : "Exam cycle complete"}</b><span className="muted">{next ? advice[next.t] : "Results are live and every candidate has been told. Try the fault switches, or publish a correction."}</span></div>
          </div>
          <div className="row" style={{ marginTop: 16 }}><label className="in" style={{ width: 200, margin: 0 }}><span>Batch size for demo data</span>
            <input type="number" value={size} min={50} max={20000} step={50} onChange={(e) => setSize(Number(e.target.value))} /></label></div>
          <div className="pipeline" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))" }}>
            {stages.map((x, i) => (
              <div className={`stage ${i === nextIdx ? "current" : ""}`} key={x.t}>
                <div className="head">
                  {x.ok ? <Bubble state="filled">{i + 1}</Bubble> : <span className="bubble prog" style={{ ["--p" as any]: `${Math.round(100 * Math.min(1, x.p || 0))}%` }} title={`${Math.round(100 * (x.p || 0))}% done`}><span>{i + 1}</span></span>}
                  <b>{x.t}</b>
                </div>
                <div className="metric">{x.m}</div>
                {"bar" in x && x.bar !== undefined && <div className="bar"><i style={{ width: `${Math.min(100, 100 * (x.bar as number))}%` }} /></div>}
                <div className="detail">{x.d}</div>
                {x.a}
              </div>
            ))}
          </div>
          <section className="field">
            <div className="cap">What just happened</div>
            {log.length ? <div className="log">{log.join("\n")}</div> : <p className="muted">Run the stages left to right. Each button calls the real service API; the log shows its answer.</p>}
          </section>
          <Merit t={t} rev={lastRev?.revision} />
        </>
      )}
      {tab === "review" && <Review t={t} onDone={load} />}
      {tab === "faults" && <Faults t={t} act={act} />}
      {tab === "scenarios" && <Scenarios t={t} />}
      </div>
    </>
  );
}

function Merit({ t, rev }: { t: string; rev?: number }) {
  const [m, setM] = useState<any>(null);
  useEffect(() => { if (rev) call("/results/merit?limit=10", { token: t }).then((r) => setM(r.status === 200 ? r.body : null)); }, [rev, t]);
  if (!m) return null;
  return (
    <section className="field">
      <div className="cap">Merit list, revision {m.revision} (top 10)</div>
      <table className="t"><thead><tr><th>Rank</th><th>Candidate</th><th>Normalised marks</th></tr></thead>
        <tbody>{m.rows.map((x: any) => <tr key={x.candidate_id}><td className="num">{x.rank}</td><td>{x.candidate_id}</td><td className="num">{Number(x.normalised).toFixed(2)}</td></tr>)}</tbody></table>
    </section>
  );
}

function Review({ t, onDone }: { t: string; onDone: () => void }) {
  const [q, setQ] = useState<any[]>([]);
  const [pick, setPick] = useState<Record<string, Record<number, string>>>({});
  const load = useCallback(() => call("/scoring/admin/review-queue", { token: t }).then((r) => setQ(Array.isArray(r.body) ? r.body : [])), [t]);
  useEffect(() => { load(); }, [load]);
  if (!q.length) return <section className="field quiet"><div className="cap">Review queue</div><p>No sheets are waiting for a person. Unreadable or corrupt sheets appear here when hubs upload them.</p></section>;
  return (
    <>
      {q.map((sh) => (
        <section className="field" key={sh.serial}>
          <div className="cap">Sheet {sh.serial}, shift {sh.shift ?? "?"}</div>
          <p><span className={`tag ${sh.status === "CORRUPT" ? "bad" : "wait"}`}>{sh.status === "CORRUPT" ? "corrupt image" : "needs a person"}</span> {sh.problem}</p>
          {sh.status === "CORRUPT" ? <p className="note">The image cannot be read at all. Ask the hub to rescan it (Pipeline → Rescan corrupt).</p> : (
            <>
              <p className="note">Look at the paper sheet and mark what the candidate filled in for each smudged question.</p>
              <div className="row">
                {(sh.unreadable ?? []).map((qn: number) => (
                  <label className="in" key={qn} style={{ width: 130, margin: 0 }}><span>Question {qn}</span>
                    <select value={pick[sh.serial]?.[qn] ?? ""} onChange={(e) => setPick((p) => ({ ...p, [sh.serial]: { ...p[sh.serial], [qn]: e.target.value } }))}>
                      <option value="">blank</option>{["A", "B", "C", "D", "*"].map((o) => <option key={o} value={o}>{o === "*" ? "two marked" : o}</option>)}
                    </select></label>
                ))}
                <button className="btn" style={{ alignSelf: "flex-end" }} onClick={async () => {
                  const answers = sh.answers.map((a: any, i: number) => ((sh.unreadable ?? []).includes(i + 1) ? pick[sh.serial]?.[i + 1] || null : a));
                  await call(`/scoring/admin/review/${sh.serial}`, { body: { answers }, token: t });
                  load(); onDone();
                }}>Save reading</button>
              </div>
            </>
          )}
        </section>
      ))}
    </>
  );
}

function Faults({ t, act }: { t: string; act: (l: string, f: () => Promise<any>) => void }) {
  const [worker, setWorker] = useState("allocation-worker");
  const [drop, setDrop] = useState(2);
  const sim = (path: string, body: unknown) => call(`/simulators${path}`, { body, token: t }).then((r) => r.body);
  return (
    <>
      <p style={{ marginTop: 16 }}>These switches break the outside world on purpose, so you can watch the platform keep its promises: no double charge, no lost sheet, no duplicate SMS.</p>
      <div className="switches">
        <div className="switch"><b>Payment gateway</b><span className="note">Next charge times out after the money moves; every callback is sent twice.</span>
          <button className="btn ghost" onClick={() => act("Gateway faults on", () => sim("/gateway/control/faults", { timeoutNext: 1, duplicateCallback: true }))}>Misbehave</button></div>
        <div className="switch"><b>SMS vendor</b><label className="in" style={{ margin: 0 }}><span>Silently drop %</span><input type="number" min={0} max={100} value={drop} onChange={(e) => setDrop(Number(e.target.value))} /></label>
          <button className="btn ghost" onClick={() => act(`SMS drop set to ${drop}%`, () => sim("/sms/control/faults", { dropPct: drop }))}>Apply</button></div>
        <div className="switch"><b>Department DEPT-01</b><span className="note">Its server stops answering. Notices wait and retry.</span>
          <div className="row"><button className="btn ghost" onClick={() => act("DEPT-01 down", () => sim("/departments/control/down", { departments: ["DEPT-01"], down: true }))}>Take down</button>
            <button className="btn ghost" onClick={() => act("DEPT-01 back", () => sim("/departments/control/down", { departments: ["DEPT-01"], down: false }))}>Bring back</button></div></div>
        <div className="switch"><b>Kill a worker</b><label className="in" style={{ margin: 0 }}><span>Worker</span>
          <select value={worker} onChange={(e) => setWorker(e.target.value)}>{["allocation", "scoring", "notifications", "registration", "results"].map((w) => <option key={w} value={`${w}-worker`}>{w}-worker</option>)}</select></label>
          <button className="btn danger" onClick={() => act(`Killed ${worker}`, () => sim("/control/chaos/kill", { service: worker }))}>Kill now</button></div>
        <div className="switch"><b>Exam clock</b><span className="note">Back to real time.</span>
          <button className="btn ghost" onClick={() => act("Clock reset", () => sim("/control/clock", { now: null }))}>Reset clock</button></div>
      </div>
    </>
  );
}

// Run any scenario end to end against this live system, on demand: it resets
// the data, injects the faults, then checks every invariant. The demo world is
// rebuilt afterwards.
function Scenarios({ t }: { t: string }) {
  const [cat, setCat] = useState<{ id: string; title: string }[]>([]);
  const [cur, setCur] = useState<any>(null);
  const [id, setId] = useState("s07");
  const [seed, setSeed] = useState(42);
  const [n, setN] = useState(300);
  const [err, setErr] = useState("");
  const get = async () => {
    const r = await fetch("/control/scenarios", { headers: { authorization: `Bearer ${t}` } });
    if (r.ok) { const b = await r.json(); setCat(b.catalogue); setCur(b.current); }
  };
  useEffect(() => { get(); const i = setInterval(get, 1500); return () => clearInterval(i); }, []);
  const start = async () => {
    setErr("");
    const r = await fetch("/control/scenarios", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ ids: [id], seed, n }) });
    if (!r.ok) setErr((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    get();
  };
  const last = cur?.lines?.filter((l: string) => /^(PASS|FAIL) /.test(l.trim())) ?? [];
  return (
    <section className="field">
      <div className="cap">Run a scenario against this system</div>
      <p>Runs end to end through the same runner as CI: resets the data, injects the scenario's faults, waits for the system to settle, then checks every invariant. Same seed, same run. The demo data comes back when it finishes (about a minute).</p>
      <div className="row" style={{ alignItems: "flex-end" }}>
        <label className="in" style={{ minWidth: 320 }}><span>Scenario</span>
          <select value={id} onChange={(e) => setId(e.target.value)}>{cat.map((c) => <option key={c.id} value={c.id}>{c.id.toUpperCase()}: {c.title.slice(0, 80)}</option>)}</select></label>
        <label className="in" style={{ width: 110 }}><span>Seed</span><input type="number" value={seed} onChange={(e) => setSeed(Number(e.target.value))} /></label>
        <label className="in" style={{ width: 130 }}><span>Candidates</span><input type="number" min={100} max={1500} value={n} onChange={(e) => setN(Number(e.target.value))} /></label>
        <button className="btn" disabled={cur?.running} onClick={start}>{cur?.running ? "Running…" : "Run it"}</button>
      </div>
      {err && <p className="err" role="alert">{err}</p>}
      {cur && (
        <>
          <p style={{ marginTop: 12 }}><b>{cur.running ? "Running" : cur.failed ? "Failed" : "Passed"}</b>: {cur.ids.join(", ")} (seed {cur.seed}, {cur.n} candidates), started {new Date(cur.startedAt).toLocaleTimeString("en-IN")}{cur.finishedAt ? `, finished ${new Date(cur.finishedAt).toLocaleTimeString("en-IN")}` : ""}</p>
          {last.map((l: string, i: number) => <p key={i} className={l.trim().startsWith("PASS") ? "tag ok" : "tag bad"} style={{ display: "block", whiteSpace: "normal" }}>{l.trim()}</p>)}
          <pre className="log" style={{ maxHeight: 360, overflow: "auto" }}>{cur.lines.join("\n")}</pre>
        </>
      )}
    </section>
  );
}
