/**
 * Fixed checks that run before (and without) the AI: a medicine that matches a
 * recorded allergy, by name or by drug class, and the same medicine listed twice.
 *
 * Like the red-flag list, the class table is a starting point written by an
 * engineer, not a clinical reference. A pharmacist must review and extend it
 * before launch. It knows generic names only; brand names are not recognised.
 */

interface DrugClass {
  id: string;
  /** Words a patient may write as the allergen. */
  allergenTerms: string[];
  /** Generic names in the class (lower case). */
  members: string[];
}

export const DRUG_CLASSES: DrugClass[] = [
  {
    id: 'penicillins',
    allergenTerms: ['penicillin', 'penicillins', 'পেনিসিলিন'],
    members: ['penicillin', 'amoxicillin', 'amoxycillin', 'ampicillin', 'cloxacillin', 'flucloxacillin', 'phenoxymethylpenicillin', 'piperacillin', 'co-amoxiclav', 'amoxiclav'],
  },
  {
    id: 'cephalosporins',
    allergenTerms: ['cephalosporin', 'cephalosporins', 'সেফালোস্পোরিন'],
    members: ['cefixime', 'ceftriaxone', 'cefuroxime', 'cephalexin', 'cefalexin', 'cefradine', 'cephradine', 'cefpodoxime', 'cefotaxime', 'ceftazidime', 'cefepime', 'cefaclor', 'cefadroxil'],
  },
  {
    id: 'sulfonamides',
    allergenTerms: ['sulfa', 'sulpha', 'sulfonamide', 'sulphonamide', 'সালফা'],
    members: ['sulfamethoxazole', 'co-trimoxazole', 'cotrimoxazole', 'sulfasalazine', 'sulfadiazine'],
  },
  {
    id: 'nsaids',
    allergenTerms: ['nsaid', 'nsaids', 'painkiller', 'আইবুপ্রোফেন'],
    members: ['ibuprofen', 'diclofenac', 'naproxen', 'aspirin', 'ketorolac', 'mefenamic acid', 'indomethacin', 'aceclofenac', 'etoricoxib', 'celecoxib', 'piroxicam', 'tolfenamic acid'],
  },
  {
    id: 'macrolides',
    allergenTerms: ['macrolide', 'macrolides'],
    members: ['azithromycin', 'clarithromycin', 'erythromycin'],
  },
  {
    id: 'fluoroquinolones',
    allergenTerms: ['quinolone', 'quinolones', 'fluoroquinolone', 'fluoroquinolones'],
    members: ['ciprofloxacin', 'levofloxacin', 'moxifloxacin', 'ofloxacin', 'norfloxacin'],
  },
  {
    id: 'tetracyclines',
    allergenTerms: ['tetracycline', 'tetracyclines'],
    members: ['tetracycline', 'doxycycline', 'minocycline'],
  },
];

const FORM_WORDS =
  /\b(tab|tabs|tablet|tablets|cap|caps|capsule|capsules|syrup|susp|suspension|inj|injection|cream|ointment|gel|drops?|inhaler|sachet|er|sr|xr|mr|ds|forte|plus)\b/g;

/** "Tab. Amoxicillin 500mg" → "amoxicillin". */
export function normalizeDrugName(name: string): string {
  return name
    .normalize('NFC')
    .toLowerCase()
    .replace(/\d+(\.\d+)?\s*(mg|mcg|µg|g|ml|iu|%|units?)\b/g, ' ')
    .replace(/[.,()/+]/g, ' ')
    .replace(FORM_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classOf(normalized: string): DrugClass | undefined {
  return DRUG_CLASSES.find((c) => c.members.some((m) => normalized === m || normalized.includes(m)));
}

function classesForAllergen(allergen: string): DrugClass[] {
  const a = normalizeDrugName(allergen);
  return DRUG_CLASSES.filter(
    (c) => c.allergenTerms.some((t) => a.includes(t)) || c.members.some((m) => a === m || a.includes(m)),
  );
}

export interface MedicineEntry {
  name: string;
  /** Where it came from: typed in now, the patient's medicine list, or a prescription. */
  origin: 'ENTERED' | 'MY_MEDICATIONS' | 'PRESCRIPTION';
}

export interface AllergyEntry {
  allergen: string;
  reaction: string | null;
  severity: string;
}

export interface RuleFinding {
  type: 'ALLERGY' | 'DUPLICATE';
  severity: 'HIGH' | 'MODERATE';
  medicines: string[];
  allergen?: string;
  /** NAME = the allergen is this medicine; CLASS = it belongs to a class the patient reacts to. */
  match?: 'NAME' | 'CLASS';
  drugClass?: string;
}

export function findAllergyConflicts(medicines: MedicineEntry[], allergies: AllergyEntry[]): RuleFinding[] {
  const out: RuleFinding[] = [];
  for (const allergy of allergies) {
    const allergen = normalizeDrugName(allergy.allergen);
    if (allergen.length < 3) continue;
    const allergenClasses = classesForAllergen(allergy.allergen);
    for (const med of medicines) {
      const name = normalizeDrugName(med.name);
      if (name.length < 3) continue;
      const severity = allergy.severity === 'MILD' ? 'MODERATE' : 'HIGH';
      if (name === allergen || name.includes(allergen) || allergen.includes(name)) {
        out.push({ type: 'ALLERGY', severity, medicines: [med.name], allergen: allergy.allergen, match: 'NAME' });
        continue;
      }
      const medClass = classOf(name);
      if (medClass && allergenClasses.some((c) => c.id === medClass.id)) {
        out.push({ type: 'ALLERGY', severity, medicines: [med.name], allergen: allergy.allergen, match: 'CLASS', drugClass: medClass.id });
      }
    }
  }
  return out;
}

/** The same medicine twice (e.g. typed in and already prescribed): a common cause of double dosing. */
export function findDuplicates(medicines: MedicineEntry[]): RuleFinding[] {
  const byName = new Map<string, MedicineEntry[]>();
  for (const med of medicines) {
    const key = normalizeDrugName(med.name);
    if (key.length < 3) continue;
    byName.set(key, [...(byName.get(key) ?? []), med]);
  }
  return [...byName.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({ type: 'DUPLICATE' as const, severity: 'MODERATE' as const, medicines: [...new Set(group.map((g) => g.name))] }));
}
