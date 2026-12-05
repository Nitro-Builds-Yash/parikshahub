import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

// One trace ID follows a request into every job and event it causes.
// HTTP: x-trace-id header. Jobs: job.data._trace. Events: envelope.traceId.
const store = new AsyncLocalStorage<{ traceId: string }>();

export const currentTraceId = () => store.getStore()?.traceId;
export const newTraceId = () => randomUUID();
export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return store.run({ traceId: traceId ?? newTraceId() }, fn);
}
