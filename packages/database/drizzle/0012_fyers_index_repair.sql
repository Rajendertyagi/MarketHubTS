-- 0012 FYERS index-derivative identity repair (forward-only).
-- No schema change: the data repair is performed by the TypeScript
-- companion pass in runMigrations (repair0012), which is startup-
-- idempotent, marker-gated in app_meta, and runs in one transaction
-- after this migration. This statement is a journal marker only; it
-- intentionally does not write the completion marker, so a crash
-- between the SQL migration and the companion pass cannot skip repair.
SELECT 1;
