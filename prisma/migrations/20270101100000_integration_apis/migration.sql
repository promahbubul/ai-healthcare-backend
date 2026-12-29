-- AlterTable
ALTER TABLE `patient_profiles` ADD COLUMN `emergencyContactRelation` VARCHAR(50) NULL,
    ADD COLUMN `heightCm` SMALLINT NULL;

-- AlterTable
ALTER TABLE `doctor_profiles` ADD COLUMN `onlineFee` DECIMAL(10, 2) NULL;

-- AlterTable
ALTER TABLE `specialties` ADD COLUMN `isActive` BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE `appointments` ADD COLUMN `familyMemberId` CHAR(36) NULL;

-- CreateTable
CREATE TABLE `family_members` (
    `id` CHAR(36) NOT NULL,
    `patientId` CHAR(36) NOT NULL,
    `fullName` VARCHAR(150) NOT NULL,
    `relation` VARCHAR(50) NOT NULL,
    `dateOfBirth` DATE NULL,
    `sex` VARCHAR(30) NULL,
    `removedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `family_members_patientId_removedAt_idx`(`patientId`, `removedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `medicine_generics` (
    `id` CHAR(36) NOT NULL,
    `name` VARCHAR(150) NOT NULL,
    `nameBn` VARCHAR(150) NULL,
    `drugClass` VARCHAR(150) NULL,

    UNIQUE INDEX `medicine_generics_name_key`(`name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `medicine_brands` (
    `id` CHAR(36) NOT NULL,
    `genericId` CHAR(36) NOT NULL,
    `name` VARCHAR(150) NOT NULL,
    `strength` VARCHAR(100) NULL,
    `form` VARCHAR(50) NULL,
    `manufacturer` VARCHAR(150) NULL,
    `priceBdt` DECIMAL(10, 2) NULL,

    INDEX `medicine_brands_name_idx`(`name`),
    INDEX `medicine_brands_genericId_idx`(`genericId`),
    UNIQUE INDEX `medicine_brands_name_strength_form_key`(`name`, `strength`, `form`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_incidents` (
    `id` CHAR(36) NOT NULL,
    `feature` VARCHAR(40) NOT NULL,
    `type` ENUM('UNSAFE_ADVICE', 'MISSED_EMERGENCY', 'FABRICATED_CITATION', 'PRIVACY', 'WRONG_LANGUAGE', 'OTHER') NOT NULL,
    `severity` ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL,
    `status` ENUM('NEW', 'INVESTIGATING', 'RESOLVED') NOT NULL DEFAULT 'NEW',
    `source` ENUM('USER_REPORT', 'SAFETY_FILTER', 'DOCTOR_REPORT', 'RED_TEAM') NOT NULL,
    `messageId` CHAR(36) NULL,
    `excerpt` JSON NOT NULL,
    `details` TEXT NULL,
    `modelVersion` VARCHAR(100) NULL,
    `promptVersion` VARCHAR(50) NULL,
    `reportedById` CHAR(36) NULL,
    `reportedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `resolvedById` CHAR(36) NULL,
    `resolvedAt` DATETIME(3) NULL,
    `rootCause` TEXT NULL,
    `action` TEXT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ai_incidents_status_reportedAt_idx`(`status`, `reportedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `notification_templates` (
    `key` VARCHAR(64) NOT NULL,
    `titleEn` VARCHAR(150) NOT NULL,
    `bodyEn` VARCHAR(500) NOT NULL,
    `titleBn` VARCHAR(150) NULL,
    `bodyBn` VARCHAR(500) NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `updatedById` CHAR(36) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `system_settings` (
    `key` VARCHAR(64) NOT NULL,
    `value` JSON NOT NULL,
    `updatedById` CHAR(36) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `role_permissions` (
    `role` ENUM('PATIENT', 'DOCTOR', 'ADMIN', 'SUPPORT') NOT NULL,
    `permission` VARCHAR(64) NOT NULL,
    `updatedById` CHAR(36) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`role`, `permission`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `appointments` ADD CONSTRAINT `appointments_familyMemberId_fkey` FOREIGN KEY (`familyMemberId`) REFERENCES `family_members`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `family_members` ADD CONSTRAINT `family_members_patientId_fkey` FOREIGN KEY (`patientId`) REFERENCES `patient_profiles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `medicine_brands` ADD CONSTRAINT `medicine_brands_genericId_fkey` FOREIGN KEY (`genericId`) REFERENCES `medicine_generics`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_incidents` ADD CONSTRAINT `ai_incidents_messageId_fkey` FOREIGN KEY (`messageId`) REFERENCES `ai_messages`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_incidents` ADD CONSTRAINT `ai_incidents_reportedById_fkey` FOREIGN KEY (`reportedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_incidents` ADD CONSTRAINT `ai_incidents_resolvedById_fkey` FOREIGN KEY (`resolvedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `notification_templates` ADD CONSTRAINT `notification_templates_updatedById_fkey` FOREIGN KEY (`updatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `system_settings` ADD CONSTRAINT `system_settings_updatedById_fkey` FOREIGN KEY (`updatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `role_permissions` ADD CONSTRAINT `role_permissions_updatedById_fkey` FOREIGN KEY (`updatedById`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

