-- AlterTable
ALTER TABLE `doctor_verifications` ADD COLUMN `documentKey` VARCHAR(255) NULL,
    ADD COLUMN `documentMimeType` VARCHAR(100) NULL,
    ADD COLUMN `documentStatus` VARCHAR(20) NULL,
    ADD COLUMN `documentUploadedAt` DATETIME(3) NULL,
    ADD COLUMN `extractedAt` DATETIME(3) NULL,
    ADD COLUMN `extraction` JSON NULL,
    ADD COLUMN `extractionModel` VARCHAR(100) NULL;

-- CreateTable
CREATE TABLE `pre_consultation_intakes` (
    `id` CHAR(36) NOT NULL,
    `appointmentId` CHAR(36) NOT NULL,
    `patientId` CHAR(36) NOT NULL,
    `status` ENUM('QUESTIONS_READY', 'SUBMITTED') NOT NULL DEFAULT 'QUESTIONS_READY',
    `language` ENUM('EN', 'BN') NOT NULL DEFAULT 'EN',
    `chiefComplaint` TEXT NOT NULL,
    `details` TEXT NULL,
    `questions` JSON NOT NULL,
    `answers` JSON NULL,
    `summary` JSON NULL,
    `redFlag` VARCHAR(50) NULL,
    `modelVersion` VARCHAR(100) NULL,
    `submittedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `pre_consultation_intakes_appointmentId_key`(`appointmentId`),
    INDEX `pre_consultation_intakes_patientId_idx`(`patientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `after_visit_summaries` (
    `id` CHAR(36) NOT NULL,
    `appointmentId` CHAR(36) NOT NULL,
    `status` ENUM('DRAFT', 'PUBLISHED') NOT NULL DEFAULT 'DRAFT',
    `language` ENUM('EN', 'BN') NOT NULL DEFAULT 'BN',
    `content` JSON NOT NULL,
    `modelVersion` VARCHAR(100) NULL,
    `generatedById` CHAR(36) NOT NULL,
    `editedByDoctor` BOOLEAN NOT NULL DEFAULT false,
    `publishedById` CHAR(36) NULL,
    `publishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `after_visit_summaries_appointmentId_key`(`appointmentId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `doctor_reviews` (
    `id` CHAR(36) NOT NULL,
    `appointmentId` CHAR(36) NOT NULL,
    `patientId` CHAR(36) NOT NULL,
    `doctorId` CHAR(36) NOT NULL,
    `rating` TINYINT NOT NULL,
    `comment` TEXT NULL,
    `commentHash` CHAR(64) NULL,
    `status` ENUM('PENDING_MODERATION', 'PUBLISHED', 'HIDDEN', 'REMOVED') NOT NULL DEFAULT 'PENDING_MODERATION',
    `riskScore` SMALLINT NOT NULL DEFAULT 0,
    `flags` JSON NULL,
    `moderationModel` VARCHAR(100) NULL,
    `moderatedById` CHAR(36) NULL,
    `moderatedAt` DATETIME(3) NULL,
    `moderationNotes` VARCHAR(1000) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `doctor_reviews_appointmentId_key`(`appointmentId`),
    INDEX `doctor_reviews_doctorId_status_createdAt_idx`(`doctorId`, `status`, `createdAt`),
    INDEX `doctor_reviews_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `doctor_reviews_commentHash_idx`(`commentHash`),
    INDEX `doctor_reviews_patientId_idx`(`patientId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `pre_consultation_intakes` ADD CONSTRAINT `pre_consultation_intakes_appointmentId_fkey` FOREIGN KEY (`appointmentId`) REFERENCES `appointments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `pre_consultation_intakes` ADD CONSTRAINT `pre_consultation_intakes_patientId_fkey` FOREIGN KEY (`patientId`) REFERENCES `patient_profiles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `after_visit_summaries` ADD CONSTRAINT `after_visit_summaries_appointmentId_fkey` FOREIGN KEY (`appointmentId`) REFERENCES `appointments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `doctor_reviews` ADD CONSTRAINT `doctor_reviews_appointmentId_fkey` FOREIGN KEY (`appointmentId`) REFERENCES `appointments`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `doctor_reviews` ADD CONSTRAINT `doctor_reviews_patientId_fkey` FOREIGN KEY (`patientId`) REFERENCES `patient_profiles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `doctor_reviews` ADD CONSTRAINT `doctor_reviews_doctorId_fkey` FOREIGN KEY (`doctorId`) REFERENCES `doctor_profiles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `doctor_reviews` ADD CONSTRAINT `doctor_reviews_moderatedById_fkey` FOREIGN KEY (`moderatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
