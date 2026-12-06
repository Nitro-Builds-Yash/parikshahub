-- Merit order within a revision (rank, then candidate id). Serves the selection
-- check on every result lookup, the announcement's top-N and the merit list
-- without sorting or scanning a whole revision (9 lakh rows).
CREATE INDEX IF NOT EXISTS "result_rows_merit" ON "results"."result_rows" USING btree ("revision","rank","candidate_id");
