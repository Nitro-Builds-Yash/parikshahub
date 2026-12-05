import pino from "pino";
import { config } from "./config.js";
import { currentTraceId } from "./trace.js";

export const log = pino({
  base: { service: config.service },
  level: process.env.LOG_LEVEL ?? "info",
  mixin: () => ({ traceId: currentTraceId() }),
});
