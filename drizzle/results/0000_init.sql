CREATE SCHEMA "results";
--> statement-breakpoint
CREATE TABLE "results"."inbox" (
	"event_id" uuid NOT NULL,
	"consumer" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_event_id_consumer_pk" PRIMARY KEY("event_id","consumer")
);
--> statement-breakpoint
CREATE TABLE "results"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "results"."result_rows" (
	"revision" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"rank" integer NOT NULL,
	"data" jsonb NOT NULL,
	CONSTRAINT "result_rows_revision_candidate_id_pk" PRIMARY KEY("revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "results"."revisions" (
	"revision" serial PRIMARY KEY NOT NULL,
	"publication_id" integer NOT NULL,
	"norm_version" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"rows" integer NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revisions_publication_id_unique" UNIQUE("publication_id")
);
--> statement-breakpoint
CREATE INDEX "results_outbox_unpublished" ON "results"."outbox" USING btree ("created_at") WHERE published_at is null;