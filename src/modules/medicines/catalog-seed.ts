/**
 * A starter list of common medicines in Bangladesh, so search works in development.
 * Not a complete or authoritative catalog: before launch, import a licensed drug
 * database (for example the DGDA register) instead.
 */
export const STARTER_CATALOG: { generic: string; drugClass: string; brands: [name: string, strength: string, form: string, manufacturer: string][] }[] = [
  { generic: 'Paracetamol', drugClass: 'Analgesic and antipyretic', brands: [['Napa', '500 mg', 'Tablet', 'Beximco'], ['Ace', '500 mg', 'Tablet', 'Square']] },
  { generic: 'Omeprazole', drugClass: 'Proton pump inhibitor', brands: [['Seclo', '20 mg', 'Capsule', 'Square'], ['Losectil', '20 mg', 'Capsule', 'Eskayef']] },
  { generic: 'Esomeprazole', drugClass: 'Proton pump inhibitor', brands: [['Maxpro', '20 mg', 'Tablet', 'Renata'], ['Sergel', '20 mg', 'Capsule', 'Healthcare']] },
  { generic: 'Pantoprazole', drugClass: 'Proton pump inhibitor', brands: [['Pantonix', '20 mg', 'Tablet', 'Incepta']] },
  { generic: 'Aspirin', drugClass: 'Antiplatelet', brands: [['Ecosprin', '75 mg', 'Tablet', 'ACI']] },
  { generic: 'Amoxicillin', drugClass: 'Penicillin antibiotic', brands: [['Moxacil', '500 mg', 'Capsule', 'Square']] },
  { generic: 'Azithromycin', drugClass: 'Macrolide antibiotic', brands: [['Zimax', '500 mg', 'Tablet', 'Square']] },
  { generic: 'Ciprofloxacin', drugClass: 'Fluoroquinolone antibiotic', brands: [['Ciprocin', '500 mg', 'Tablet', 'Square']] },
  { generic: 'Metronidazole', drugClass: 'Antibiotic and antiprotozoal', brands: [['Filmet', '400 mg', 'Tablet', 'Beximco']] },
  { generic: 'Metformin', drugClass: 'Biguanide (diabetes)', brands: [['Comet', '500 mg', 'Tablet', 'Square']] },
  { generic: 'Amlodipine', drugClass: 'Calcium channel blocker', brands: [['Amdocal', '5 mg', 'Tablet', 'Beximco'], ['Camlodin', '5 mg', 'Tablet', 'Square']] },
  { generic: 'Losartan', drugClass: 'Angiotensin receptor blocker', brands: [['Angilock', '50 mg', 'Tablet', 'Square']] },
  { generic: 'Atorvastatin', drugClass: 'Statin', brands: [['Atova', '10 mg', 'Tablet', 'Beximco']] },
  { generic: 'Cetirizine', drugClass: 'Antihistamine', brands: [['Alatrol', '10 mg', 'Tablet', 'Square']] },
  { generic: 'Fexofenadine', drugClass: 'Antihistamine', brands: [['Fexo', '120 mg', 'Tablet', 'Square']] },
  { generic: 'Montelukast', drugClass: 'Leukotriene receptor antagonist', brands: [['Monas', '10 mg', 'Tablet', 'ACME']] },
  { generic: 'Warfarin', drugClass: 'Anticoagulant', brands: [] },
];
