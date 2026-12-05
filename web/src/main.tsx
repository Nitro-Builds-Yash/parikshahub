import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";

// Deliberately plain: the brief judges the core, not the screens.
type Tok = { token: string; who: string; role: string } | null;

async function call(path: string, opts: { method?: string; body?: unknown; token?: string } = {}) {
  const r = await fetch(`/api${path}`, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}

function Out({ v }: { v: unknown }) {
  return v ? <pre style={{ background: "#f4f4f4", padding: 8, overflow: "auto", maxHeight: 400 }}>{JSON.stringify(v, null, 2)}</pre> : null;
}

function Candidate({ t }: { t: NonNullable<Tok> }) {
  const [out, setOut] = useState<unknown>();
  const id = t.who;
  const pdf = async () => {
    const r = await fetch(`/api/allocation/candidates/${id}/admit-card/pdf`, { headers: { authorization: `Bearer ${t.token}` } });
    if (!r.ok) return setOut(await r.json());
    window.open(URL.createObjectURL(await r.blob()));
  };
  return (
    <section>
      <h2>Candidate {id}</h2>
      <button onClick={async () => setOut((await call(`/registration/applicants/${id}`, { token: t.token })).body)}>My application</button>{" "}
      <button onClick={async () => setOut((await call(`/registration/applicants/${id}/fee/pay`, { method: "POST", token: t.token })).body)}>Pay fee (₹500)</button>{" "}
      <button onClick={async () => setOut((await call(`/allocation/candidates/${id}/admit-card`, { token: t.token })).body)}>Where is my admit card?</button>{" "}
      <button onClick={pdf}>Download admit card</button>{" "}
      <button onClick={async () => setOut((await call(`/results/results/${id}`, { token: t.token })).body)}>My result</button>
      <Out v={out} />
    </section>
  );
}

function Staff({ t }: { t: NonNullable<Tok> }) {
  const [out, setOut] = useState<unknown>();
  const [n, setN] = useState(1000);
  const run = async (fn: () => Promise<unknown>) => { setOut("working..."); setOut(await fn()); };
  const keys = async (stage: string) => {
    const r = [];
    for (const shift of [1, 2, 3]) {
      const items = (await call(`/simulators/hub/paper/${shift}`)).body;
      r.push((await call(`/scoring/admin/keys`, { body: { shift, stage, reason: `${stage.toLowerCase()} key`, items }, token: t.token })).body);
    }
    return r;
  };
  return (
    <section>
      <h2>Staff: {t.who} ({t.role})</h2>
      <p>Demo flow, in order:</p>
      <ol>
        <li><input type="number" value={n} onChange={(e) => setN(Number(e.target.value))} style={{ width: 80 }} /> applicants:{" "}
          <button onClick={() => run(async () => (await call(`/registration/admin/seed`, { body: { count: n, seed: 42 }, token: t.token })).body)}>Seed applicants</button>{" "}
          <button onClick={() => run(async () => (await call(`/allocation/admin/centres/seed`, { body: { seed: 42, districts: 30, centresPerDistrict: 2, minSeats: Math.ceil(n / 120), maxSeats: Math.ceil(n / 60) }, token: t.token })).body)}>Seed centres</button></li>
        <li><button onClick={() => run(async () => (await call(`/allocation/admin/allocation/runs`, { body: { mode: "ACTIVATE" }, token: t.token })).body)}>Run allocation</button>{" "}
          <button onClick={() => run(async () => (await call(`/allocation/admin/allocation/runs`, { body: { mode: "VERIFY" }, token: t.token })).body)}>Re-run to verify</button>{" "}
          <button onClick={() => run(async () => (await call(`/allocation/admin/allocation/runs/1`, { token: t.token })).body)}>Run 1 status</button></li>
        <li><button onClick={() => run(async () => (await call(`/simulators/hub/run`, { token: t.token, body: { hubId: "HUB-1", batchId: `B-${Date.now()}`, seed: 42, faults: { unreadable: 3, corrupt: 2 } } })).body)}>Hubs upload answer sheets</button>{" "}
          <button onClick={() => run(async () => (await call(`/scoring/admin/review-queue`, { token: t.token })).body)}>Review queue</button>{" "}
          <button onClick={() => run(async () => (await call(`/simulators/hub/rescan`, { body: {}, token: t.token })).body)}>Rescan corrupt sheets</button></li>
        <li><button onClick={() => run(() => keys("PROVISIONAL"))}>Publish provisional keys</button>{" "}
          <button onClick={() => run(() => keys("FINAL"))}>Publish final keys</button>{" "}
          <button onClick={() => run(async () => (await call(`/scoring/admin/readiness`, { token: t.token })).body)}>Ready to publish?</button></li>
        <li><button onClick={() => run(async () => (await call(`/scoring/admin/publications`, { body: { publishAt: new Date(Date.now() + 60_000).toISOString(), reason: "Final result" }, token: t.token })).body)}>Publish results in 1 minute</button>{" "}
          <button onClick={() => run(async () => (await call(`/results/merit?limit=20`, { token: t.token })).body)}>Merit list (top 20)</button></li>
      </ol>
      <Out v={out} />
    </section>
  );
}

function App() {
  const [tok, setTok] = useState<Tok>(null);
  const [a, setA] = useState("APP0000001");
  const [b, setB] = useState("");
  const [err, setErr] = useState("");
  const login = async (staff: boolean) => {
    const r = staff ? await call(`/registration/auth/staff`, { body: { username: a, password: b } }) : await call(`/registration/auth/candidate`, { body: { applicantId: a, dob: b } });
    if (r.status !== 200) return setErr(JSON.stringify(r.body));
    const role = staff ? JSON.parse(atob(r.body.token.split(".")[1])).role : "candidate";
    setTok({ token: r.body.token, who: a, role });
  };
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 900, margin: "2rem auto", padding: "0 1rem" }}>
      <h1>ParikshaHub</h1>
      {!tok ? (
        <section>
          <p>Candidate: application number + date of birth (YYYY-MM-DD). Staff: username + password (see README for demo logins).</p>
          <input value={a} onChange={(e) => setA(e.target.value)} placeholder="application no / username" />{" "}
          <input value={b} onChange={(e) => setB(e.target.value)} placeholder="date of birth / password" />{" "}
          <button onClick={() => login(false)}>Candidate login</button> <button onClick={() => login(true)}>Staff login</button>
          <p style={{ color: "crimson" }}>{err}</p>
        </section>
      ) : (
        <>
          <button onClick={() => setTok(null)}>Log out</button>
          {tok.role === "candidate" ? <Candidate t={tok} /> : <Staff t={tok} />}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
