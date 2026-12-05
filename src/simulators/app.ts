import { createApp, listen } from "../shared/http.js";
import { setNow, startClock } from "../shared/clock.js";
import { gatewayRouter } from "./gateway.js";
import { hubRouter } from "./hub.js";

// One process hosting every external-world simulator, each with fault switches.
await startClock();
const app = createApp();
app.use("/gateway", gatewayRouter);
app.use("/hub", hubRouter);

// Shared virtual clock control (brief: "Time is something your system can be told").
app.post("/control/clock", async (req, res) => {
  await setNow(req.body?.now ? new Date(req.body.now) : null);
  res.json({ now: req.body?.now ?? "real time" });
});

listen(app);
