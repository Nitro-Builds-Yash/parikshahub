import { redis } from "./redis.js";
import { config } from "./config.js";
import { log } from "./logger.js";

// Fault injection for the scenario runner: `SET chaos:kill:<service> 1` makes
// that process die abruptly (exit 137, like SIGKILL) in the middle of whatever
// it is doing. Compose restarts it. Only active when CHAOS_ENABLED=1.
export function enableChaos() {
  if (process.env.CHAOS_ENABLED !== "1") return;
  setInterval(async () => {
    const key = `chaos:kill:${config.service}`;
    if (await redis().get(key).catch(() => null)) {
      await redis().del(key);
      log.warn("CHAOS: killing this process now");
      process.exit(137);
    }
  }, 300).unref();
}
