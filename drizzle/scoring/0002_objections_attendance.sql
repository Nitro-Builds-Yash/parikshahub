CREATE TABLE "scoring"."attendance" (
	"candidate_id" text NOT NULL,
	"shift" integer NOT NULL,
	"centre_id" text NOT NULL,
	"present" boolean NOT NULL,
	"seq" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_candidate_id_shift_pk" PRIMARY KEY("candidate_id","shift")
);
--> statement-breakpoint
CREATE TABLE "scoring"."objections" (
	"order_id" text PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"status" text DEFAULT 'FILED' NOT NULL,
	"decided_key_id" integer,
	"filed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "objections_open" ON "scoring"."objections" USING btree ("shift") WHERE status = 'FILED';