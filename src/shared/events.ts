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
  // Oldest consumer version that can safely read this event. An additive
  // change (new optional field) keeps minReader at the old version, so old
  // consumers keep working while new ones roll out (scenario 17).
  minReader?: number;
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
    // v2 adds contact details for notifications. Additive: minReader stays 1.
    2: z.object({
      applicantId: z.string(),
      name: z.string(),
      dob: isoDate,
      districtPrefs: z.array(z.string()).length(3),
      needsGroundFloor: z.boolean(),
      needsScribe: z.boolean(),
      appliedAt: z.string(),
      photoKey: z.string(),
      photoVersion: z.number().int(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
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
    // v2 adds what the public QR check shows, so the check can be served by a
    // read model in another service. Additive: minReader stays 1.
    2: z.object({ candidateId: z.string(), version: z.number().int(), centreId: z.string(), shift: z.number().int(), seatNo: z.number().int().nullable(), maskedName: z.string().nullable() }),
  },
  "admit_card.withdrawn": {
    // A candidate lost their seat (e.g. their centre was cancelled and no seat was left): the card is invalid, with no replacement.
    1: z.object({ candidateId: z.string(), version: z.number().int(), reason: z.string() }),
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
  "results.revision_published": {
    1: z.object({
      revision: z.number().int(),
      reason: z.string(),
      publishAt: z.string(),
      notifyKey: z.string(), // file in object storage: changed candidates + department lists
      sha256: z.string(),
      candidates: z.number().int(),
      departments: z.number().int(),
    }),
  },
  "objection.decided": {
    1: z.object({ applicantId: z.string(), orderId: z.string(), shift: z.number().int(), question: z.number().int(), upheld: z.boolean(), keyVersion: z.number().int() }),
  },
  "alert.raised": {
    1: z.object({ kind: z.string(), message: z.string(), ref: z.string().optional() }),
  },
} as const;

export type EventType = keyof typeof catalogue;
type Latest<T extends EventType> = (typeof catalogue)[T] extends Record<number, infer S> ? (S extends z.ZodTypeAny ? z.infer<S> : never) : never;
export type EventData<T extends EventType> = Latest<T>;

// Additive versions declare the oldest reader that can still consume them.
const minReaders: Partial<Record<EventType, number>> = { "applicant.ready": 1, "admit_card.issued": 1 };

export const latestVersion = (type: EventType) => Math.max(...Object.keys(catalogue[type]).map(Number));

// Upcasters turn version N data into version N+1 data.
const upcasters: Partial<Record<EventType, Record<number, (d: any) => any>>> = {};
export function registerUpcaster(type: EventType, from: number, fn: (d: any) => any) {
  (upcasters[type] ??= {})[from] = fn;
}

registerUpcaster("admit_card.issued", 1, (d) => ({ ...d, seatNo: null, maskedName: null }));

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
    minReader: minReaders[type] ?? version,
    occurredAt: new Date().toISOString(),
    traceId: currentTraceId() ?? randomUUID(),
    producer: config.service,
    data: schema.parse(data) as EventData<T>,
  };
}

registerUpcaster("applicant.ready", 1, (d) => ({ ...d, phone: null, email: null }));

// What a consumer that understands up to `known` should do with an envelope.
export function readDecision(env: Pick<Envelope, "version" | "minReader">, known: number): "upcast" | "as-is" | "wait" {
  if (env.version <= known) return "upcast";
  if ((env.minReader ?? env.version) <= known) return "as-is"; // newer but compatible: read the fields we know
  return "wait"; // newer and breaking: leave pending for an upgraded replica
}

export const streamKey = (type: string) => `ev:${type}`;
