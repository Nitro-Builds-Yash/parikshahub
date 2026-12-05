import { text, integer, date, timestamp, serial, primaryKey, index, jsonb, unique, numeric, boolean } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { outboxTables } from "../../shared/outbox.js";

export const SCHEMA = "scoring";
export const { s, outbox, inbox } = outboxTables(SCHEMA);

export const candidates = s.table("candidates", {
  id: text("id").primaryKey(),
  dob: date("dob").notNull(),
});

// An upload batch from a district hub. (hub, batch) is the idempotency key.
export const batches = s.table("batches", {
  hubId: text("hub_id").notNull(),
  batchId: text("batch_id").notNull(),
  manifest: jsonb("manifest").notNull(), // [{ serial, sha256 }]
  total: integer("total").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.hubId, t.batchId] })]);

export const batchItems = s.table("batch_items", {
  hubId: text("hub_id").notNull(),
  batchId: text("batch_id").notNull(),
  serial: text("serial").notNull(),
}, (t) => [primaryKey({ columns: [t.hubId, t.batchId, t.serial] })]);

// One row per physical answer sheet, keyed by its printed serial number.
// Invariant 4: uploading the same sheet again (any batch, any hub) is a no-op.
export const sheets = s.table("sheets", {
  serial: text("serial").primaryKey(),
  sha256: text("sha256").notNull(),
  objectKey: text("object_key").notNull(),
  // RECEIVED -> READ | NEEDS_REVIEW | CORRUPT ; NEEDS_REVIEW -> READ (after a person reads it)
  status: text("status").notNull().default("RECEIVED"),
  candidateId: text("candidate_id"),
  shift: integer("shift"),
  problem: text("problem"),
  firstHub: text("first_hub").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("sheets_status").on(t.status), index("sheets_shift").on(t.shift), unique("one_sheet_per_candidate").on(t.candidateId)]);

// Same serial uploaded with different bytes: kept for a person to resolve.
export const sheetConflicts = s.table("sheet_conflicts", {
  serial: text("serial").notNull(),
  sha256: text("sha256").notNull(),
  hubId: text("hub_id").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.serial, t.sha256] })]);

export const reads = s.table("reads", {
  serial: text("serial").primaryKey(),
  answers: jsonb("answers").notNull(),
  source: text("source").notNull(), // OMR | MANUAL
  reviewer: text("reviewer"),
  unreadable: jsonb("unreadable"),
  readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
});

// Answer keys are versioned data (never code). Each new version for a shift
// triggers re-scoring of that shift.
export const keys = s.table("keys", {
  id: serial("id").primaryKey(),
  shift: integer("shift").notNull(),
  version: integer("version").notNull(),
  stage: text("stage").notNull(), // PROVISIONAL | FINAL
  items: jsonb("items").notNull(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique("key_version").on(t.shift, t.version)]);

// Invariant 4 + 5: one mark per (sheet, key version); a re-run inserts nothing new.
export const marks = s.table("marks", {
  serial: text("serial").notNull(),
  keyId: integer("key_id").notNull(),
  rawQ: integer("raw_q").notNull(), // quarter points
  correct: integer("correct").notNull(),
  wrong: integer("wrong").notNull(),
  blank: integer("blank").notNull(),
  dropped: integer("dropped").notNull(),
  detail: text("detail").notNull(),
  scoredAt: timestamp("scored_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.serial, t.keyId] }), index("marks_key").on(t.keyId)]);

export const normRuns = s.table("norm_runs", {
  id: serial("id").primaryKey(),
  keyIds: jsonb("key_ids").notNull(), // { "1": keyId, "2": keyId, "3": keyId }
  params: jsonb("params").notNull().default({}), // normalisation parameters (versioned data, not code)
  stats: jsonb("stats").notNull(),
  candidates: integer("candidates").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const normMarks = s.table("norm_marks", {
  normId: integer("norm_id").notNull(),
  candidateId: text("candidate_id").notNull(),
  serial: text("serial").notNull(),
  keyId: integer("key_id").notNull(),
  shift: integer("shift").notNull(),
  raw: numeric("raw").notNull(),
  normalised: numeric("normalised", { precision: 10, scale: 2 }).notNull(),
  wrong: integer("wrong").notNull(),
  dob: date("dob").notNull(),
  rank: integer("rank").notNull(),
}, (t) => [primaryKey({ columns: [t.normId, t.candidateId] })]);

export const publications = s.table("publications", {
  id: serial("id").primaryKey(),
  normId: integer("norm_id").notNull(),
  publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
  reason: text("reason").notNull(),
  objectKey: text("object_key").notNull(),
  sha256: text("sha256").notNull(),
  rows: integer("rows").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Answer-key objections (paid). Decided once, when the shift's FINAL key is
// published: upheld if the final key changed or dropped that question.
export const objections = s.table("objections", {
  orderId: text("order_id").primaryKey(),
  applicantId: text("applicant_id").notNull(),
  shift: integer("shift").notNull(),
  question: integer("question").notNull(),
  status: text("status").notNull().default("FILED"), // FILED -> UPHELD | REJECTED
  decidedKeyId: integer("decided_key_id"),
  filedAt: timestamp("filed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("objections_open").on(t.shift).where(sql`status = 'FILED'`)]);

// Attendance from centres. Records may arrive hours late and out of order;
// the highest sequence number per (candidate, shift) wins.
export const attendance = s.table("attendance", {
  candidateId: text("candidate_id").notNull(),
  shift: integer("shift").notNull(),
  centreId: text("centre_id").notNull(),
  present: boolean("present").notNull(),
  seq: integer("seq").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.candidateId, t.shift] })]);
