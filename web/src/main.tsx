import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/space-grotesk";
import "@fontsource-variable/dm-sans";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "./styles.css";
import { call, type Session } from "./api";
import { Candidate } from "./Candidate";
import { Staff } from "./Staff";
import { Desk } from "./Desks";
import { Verify, VerifySelection } from "./Verify";
import { RollGrid } from "./omr";
import { BubbleCursor, BubbleField, Preloader, Scramble, SplitWords, Marquee, ScrubText, useInView, useScrollVar, useTilt } from "./fx";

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
  const paper = useTilt<HTMLDivElement>(9);
  const heroRef = useScrollVar<HTMLElement>("leave");
  const shown = mode === "candidate" ? (a || demo?.candidate?.id || "APP0000001") : demo?.candidate?.id ?? "APP0000001";
  return (
    <>
      <section className="band hero-band" ref={heroRef}>
        <BubbleField />
        <div className="band-in hero">
          <div>
            <div className="eyebrow-free"><Scramble text="Saptagiri State Recruitment Board, 2026 examination" /></div>
            <h1><SplitWords text="From application to result." /><SplitWords className="soft" text="One sheet at a time." delay={0.35} /></h1>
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
              {mode === "staff" && (
                <div className="role-chips" role="group" aria-label="Demo staff logins">
                  <span>Demo desks:</span>
                  {[["controller", "Controller"], ["finance", "Finance"], ["expert", "Subject expert"], ["hub", "Scanning hub"], ["department", "Department"]].map(([u, l]) => (
                    <button type="button" key={u} className={a === u ? "on" : ""} onClick={() => { setA(u); setB(`${u}-demo`); }}>{l}</button>
                  ))}
                </div>
              )}
              {demo?.ready === false && <p className="note" style={{ marginTop: 12 }}>{demo.message ?? "Demo data is being prepared."}</p>}
            </form>
          </div>
          <div className="paper" ref={paper} aria-hidden>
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
      <Marquee items={["9,00,000 candidates", "450 centres", "30 districts", "150 questions", "3 shifts", "3,200 posts", "1 minute for everyone"]} />
      <section className="scrub-wrap" aria-label="What the board promises">
        <ScrubText text="Every fee is charged once. Every seat comes out the same on a re-run. Every sheet is counted once. And every candidate sees the result at the same minute." />
      </section>
      <section className="how">
        <div className="how-in">
          <h2>Six steps, and the promises at each one</h2>
          {[
            ["Apply and pay", "₹500, charged once.", "Press Pay twice, lose your network mid-payment, or let the bank answer late: the fee is taken once. Any extra charge the bank makes is found and refunded automatically."],
            ["Get a seat", "In a district you chose.", "Seats follow your three district choices. If you need a ground floor or a scribe, you are placed first. Run the allocation again and every seat comes out the same."],
            ["Download your admit card", "One valid card, always.", "If your photo changes or your centre closes, you get a new card at once and the old one shows as not valid when scanned at the gate."],
            ["Write the exam", "Every sheet counted once.", "Hubs upload scans over poor networks. Uploads resume where they broke, duplicates are ignored, and sheets the machine cannot read go to a person."],
            ["See your result", "Same minute, for everyone.", "Nobody sees a result early. You see marks, rank, your answer sheet as scored, and exactly which questions the final key changed."],
            ["Be told", "By SMS, or WhatsApp if SMS fails.", "One message per channel, never twice. If a result is ever corrected, you and the departments are told, with every version kept."],
          ].map(([t, k, d], i) => <HowStep key={t} i={i} t={t} k={k} d={d} />)}
        </div>
      </section>
      <Unfold />
    </>
  );
}

function Unfold() {
  const ref = useScrollVar<HTMLElement>("pin");
  return (
    <section className="unfold" ref={ref} aria-label="How it is proven">
      <div className="unfold-stick">
        <div className="unfold-words" aria-hidden><span>Proven,</span><span>not promised.</span></div>
        <div className="unfold-card">
          <div>
            <h2>Broken on purpose, every build.</h2>
            <p>Each change runs the whole exam end to end and then breaks it: services killed mid-run, bank replies late, SMS vendors losing messages, a hub uploading the same sheet twice. Afterwards the ten invariants from the brief are checked.</p>
          </div>
          <ul className="proofs">
            <li><b>18</b><span>failure scenarios run end to end</span></li>
            <li><b>10</b><span>invariants checked: nine against the data after every scenario, privacy through the API</span></li>
            <li><b>1.3 s</b><span>to compute seats for 9 lakh candidates, identically each time</span></li>
          </ul>
        </div>
      </div>
    </section>
  );
}

function HowStep({ i, t, k, d }: { i: number; t: string; k: string; d: string }) {
  const [ref, seen] = useInView<HTMLDivElement>(0.45);
  return (
    <div ref={ref} className={`step-big reveal ${seen ? "in" : ""}`}>
      <div className="no">{String(i + 1).padStart(2, "0")}</div>
      <h3><span className="bubble" aria-hidden />{t}</h3>
      <p><b style={{ color: "var(--graphite)" }}>{k}</b> {d}</p>
    </div>
  );
}

function App() {
  const [s, setS] = useState<Session>(() => { try { return JSON.parse(sessionStorage.getItem("ph") ?? "null"); } catch { return null; } });
  const selCheck = location.pathname.match(/^\/selection\/(.+)$/)?.[1];
  const verify = location.pathname.match(/^\/verify\/(.+)$/)?.[1] ?? selCheck;
  const out = () => { sessionStorage.removeItem("ph"); setS(null); };
  return (
    <>
      <Preloader />
      <BubbleCursor />
      <header className="topbar">
        <span className="seal" aria-hidden>S</span>
        <div className="board"><b>Saptagiri State Recruitment Board</b><span>ParikshaHub examination portal</span></div>
        <span className="spacer" />
        {s && !verify && <div className="who">{s.role === "candidate" ? `Candidate ${s.who}` : `${s.who} (${s.role})`}<br /><button className="btn ghost" style={{ padding: "2px 8px", fontSize: 13 }} onClick={out}>Sign out</button></div>}
      </header>
      <div className={s && !verify && s.role !== "candidate" ? "ops" : ""}>
      <main>
        {selCheck ? <VerifySelection token={decodeURIComponent(selCheck)} /> : verify ? <Verify token={decodeURIComponent(verify)} /> : !s ? <Login onIn={setS} /> : s.role === "candidate" ? <Candidate s={s} /> : s.role === "controller" ? <Staff s={s} /> : <Desk s={s} />}
      </main>
      <footer className="foot" style={{ maxWidth: 1100, margin: "0 auto", padding: "16px 24px 48px" }}><span>Saptagiri State Recruitment Board is fictional, built for the Algohire assessment.</span><span>Results publish for everyone at the same minute.</span></footer>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
