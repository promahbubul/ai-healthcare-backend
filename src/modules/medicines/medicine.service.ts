import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';

/**
 * The medicine catalog: generics (active ingredients) and the brands sold in
 * Bangladesh. Used to search a medicine by brand or generic name; the plain-language
 * guide for one comes from POST /ai/medicines/explain.
 */

const brandSelect = { id: true, name: true, strength: true, form: true, manufacturer: true } as const;
const genericSelect = { id: true, name: true, nameBn: true, drugClass: true } as const;

type BrandRow = { id: string; name: string; strength: string | null; form: string | null; manufacturer: string | null };
const toBrand = (b: BrandRow) => ({ id: b.id, brandName: b.name, strength: b.strength, dosageForm: b.form, manufacturer: b.manufacturer });

const SEARCH_LIMIT = 20;

/** Brands and generics whose name starts with the text (a word inside the name also matches). */
export async function searchMedicines(q: string) {
  const text = q.trim();
  const nameMatch = { OR: [{ name: { startsWith: text } }, { name: { contains: ` ${text}` } }] };
  const [brands, generics] = await Promise.all([
    prisma.medicineBrand.findMany({
      where: nameMatch,
      select: { ...brandSelect, generic: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
      take: SEARCH_LIMIT,
    }),
    prisma.medicineGeneric.findMany({ where: nameMatch, select: genericSelect, orderBy: { name: 'asc' }, take: SEARCH_LIMIT }),
  ]);
  // the generic of every matched brand too, so the patient sees what the brand contains
  const known = new Set(generics.map((g) => g.id));
  const missing = [...new Set(brands.map((b) => b.generic.id))].filter((id) => !known.has(id));
  const extra = missing.length
    ? await prisma.medicineGeneric.findMany({ where: { id: { in: missing } }, select: genericSelect, orderBy: { name: 'asc' } })
    : [];
  return {
    brands: brands.map((b) => ({ ...toBrand(b), generic: b.generic })),
    generics: [...generics, ...extra],
  };
}

export async function getGeneric(id: string) {
  const generic = await prisma.medicineGeneric.findUnique({
    where: { id },
    select: { ...genericSelect, brands: { select: brandSelect, orderBy: { name: 'asc' } } },
  });
  if (!generic) throw AppError.notFound('Medicine');
  const { brands, ...rest } = generic;
  return { generic: rest, commonBrands: brands.map(toBrand) };
}
