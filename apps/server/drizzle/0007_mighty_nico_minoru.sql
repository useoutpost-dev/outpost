CREATE TABLE `user_state` (
	`github_id` integer PRIMARY KEY NOT NULL,
	`github_login` text NOT NULL,
	`onboarding_step` integer DEFAULT 1 NOT NULL,
	`completed` integer DEFAULT 0 NOT NULL,
	`updated_at` integer
);
