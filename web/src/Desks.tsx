// Desks for the board roles other than the controller. Each one only shows
// what that role's API permissions allow, so every demo login lands somewhere useful.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { call, inr, when, type Session } from "./api";
import { CountUp, Scramble, SplitWords } from "./fx";

const n = (x: number | undefined) => (x ?? 0).toLocaleString("en-IN");

function Band({ kicker, title, lede, stats }: { kicker: string; title: string; lede: string; stats?: [string, number][] }) {
  return (
    <section className="band"><div className="band-in">
      <div className="eyebrow-free"><Scramble text={kicker} /></div>
      <h1><SplitWords text={title} /></h1>
      <p className="lede">{lede}</p>
      {stats && (
        <div className="stats">
          {stats.map(([l, v]) => <div className="stat" key={l}><b><CountUp value={Number(v) || 0} /></b><span>{l}</span></div>)}
        </div>
      )}
    </div></section>
  );
}

function useLog() {
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const act = async (label: string, fn: () => Promise<any>, after?: () => void) => {
    setBusy(label);
    try {
      const r = await fn();
      setLog((l) => [`${new Date().toLocaleTimeString("en-IN")}  ${label}: ${typeof r === "string" ? r : JSON.stringify(r)}`, ...l].slice(0, 30));
    } finally { setBusy(""); after?.(); }
  };
  const view = (
    <section className="field">
      <div className="cap">What just happened</div>
      {log.length ? <div className="log">{log.join("\n")}</div> : <p className="muted">Each button calls the real service API with your role's token; the answer appears here.</p>}
    </section>
  );
  return { act, busy, view };
}

export function Desk({ s }: { s: NonNullable<Session> }) {
  const desks: Record<string, ReactNode> = {
    finance: <Finance t={s.token} />,
    expert: <Expert t={s.token} />,
    hub: <Hub t={s.token} />,
    department: <Department t={s.token} />,
  };
  return <>{desks[s.role] ?? <Band kicker="Board staff" title="No desk for this role" lede="Sign in with one of the demo logins listed in the README." />}</>;
}

// ---------------- finance: fees, objections, refunds ----------------
function Finance({ t }: { t: string }) {
  const [st, setSt] = useState<any>({});
  const [rows, setRows] = useState<any[]>([]);
  const load = useCallback(async () => {
    const [a, b] = await Promise.all([call("/registration/admin/stats", { token: t }), call("/registration/admin/applicants?limit=40", { token: t })]);
    setSt(a.body ?? {}); setRows(Array.isArray(b.body) ? b.body : []);
  }, [t]);
  useEffect(() => { load(); const i = setInterval(load, 3000); return () => clearInterval(i); }, [load]);
  const ap = st.applicants ?? {}, o = st.orders ?? {}, r = st.refunds ?? {};
  return (
    <>
      <Band kicker="Finance desk" title="Fees and refunds" lede="Every exam fee is taken once, even when the gateway times out or calls back twice. An upheld objection is refunded exactly once."
        stats={[["Applicants", ap.total], ["Fee paid", ap.paid], ["Fee waived", ap.waived], ["Objections paid", o.objections_paid], ["Refunds paid", r.done]]} />
      <div className="sheet">
        <section className="field">
          <div className="cap">Money in and out</div>
          <dl className="kv">
            <dt>Collected</dt><dd className="num">{inr(o.collected_paise ?? 0)}</dd>
            <dt>Refunded</dt><dd className="num">{inr(r.refunded_paise ?? 0)} across {n(r.done)} refund(s), {n((r.total ?? 0) - (r.done ?? 0))} still in progress</dd>
            <dt>Waiting on the bank</dt><dd>{n(o.pending)} payment(s). A sweep asks the gateway every few seconds and settles each one from its answer.</dd>
            <dt>Not yet paid</dt><dd>{n(ap.unpaid)} applicant(s)</dd>
          </dl>
          <p className="note">Fees are ₹500, objections ₹100 a question. A charge the gateway reports after the order was already paid is refunded automatically.</p>
        </section>
        <section className="field">
          <div className="cap">Applicants (first 40)</div>
          <table className="t"><thead><tr><th>Application</th><th>Name</th><th>Fee</th></tr></thead>
            <tbody>{rows.map((x) => <tr key={x.id}><td>{x.id}</td><td>{x.name}</td><td><span className={`tag ${x.fee_status === "UNPAID" ? "wait" : "ok"}`}>{String(x.fee_status).toLowerCase()}</span></td></tr>)}</tbody></table>
        </section>
      </div>
    </>
  );
}

// ---------------- subject expert: answer keys and objections ----------------
function Expert({ t }: { t: string }) {
  const [keys, setKeys] = useState<any[]>([]);
  const [obj, setObj] = useState<any[]>([]);
  const { act, busy, view } = useLog();
  const load = useCallback(async () => {
    const [k, o] = await Promise.all([call("/scoring/admin/keys", { token: t }), call("/scoring/admin/objections", { token: t })]);
    setKeys(Array.isArray(k.body) ? k.body : []); setObj(Array.isArray(o.body) ? o.body : []);
  }, [t]);
  useEffect(() => { load(); const i = setInterval(load, 3000); return () => clearInterval(i); }, [load]);
  const publish = (stage: "PROVISIONAL" | "FINAL", revise: boolean) => act(stage === "FINAL" ? "Final keys published" : "Provisional keys published", async () => {
    const out = [];
    for (const shift of [1, 2, 3]) {
      const items = (await call(`/simulators/hub/paper/${shift}`)).body;
      if (revise && shift === 1) { for (const q of [10, 20, 30]) items[q - 1].accept = [({ A: "B", B: "C", C: "D", D: "A" } as any)[items[q - 1].accept[0]]]; items[39].dropped = true; }
      const r = await call("/scoring/admin/keys", { body: { shift, stage, reason: revise && shift === 1 ? "after objections: Q10, Q20, Q30 corrected, Q40 dropped" : `${stage.toLowerCase()} key`, items }, token: t });
      out.push(r.status < 300 ? `shift ${shift} v${r.body.version}` : `shift ${shift}: ${JSON.stringify(r.body)}`);
    }
    return out.join(", ");
  }, load);
  const tally = (k: string) => obj.filter((x) => x.status === k).reduce((a, x) => a + x.n, 0);
  return (
    <>
      <Band kicker="Subject experts" title="Answer keys" lede="Keys are versioned data. Publish a provisional key, take objections, then a final key. Publishing the final key decides every objection and re-scores only the sheets it affects."
        stats={[["Key versions", keys.length], ["Awaiting decision", tally("FILED")], ["Upheld", tally("UPHELD")], ["Rejected", tally("REJECTED")]]} />
      <div className="sheet">
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn" disabled={!!busy} onClick={() => publish("PROVISIONAL", false)}>Publish provisional keys</button>
          <button className="btn ghost" disabled={!!busy} onClick={() => publish("FINAL", true)}>Publish final keys (3 answers changed, 1 dropped)</button>
        </div>
        <section className="field">
          <div className="cap">Every key version</div>
          {keys.length ? (
            <table className="t"><thead><tr><th>Shift</th><th>Version</th><th>Stage</th><th>Reason</th><th>Published</th></tr></thead>
              <tbody>{keys.map((k) => <tr key={k.id}><td className="num">{k.shift}</td><td className="num">v{k.version}</td><td><span className={`tag ${k.stage === "FINAL" ? "ok" : "wait"}`}>{k.stage.toLowerCase()}</span></td><td>{k.reason}</td><td>{when(k.created_at)}</td></tr>)}</tbody></table>
          ) : <p className="muted">No key has been published yet.</p>}
        </section>
        <section className="field">
          <div className="cap">Objections by question</div>
          {obj.length ? (
            <table className="t"><thead><tr><th>Shift</th><th>Question</th><th>Status</th><th>Objections</th></tr></thead>
              <tbody>{obj.map((o, i) => <tr key={i}><td className="num">{o.shift}</td><td className="num">{o.question}</td><td>{String(o.status).toLowerCase()}</td><td className="num">{n(o.n)}</td></tr>)}</tbody></table>
          ) : <p className="muted">No objections yet. Candidates file them from their result page after the provisional key, at ₹100 a question.</p>}
        </section>
        {view}
      </div>
    </>
  );
}

// ---------------- scanning hub: uploads ----------------
function Hub({ t }: { t: string }) {
  const [centres, setCentres] = useState<any[]>([]);
  const [batch, setBatch] = useState<string>("");
  const [status, setStatus] = useState<any>(null);
  const { act, busy, view } = useLog();
  useEffect(() => { call("/allocation/admin/centres", { token: t }).then((r) => setCentres(Array.isArray(r.body) ? r.body : r.body?.centres ?? [])); }, [t]);
  const refresh = useCallback(async () => { if (batch) setStatus((await call(`/scoring/hubs/HUB-1/batches/${encodeURIComponent(batch)}`, { token: t })).body); }, [batch, t]);
  useEffect(() => { refresh(); const i = setInterval(refresh, 2000); return () => clearInterval(i); }, [refresh]);
  return (
    <>
      <Band kicker="District scanning hub HUB-1" title="Answer sheet uploads" lede="Uploads resume where they broke. Sending the same batch twice changes nothing. Sheets the machine cannot read go to a person; corrupt images are set aside without blocking anything." />
      <div className="sheet">
        <div className="row" style={{ marginTop: 8 }}>
          <button className="btn" disabled={!!busy} onClick={() => { const b = `B-${Date.now()}`; setBatch(b); act("Upload started (breaks halfway)", async () => (await call("/simulators/hub/run", { body: { hubId: "HUB-1", batchId: b, seed: 42, faults: { unreadable: 3, corrupt: 2, breakAfter: 40 } }, token: t })).body); }}>Upload a batch (breaks halfway)</button>
          <button className="btn ghost" disabled={!!busy || !batch} onClick={() => act("Upload resumed", async () => (await call("/simulators/hub/resume", { body: { batchId: batch }, token: t })).body, refresh)}>Resume it</button>
          <button className="btn ghost" disabled={!!busy} onClick={() => { const b = `B-${Date.now()}`; setBatch(b); act("Batch uploaded, then sent again under a new id", async () => (await call("/simulators/hub/run", { body: { hubId: "HUB-1", batchId: b, seed: 42, faults: { duplicateBatch: true } }, token: t })).body, refresh); }}>Upload a batch twice</button>
          <button className="btn ghost" disabled={!!busy} onClick={() => act("Rescan sent", async () => (await call("/simulators/hub/rescan", { body: {}, token: t })).body)}>Rescan corrupt sheets</button>
        </div>
        <section className="field">
          <div className="cap">Batch {batch || "(none yet)"}</div>
          {status ? <pre className="log">{JSON.stringify(status, null, 2)}</pre> : <p className="muted">Start an upload to follow its batch here.</p>}
        </section>
        <section className="field">
          <div className="cap">Centres ({centres.length}; first 12 shown)</div>
          <table className="t"><thead><tr><th>Centre</th><th>District</th><th>Seats per shift</th><th>Ground floor</th><th>Status</th></tr></thead>
            <tbody>{centres.slice(0, 12).map((c: any) => <tr key={c.id}><td>{c.id}</td><td>{c.district}</td><td className="num">{n(c.capacity)}</td><td className="num">{n(c.ground_floor)}</td><td>{String(c.status).toLowerCase()}</td></tr>)}</tbody></table>
        </section>
        {view}
      </div>
    </>
  );
}

// ---------------- recruiting department: selections and signed notices ----------------
function Department({ t }: { t: string }) {
  const [dept, setDept] = useState("DEPT-01");
  const [msgs, setMsgs] = useState<any[]>([]);
  const [merit, setMerit] = useState<any>(null);
  const load = useCallback(async () => {
    const [m, r] = await Promise.all([call(`/notifications/departments/${dept}/messages`, { token: t }), call("/results/merit?limit=10", { token: t })]);
    setMsgs(Array.isArray(m.body) ? m.body : []); setMerit(r.status === 200 ? r.body : null);
  }, [dept, t]);
  useEffect(() => { load(); const i = setInterval(load, 3000); return () => clearInterval(i); }, [load]);
  const latest = msgs.at(-1)?.payload;
  return (
    <>
      <Band kicker="Recruiting department" title="Selections for your posts" lede="Every published revision is pushed to you, signed. If your server was down, the push keeps retrying, and you can always pull everything since the last revision you saw."
        stats={[["Revisions received", msgs.length], ["Currently selected", latest?.selected?.length ?? 0]]} />
      <div className="sheet">
        <label className="in" style={{ maxWidth: 240 }}><span>Department</span>
          <select value={dept} onChange={(e) => setDept(e.target.value)}>{Array.from({ length: 40 }, (_, i) => `DEPT-${String(i + 1).padStart(2, "0")}`).map((d) => <option key={d}>{d}</option>)}</select></label>
        {msgs.length ? msgs.map((m) => (
          <section className="field" key={m.id}>
            <div className="cap">Revision {m.revision}: {m.payload.reason}</div>
            <dl className="kv">
              <dt>Selected</dt><dd>{m.payload.selected.join(", ") || "none"}</dd>
              <dt>Added</dt><dd>{m.payload.added.join(", ") || "none"}</dd>
              <dt>Removed</dt><dd>{m.payload.removed.join(", ") || "none"}</dd>
              <dt>Push</dt><dd><span className={`tag ${m.status === "DELIVERED" ? "ok" : "wait"}`}>{String(m.status).toLowerCase()}</span> {when(m.created_at)}</dd>
            </dl>
          </section>
        )) : <section className="field"><div className="cap">Notices</div><p className="muted">Nothing yet. A notice arrives the minute results are published.</p></section>}
        <section className="field">
          <div className="cap">Checking a notice is genuine</div>
          <p>Each push carries <code>x-timestamp</code> and <code>x-signature</code>. The signature is HMAC-SHA256 of <code>timestamp.body</code> with your department's secret. Reject it if the signature differs or the timestamp is more than five minutes old. Details are in docs/events.md.</p>
        </section>
        {merit && (
          <section className="field">
            <div className="cap">Merit list, revision {merit.revision} (top 10)</div>
            <table className="t"><thead><tr><th>Rank</th><th>Candidate</th><th>Normalised marks</th></tr></thead>
              <tbody>{merit.rows.map((x: any) => <tr key={x.candidate_id}><td className="num">{x.rank}</td><td>{x.candidate_id}</td><td className="num">{Number(x.normalised).toFixed(2)}</td></tr>)}</tbody></table>
          </section>
        )}
      </div>
    </>
  );
}
