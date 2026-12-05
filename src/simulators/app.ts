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

listen(app, "simulators");
