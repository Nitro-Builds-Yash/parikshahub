CREATE SCHEMA "registration";
--> statement-breakpoint
CREATE SEQUENCE "registration"."applicant_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "registration"."applicants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"email" text NOT NULL,
	"phone" text NOT NULL,
	"district_prefs" text[] NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"fee_waiver" boolean DEFAULT false NOT NULL,
	"fee_status" text DEFAULT 'UNPAID' NOT NULL,
	"photo_key" text NOT NULL,
	"photo_version" integer DEFAULT 1 NOT NULL,
	"applied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "registration"."gateway_txns" (
	"txn_id" text PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"status" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"source" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "registration"."inbox" (
	"event_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_event_id_consumer_pk" PRIMARY KEY("event_id","consumer")
);
--> statement-breakpoint
CREATE TABLE "registration"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "registration"."payment_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"applicant_id" text NOT NULL,
	"purpose" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text DEFAULT 'CREATED' NOT NULL,
	"gateway_txn_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "one_order_per_purpose" UNIQUE("applicant_id","purpose")
);
--> statement-breakpoint
CREATE TABLE "registration"."refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"txn_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_txn_id_unique" UNIQUE("txn_id")
);
--> statement-breakpoint
ALTER TABLE "registration"."gateway_txns" ADD CONSTRAINT "gateway_txns_order_id_payment_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "registration"."payment_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration"."payment_orders" ADD CONSTRAINT "payment_orders_applicant_id_applicants_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "registration"."applicants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration"."refunds" ADD CONSTRAINT "refunds_order_id_payment_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "registration"."payment_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "registration_outbox_unpublished" ON "registration"."outbox" USING btree ("created_at") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "orders_pending" ON "registration"."payment_orders" USING btree ("updated_at") WHERE status = 'PENDING';