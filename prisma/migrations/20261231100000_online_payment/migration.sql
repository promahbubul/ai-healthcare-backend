-- Online visits are paid when booked: an unpaid booking holds its place until paymentDueAt.
ALTER TABLE `appointments`
    MODIFY `status` ENUM('PENDING_PAYMENT', 'REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW') NOT NULL DEFAULT 'REQUESTED',
    ADD COLUMN `paymentDueAt` DATETIME(3) NULL,
    ADD COLUMN `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

-- Serials keep their order: existing visits joined the queue when they were booked.
UPDATE `appointments` SET `queuedAt` = `createdAt`;

CREATE INDEX `appointments_status_paymentDueAt_idx` ON `appointments`(`status`, `paymentDueAt`);

-- Gateway details, the commission split fixed at payment time, and refunds.
ALTER TABLE `payments`
    MODIFY `status` ENUM('PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_PENDING', 'REFUNDED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
    ADD COLUMN `commissionPercent` DECIMAL(5, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `commissionAmount` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `doctorAmount` DECIMAL(10, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `gatewayUrl` VARCHAR(500) NULL,
    ADD COLUMN `expiresAt` DATETIME(3) NULL,
    ADD COLUMN `bankTranId` VARCHAR(100) NULL,
    ADD COLUMN `storeAmount` DECIMAL(10, 2) NULL,
    ADD COLUMN `method` VARCHAR(50) NULL,
    ADD COLUMN `paidAt` DATETIME(3) NULL,
    ADD COLUMN `failureReason` VARCHAR(255) NULL,
    ADD COLUMN `refundAmount` DECIMAL(10, 2) NULL,
    ADD COLUMN `refundReason` VARCHAR(255) NULL,
    ADD COLUMN `refundRefId` VARCHAR(100) NULL,
    ADD COLUMN `refundRequestedAt` DATETIME(3) NULL,
    ADD COLUMN `refundedAt` DATETIME(3) NULL,
    ADD COLUMN `refundAttempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `refundError` VARCHAR(255) NULL;

CREATE INDEX `payments_status_paidAt_idx` ON `payments`(`status`, `paidAt`);

-- The platform's commission on online fees; the newest row is the current rate.
CREATE TABLE `commission_rates` (
    `id` CHAR(36) NOT NULL,
    `percent` DECIMAL(5, 2) NOT NULL,
    `note` VARCHAR(255) NULL,
    `createdById` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `commission_rates_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `commission_rates` ADD CONSTRAINT `commission_rates_createdById_fkey` FOREIGN KEY (`createdById`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
