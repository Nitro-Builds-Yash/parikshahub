import express from "express";
import path from "node:path";
import { config } from "../shared/config.js";
import { log } from "../shared/logger.js";
import { newTraceId } from "../shared/trace.js";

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
app.use(express.static(dist));
app.get(/.*/, (_req, res) => res.sendFile(path.join(dist, "index.html")));
app.listen(config.port, () => log.info({ port: config.port }, "web listening"));
