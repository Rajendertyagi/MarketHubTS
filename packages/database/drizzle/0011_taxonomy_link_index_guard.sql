-- Taxonomy links belong to INDEX instruments only. The repository enforces this
-- too; these triggers close the direct-SQL path. SQLite cannot express a
-- cross-table CHECK, and adding a CHECK would require rebuilding the table.
-- NOTE: a future rebuild of canonical_instruments drops triggers - recreate them.
CREATE TRIGGER `canonical_instruments_taxonomy_insert_ck`
BEFORE INSERT ON `canonical_instruments`
FOR EACH ROW WHEN NEW.`index_taxonomy_id` IS NOT NULL AND NEW.`instrument_category` <> 'INDEX'
BEGIN
  SELECT RAISE(ABORT, 'TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY');
END;
--> statement-breakpoint
CREATE TRIGGER `canonical_instruments_taxonomy_update_ck`
BEFORE UPDATE OF `index_taxonomy_id`, `instrument_category` ON `canonical_instruments`
FOR EACH ROW WHEN NEW.`index_taxonomy_id` IS NOT NULL AND NEW.`instrument_category` <> 'INDEX'
BEGIN
  SELECT RAISE(ABORT, 'TAXONOMY_LINK_REQUIRES_INDEX_CATEGORY');
END;
