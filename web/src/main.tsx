import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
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
  return (
    <div className="grid2" style={{ alignItems: "start" }}>
      <div>
        <h1>Recruitment examination 2026</h1>
        <p>One written exam for about 3,200 government posts. Check your fee, seat, admit card and result here. Every candidate sees the result at the same minute.</p>
        <div className="roll-cap">Your application number, the way the scanner reads it</div>
        <RollGrid value={mode === "candidate" ? (a || demo?.candidate?.id || "") : demo?.candidate?.id ?? ""} />
        <p className="note" style={{ marginTop: 12 }}>Type your number and watch the bubbles fill. One bubble per column, darkened fully: that is all the machine needs.</p>
        {demo?.ready === false && <p className="note">{demo.message ?? "Demo data is being prepared."}</p>}
      </div>
      <form className="field" onSubmit={go} style={{ marginTop: 0 }}>
        <div className="cap">Sign in</div>
        <div className="tabs" role="tablist" style={{ marginTop: 0, marginBottom: 16 }}>
          <button type="button" role="tab" aria-selected={mode === "candidate"} onClick={() => setMode("candidate")}>Candidate</button>
          <button type="button" role="tab" aria-selected={mode === "staff"} onClick={() => setMode("staff")}>Board staff</button>
        </div>
        <label className="in"><span>{mode === "staff" ? "Username" : "Application number"}</span><input value={a} onChange={(e) => setA(e.target.value)} autoComplete="username" placeholder={mode === "staff" ? "controller" : "APP0000001"} /></label>
        <label className="in"><span>{mode === "staff" ? "Password" : "Date of birth (YYYY-MM-DD)"}</span><input value={b} onChange={(e) => setB(e.target.value)} type={mode === "staff" ? "password" : "text"} autoComplete={mode === "staff" ? "current-password" : "bday"} placeholder={mode === "staff" ? "" : "1999-03-15"} /></label>
        {err && <p className="err" role="alert">{err}</p>}
        <button className="btn" type="submit">Sign in</button>
        <p className="note" style={{ marginTop: 16 }}>
          Demo: candidate {demo?.candidate ? <><b>{demo.candidate.id}</b> / <b>{demo.candidate.dob}</b></> : "from the staff screen"}; staff <b>controller</b> / <b>controller-demo</b>.{" "}
          <button type="button" className="btn ghost" style={{ padding: "2px 8px", fontSize: 13 }} onClick={() => { if (mode === "staff") { setA("controller"); setB("controller-demo"); } else if (demo?.candidate) { setA(demo.candidate.id); setB(demo.candidate.dob); } }}>Fill in</button>
        </p>
      </form>
    </div>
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
      <main className="sheet">
        {verify ? <Verify token={decodeURIComponent(verify)} /> : !s ? <Login onIn={setS} /> : s.role === "candidate" ? <Candidate s={s} /> : <Staff s={s} />}
        <footer className="foot"><span>Saptagiri State Recruitment Board, a fictional board for the Algohire assessment.</span><span>Results publish for everyone at the same minute.</span></footer>
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
