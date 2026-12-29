-- Most appointments a doctor takes on one day (online and in-person together).
ALTER TABLE `doctor_profiles` ADD COLUMN `dailyBookingLimit` SMALLINT NOT NULL DEFAULT 30;
