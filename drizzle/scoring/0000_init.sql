CREATE SCHEMA "scoring";
--> statement-breakpoint
CREATE TABLE "scoring"."batch_items" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"serial" text NOT NULL,
	CONSTRAINT "batch_items_hub_id_batch_id_serial_pk" PRIMARY KEY("hub_id","batch_id","serial")
);
--> statement-breakpoint
CREATE TABLE "scoring"."batches" (
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batches_hub_id_batch_id_pk" PRIMARY KEY("hub_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"dob" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring"."inbox" (
	"event_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_event_id_consumer_pk" PRIMARY KEY("event_id","consumer")
);
--> statement-breakpoint
CREATE TABLE "scoring"."keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"items" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_version" UNIQUE("shift","version")
);
--> statement-breakpoint
CREATE TABLE "scoring"."marks" (
	"serial" text NOT NULL,
	"key_id" integer NOT NULL,
	"raw_q" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"detail" text NOT NULL,
	"scored_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "marks_serial_key_id_pk" PRIMARY KEY("serial","key_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."norm_marks" (
	"norm_id" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"serial" text NOT NULL,
	"key_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"raw" numeric NOT NULL,
	"normalised" numeric(10, 2) NOT NULL,
	"wrong" integer NOT NULL,
	"dob" date NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "norm_marks_norm_id_candidate_id_pk" PRIMARY KEY("norm_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."norm_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"key_ids" jsonb NOT NULL,
	"stats" jsonb NOT NULL,
	"candidates" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scoring"."publications" (
	"id" serial PRIMARY KEY NOT NULL,
	"norm_id" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"rows" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring"."reads" (
	"serial" text PRIMARY KEY NOT NULL,
	"answers" jsonb NOT NULL,
	"source" text NOT NULL,
	"reviewer" text,
	"unreadable" jsonb,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scoring"."sheet_conflicts" (
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"hub_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheet_conflicts_serial_sha256_pk" PRIMARY KEY("serial","sha256")
);
--> statement-breakpoint
CREATE TABLE "scoring"."sheets" (
	"serial" text PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"status" text DEFAULT 'RECEIVED' NOT NULL,
	"candidate_id" text,
	"shift" integer,
	"problem" text,
	"first_hub" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "one_sheet_per_candidate" UNIQUE("candidate_id")
);
--> statement-breakpoint
CREATE INDEX "marks_key" ON "scoring"."marks" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "scoring_outbox_unpublished" ON "scoring"."outbox" USING btree ("created_at") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_status" ON "scoring"."sheets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sheets_shift" ON "scoring"."sheets" USING btree ("shift");