import { text, integer, timestamp, uuid, primaryKey, index, jsonb, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { outboxTables } from "../../shared/outbox.js";

export const SCHEMA = "notifications";
export const { s, outbox, inbox } = outboxTables(SCHEMA);

export const recipients = s.table("recipients", {
  candidateId: text("candidate_id").primaryKey(),
  phone: text("phone"),
  email: text("email"),
});

// One logical notification per (candidate, kind, ref): e.g. (APP1, RESULT, "1").
export const notifications = s.table("notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  candidateId: text("candidate_id").notNull(),
  kind: text("kind").notNull(), // RESULT | ADMIT_CARD
  ref: text("ref").notNull(),
  text: text("text").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique("one_notification").on(t.candidateId, t.kind, t.ref)]);

// Invariant 9: at most ONE delivery attempt per (notification, channel), by
// primary key. Never resend on the same channel; fall back to the next one.
export const deliveries = s.table("deliveries", {
  notificationId: uuid("notification_id").notNull(),
  channel: text("channel").notNull(), // SMS | WHATSAPP
  // QUEUED -> SENDING -> SENT -> DELIVERED ; SENDING/QUEUED -> FAILED
  status: text("status").notNull().default("QUEUED"),
  vendorMsgId: text("vendor_msg_id"),
  error: text("error"),
  queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.notificationId, t.channel] }), index("deliveries_status").on(t.channel, t.status)]);

// Signed notifications to recruiting departments, retried until delivered.
export const deptMessages = s.table("dept_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  department: text("department").notNull(),
  revision: integer("revision").notNull(),
  payload: jsonb("payload").notNull(),
  status: text("status").notNull().default("PENDING"), // PENDING -> DELIVERED
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique("one_message_per_revision").on(t.department, t.revision), index("dept_due").on(t.nextAttemptAt).where(sql`status = 'PENDING'`)]);
