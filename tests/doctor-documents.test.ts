import { describe, expect, it } from 'vitest';
import { applySchema } from '../src/modules/doctors/doctor.schema.js';
import { documentsOf, missingDocuments, parseDocumentKind } from '../src/modules/doctors/verification-documents.service.js';

const at = new Date('2026-12-30T10:00:00Z');
const base = { isSpecialist: false, documentStatus: null, documentMimeType: null, documentUploadedAt: null, documents: [] };
const doc = (kind: 'NID_FRONT' | 'NID_BACK' | 'SPECIALIST_DEGREE', status = 'AVAILABLE') => ({ kind, status, mimeType: 'image/jpeg', uploadedAt: at });

describe('application papers', () => {
  it('asks a GP for the BMDC certificate and both sides of the NID', () => {
    expect(documentsOf(base).map((d) => d.kind)).toEqual(['BMDC_CERTIFICATE', 'NID_FRONT', 'NID_BACK']);
    expect(missingDocuments(base)).toEqual(['BMDC_CERTIFICATE', 'NID_FRONT', 'NID_BACK']);
  });

  it('asks a specialist for the degree too', () => {
    expect(missingDocuments({ ...base, isSpecialist: true })).toContain('SPECIALIST_DEGREE');
  });

  it('nothing missing once every paper is in', () => {
    const v = { ...base, isSpecialist: true, documentStatus: 'AVAILABLE', documents: [doc('NID_FRONT'), doc('NID_BACK'), doc('SPECIALIST_DEGREE')] };
    expect(missingDocuments(v)).toEqual([]);
    expect(documentsOf(v).every((d) => d.required && d.status === 'AVAILABLE')).toBe(true);
  });

  it('an upload still in progress or refused does not count', () => {
    const v = { ...base, documentStatus: 'PENDING_UPLOAD', documents: [doc('NID_FRONT', 'REJECTED'), doc('NID_BACK')] };
    expect(missingDocuments(v)).toEqual(['BMDC_CERTIFICATE', 'NID_FRONT']);
  });

  it('a degree from a dropped specialist claim is shown but not required', () => {
    const v = { ...base, documentStatus: 'AVAILABLE', documents: [doc('NID_FRONT'), doc('NID_BACK'), doc('SPECIALIST_DEGREE', 'PENDING_UPLOAD')] };
    expect(documentsOf(v).find((d) => d.kind === 'SPECIALIST_DEGREE')?.required).toBe(false);
    expect(missingDocuments(v)).toEqual([]);
  });

  it('reads the paper from the URL', () => {
    expect(parseDocumentKind('nid-front')).toBe('NID_FRONT');
    expect(parseDocumentKind('specialist-degree')).toBe('SPECIALIST_DEGREE');
    expect(() => parseDocumentKind('passport')).toThrow();
  });
});

describe('applying as a specialist', () => {
  const fields = { registrationNumber: 'A-12345', bio: '', experienceYears: 5, consultationFee: 800, languages: ['BN'], specialtyIds: ['5f1c2a4e-8b7d-4c3a-9e2f-1a2b3c4d5e6f'] };
  it('a specialist must name the degree', () => {
    expect(applySchema.safeParse({ ...fields, isSpecialist: true }).success).toBe(false);
    expect(applySchema.safeParse({ ...fields, isSpecialist: true, specialistDegree: 'FCPS (Medicine)' }).success).toBe(true);
  });
  it('a GP needs no degree', () => {
    const r = applySchema.safeParse(fields);
    expect(r.success && r.data.isSpecialist).toBe(false);
  });
});
