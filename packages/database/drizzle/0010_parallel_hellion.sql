CREATE TABLE `index_taxonomy` (
	`taxonomy_id` text PRIMARY KEY NOT NULL,
	`official_name` text NOT NULL,
	`official_aliases_json` text,
	`family` text NOT NULL,
	`asset_scope` text NOT NULL,
	`source_url` text NOT NULL,
	`verified_at` text NOT NULL,
	CONSTRAINT "index_taxonomy_id_ck" CHECK("index_taxonomy"."taxonomy_id" LIKE 'idx-%' AND "index_taxonomy"."taxonomy_id" NOT GLOB '*[^a-z0-9-]*'),
	CONSTRAINT "index_taxonomy_family_ck" CHECK("index_taxonomy"."family" IN ('BROAD_MARKET','SECTORAL','THEMATIC','STRATEGY','FIXED_INCOME')),
	CONSTRAINT "index_taxonomy_asset_scope_ck" CHECK("index_taxonomy"."asset_scope" IN ('EQUITY','FIXED_INCOME','HYBRID'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_taxonomy_official_name_uq` ON `index_taxonomy` (`official_name`);
--> statement-breakpoint
CREATE INDEX `index_taxonomy_family_idx` ON `index_taxonomy` (`family`);
--> statement-breakpoint
CREATE TABLE `index_taxonomy_alias` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`taxonomy_id` text NOT NULL,
	`provider` text NOT NULL,
	`source_field` text NOT NULL,
	`exchange` text NOT NULL,
	`provider_segment` text NOT NULL,
	`alias` text NOT NULL,
	`normalized_alias` text NOT NULL,
	`source_url` text NOT NULL,
	`verified_at` text NOT NULL,
	FOREIGN KEY (`taxonomy_id`) REFERENCES `index_taxonomy`(`taxonomy_id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "index_taxonomy_alias_provider_field_ck" CHECK(("index_taxonomy_alias"."provider" = 'UPSTOX' AND "index_taxonomy_alias"."source_field" IN ('trading_symbol','name')) OR ("index_taxonomy_alias"."provider" = 'FYERS' AND "index_taxonomy_alias"."source_field" IN ('symTicker','exSymName')) OR ("index_taxonomy_alias"."provider" = 'NSE_FEED' AND "index_taxonomy_alias"."source_field" = 'indexSymbol')),
	CONSTRAINT "index_taxonomy_alias_scope_ck" CHECK(("index_taxonomy_alias"."provider" = 'UPSTOX' AND "index_taxonomy_alias"."exchange" = 'NSE' AND "index_taxonomy_alias"."provider_segment" = 'NSE_INDEX') OR ("index_taxonomy_alias"."provider" = 'FYERS' AND "index_taxonomy_alias"."exchange" = '10' AND "index_taxonomy_alias"."provider_segment" = '10') OR ("index_taxonomy_alias"."provider" = 'NSE_FEED' AND "index_taxonomy_alias"."exchange" = 'NSE' AND "index_taxonomy_alias"."provider_segment" = 'FEED')),
	CONSTRAINT "index_taxonomy_alias_normalized_ck" CHECK(length("index_taxonomy_alias"."normalized_alias") > 0 AND "index_taxonomy_alias"."normalized_alias" NOT GLOB '*[^A-Z0-9]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_taxonomy_alias_tuple_uq` ON `index_taxonomy_alias` (`provider`,`source_field`,`exchange`,`provider_segment`,`normalized_alias`);
--> statement-breakpoint
CREATE INDEX `index_taxonomy_alias_taxonomy_idx` ON `index_taxonomy_alias` (`taxonomy_id`);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `__new_catalog_sync_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`provider` text,
	`scope_json` text NOT NULL,
	`completeness` text NOT NULL,
	`status` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`source_version` text,
	`source_observed_at` text,
	`counts_json` text NOT NULL,
	`conflicts_json` text NOT NULL,
	`error` text,
	`metadata_json` text,
	`taxonomy_evidence_eligible` integer DEFAULT 0 NOT NULL,
	`taxonomy_snapshot_hash` text,
	CONSTRAINT "catalog_sync_runs_taxonomy_ck" CHECK(("__new_catalog_sync_runs"."taxonomy_evidence_eligible" = 1 AND "__new_catalog_sync_runs"."taxonomy_snapshot_hash" IS NOT NULL) OR ("__new_catalog_sync_runs"."taxonomy_evidence_eligible" = 0 AND "__new_catalog_sync_runs"."taxonomy_snapshot_hash" IS NULL))
);
--> statement-breakpoint
INSERT INTO `__new_catalog_sync_runs`("run_id", "source", "provider", "scope_json", "completeness", "status", "started_at", "finished_at", "source_version", "source_observed_at", "counts_json", "conflicts_json", "error", "metadata_json", "taxonomy_evidence_eligible", "taxonomy_snapshot_hash") SELECT "run_id", "source", "provider", "scope_json", "completeness", "status", "started_at", "finished_at", "source_version", "source_observed_at", "counts_json", "conflicts_json", "error", "metadata_json", "taxonomy_evidence_eligible", "taxonomy_snapshot_hash" FROM `catalog_sync_runs`;
--> statement-breakpoint
DROP TABLE `catalog_sync_runs`;
--> statement-breakpoint
ALTER TABLE `__new_catalog_sync_runs` RENAME TO `catalog_sync_runs`;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
--> statement-breakpoint
CREATE INDEX `catalog_sync_runs_source_idx` ON `catalog_sync_runs` (`source`);
--> statement-breakpoint
CREATE INDEX `catalog_sync_runs_status_idx` ON `catalog_sync_runs` (`status`);
--> statement-breakpoint
CREATE INDEX `catalog_sync_runs_started_idx` ON `catalog_sync_runs` (`started_at`);
--> statement-breakpoint
CREATE TABLE `index_taxonomy_match_evidence` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`canonical_id` text NOT NULL,
	`provider` text NOT NULL,
	`native_id` text NOT NULL,
	`provider_instrument_id` text NOT NULL,
	`source_field` text NOT NULL,
	`raw_value` text,
	`normalized_value` text,
	`exchange` text NOT NULL,
	`segment` text NOT NULL,
	`outcome` text NOT NULL,
	`outcome_reason` text,
	`taxonomy_id` text,
	`candidates_json` text,
	`provider_source_version` text,
	`snapshot_hash` text NOT NULL,
	`observed_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `catalog_sync_runs`(`run_id`) ON UPDATE restrict ON DELETE restrict,
	FOREIGN KEY (`canonical_id`) REFERENCES `canonical_instruments`(`canonical_id`) ON UPDATE cascade ON DELETE restrict,
	FOREIGN KEY (`taxonomy_id`) REFERENCES `index_taxonomy`(`taxonomy_id`) ON UPDATE restrict ON DELETE restrict,
	CONSTRAINT "index_taxonomy_match_evidence_provider_ck" CHECK("index_taxonomy_match_evidence"."provider" IN ('UPSTOX','FYERS')),
	CONSTRAINT "index_taxonomy_match_evidence_provider_field_ck" CHECK(("index_taxonomy_match_evidence"."provider" = 'UPSTOX' AND "index_taxonomy_match_evidence"."source_field" IN ('trading_symbol','name')) OR ("index_taxonomy_match_evidence"."provider" = 'FYERS' AND "index_taxonomy_match_evidence"."source_field" IN ('symTicker','exSymName'))),
	CONSTRAINT "index_taxonomy_match_evidence_scope_ck" CHECK(("index_taxonomy_match_evidence"."provider" = 'UPSTOX' AND "index_taxonomy_match_evidence"."exchange" = 'NSE' AND "index_taxonomy_match_evidence"."segment" = 'NSE_INDEX') OR ("index_taxonomy_match_evidence"."provider" = 'FYERS' AND "index_taxonomy_match_evidence"."exchange" = 'NSE' AND "index_taxonomy_match_evidence"."segment" = 'NSE_CM')),
	CONSTRAINT "index_taxonomy_match_evidence_outcome_ck" CHECK((
        ("index_taxonomy_match_evidence"."outcome" = 'MATCHED' AND "index_taxonomy_match_evidence"."taxonomy_id" IS NOT NULL AND "index_taxonomy_match_evidence"."candidates_json" IS NULL)
        OR ("index_taxonomy_match_evidence"."outcome" = 'AMBIGUOUS' AND "index_taxonomy_match_evidence"."taxonomy_id" IS NULL AND "index_taxonomy_match_evidence"."candidates_json" IS NOT NULL AND json_array_length("index_taxonomy_match_evidence"."candidates_json") >= 2)
        OR ("index_taxonomy_match_evidence"."outcome" = 'UNMATCHED' AND "index_taxonomy_match_evidence"."taxonomy_id" IS NULL AND "index_taxonomy_match_evidence"."candidates_json" IS NULL)
      ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `index_taxonomy_match_evidence_key_uq` ON `index_taxonomy_match_evidence` (`run_id`,`provider`,`native_id`,`source_field`);
--> statement-breakpoint
CREATE INDEX `index_taxonomy_match_evidence_canonical_idx` ON `index_taxonomy_match_evidence` (`canonical_id`,`provider`,`observed_at`);
--> statement-breakpoint
CREATE INDEX `index_taxonomy_match_evidence_run_idx` ON `index_taxonomy_match_evidence` (`run_id`);
--> statement-breakpoint
CREATE INDEX `index_taxonomy_match_evidence_taxonomy_idx` ON `index_taxonomy_match_evidence` (`taxonomy_id`);
--> statement-breakpoint
ALTER TABLE `canonical_instruments` ADD `index_taxonomy_id` text REFERENCES index_taxonomy(taxonomy_id) ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
CREATE INDEX `canonical_instruments_taxonomy_idx` ON `canonical_instruments` (`index_taxonomy_id`);
