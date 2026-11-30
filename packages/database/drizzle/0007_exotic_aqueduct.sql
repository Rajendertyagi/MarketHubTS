CREATE TABLE `provider_auth_states` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`state_hash` text NOT NULL,
	`created_at_ms` integer NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_auth_states_provider_hash_uq` ON `provider_auth_states` (`provider`,`state_hash`);--> statement-breakpoint
CREATE INDEX `provider_auth_states_expires_at_idx` ON `provider_auth_states` (`expires_at_ms`);