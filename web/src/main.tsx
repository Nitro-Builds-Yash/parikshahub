import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/bricolage-grotesque/opsz.css";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "./styles.css";
import { call, type Session } from "./api";
import { Candidate } from "./Candidate";
import { Staff } from "./Staff";
import { Verify } from "./Verify";
import { RollGrid } from "./omr";

function Login({ onIn }: { onIn: (s: Session) => void }) {
  const [mode, setMode] = useState<"candidate" | "staff">("candidate");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [err, setErr] = useState("");
  const [demo, setDemo] = useState<any>(null);
  useEffect(() => { fetch("/demo-status").then((r) => r.json()).then(setDemo).catch(() => {}); }, []);
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    const r = mode === "staff" ? await call("/registration/auth/staff", { body: { username: a, password: b } }) : await call("/registration/auth/candidate", { body: { applicantId: a.trim().toUpperCase(), dob: b } });
    if (r.status !== 200) return setErr(mode === "staff" ? "That username and password don't match a staff account." : "No application matches that number and date of birth. Check both and try again.");
    const role = mode === "staff" ? JSON.parse(atob(r.body.token.split(".")[1])).role : "candidate";
    const s = { token: r.body.token, who: mode === "staff" ? a : a.trim().toUpperCase(), role };
    sessionStorage.setItem("ph", JSON.stringify(s));
    onIn(s);
  };
  const shown = mode === "candidate" ? (a || demo?.candidate?.id || "APP0000001") : demo?.candidate?.id ?? "APP0000001";
  return (
    <>
      <section className="band">
        <div className="band-in hero">
          <div>
            <div className="eyebrow-free">Saptagiri State Recruitment Board, 2026 examination</div>
            <h1>From application to result.<span className="soft">One sheet at a time.</span></h1>
            <p className="lede">About 9 lakh candidates, 450 centres, one written exam. Check your fee, seat, admit card and result here. Every candidate sees the result at the same minute.</p>
            <form className="signin" onSubmit={go} style={{ marginTop: 32, maxWidth: 460 }}>
              <h2>Sign in</h2>
              <div className="tabs" role="tablist" style={{ marginTop: 0, marginBottom: 16 }}>
                <button type="button" role="tab" aria-selected={mode === "candidate"} onClick={() => setMode("candidate")}>Candidate</button>
                <button type="button" role="tab" aria-selected={mode === "staff"} onClick={() => setMode("staff")}>Board staff</button>
              </div>
              <label className="in"><span>{mode === "staff" ? "Username" : "Application number"}</span><input value={a} onChange={(e) => setA(e.target.value)} autoComplete="username" placeholder={mode === "staff" ? "controller" : "APP0000001"} /></label>
              <label className="in"><span>{mode === "staff" ? "Password" : "Date of birth (YYYY-MM-DD)"}</span><input value={b} onChange={(e) => setB(e.target.value)} type={mode === "staff" ? "password" : "text"} autoComplete={mode === "staff" ? "current-password" : "bday"} placeholder={mode === "staff" ? "" : "1999-03-15"} /></label>
              {err && <p className="err" role="alert">{err}</p>}
              <div className="row">
                <button className="btn" type="submit">Sign in</button>
                <button type="button" className="btn ghost" onClick={() => { if (mode === "staff") { setA("controller"); setB("controller-demo"); } else if (demo?.candidate) { setA(demo.candidate.id); setB(demo.candidate.dob); } }}>Use the demo {mode === "staff" ? "staff" : "candidate"} login</button>
              </div>
              {demo?.ready === false && <p className="note" style={{ marginTop: 12 }}>{demo.message ?? "Demo data is being prepared."}</p>}
            </form>
          </div>
          <div className="paper" aria-hidden>
            <div className="ptitle"><span>OMR answer sheet</span><span>Shift 1</span></div>
            <RollGrid value={shown} />
            <div className="qs">
              {[["1", "C"], ["2", "A"], ["3", ""], ["4", "D"], ["5", "B"], ["6", "C"]].map(([q, pick]) => (
                <div className="qline" key={q}><span style={{ width: 14, textAlign: "right" }}>{q}</span>{["A", "B", "C", "D"].map((o) => <span key={o} className={`bubble ${o === pick ? "filled" : ""}`}>{o}</span>)}</div>
              ))}
            </div>
          </div>
        </div>
      </section>
      <section className="under">
        {[
          ["Charged once", "Pay the fee, press the button again, lose your network mid-payment: you are charged ₹500 once. Extra charges are found and refunded automatically."],
          ["Your seat stays put", "Seats follow your three district choices. If a centre closes, only its candidates move, and each gets one new admit card and one message."],
          ["Same minute, everyone", "Results go live for all candidates at the announced minute. If one is ever corrected, you see every version and why it changed."],
        ].map(([t, d], i) => (
          <div className="promise" key={t}><h3><span className="bubble filled" style={{ ["--d" as any]: "30px", fontSize: 14 }}>{i + 1}</span>{t}</h3><p>{d}</p></div>
        ))}
      </section>
    </>
  );
}

function App() {
  const [s, setS] = useState<Session>(() => { try { return JSON.parse(sessionStorage.getItem("ph") ?? "null"); } catch { return null; } });
  const verify = location.pathname.match(/^\/verify\/(.+)$/)?.[1];
  const out = () => { sessionStorage.removeItem("ph"); setS(null); };
  return (
    <>
      <header className="topbar">
        <span className="seal" aria-hidden>S</span>
        <div className="board"><b>Saptagiri State Recruitment Board</b><span>ParikshaHub examination portal</span></div>
        <span className="spacer" />
        {s && !verify && <div className="who">{s.role === "candidate" ? `Candidate ${s.who}` : `${s.who} (${s.role})`}<br /><button className="btn ghost" style={{ padding: "2px 8px", fontSize: 13 }} onClick={out}>Sign out</button></div>}
      </header>
      <main>
        {verify ? <div className="sheet"><Verify token={decodeURIComponent(verify)} /></div> : !s ? <Login onIn={setS} /> : s.role === "candidate" ? <Candidate s={s} /> : <Staff s={s} />}
      </main>
      <footer className="foot" style={{ maxWidth: 1100, margin: "0 auto", padding: "16px 24px 48px" }}><span>Saptagiri State Recruitment Board is fictional, built for the Algohire assessment.</span><span>Results publish for everyone at the same minute.</span></footer>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
