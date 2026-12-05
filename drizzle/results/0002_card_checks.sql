CREATE TABLE "results"."card_checks" (
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer,
	"masked_name" text,
	"status" text NOT NULL,
	"reason" text,
	"event_id" text NOT NULL,
	CONSTRAINT "card_checks_candidate_id_version_pk" PRIMARY KEY("candidate_id","version")
);
