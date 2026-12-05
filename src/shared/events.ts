import { z } from "zod";
import { randomUUID } from "node:crypto";
import { currentTraceId } from "./trace.js";
import { config } from "./config.js";

// Every event travels in the same envelope. `version` is the shape version of
// `data`; consumers upcast old shapes to the newest before handling, and
// ignore versions newer than they understand only after logging (see consumer.ts).
export type Envelope<T = unknown> = {
  id: string;
  type: string;
  version: number;
  occurredAt: string;
  traceId: string;
  producer: string;
  data: T;
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// The event catalogue. docs/events.md documents the same list.
export const catalogue = {
  "applicant.ready": {
    1: z.object({
      applicantId: z.string(),
      name: z.string(),
      dob: isoDate,
      districtPrefs: z.array(z.string()).length(3),
      needsGroundFloor: z.boolean(),
      needsScribe: z.boolean(),
      appliedAt: z.string(),
      photoKey: z.string(),
      photoVersion: z.number().int(),
    }),
  },
  "applicant.photo_updated": {
    1: z.object({ applicantId: z.string(), photoKey: z.string(), photoVersion: z.number().int() }),
  },
  "payment.confirmed": {
    1: z.object({ applicantId: z.string(), orderId: z.string(), purpose: z.string(), txnId: z.string(), amountPaise: z.number().int() }),
  },
  "refund.issued": {
    1: z.object({ applicantId: z.string(), orderId: z.string(), txnId: z.string(), refundId: z.string(), reason: z.string() }),
  },
  "allocation.activated": {
    1: z.object({ runId: z.number().int(), kind: z.string(), outputHash: z.string(), allocated: z.number().int() }),
  },
  "admit_card.issued": {
    1: z.object({ candidateId: z.string(), version: z.number().int(), centreId: z.string(), shift: z.number().int() }),
  },
  "answer_key.published": {
    1: z.object({ shift: z.number().int(), keyId: z.number().int(), version: z.number().int(), stage: z.enum(["PROVISIONAL", "FINAL"]) }),
  },
  "results.snapshot_ready": {
    1: z.object({
      publicationId: z.number().int(),
      normVersion: z.number().int(),
      publishAt: z.string(),
      reason: z.string(),
      objectKey: z.string(),
      sha256: z.string(),
      rows: z.number().int(),
    }),
  },
  "alert.raised": {
    1: z.object({ kind: z.string(), message: z.string(), ref: z.string().optional() }),
  },
} as const;

export type EventType = keyof typeof catalogue;
type Latest<T extends EventType> = (typeof catalogue)[T] extends Record<number, infer S> ? (S extends z.ZodTypeAny ? z.infer<S> : never) : never;
export type EventData<T extends EventType> = Latest<T>;

export const latestVersion = (type: EventType) => Math.max(...Object.keys(catalogue[type]).map(Number));

// Upcasters turn version N data into version N+1 data.
const upcasters: Partial<Record<EventType, Record<number, (d: any) => any>>> = {};
export function registerUpcaster(type: EventType, from: number, fn: (d: any) => any) {
  (upcasters[type] ??= {})[from] = fn;
}

export function upcast(env: Envelope): Envelope {
  const type = env.type as EventType;
  let { version, data } = env;
  const target = latestVersion(type);
  while (version < target) {
    const fn = upcasters[type]?.[version];
    if (!fn) throw new Error(`no upcaster for ${type} v${version}`);
    data = fn(data);
    version++;
  }
  return { ...env, version, data };
}

export function makeEnvelope<T extends EventType>(type: T, data: EventData<T>): Envelope<EventData<T>> {
  const version = latestVersion(type);
  const schema = (catalogue[type] as any)[version] as z.ZodTypeAny;
  return {
    id: randomUUID(),
    type,
    version,
    occurredAt: new Date().toISOString(),
    traceId: currentTraceId() ?? randomUUID(),
    producer: config.service,
    data: schema.parse(data) as EventData<T>,
  };
}

export const streamKey = (type: string) => `ev:${type}`;
