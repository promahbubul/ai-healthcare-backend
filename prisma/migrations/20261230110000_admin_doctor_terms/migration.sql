-- Admin-added doctors accept the terms themselves on first sign-in.
ALTER TABLE `users` ADD COLUMN `mustAcceptTerms` BOOLEAN NOT NULL DEFAULT false;
