CREATE TABLE `transfer_relay` (
	`day` integer PRIMARY KEY NOT NULL,
	`bytes` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `transfer_files` ADD `upload_id` text;