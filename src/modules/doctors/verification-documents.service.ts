import { randomUUID } from 'node:crypto';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import type { VerificationDocumentKind } from '../../generated/prisma/client.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { ALLOWED_TYPES, inspectFile, type AllowedMime } from '../storage/file-inspection.js';
import { maxUploadBytes, storage } from '../storage/storage.js';
import { completeCredentialUploadFor, credentialDownloadUrl, startCredentialUploadFor } from './credential.service.js';

/**
 * The papers an application needs before an admin may approve it:
 * the BMDC certificate (kept on the verification row, with its AI reading),
 * both sides of the national ID card, and, for a doctor who claims to be a
 * specialist, the specialist degree certificate.
 */
export type DocumentKind = 'BMDC_CERTIFICATE' | VerificationDocumentKind;

/** URL segment -> kind, e.g. /documents/nid-front */
export const DOCUMENT_PATHS: Record<string, DocumentKind> = {
  'bmdc-certificate': 'BMDC_CERTIFICATE',
  'nid-front': 'NID_FRONT',
  'nid-back': 'NID_BACK',
  'specialist-degree': 'SPECIALIST_DEGREE',
};

export const DOCUMENT_LABELS: Record<DocumentKind, string> = {
  BMDC_CERTIFICATE: 'BMDC registration certificate',
  NID_FRONT: 'National ID card (front)',
  NID_BACK: 'National ID card (back)',
  SPECIALIST_DEGREE: 'Specialist degree certificate',
};

const RESOURCE = 'doctor_verification';

/** What a verification row needs selected to list its documents. */
export const verificationDocumentsSelect = {
  isSpecialist: true,
  specialistDegree: true,
  documentStatus: true,
  documentMimeType: true,
  documentUploadedAt: true,
  documents: { select: { kind: true, status: true, mimeType: true, uploadedAt: true } },
} as const;

type WithDocuments = {
  isSpecialist: boolean;
  documentStatus: string | null;
  documentMimeType: string | null;
  documentUploadedAt: Date | null;
  documents: { kind: VerificationDocumentKind; status: string; mimeType: string; uploadedAt: Date | null }[];
};

export type DocumentView = {
  kind: DocumentKind;
  label: string;
  required: boolean;
  status: string | null;
  mimeType: string | null;
  uploadedAt: Date | null;
};

/** Every paper this application asks for, uploaded or not, in a fixed order. */
export function documentsOf(v: WithDocuments): DocumentView[] {
  const kinds: DocumentKind[] = ['BMDC_CERTIFICATE', 'NID_FRONT', 'NID_BACK', ...(v.isSpecialist ? (['SPECIALIST_DEGREE'] as const) : [])];
  // a degree uploaded before the claim was dropped is still shown, but not required
  if (!v.isSpecialist && v.documents.some((d) => d.kind === 'SPECIALIST_DEGREE')) kinds.push('SPECIALIST_DEGREE');
  return kinds.map((kind) => {
    if (kind === 'BMDC_CERTIFICATE') {
      return { kind, label: DOCUMENT_LABELS[kind], required: true, status: v.documentStatus, mimeType: v.documentMimeType, uploadedAt: v.documentUploadedAt };
    }
    const d = v.documents.find((x) => x.kind === kind);
    return {
      kind,
      label: DOCUMENT_LABELS[kind],
      required: kind !== 'SPECIALIST_DEGREE' || v.isSpecialist,
      status: d?.status ?? null,
      mimeType: d?.mimeType ?? null,
      uploadedAt: d?.uploadedAt ?? null,
    };
  });
}

/** Required papers that are not uploaded yet. */
export const missingDocuments = (v: WithDocuments): DocumentKind[] =>
  documentsOf(v)
    .filter((d) => d.required && d.status !== 'AVAILABLE')
    .map((d) => d.kind);

async function pendingVerification(doctorId: string) {
  const v = await prisma.doctorVerification.findFirst({ where: { doctorId, status: 'PENDING' }, orderBy: { createdAt: 'desc' } });
  if (!v) throw AppError.conflict('There is no application under review', 'NO_PENDING_APPLICATION');
  return v;
}

export function parseDocumentKind(segment: string): DocumentKind {
  const kind = DOCUMENT_PATHS[segment];
  if (!kind) throw AppError.notFound('Document type');
  return kind;
}

// ─────────────────────────── Upload (doctor, or an admin adding them) ───────────────────────────

export async function startDocumentUpload(
  actorId: string,
  doctorId: string,
  kind: DocumentKind,
  input: { mimeType: AllowedMime; sizeBytes: number },
  ip?: string,
) {
  if (kind === 'BMDC_CERTIFICATE') return startCredentialUploadFor(actorId, doctorId, input, ip);

  const verification = await pendingVerification(doctorId);
  if (kind === 'SPECIALIST_DEGREE' && !verification.isSpecialist) {
    throw AppError.conflict('The application does not claim a specialist degree', 'NOT_A_SPECIALIST');
  }
  const maxBytes = maxUploadBytes();
  if (input.sizeBytes > maxBytes) throw new AppError(413, 'PAYLOAD_TOO_LARGE', `Files must be ${env.MAX_UPLOAD_MB} MB or smaller`);

  const provider = storage();
  const previous = await prisma.verificationDocument.findUnique({ where: { verificationId_kind: { verificationId: verification.id, kind } } });
  if (previous) {
    await provider.remove(previous.key).catch((err) => logger.warn({ err }, 'Could not delete the previous verification file'));
  }
  // Opaque key: no names or ID numbers in storage paths.
  const key = `${env.STORAGE_FOLDER}/credentials/${doctorId}/${randomUUID()}`;
  await prisma.verificationDocument.upsert({
    where: { verificationId_kind: { verificationId: verification.id, kind } },
    create: { verificationId: verification.id, kind, key, status: 'PENDING_UPLOAD', mimeType: input.mimeType },
    update: { key, status: 'PENDING_UPLOAD', mimeType: input.mimeType, uploadedAt: null },
  });
  await recordAudit({ actorId, action: 'VERIFICATION_DOCUMENT_UPLOAD_STARTED', resourceType: RESOURCE, resourceId: verification.id, ip, metadata: { kind } });
  return { verificationId: verification.id, kind, upload: provider.createUpload(key, maxBytes) };
}

export async function completeDocumentUpload(actorId: string, doctorId: string, kind: DocumentKind, ip?: string) {
  if (kind === 'BMDC_CERTIFICATE') {
    const v = await completeCredentialUploadFor(actorId, doctorId, ip);
    return { verificationId: v.verificationId, kind, status: v.documentStatus, mimeType: v.mimeType, uploadedAt: v.uploadedAt };
  }

  const verification = await pendingVerification(doctorId);
  const doc = await prisma.verificationDocument.findUnique({ where: { verificationId_kind: { verificationId: verification.id, kind } } });
  const view = (d: { status: string; mimeType: string; uploadedAt: Date | null }) => ({
    verificationId: verification.id,
    kind,
    status: d.status,
    mimeType: d.mimeType,
    uploadedAt: d.uploadedAt,
  });
  if (doc?.status === 'AVAILABLE') return view(doc);
  if (!doc || doc.status !== 'PENDING_UPLOAD') throw AppError.conflict('Start the upload first', 'UPLOAD_NOT_STARTED');

  const provider = storage();
  const stat = await provider.stat(doc.key);
  if (!stat) throw AppError.conflict('The file has not been uploaded yet', 'UPLOAD_NOT_FOUND');
  const maxBytes = maxUploadBytes();
  const result =
    stat.sizeBytes > maxBytes
      ? ({ ok: false, reason: `The file is larger than ${env.MAX_UPLOAD_MB} MB` } as const)
      : await inspectFile(await provider.read(doc.key), maxBytes);

  if (!result.ok) {
    await provider.remove(doc.key).catch((err) => logger.error({ err }, 'Failed to delete rejected file'));
    await prisma.verificationDocument.update({ where: { id: doc.id }, data: { status: 'REJECTED' } });
    await recordAudit({ actorId, action: 'VERIFICATION_DOCUMENT_REJECTED', resourceType: RESOURCE, resourceId: verification.id, ip, metadata: { kind, reason: result.reason } });
    throw new AppError(422, 'FILE_REJECTED', result.reason);
  }

  const saved = await prisma.verificationDocument.update({
    where: { id: doc.id },
    data: { status: 'AVAILABLE', mimeType: result.mimeType, uploadedAt: new Date() },
  });
  await recordAudit({ actorId, action: 'VERIFICATION_DOCUMENT_UPLOADED', resourceType: RESOURCE, resourceId: verification.id, ip, metadata: { kind, mimeType: result.mimeType } });
  return view(saved);
}

// ─────────────────────────── Admin: open a paper ───────────────────────────

export async function documentDownloadUrl(adminId: string, doctorId: string, kind: DocumentKind, ip?: string) {
  if (kind === 'BMDC_CERTIFICATE') return credentialDownloadUrl(adminId, doctorId, ip);

  // the application under review, else the latest one that has this paper
  const doc =
    (await prisma.verificationDocument.findFirst({
      where: { kind, status: 'AVAILABLE', verification: { doctorId, status: 'PENDING' } },
    })) ??
    (await prisma.verificationDocument.findFirst({
      where: { kind, status: 'AVAILABLE', verification: { doctorId } },
      orderBy: { createdAt: 'desc' },
    }));
  if (!doc) throw AppError.notFound('Document');
  const ext = ALLOWED_TYPES[doc.mimeType as AllowedMime] ?? 'bin';
  const ttl = env.DOWNLOAD_URL_TTL_SECONDS;
  const name = kind.toLowerCase().replace('_', '-');
  const url = storage().downloadUrl(doc.key, ext, ttl, `${name}.${ext}`);
  await recordAudit({ actorId: adminId, action: 'VERIFICATION_DOCUMENT_URL_ISSUED', resourceType: RESOURCE, resourceId: doc.verificationId, ip, metadata: { kind } });
  return { url, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}
