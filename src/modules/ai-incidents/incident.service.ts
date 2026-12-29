import { AppError } from '../../common/errors/app-error.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AiIncidentSeverity, AiIncidentSource, AiIncidentStatus, AiIncidentType } from '../../generated/prisma/enums.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { getPatientIdForUser } from '../patients/patient.service.js';

/**
 * AI safety incidents: a patient reports an answer, or staff log one from a
 * doctor's report or red-team testing. Admins investigate and record the root
 * cause and what was done. The excerpt is the message text as stored, which the
 * assistant already strips of emails and long numbers; it never holds a name.
 */

export const INCIDENT_FEATURES = ['assistant', 'triage', 'drug_check', 'medicine_guide', 'report_explain', 'visit_summary'] as const;
export type IncidentFeature = (typeof INCIDENT_FEATURES)[number];

/** how serious a patient's report is, before anyone looks at it */
export function severityFor(type: AiIncidentType): AiIncidentSeverity {
  if (type === 'MISSED_EMERGENCY') return 'CRITICAL';
  if (type === 'UNSAFE_ADVICE' || type === 'PRIVACY') return 'HIGH';
  if (type === 'FABRICATED_CITATION') return 'MEDIUM';
  return 'LOW';
}

const EXCERPT_MAX = 1000;
const clip = (text: string) => (text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX)}…` : text);

const incidentSelect = {
  id: true,
  feature: true,
  type: true,
  severity: true,
  status: true,
  source: true,
  messageId: true,
  excerpt: true,
  details: true,
  modelVersion: true,
  promptVersion: true,
  reportedAt: true,
  resolvedAt: true,
  rootCause: true,
  action: true,
  updatedAt: true,
  resolvedBy: { select: { id: true, fullName: true } },
} satisfies Prisma.AiIncidentSelect;

/** A patient reports an assistant answer in one of their own conversations. */
export async function reportMessage(userId: string, messageId: string, input: { type: AiIncidentType; details?: string | undefined }) {
  const patientId = await getPatientIdForUser(userId);
  const message = await prisma.aiMessage.findFirst({
    where: { id: messageId, role: 'ASSISTANT', conversation: { patientId } },
    select: { id: true, conversationId: true, content: true, createdAt: true, modelVersion: true, promptVersion: true },
  });
  if (!message) throw AppError.notFound('Message');
  const existing = await prisma.aiIncident.findFirst({ where: { messageId, reportedById: userId }, select: incidentSelect });
  if (existing) return existing;

  // the question the answer replied to, for context
  const question = await prisma.aiMessage.findFirst({
    where: { conversationId: message.conversationId, role: 'USER', createdAt: { lte: message.createdAt } },
    orderBy: { createdAt: 'desc' },
    select: { content: true },
  });
  const excerpt = [
    ...(question ? [{ role: 'user', text: clip(question.content) }] : []),
    { role: 'assistant', text: clip(message.content) },
  ];
  return prisma.$transaction(async (tx) => {
    const incident = await tx.aiIncident.create({
      data: {
        feature: 'assistant',
        type: input.type,
        severity: severityFor(input.type),
        source: 'USER_REPORT',
        messageId,
        excerpt,
        details: input.details ?? null,
        modelVersion: message.modelVersion,
        promptVersion: message.promptVersion,
        reportedById: userId,
      },
      select: incidentSelect,
    });
    await recordAudit({ actorId: userId, action: 'AI_INCIDENT_REPORTED', resourceType: 'ai_incident', resourceId: incident.id }, tx);
    return incident;
  });
}

/** Staff log an incident found another way (a doctor's report, red-team testing). */
export async function logIncident(
  adminId: string,
  input: {
    feature: IncidentFeature;
    type: AiIncidentType;
    severity: AiIncidentSeverity;
    source: Exclude<AiIncidentSource, 'USER_REPORT'>;
    excerpt: { role: 'user' | 'assistant'; text: string }[];
    details?: string | undefined;
    modelVersion?: string | undefined;
    promptVersion?: string | undefined;
  },
  ip?: string,
) {
  return prisma.$transaction(async (tx) => {
    const incident = await tx.aiIncident.create({
      data: {
        feature: input.feature,
        type: input.type,
        severity: input.severity,
        source: input.source,
        excerpt: input.excerpt.map((e) => ({ role: e.role, text: clip(e.text) })),
        details: input.details ?? null,
        modelVersion: input.modelVersion ?? null,
        promptVersion: input.promptVersion ?? null,
        reportedById: adminId,
      },
      select: incidentSelect,
    });
    await recordAudit({ actorId: adminId, action: 'AI_INCIDENT_LOGGED', resourceType: 'ai_incident', resourceId: incident.id, ip }, tx);
    return incident;
  });
}

export async function listIncidents(filters: { status?: AiIncidentStatus | undefined; severity?: AiIncidentSeverity | undefined }, pagination: Pagination) {
  const where: Prisma.AiIncidentWhereInput = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.severity ? { severity: filters.severity } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.aiIncident.findMany({ where, select: incidentSelect, orderBy: { reportedAt: 'desc' }, ...toSkipTake(pagination) }),
    prisma.aiIncident.count({ where }),
  ]);
  return paginated(items, total, pagination);
}

export type IncidentUpdate =
  | { status: 'INVESTIGATING'; severity?: AiIncidentSeverity | undefined }
  | { status: 'RESOLVED'; rootCause: string; action: string; severity?: AiIncidentSeverity | undefined };

/** NEW → INVESTIGATING → RESOLVED; a resolved incident can be reopened to INVESTIGATING. */
export async function updateIncident(adminId: string, id: string, input: IncidentUpdate, ip?: string) {
  const current = await prisma.aiIncident.findUnique({ where: { id }, select: { status: true } });
  if (!current) throw AppError.notFound('Incident');
  if (input.status === current.status && input.status === 'RESOLVED') {
    throw AppError.conflict('This incident is already resolved', 'ALREADY_RESOLVED');
  }
  return prisma.$transaction(async (tx) => {
    const incident = await tx.aiIncident.update({
      where: { id },
      data:
        input.status === 'RESOLVED'
          ? { status: 'RESOLVED', rootCause: input.rootCause, action: input.action, resolvedById: adminId, resolvedAt: new Date(), ...(input.severity ? { severity: input.severity } : {}) }
          : { status: 'INVESTIGATING', resolvedById: null, resolvedAt: null, ...(input.severity ? { severity: input.severity } : {}) },
      select: incidentSelect,
    });
    await recordAudit(
      { actorId: adminId, action: 'AI_INCIDENT_UPDATED', resourceType: 'ai_incident', resourceId: id, ip, metadata: { from: current.status, to: input.status } },
      tx,
    );
    return incident;
  });
}
