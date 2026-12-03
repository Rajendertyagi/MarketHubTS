CREATE TABLE `provider_mapping_transitions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`provider` text NOT NULL,
	`native_identifier` text NOT NULL,
	`transition_id` text NOT NULL,
	`old_canonical_id` text NOT NULL,
	`new_canonical_id` text NOT NULL,
	`effective_at` text NOT NULL,
	`evidence_json` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_mapping_transitions_key_uq` ON `provider_mapping_transitions` (`provider`,`native_identifier`,`transition_id`);--> statement-breakpoint
CREATE TABLE `__new_provider_instrument_mappings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`provider` text NOT NULL,
	`native_identifier` text NOT NULL,
	`canonical_id` text NOT NULL,
	`exchange` text,
	`segment` text,
	`native_symbol` text,
	`native_exchange_token` text,
	`status` text NOT NULL,
	`source_meta_json` text,
	`provenance_json` text,
	`valid_from` text NOT NULL,
	`valid_to` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`canonical_id`) REFERENCES `canonical_instruments`(`canonical_id`) ON UPDATE cascade ON DELETE restrict
);
--> statement-breakpoint
INSERT INTO `__new_provider_instrument_mappings`("id", "provider", "native_identifier", "canonical_id", "exchange", "segment", "native_symbol", "native_exchange_token", "status", "source_meta_json", "provenance_json", "valid_from", "valid_to", "created_at", "updated_at") SELECT "id", "provider", "native_identifier", "canonical_id", "exchange", "segment", "native_symbol", "native_exchange_token", "status", "source_meta_json", "provenance_json", COALESCE("valid_from", "created_at"), "valid_to", "created_at", "updated_at" FROM `provider_instrument_mappings`;--> statement-breakpoint
DROP TABLE `provider_instrument_mappings`;--> statement-breakpoint
ALTER TABLE `__new_provider_instrument_mappings` RENAME TO `provider_instrument_mappings`;--> statement-breakpoint
CREATE UNIQUE INDEX `provider_mappings_provider_native_current_uq` ON `provider_instrument_mappings` (`provider`,`native_identifier`) WHERE "provider_instrument_mappings"."valid_to" IS NULL;--> statement-breakpoint
CREATE INDEX `provider_mappings_provider_native_valid_from_idx` ON `provider_instrument_mappings` (`provider`,`native_identifier`,`valid_from`);--> statement-breakpoint
CREATE INDEX `provider_mappings_canonical_idx` ON `provider_instrument_mappings` (`canonical_id`);--> statement-breakpoint
CREATE INDEX `provider_mappings_provider_idx` ON `provider_instrument_mappings` (`provider`);