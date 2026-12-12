-- Taxonomy-link provenance: record the catalog sync run that last
-- set/cleared canonical_instruments.index_taxonomy_id, so every link
-- written by the refresh apply path is attributable to a run. Existing
-- rows get NULL (unattributable legacy links); the reconciliation
-- report in the catalog repository flags those.
ALTER TABLE `canonical_instruments` ADD `index_taxonomy_updated_by_run_id` text;
--> statement-breakpoint
CREATE INDEX `canonical_instruments_taxonomy_run_idx` ON `canonical_instruments` (`index_taxonomy_updated_by_run_id`);
