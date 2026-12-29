-- CreateTable
CREATE TABLE `video_meetings` (
    `id` CHAR(36) NOT NULL,
    `appointmentId` CHAR(36) NOT NULL,
    `patientEmail` VARCHAR(254) NOT NULL,
    `doctorEmail` VARCHAR(254) NULL,
    `provider` VARCHAR(20) NULL,
    `externalEventId` VARCHAR(255) NULL,
    `joinUrl` VARCHAR(255) NULL,
    `restricted` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `meetingCreatedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `video_meetings_appointmentId_key`(`appointmentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `video_meetings` ADD CONSTRAINT `video_meetings_appointmentId_fkey` FOREIGN KEY (`appointmentId`) REFERENCES `appointments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
