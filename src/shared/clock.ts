import { redis } from "./redis.js";

// Time is something the system can be told (brief: "Time is something your
// system can be told"). Every service reads the same offset from Redis, so a
// test can jump to the publication minute without waiting.
// offset = (virtual now) - (real now), in ms. Refreshed every 250 ms.
let offsetMs = 0;
const KEY = "clock:offset_ms";

async function refresh() {
  try {
    const v = await redis().get(KEY);
    offsetMs = v ? Number(v) : 0;
  } catch {
    /* keep last known offset if Redis blips */
  }
}

let started = false;
export async function startClock() {
  if (started) return;
  started = true;
  await refresh();
  setInterval(refresh, 250).unref();
}

export const now = () => new Date(Date.now() + offsetMs);

export async function setNow(target: Date | null) {
  const off = target ? target.getTime() - Date.now() : 0;
  await redis().set(KEY, String(off));
  offsetMs = off;
}
