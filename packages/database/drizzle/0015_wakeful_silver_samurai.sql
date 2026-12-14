CREATE TABLE `historical_sync_jobs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`config_id` text,
	`canonical_id` text NOT NULL,
	`interval` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`requested_from_ms` integer NOT NULL,
	`requested_to_ms` integer NOT NULL,
	`next_from_ms` integer,
	`next_attempt_at_ms` integer,
	`pause_reason` text,
	`cancel_requested_at_ms` integer,
	`scheduled_for_ms` integer,
	`config_snapshot_json` text NOT NULL,
	`lease_owner` text,
	`lease_expires_at_ms` integer,
	`heartbeat_at_ms` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`provider_requests` integer DEFAULT 0 NOT NULL,
	`providers_tried_json` text DEFAULT '[]' NOT NULL,
	`consecutive_empty` integer DEFAULT 0 NOT NULL,
	`candles_inserted` integer DEFAULT 0 NOT NULL,
	`candles_unchanged` integer DEFAULT 0 NOT NULL,
	`conflicts` integer DEFAULT 0 NOT NULL,
	`candles_refreshed` integer DEFAULT 0 NOT NULL,
	`unavailable_json` text DEFAULT '[]' NOT NULL,
	`last_error_code` text,
	`last_error_detail` text,
	`created_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `historical_sync_jobs_scheduled_occurrence_uq` ON `historical_sync_jobs` (`config_id`,`scheduled_for_ms`);--> statement-breakpoint
CREATE INDEX `historical_sync_jobs_status_due_idx` ON `historical_sync_jobs` (`status`,`next_attempt_at_ms`);--> statement-breakpoint
CREATE INDEX `historical_sync_jobs_config_idx` ON `historical_sync_jobs` (`config_id`,`created_at`);