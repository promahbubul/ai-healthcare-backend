-- Admin-added doctors pick their own password on first login.
ALTER TABLE `users` ADD COLUMN `mustChangePassword` BOOLEAN NOT NULL DEFAULT false;

-- Specialist claim and who added the doctor.
ALTER TABLE `doctor_verifications`
    ADD COLUMN `isSpecialist` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `specialistDegree` VARCHAR(150) NULL,
    ADD COLUMN `createdByAdminId` CHAR(36) NULL;

-- NID (both sides) and specialist degree certificate for an application.
CREATE TABLE `verification_documents` (
    `id` CHAR(36) NOT NULL,
    `verificationId` CHAR(36) NOT NULL,
    `kind` ENUM('NID_FRONT', 'NID_BACK', 'SPECIALIST_DEGREE') NOT NULL,
    `key` VARCHAR(255) NOT NULL,
    `status` VARCHAR(20) NOT NULL,
    `mimeType` VARCHAR(100) NOT NULL,
    `uploadedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `verification_documents_verificationId_kind_key`(`verificationId`, `kind`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `verification_documents` ADD CONSTRAINT `verification_documents_verificationId_fkey` FOREIGN KEY (`verificationId`) REFERENCES `doctor_verifications`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
