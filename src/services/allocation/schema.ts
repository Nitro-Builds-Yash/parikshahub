import { text, integer, boolean, date, timestamp, serial, unique, primaryKey, index, jsonb, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { outboxTables } from "../../shared/outbox.js";

export const SCHEMA = "allocation";
export const { s, outbox, inbox } = outboxTables(SCHEMA);

// Local copy of what allocation needs about an applicant, built from events.
export const candidates = s.table("candidates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  dob: date("dob").notNull(),
  districtPrefs: text("district_prefs").array().notNull(),
  needsGroundFloor: boolean("needs_ground_floor").notNull(),
  needsScribe: boolean("needs_scribe").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
  photoKey: text("photo_key").notNull(),
  photoVersion: integer("photo_version").notNull(),
  // Set when something on the card changed (photo, seat); the card sweeper
  // regenerates dirty cards at urgent priority.
  cardDirty: boolean("card_dirty").notNull().default(false),
}, (t) => [index("candidates_dirty").on(t.id).where(sql`card_dirty`)]);

export const centres = s.table("centres", {
  id: text("id").primaryKey(),
  district: text("district").notNull(),
  name: text("name").notNull(),
  capacity: integer("capacity").notNull(), // seats per shift
  groundFloor: integer("ground_floor").notNull(), // of which on the ground floor
  status: text("status").notNull().default("ACTIVE"), // ACTIVE | CANCELLED
});

// Every physical seat, per shift. An assignment can only point at a row here,
// and (run, seat) is unique, so a centre can never be overfilled: invariant 2
// is enforced by the database, not by application code.
export const seats = s.table("seats", {
  id: serial("id").primaryKey(),
  centreId: text("centre_id").notNull().references(() => centres.id),
  shift: integer("shift").notNull(),
  seatNo: integer("seat_no").notNull(),
  groundFloor: boolean("ground_floor").notNull(),
}, (t) => [unique("seat_identity").on(t.centreId, t.shift, t.seatNo)]);

export const runs = s.table("runs", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(), // FULL | CANCELLATION
  mode: text("mode").notNull(), // ACTIVATE | VERIFY
  status: text("status").notNull().default("QUEUED"), // QUEUED | COMPUTED | ACTIVE | SUPERSEDED | VERIFIED | MISMATCH
  parentRunId: integer("parent_run_id"),
  inputHash: text("input_hash"),
  outputHash: text("output_hash"),
  allocated: integer("allocated"),
  unallocated: jsonb("unallocated"),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  activatedAt: timestamp("activated_at", { withTimezone: true }),
}, (t) => [uniqueIndex("one_active_run").on(t.status).where(sql`status = 'ACTIVE'`)]);

// Invariant 3: each candidate holds exactly one seat per run, each seat one candidate.
export const assignments = s.table("assignments", {
  runId: integer("run_id").notNull().references(() => runs.id),
  candidateId: text("candidate_id").notNull(),
  seatId: integer("seat_id").notNull().references(() => seats.id),
}, (t) => [primaryKey({ columns: [t.runId, t.candidateId] }), unique("one_candidate_per_seat").on(t.runId, t.seatId)]);

// Admit cards are versioned. A new version (photo change, seat move) makes
// every older version INVALID; the QR code checks this table.
export const admitCards = s.table("admit_cards", {
  candidateId: text("candidate_id").notNull(),
  version: integer("version").notNull(),
  runId: integer("run_id").notNull(),
  seatId: integer("seat_id").notNull(),
  photoVersion: integer("photo_version").notNull(),
  status: text("status").notNull(), // GENERATING | READY | INVALID
  objectKey: text("object_key"),
  invalidReason: text("invalid_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  readyAt: timestamp("ready_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.candidateId, t.version] }), index("cards_status").on(t.status)]);

export const cardRuns = s.table("card_runs", {
  id: serial("id").primaryKey(),
  allocRunId: integer("alloc_run_id").notNull().unique(),
  total: integer("total").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
