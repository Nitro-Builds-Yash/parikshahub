import { redis } from "./redis.js";
import { config } from "./config.js";
import { log } from "./logger.js";

// Fault injection for the scenario runner. Only active when CHAOS_ENABLED=1.
//  - `SET chaos:kill:<service> 1` makes that process die abruptly (exit 137,
//    like SIGKILL) in the middle of whatever it is doing. Compose restarts it.
//  - `SET chaos:down:<service> 1` keeps it down: it exits on every check, so
//    each restart dies again until the key is deleted (scenario 12 uses this to
//    stop the scoring services while candidates look up results).
let enabled = false;
export function enableChaos() {
  if (process.env.CHAOS_ENABLED !== "1" || enabled) return;
  enabled = true;
  setInterval(async () => {
    const kill = `chaos:kill:${config.service}`;
    const [k, down] = await Promise.all([redis().get(kill), redis().get(`chaos:down:${config.service}`)]).catch(() => [null, null]);
    if (k || down) {
      if (k) await redis().del(kill);
      log.warn({ down: !!down }, "CHAOS: killing this process now");
      process.exit(137);
    }
  }, 300).unref();
}

// A service that was told to stay down does not come back up (listen) until
// the key is cleared, so its port refuses connections the whole time.
export async function holdWhileDown() {
  if (process.env.CHAOS_ENABLED !== "1") return;
  const key = `chaos:down:${config.service}`;
  let logged = false;
  while (await redis().get(key).catch(() => null)) {
    if (!logged) { log.warn("CHAOS: held down; not starting until the key is cleared"); logged = true; }
    await new Promise((r) => setTimeout(r, 500));
  }
}
