import { text, integer, timestamp, serial, primaryKey, jsonb, index } from "drizzle-orm/pg-core";
import { outboxTables } from "../../shared/outbox.js";

export const SCHEMA = "results";
export const { s, outbox, inbox } = outboxTables(SCHEMA);

// Read model for result lookups. Built only from results.snapshot_ready events
// + the snapshot files they point to, so it can be rebuilt from history and it
// keeps serving when scoring is down (scenario 12).
// Invariant 7: a published result never changes; a correction is a new revision.
export const revisions = s.table("revisions", {
  revision: serial("revision").primaryKey(),
  publicationId: integer("publication_id").notNull().unique(),
  normVersion: integer("norm_version").notNull(),
  publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
  reason: text("reason").notNull(),
  objectKey: text("object_key").notNull(),
  sha256: text("sha256").notNull(),
  rows: integer("rows").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
  // Set once, at the publication minute, when the revision is announced to
  // candidates and departments (results.revision_published).
  announcedAt: timestamp("announced_at", { withTimezone: true }),
});

export const resultRows = s.table("result_rows", {
  revision: integer("revision").notNull(),
  candidateId: text("candidate_id").notNull(),
  rank: integer("rank").notNull(),
  data: jsonb("data").notNull(),
}, (t) => [primaryKey({ columns: [t.revision, t.candidateId] }), index("result_rows_merit").on(t.revision, t.rank, t.candidateId)]);

// Read model for the public admit card QR check (invariant 8), built only from
// admit_card.issued / admit_card.withdrawn events, so it keeps answering when
// the allocation service is down and can be rebuilt from history.
export const cardChecks = s.table("card_checks", {
  candidateId: text("candidate_id").notNull(),
  version: integer("version").notNull(),
  centreId: text("centre_id").notNull(),
  shift: integer("shift").notNull(),
  seatNo: integer("seat_no"),
  maskedName: text("masked_name"),
  status: text("status").notNull(), // VALID | INVALID
  reason: text("reason"),
  eventId: text("event_id").notNull(),
}, (t) => [primaryKey({ columns: [t.candidateId, t.version] })]);
