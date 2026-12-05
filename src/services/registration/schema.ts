import { text, integer, boolean, date, timestamp, uuid, unique, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { outboxTables } from "../../shared/outbox.js";

export const SCHEMA = "registration";
export const { s, outbox, inbox } = outboxTables(SCHEMA);

export const applicantSeq = s.sequence("applicant_no_seq", { startWith: 1 });

export const applicants = s.table("applicants", {
  id: text("id").primaryKey(), // APP0000001
  name: text("name").notNull(),
  dob: date("dob").notNull(),
  email: text("email").notNull(),
  phone: text("phone").notNull(),
  districtPrefs: text("district_prefs").array().notNull(),
  needsGroundFloor: boolean("needs_ground_floor").notNull().default(false),
  needsScribe: boolean("needs_scribe").notNull().default(false),
  feeWaiver: boolean("fee_waiver").notNull().default(false),
  // UNPAID -> PAID | WAIVED. Only ever moves forward.
  feeStatus: text("fee_status").notNull().default("UNPAID"),
  photoKey: text("photo_key").notNull(),
  photoVersion: integer("photo_version").notNull().default(1),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
});

// One order per (applicant, purpose). Retrying a payment reuses the order, and
// the order id is the gateway's idempotency key, so a retry never starts a
// second charge. Purpose: EXAM_FEE, or OBJECTION:<objectionId>.
export const paymentOrders = s.table(
  "payment_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    applicantId: text("applicant_id").notNull().references(() => applicants.id),
    purpose: text("purpose").notNull(),
    amountPaise: integer("amount_paise").notNull(),
    // CREATED -> PENDING -> PAID | FAILED (FAILED may go back to PENDING on retry)
    status: text("status").notNull().default("CREATED"),
    gatewayTxnId: text("gateway_txn_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("one_order_per_purpose").on(t.applicantId, t.purpose), index("orders_pending").on(t.updatedAt).where(sql`status = 'PENDING'`)],
);

// Every gateway transaction we ever hear about, from callback or status query.
// txn_id is the primary key, so the second copy of a callback is a no-op.
export const gatewayTxns = s.table("gateway_txns", {
  txnId: text("txn_id").primaryKey(),
  orderId: uuid("order_id").notNull().references(() => paymentOrders.id),
  status: text("status").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  source: text("source").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
});

// If the gateway ever captures a second transaction for an order that is
// already paid, we refund that transaction. Unique txn_id = refunded once.
export const refunds = s.table("refunds", {
  id: uuid("id").primaryKey().defaultRandom(),
  txnId: text("txn_id").notNull().unique(),
  orderId: uuid("order_id").notNull().references(() => paymentOrders.id),
  amountPaise: integer("amount_paise").notNull(),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("PENDING"), // PENDING -> DONE
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
