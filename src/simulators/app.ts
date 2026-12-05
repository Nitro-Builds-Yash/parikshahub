import { createApp, listen } from "../shared/http.js";
import { setNow, startClock } from "../shared/clock.js";
import { gatewayRouter } from "./gateway.js";
import { hubRouter } from "./hub.js";
import { smsRouter, whatsappRouter, departmentsRouter } from "./messaging.js";
import { auth } from "../shared/auth.js";

// One process hosting every external-world simulator, each with fault switches.
await startClock();
const app = createApp();
// Fault switches and the clock change what the platform does, so they need a
// controller token (the live demo is public). The gateway's own API stays open
// on the internal network, as a real gateway's would be to us.
app.use("/gateway/control", auth("controller"));
app.use(["/hub/run", "/hub/resume", "/hub/rescan"], auth("controller", "hub"));
app.use("/control", auth("controller"));
app.use(["/sms/control", "/whatsapp/control", "/departments/control"], auth("controller"));
app.use("/gateway", gatewayRouter);
app.use("/sms", smsRouter);
app.use("/whatsapp", whatsappRouter);
app.use("/departments", departmentsRouter);
app.use("/hub", hubRouter);

// Shared virtual clock control (brief: "Time is something your system can be told").
app.post("/control/clock", async (req, res) => {
  await setNow(req.body?.now ? new Date(req.body.now) : null);
  res.json({ now: req.body?.now ?? "real time" });
});

// Demo control: kill one worker process mid-work (compose restarts it).
app.post("/control/chaos/kill", async (req, res) => {
  const { redis } = await import("../shared/redis.js");
  const svc = String(req.body?.service ?? "");
  if (!/^(registration|allocation|scoring|results|notifications)-worker$/.test(svc)) return res.status(400).json({ error: "unknown worker" });
  await redis().set(`chaos:kill:${svc}`, "1", "EX", 30);
  res.json({ killing: svc, note: process.env.CHAOS_ENABLED === "1" || process.env.SERVICE_NAME !== "allinone" ? "the worker exits within a second and restarts" : "chaos is disabled in the single-process demo" });
});
app.get("/control/clock", async (_req, res) => {
  const { now } = await import("../shared/clock.js");
  res.json({ now: now().toISOString() });
});

listen(app, "simulators");
