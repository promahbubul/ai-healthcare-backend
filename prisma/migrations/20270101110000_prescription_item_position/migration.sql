-- Prescription items keep the order the doctor wrote them in.
ALTER TABLE `prescription_items` ADD COLUMN `position` SMALLINT NOT NULL DEFAULT 0;
