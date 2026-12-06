import express from "express";
import path from "node:path";
import { config } from "../shared/config.js";
import { log } from "../shared/logger.js";
import { newTraceId } from "../shared/trace.js";
import { auth } from "../shared/auth.js";

// Edge server: serves the React build and routes /api/<service>/... to the
// right service, so the whole platform is reachable through one public port.
const targets: Record<string, string> = {
  registration: config.urls.registration,
  allocation: config.urls.allocation,
  scoring: config.urls.scoring,
  results: config.urls.results,
  notifications: config.urls.notifications,
  simulators: config.urls.simulators,
};
const app = express();
app.disable("x-powered-by");
app.use("/api/:svc", express.raw({ type: "*/*", limit: "20mb" }), async (req, res) => {
  const base = targets[String(req.params.svc)];
  if (!base) return res.status(404).json({ error: "unknown service" });
  // The payment gateway simulator stands in for an outside company; the public
  // edge must not let browsers talk to it directly.
  if (req.params.svc === "simulators" && !/^\/(hub|control|gateway\/control|sms\/control|whatsapp\/control|departments\/control)\//.test(req.url))
    return res.status(404).json({ error: "not exposed" });
  const traceId = req.header("x-trace-id") ?? newTraceId();
  try {
    const headers: Record<string, string> = { "x-trace-id": traceId };
    for (const h of ["authorization", "content-type", "x-signature"]) if (req.header(h)) headers[h] = req.header(h)!;
    const r = await fetch(base + req.url, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) || !Buffer.isBuffer(req.body) ? undefined : new Uint8Array(req.body),
      signal: AbortSignal.timeout(120_000),
    });
    res.status(r.status);
    for (const h of ["content-type", "x-trace-id"]) { const v = r.headers.get(h); if (v) res.setHeader(h, v); }
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e: any) {
    log.warn({ err: e.message, svc: req.params.svc }, "upstream unavailable");
    res.status(503).json({ error: `${req.params.svc} unavailable`, traceId });
  }
});
// Demo readiness (all-in-one mode rebuilds the demo world on boot).
app.get("/demo-status", async (_req, res) => {
  const { redis } = await import("../shared/redis.js");
  const v = await redis().get("demo:status");
  res.json(v ? (v === "building" ? { ready: false, message: "Demo data is being built (1-2 minutes after a cold start)" } : JSON.parse(v)) : { ready: false });
});
const dist = path.resolve("web/dist");
// Scenarios on demand against the live system (the brief: "runnable against the
// live system on demand"). Controller only. One run at a time; it resets the
// data, so the demo world is rebuilt when it finishes.
type Run = { id: number; ids: string[]; seed: number; n: number; running: boolean; lines: string[]; failed?: number; startedAt: string; finishedAt?: string };
let current: Run | null = null;
app.get("/control/scenarios", auth("controller"), async (_req, res) => {
  const { catalogue } = await import("../../scenarios/run.js");
  res.json({ catalogue: catalogue(), current: current && { ...current, lines: current.lines.slice(-400) } });
});
app.post("/control/scenarios", auth("controller"), express.json(), async (req, res) => {
  if (current?.running) return res.status(409).json({ error: `scenario run ${current.id} is still running` });
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [req.body?.id]).map(String).filter((x: string) => /^s\d{2}$/.test(x));
  if (!ids.length) return res.status(400).json({ error: "give a scenario id such as s07" });
  const seed = Number(req.body?.seed ?? 42) | 0;
  const n = Math.max(100, Math.min(Number(req.body?.n ?? 300) | 0, Number(process.env.SCENARIO_MAX_N ?? 1500)));
  current = { id: Date.now(), ids, seed, n, running: true, lines: [], startedAt: new Date().toISOString() };
  const run = current;
  res.status(202).json({ runId: run.id, ids, seed, n });
  const { redis } = await import("../shared/redis.js");
  await redis().set("demo:status", JSON.stringify({ ready: false, message: `Scenario ${ids.join(", ")} is running against this system; the demo data comes back when it finishes` }));
  try {
    const { runScenarios } = await import("../../scenarios/run.js");
    const r = await runScenarios(ids, seed, n, (line) => { run.lines.push(line); if (run.lines.length > 2000) run.lines.splice(0, 500); });
    run.failed = r.failed;
  } catch (e: any) {
    run.failed = 1; run.lines.push(`runner error: ${e.message}`);
  } finally {
    run.running = false; run.finishedAt = new Date().toISOString();
    log.info({ ids, seed, n, failed: run.failed }, "on-demand scenario run finished");
    const { bootstrapDemo } = await import("../demo.js");
    bootstrapDemo().catch((e) => log.error({ err: e }, "demo rebuild after scenario failed"));
  }
});

app.use(express.static(dist));
app.get(/.*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
app.listen(config.port, () => log.info({ port: config.port }, "web listening"));
