import { useEffect, useState, useCallback } from "react";
import { call, inr, when, type Session } from "./api";
import { Bubble, AnswerSheet, Digits } from "./omr";
import QRCode from "qrcode";
import { SplitWords, Reveal, CountUp } from "./fx";

type Data = { app?: any; card?: any; result?: any; resultStatus?: number; payments?: any[]; messages?: any[]; decisions?: any[] };

export function Candidate({ s }: { s: NonNullable<Session> }) {
  const id = s.who;
  const [d, setD] = useState<Data>({});
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    const [app, card, result, payments, messages, decisions] = await Promise.all([
      call(`/registration/applicants/${id}`, { token: s.token }),
      call(`/allocation/candidates/${id}/admit-card`, { token: s.token }),
      call(`/results/results/${id}`, { token: s.token }),
      call(`/registration/applicants/${id}/payments`, { token: s.token }),
      call(`/notifications/candidates/${id}/notifications`, { token: s.token }),
      call(`/scoring/candidates/${id}/objections`, { token: s.token }),
    ]);
    // If the allocation service is down, the results read model still knows the current card.
    const cardBody = card.status >= 500 ? { ...(await call(`/results/cards/status/${id}`, { token: s.token })).body, fallback: true } : card.body;
    setD({ app: app.body, card: cardBody, result: result.body, resultStatus: result.status, payments: Array.isArray(payments.body) ? payments.body : [], messages: Array.isArray(messages.body) ? messages.body : [], decisions: Array.isArray(decisions.body) ? decisions.body : [] });
  }, [id, s.token]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);

  const fee = d.app?.fee_status;
  const card = d.card?.status;
  const published = d.resultStatus === 200;
  const notified = (d.messages ?? []).some((m) => m.kind === "RESULT" && m.channels.some((c: any) => c.status === "DELIVERED"));
  const steps = [
    { label: "Applied", sub: d.app ? when(d.app.applied_at) : "", state: d.app ? "filled" : "empty" },
    { label: "Exam fee", sub: fee === "WAIVED" ? "Waived" : fee === "PAID" ? "Paid ₹500" : "Not paid yet", state: fee === "PAID" || fee === "WAIVED" ? "filled" : "empty" },
    { label: "Seat", sub: card && card !== "NOT_ALLOCATED" ? "Allocated" : "Waiting for allocation", state: card && card !== "NOT_ALLOCATED" ? "filled" : "empty" },
    { label: "Admit card", sub: card === "READY" ? `Version ${d.card.version}` : card === "GENERATING" || card === "QUEUED" ? "Being prepared" : "Not yet", state: card === "READY" ? "filled" : card === "GENERATING" || card === "QUEUED" ? "half" : "empty" },
    { label: "Result", sub: published ? `Revision ${d.result.revision}` : d.result?.announcedFor ? `Announced for ${when(d.result.announcedFor)}` : "Not published", state: published ? "filled" : "empty" },
    { label: "Notified", sub: notified ? "Message delivered" : "After publication", state: notified ? "filled" : "empty" },
  ] as const;

  const pay = async () => {
    setBusy("fee");
    const r = await call(`/registration/applicants/${id}/fee/pay`, { method: "POST", token: s.token });
    setMsg(r.body.status === "PENDING" ? "The bank has not confirmed yet. You will not be charged twice; this page updates on its own." : `Fee ${String(r.body.status).toLowerCase()}.`);
    setBusy(""); load();
  };

  return (
    <>
      <section className="band"><div className="band-in">
      <div className="cand-head">
        <div>
          <div className="eyebrow-free">Candidate</div>
          <h1>{d.app?.name ? <SplitWords text={d.app.name} /> : "…"}</h1>
          <p className="lede">{d.app ? `Districts you chose, in order: ${d.app.district_prefs.join(", ")}.` : ""}</p>
        </div>
        <Digits text={id} size="md" label={`Application ${id}`} />
      </div>
      <div className="journey" aria-label="Your progress">
        {steps.map((st, i) => (
          <div className="step" key={st.label}>
            <Bubble state={st.state as any} i={i} title={`${st.label}: ${st.sub}`}>{i + 1}</Bubble>
            <div className="label">{st.label}</div>
            <div className="sub">{st.sub}</div>
          </div>
        ))}
      </div>
      </div></section>
      <div className="sheet">
      {msg && <p className="change" role="status">{msg}</p>}

      {fee === "UNPAID" && (
        <section className="field">
          <div className="cap">Exam fee</div>
          <p>Pay ₹500 to complete your application. If the bank is slow, pressing the button again is safe: you are only ever charged once.</p>
          <button className="btn" onClick={pay} disabled={busy === "fee"}>Pay ₹500</button>
        </section>
      )}

      <AdmitCard s={s} d={d} name={d.app?.name} />

      {published ? <Reveal><Result r={d.result} /></Reveal> : (
        <section className="field quiet">
          <div className="cap">Result</div>
          <p>{d.result?.announcedFor ? `Results will be published at ${when(d.result.announcedFor)}, for everyone at the same minute.` : "Results have not been announced yet."}</p>
        </section>
      )}

      <Objections s={s} payments={d.payments ?? []} decisions={d.decisions ?? []} onDone={load} />

        <section className="field">
          <div className="cap">Messages to you</div>
          {(d.messages ?? []).length === 0 ? <p className="muted">Nothing yet. We send one SMS per update; if it doesn't arrive we try WhatsApp.</p> : (
            <table className="t"><tbody>
              {d.messages!.map((m, i) => (
                <tr key={i}><td>{m.text}<div className="note">{when(m.created_at)}</div></td>
                  <td style={{ whiteSpace: "nowrap" }}>{m.channels.map((c: any) => <div key={c.channel}><span className={`tag ${c.status === "DELIVERED" ? "ok" : "wait"}`}>{c.channel === "SMS" ? "SMS" : "WhatsApp"} {c.status.toLowerCase()}</span></div>)}</td></tr>
              ))}
            </tbody></table>
          )}
        </section>

      </div>
    </>
  );
}

function AdmitCard({ s, d, name }: { s: NonNullable<Session>; d: Data; name?: string }) {
  const id = s.who;
  const card = d.card?.status;
  const [qr, setQr] = useState("");
  const [photoMsg, setPhotoMsg] = useState("");
  useEffect(() => {
    if (d.card?.verifyToken) QRCode.toDataURL(`${location.origin}/verify/${d.card.verifyToken}`, { margin: 1, width: 280, color: { dark: "#212121", light: "#ffffff" } }).then(setQr);
  }, [d.card?.verifyToken]);
  const initials = (name ?? "").split(" ").map((w) => w[0]).join("").slice(0, 2);
  if (card !== "READY")
    return (
      <section className="field">
        <div className="cap">Admit card</div>
        {card === "NOT_ALLOCATED" ? <p className="muted">Seats have not been allocated yet. You will get a seat in one of your three districts.</p> : (
          <>
            <p>Your admit card is being prepared. You don't need to do anything; this page updates by itself.</p>
            {d.card?.progress && (
              <>
                <div className="bar" aria-hidden><i style={{ width: `${(100 * d.card.progress.ready) / Math.max(1, d.card.progress.total)}%` }} /></div>
                <p className="note num">{d.card.progress.ready.toLocaleString("en-IN")} of {d.card.progress.total.toLocaleString("en-IN")} cards ready</p>
              </>
            )}
          </>
        )}
      </section>
    );
  const seat = d.card.seat ?? {};
  return (
    <section className="stub">
      <div className="cap">Admit card, version {d.card.version}</div>
      <div className="photo" aria-label="Photo on file">{initials}</div>
      <div>
        <dl className="facts">
          <dt>Candidate</dt><dd>{name}</dd>
          <dt>Centre</dt><dd>{seat.centre_name === seat.centre_id ? seat.centre_id : `${seat.centre_name} (${seat.centre_id})`}{seat.district ? `, district ${seat.district}` : ""}</dd>
          <dt>Shift</dt><dd>{seat.when ?? seat.shift}</dd>
          <dt>Seat</dt><dd><Digits text={String(seat.seat_no ?? "")} size="md" label={`Seat ${seat.seat_no}`} />{seat.ground_floor ? <span className="note"> ground floor</span> : null}</dd>
        </dl>
        {d.card.fallback && <p className="note" style={{ marginTop: 8 }}>The admit card service is busy right now; this is your current card from the backup copy, and it downloads and checks the same way.</p>}
        {d.card.version > 1 && <p className="note" style={{ marginTop: 8 }}>This replaces your earlier card. Older versions now show as not valid at the gate.</p>}
        <div className="row" style={{ marginTop: 16 }}>
          <button className="btn" onClick={async () => {
            let r = await fetch(`/api/allocation/candidates/${id}/admit-card/pdf`, { headers: { authorization: `Bearer ${s.token}` } });
            if (!r.ok) r = await fetch(`/api/results/cards/pdf/${id}`, { headers: { authorization: `Bearer ${s.token}` } });
            if (r.ok) window.open(URL.createObjectURL(await r.blob()));
          }}>Download admit card</button>
          <a className="btn ghost" href={`/verify/${d.card.verifyToken}`} target="_blank" rel="noreferrer">Check it like the gate officer</a>
          <label className="btn ghost file-btn">
            Change my photo
            <input type="file" accept="image/png,image/jpeg" onChange={async (e) => {
              const f = e.target.files?.[0]; if (!f) return;
              const b64 = btoa(Array.from(new Uint8Array(await f.arrayBuffer()), (c) => String.fromCharCode(c)).join(""));
              const r = await fetch(`/api/registration/applicants/${id}/photo`, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${s.token}` }, body: JSON.stringify({ imageBase64: b64 }) });
              setPhotoMsg(r.ok ? "Photo saved. Only your card is being made again, ahead of any bulk run; this page shows the new version when it is ready." : `Photo not saved: ${(await r.json().catch(() => ({})))?.error ?? r.status}`);
              e.target.value = "";
            }} />
          </label>
        </div>
        {photoMsg && <p className="note" role="status" style={{ marginTop: 8 }}>{photoMsg}</p>}
      </div>
      <div className="qr">{qr && <img src={qr} alt="QR code the gate officer scans" />}<div>Scan at the gate</div></div>
    </section>
  );
}

function Result({ r }: { r: any }) {
  const ch = r.provisionalToFinal;
  const rev = r.revisions?.at(-1);
  const better = r.outOf ? Math.max(0, Math.min(1, 1 - (r.rank - 1) / r.outOf)) : 0;
  const on = Math.round(better * 50);
  return (
    <section className="reveal-result">
      <div className="lbl">Your result, revision {r.revision}</div>
      <div className="score" style={{ marginTop: 12 }}>
        <div className="big-score"><CountUp value={Number(r.normalised)} format={(v) => v.toFixed(2)} duration={1400} /><small>normalised marks</small></div>
      </div>
      <div className="pct" aria-label={`Rank ${r.rank} of ${r.outOf}`}>
        {[...Array(50)].map((_, k) => <i key={k} className={k < on - 1 ? "on" : k === on - 1 ? "on you" : ""} style={{ ["--k" as any]: k }} />)}
      </div>
      <div className="score">
        <div><div className="lbl">Merit rank</div><Digits text={String(r.rank)} size="lg" />{r.outOf ? <div className="rankline">Ahead of {Math.round(100 * (1 - r.rank / r.outOf))}% of {Number(r.outOf).toLocaleString("en-IN")} candidates</div> : null}</div>
        <div><div className="lbl">Raw marks</div><Digits text={String(r.raw)} size="md" /></div>
      </div>
      <p className="note" style={{ marginTop: 12 }}>
        {r.breakdown.correct} correct, {r.breakdown.wrong} wrong, {r.breakdown.blank} left blank{r.breakdown.dropped ? `, ${r.breakdown.dropped} dropped (mark given to everyone)` : ""}. Answer key version {r.lineage.keyVersion}, normalisation version {r.lineage.normVersion}.
      </p>
      {r.selection && <Selection sel={r.selection} />}
      {r.revisions.length > 1 && (
        <div className="change">
          <b>This result was corrected (revision {rev.revision}).</b> {rev.reason}.{" "}
          {rev.changedFromPreviousRevision && <>Rank {rev.changedFromPreviousRevision.rank[0]} → {rev.changedFromPreviousRevision.rank[1]}, marks {rev.changedFromPreviousRevision.normalised[0]} → {rev.changedFromPreviousRevision.normalised[1]}.</>}
        </div>
      )}
      {ch && ch.changedQuestions.length > 0 && (
        <div className="change">
          <b>Why your marks changed after the provisional key:</b> raw {ch.provisionalRaw} → {ch.finalRaw}. The final key changed {ch.changedQuestions.length === 1 ? "question" : "questions"}{" "}
          {ch.changedQuestions.map((x: any) => x.q).join(", ")}. They are circled on your sheet below.
        </div>
      )}
      <h3 style={{ marginTop: 24 }}>Your answer sheet, as scored</h3>
      <AnswerSheet detail={r.answers.detail} before={r.answers.provisionalDetail} />
      {r.revisions.length > 1 && (
        <>
          <h3 style={{ marginTop: 24 }}>Every version of this result</h3>
          <table className="t"><thead><tr><th>Revision</th><th>Published</th><th>Reason</th><th>Rank</th><th>Marks</th></tr></thead><tbody>
            {r.revisions.map((v: any) => <tr key={v.revision}><td className="num">{v.revision}</td><td>{when(v.publishedAt)}</td><td>{v.reason}</td><td className="num">{v.rank}</td><td className="num">{v.normalised}</td></tr>)}
          </tbody></table>
        </>
      )}
    </section>
  );
}

function Objections({ s, payments, decisions, onDone }: { s: NonNullable<Session>; payments: any[]; decisions: any[]; onDone: () => void }) {
  const [shift, setShift] = useState(1);
  const [q, setQ] = useState(10);
  const [out, setOut] = useState("");
  const objs = payments.filter((p) => p.purpose.startsWith("OBJECTION:"));
  return (
    <section className="field">
      <div className="cap">Objections to the answer key</div>
      <p>Think the provisional key is wrong? Object to a question for ₹100. If experts uphold it, the ₹100 comes back to you automatically, once.</p>
      <div className="row">
        <label className="in" style={{ width: 120, margin: 0 }}><span>Shift</span><select value={shift} onChange={(e) => setShift(Number(e.target.value))}>{[1, 2, 3].map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="in" style={{ width: 140, margin: 0 }}><span>Question</span><input type="number" min={1} max={150} value={q} onChange={(e) => setQ(Number(e.target.value))} /></label>
        <button className="btn ghost" style={{ alignSelf: "flex-end" }} onClick={async () => {
          const r = await call(`/registration/applicants/${s.who}/objections`, { body: { shift, question: q }, token: s.token });
          setOut(r.status < 300 ? `Objection to shift ${shift}, question ${q}: payment ${String(r.body.status).toLowerCase()}.` : `Could not file: ${r.body.error}`);
          onDone();
        }}>Object and pay ₹100</button>
      </div>
      {out && <p className="note" role="status" style={{ marginTop: 12 }}>{out}</p>}
      {objs.length > 0 && (
        <table className="t" style={{ marginTop: 16 }}><thead><tr><th>Question</th><th>Paid</th><th>Refund</th></tr></thead><tbody>
          {objs.map((o, i) => {
            const [, sh, qn] = o.purpose.split(":");
            return <tr key={i}><td>Shift {sh}, question {qn}</td><td>{o.status === "PAID" ? inr(o.amount_paise) : <span className="tag wait">{o.status.toLowerCase()}</span>}</td>
              <td>{(() => {
                const dec = decisions.find((x) => x.shift === Number(sh) && x.question === Number(qn));
                if (o.refund_status === "DONE") return <span className="tag ok">Upheld, refunded</span>;
                if (o.refund_status || dec?.status === "UPHELD") return <span className="tag info">Upheld, refund on its way</span>;
                if (dec?.status === "REJECTED") return <span className="tag bad">Not upheld</span>;
                return <span className="muted">Waiting for the final key</span>;
              })()}</td></tr>;
          })}
        </tbody></table>
      )}
    </section>
  );
}

// Selection for a post, with a QR code anyone can check. If a later revision
// withdraws or moves the selection, the old QR shows as not valid (invariant 8).
function Selection({ sel }: { sel: any }) {
  const [qr, setQr] = useState("");
  useEffect(() => {
    if (sel.token) QRCode.toDataURL(`${location.origin}/selection/${sel.token}`, { margin: 1, width: 220, color: { dark: "#000000", light: "#ffffff" } }).then(setQr);
  }, [sel.token]);
  const was = (sel.history ?? []).filter((h: any) => h.department).map((h: any) => `revision ${h.revision}: ${h.department}`).join("; ");
  return (
    <div className="selection">
      <div>
        <div className="lbl">Selection</div>
        {sel.status === "SELECTED" && <p className="sel-line"><b>Selected for {sel.department}</b> in revision {sel.revision}. The department has been sent this, signed.</p>}
        {sel.status === "WITHDRAWN" && <p className="sel-line"><b>Your selection for {sel.department} was withdrawn</b> in revision {sel.revision}: {sel.reason}. Any earlier selection QR now shows as not valid.</p>}
        {sel.status === "NOT_SELECTED" && <p className="sel-line">Not selected in revision {sel.revision}. Posts go in merit order.</p>}
        {was && sel.status !== "NOT_SELECTED" && <p className="note">History: {was}.</p>}
      </div>
      {qr && <a className="sel-qr" href={`/selection/${sel.token}`} target="_blank" rel="noreferrer"><img src={qr} alt="QR code anyone can scan to check this selection" /><span>Check this selection</span></a>}
    </div>
  );
}
