import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { phoneSchema } from '../../common/validation/common.schema.js';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { SchedulingPolicy } from '../scheduling/scheduling.policy.js';

/**
 * Settings an admin can change from the dashboard: how patients reach support
 * and the emergency number the apps show. They are public (GET /config).
 *
 * Rules the server enforces (cancel window, code expiry, upload size) are shown
 * read-only: they come from the code and environment, so they can only change
 * with a deploy, where they are reviewed and tested.
 */
export const EDITABLE = {
  supportEmail: z.email().max(254).nullable(),
  supportPhone: phoneSchema.nullable(),
  /** shown on every emergency screen; 999 is the national emergency number */
  emergencyHotline: z.string().trim().regex(/^[0-9+\- ]{3,20}$/, 'Digits only, e.g. 999'),
} as const;
export type EditableKey = keyof typeof EDITABLE;

const DEFAULTS: { [K in EditableKey]: z.infer<(typeof EDITABLE)[K]> } = {
  supportEmail: null,
  supportPhone: null,
  emergencyHotline: '999',
};

export const updateSettingsSchema = z
  .object({ ...EDITABLE, reason: z.string().trim().min(3).max(500) })
  .partial({ supportEmail: true, supportPhone: true, emergencyHotline: true })
  .strict();

async function editable() {
  const rows = await prisma.systemSetting.findMany({
    where: { key: { in: Object.keys(EDITABLE) } },
    include: { updatedBy: { select: { id: true, fullName: true } } },
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const values = { ...DEFAULTS };
  for (const key of Object.keys(EDITABLE) as EditableKey[]) {
    const row = byKey.get(key);
    if (row) (values as Record<string, unknown>)[key] = row.value;
  }
  const last = rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
  return { values, updatedAt: last?.updatedAt ?? null, updatedBy: last?.updatedBy ?? null };
}

/** Rules the server enforces; changed only by a deploy. */
export function enforcedRules() {
  return {
    cancellationWindowMinutes: SchedulingPolicy.PATIENT_CHANGE_CUTOFF_MINUTES,
    otpExpiryMinutes: env.OTP_TTL_MINUTES,
    maxUploadMb: env.MAX_UPLOAD_MB,
    paymentTimeoutMinutes: env.PAYMENT_TIMEOUT_MINUTES,
  };
}

export async function getSettings() {
  const e = await editable();
  return { ...e.values, readOnly: enforcedRules(), updatedAt: e.updatedAt, updatedBy: e.updatedBy };
}

export async function updateSettings(adminId: string, input: z.infer<typeof updateSettingsSchema>, ip?: string) {
  const { reason, ...changes } = input;
  const keys = Object.keys(changes) as EditableKey[];
  if (!keys.length) throw AppError.badRequest('Nothing to change');
  const before = (await editable()).values;
  await prisma.$transaction(async (tx) => {
    for (const key of keys) {
      const value = changes[key] ?? null;
      await tx.systemSetting.upsert({
        where: { key },
        create: { key, value: value as never, updatedById: adminId },
        update: { value: value as never, updatedById: adminId },
      });
    }
    await recordAudit(
      {
        actorId: adminId,
        action: 'SYSTEM_SETTINGS_CHANGED',
        resourceType: 'system_settings',
        // the changed keys are in the metadata; resourceId holds an id (36 characters at most)
        reason,
        ip,
        metadata: Object.fromEntries(keys.map((k) => [k, { from: before[k], to: changes[k] ?? null }])),
      },
      tx,
    );
  });
  return getSettings();
}

/** Public part, for the apps (GET /config). */
export async function publicSettings() {
  const { values } = await editable();
  return { support: { email: values.supportEmail, phone: values.supportPhone }, emergencyHotline: values.emergencyHotline, ...enforcedRules() };
}
