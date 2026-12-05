CREATE SCHEMA "allocation";
--> statement-breakpoint
CREATE TABLE "allocation"."admit_cards" (
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"run_id" integer NOT NULL,
	"seat_id" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"object_key" text,
	"invalid_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "admit_cards_candidate_id_version_pk" PRIMARY KEY("candidate_id","version")
);
--> statement-breakpoint
CREATE TABLE "allocation"."assignments" (
	"run_id" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"seat_id" integer NOT NULL,
	CONSTRAINT "assignments_run_id_candidate_id_pk" PRIMARY KEY("run_id","candidate_id"),
	CONSTRAINT "one_candidate_per_seat" UNIQUE("run_id","seat_id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."candidates" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"district_prefs" text[] NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"photo_key" text NOT NULL,
	"photo_version" integer NOT NULL,
	"card_dirty" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."card_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"alloc_run_id" integer NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_runs_alloc_run_id_unique" UNIQUE("alloc_run_id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."centres" (
	"id" text PRIMARY KEY NOT NULL,
	"district" text NOT NULL,
	"name" text NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor" integer NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."inbox" (
	"event_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_event_id_consumer_pk" PRIMARY KEY("event_id","consumer")
);
--> statement-breakpoint
CREATE TABLE "allocation"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocation"."runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'QUEUED' NOT NULL,
	"parent_run_id" integer,
	"input_hash" text,
	"output_hash" text,
	"allocated" integer,
	"unallocated" jsonb,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocation"."seats" (
	"id" serial PRIMARY KEY NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	CONSTRAINT "seat_identity" UNIQUE("centre_id","shift","seat_no")
);
--> statement-breakpoint
ALTER TABLE "allocation"."assignments" ADD CONSTRAINT "assignments_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "allocation"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation"."assignments" ADD CONSTRAINT "assignments_seat_id_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "allocation"."seats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation"."seats" ADD CONSTRAINT "seats_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "allocation"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cards_status" ON "allocation"."admit_cards" USING btree ("status");--> statement-breakpoint
CREATE INDEX "candidates_dirty" ON "allocation"."candidates" USING btree ("id") WHERE card_dirty;--> statement-breakpoint
CREATE INDEX "allocation_outbox_unpublished" ON "allocation"."outbox" USING btree ("created_at") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "one_active_run" ON "allocation"."runs" USING btree ("status") WHERE status = 'ACTIVE';