-- Each weekly session is either at the clinic or online, and takes at most maxPatients bookings.
ALTER TABLE `doctor_availability`
    ADD COLUMN `type` ENUM('IN_PERSON', 'ONLINE') NOT NULL DEFAULT 'IN_PERSON',
    ADD COLUMN `maxPatients` SMALLINT NOT NULL DEFAULT 30;
