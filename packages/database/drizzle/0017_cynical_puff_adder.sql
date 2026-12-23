CREATE TABLE `market_sessions` (
	`exchange` text NOT NULL,
	`segment` text NOT NULL,
	`session_date` text NOT NULL,
	`state` text NOT NULL,
	`windows_json` text NOT NULL,
	`source` text NOT NULL,
	`fetched_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL,
	PRIMARY KEY(`exchange`, `segment`, `session_date`),
	CONSTRAINT "market_sessions_state_ck" CHECK("market_sessions"."state" IN ('OPEN','CLOSED','UNKNOWN')),
	CONSTRAINT "market_sessions_expiry_ck" CHECK("market_sessions"."expires_at_ms" >= "market_sessions"."fetched_at_ms")
);
--> statement-breakpoint
CREATE INDEX `market_sessions_date_idx` ON `market_sessions` (`session_date`);--> statement-breakpoint
CREATE TABLE `provider_data_cache` (
	`provider` text NOT NULL,
	`kind` text NOT NULL,
	`subject_key` text NOT NULL,
	`params_key` text NOT NULL,
	`schema_version` integer NOT NULL,
	`payload_json` text NOT NULL,
	`observed_at_ms` integer,
	`fetched_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL,
	PRIMARY KEY(`provider`, `kind`, `subject_key`, `params_key`),
	CONSTRAINT "provider_data_cache_schema_version_ck" CHECK("provider_data_cache"."schema_version" > 0),
	CONSTRAINT "provider_data_cache_expiry_ck" CHECK("provider_data_cache"."expires_at_ms" >= "provider_data_cache"."fetched_at_ms")
);
--> statement-breakpoint
CREATE INDEX `provider_data_cache_expiry_idx` ON `provider_data_cache` (`expires_at_ms`);--> statement-breakpoint
ALTER TABLE `historical_sync_jobs` ADD `session_date` text;--> statement-breakpoint
ALTER TABLE `historical_sync_jobs` ADD `task_kind` text;--> statement-breakpoint
ALTER TABLE `historical_sync_jobs` ADD `requested_mode` text;--> statement-breakpoint
-- Occurrence identity is split by job class. Legacy interval jobs keep one
-- occurrence per cadence boundary (scheduled_for_ms). Session-scoped jobs are
-- one occurrence per (instrument, interval, kind, session, task): a corrected
-- calendar window changes the derived due time, never the occurrence identity.
CREATE UNIQUE INDEX `historical_sync_jobs_occurrence_uq` ON `historical_sync_jobs` (`canonical_id`,`interval`,`kind`,`scheduled_for_ms`) WHERE `session_date` IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `historical_sync_jobs_session_occurrence_uq` ON `historical_sync_jobs` (`canonical_id`,`interval`,`kind`,`session_date`,`task_kind`) WHERE `session_date` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `historical_sync_jobs_session_idx` ON `historical_sync_jobs` (`session_date`,`task_kind`);