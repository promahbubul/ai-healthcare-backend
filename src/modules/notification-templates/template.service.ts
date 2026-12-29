import { AppError } from '../../common/errors/app-error.js';
import { prisma, type Tx } from '../../database/prisma.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { fill, isRequired, TEMPLATE_CATALOG, unknownVariables } from './template.catalog.js';

type Row = { key: string; titleEn: string; bodyEn: string; titleBn: string | null; bodyBn: string | null; active: boolean };

/** Short cache: notifications are created often, edits are rare. */
const CACHE_TTL_MS = 30_000;
let cache: { at: number; rows: Map<string, Row> } | null = null;

async function rows(): Promise<Map<string, Row>> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.rows;
  const list = await prisma.notificationTemplate.findMany({
    select: { key: true, titleEn: true, bodyEn: true, titleBn: true, bodyBn: true, active: true },
  });
  cache = { at: Date.now(), rows: new Map(list.map((r) => [r.key, r])) };
  return cache.rows;
}

export const clearTemplateCache = () => {
  cache = null;
};

/**
 * The text to send for a notification type: the admin's version when there is one
 * (Bangla for Bangla users when written), otherwise the caller's built-in text.
 * null when an admin switched this type off.
 */
export async function render(
  key: string,
  lang: 'EN' | 'BN',
  fallback: { title: string; body: string },
  vars?: Record<string, string>,
): Promise<{ title: string; body: string } | null> {
  const row = (await rows()).get(key);
  if (!row) return fallback;
  if (!row.active && !isRequired(key)) return null;
  const bn = lang === 'BN' && row.titleBn && row.bodyBn;
  return { title: fill(bn ? row.titleBn! : row.titleEn, vars), body: fill(bn ? row.bodyBn! : row.bodyEn, vars) };
}

/** the user's app language: Bangla when their patient profile says so */
export async function languageOf(db: Pick<Tx, 'patientProfile'>, userId: string): Promise<'EN' | 'BN'> {
  const p = await db.patientProfile.findUnique({ where: { userId }, select: { preferredLanguage: true } });
  return p?.preferredLanguage ?? 'EN';
}

export async function listTemplates() {
  const saved = await prisma.notificationTemplate.findMany({ include: { updatedBy: { select: { id: true, fullName: true } } } });
  const byKey = new Map(saved.map((r) => [r.key, r]));
  return Object.entries(TEMPLATE_CATALOG).map(([key, def]) => {
    const row = byKey.get(key);
    return {
      key,
      name: def.name,
      channel: 'PUSH' as const,
      variables: def.variables ?? [],
      required: isRequired(key),
      titleEn: row?.titleEn ?? def.titleEn,
      bodyEn: row?.bodyEn ?? def.bodyEn,
      titleBn: row?.titleBn ?? null,
      bodyBn: row?.bodyBn ?? null,
      active: row?.active ?? true,
      /** false: the built-in text is in use */
      customized: !!row,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  });
}

export async function saveTemplate(
  adminId: string,
  key: string,
  input: { titleEn: string; bodyEn: string; titleBn?: string | null | undefined; bodyBn?: string | null | undefined; active: boolean; reason: string },
  ip?: string,
) {
  if (!TEMPLATE_CATALOG[key]) throw AppError.notFound('Notification template');
  if (!input.active && isRequired(key)) throw AppError.badRequest('Security notices cannot be switched off');
  if (!!input.titleBn !== !!input.bodyBn) {
    throw AppError.badRequest('Write both the Bangla title and text, or neither', [{ path: 'bodyBn', message: 'Both or neither' }]);
  }
  const unknown = [input.titleEn, input.bodyEn, input.titleBn ?? '', input.bodyBn ?? ''].flatMap((t) => unknownVariables(key, t));
  if (unknown.length) {
    const allowed = TEMPLATE_CATALOG[key]!.variables ?? [];
    throw AppError.badRequest(
      `Unknown placeholder ${[...new Set(unknown)].map((v) => `{{${v}}}`).join(', ')}. ${allowed.length ? `Allowed: ${allowed.map((v) => `{{${v}}}`).join(', ')}` : 'This notification takes none.'}`,
    );
  }
  const data = { titleEn: input.titleEn, bodyEn: input.bodyEn, titleBn: input.titleBn ?? null, bodyBn: input.bodyBn ?? null, active: input.active, updatedById: adminId };
  await prisma.$transaction(async (tx) => {
    await tx.notificationTemplate.upsert({ where: { key }, create: { key, ...data }, update: data });
    await recordAudit(
      { actorId: adminId, action: 'NOTIFICATION_TEMPLATE_CHANGED', resourceType: 'notification_template', resourceId: key, reason: input.reason, ip, metadata: { active: input.active } },
      tx,
    );
  });
  clearTemplateCache();
  return (await listTemplates()).find((t) => t.key === key)!;
}

/** Back to the built-in text. */
export async function resetTemplate(adminId: string, key: string, reason: string, ip?: string) {
  if (!TEMPLATE_CATALOG[key]) throw AppError.notFound('Notification template');
  await prisma.$transaction(async (tx) => {
    await tx.notificationTemplate.deleteMany({ where: { key } });
    await recordAudit({ actorId: adminId, action: 'NOTIFICATION_TEMPLATE_RESET', resourceType: 'notification_template', resourceId: key, reason, ip }, tx);
  });
  clearTemplateCache();
  return (await listTemplates()).find((t) => t.key === key)!;
}
