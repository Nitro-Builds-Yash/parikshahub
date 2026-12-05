import express, { type Request, type Response, type NextFunction } from "express";
import { log } from "./logger.js";
import { withTrace, newTraceId, currentTraceId } from "./trace.js";
import { config } from "./config.js";
import { now } from "./clock.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const traceId = req.header("x-trace-id") ?? newTraceId();
    res.setHeader("x-trace-id", traceId);
    withTrace(traceId, () => next());
  });
  app.use(express.json({ limit: "20mb" }));
  app.get("/health", (_req, res) => res.json({ ok: true, service: config.service, now: now().toISOString() }));
  return app;
}

// Express 5 forwards rejected promises to the error handler.
export function finish(app: express.Express) {
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status ?? (err.name === "ZodError" ? 400 : 500);
    if (status >= 500) log.error({ err }, "request failed");
    res.status(status).json({ error: err.message ?? "error", traceId: currentTraceId(), issues: err.issues });
  });
  return app;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function listen(app: express.Express) {
  finish(app);
  app.listen(config.port, () => log.info({ port: config.port }, "listening"));
}

// Outbound HTTP that carries the trace ID and has a hard timeout.
export async function httpJson<T = any>(url: string, init: { method?: string; body?: unknown; timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", "x-trace-id": currentTraceId() ?? newTraceId(), ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs ?? 10000),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}
