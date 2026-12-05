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
