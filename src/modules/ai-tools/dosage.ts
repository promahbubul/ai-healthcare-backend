import type { ReplyLanguage } from '../ai/safety.js';

/**
 * Explains the doctor's dosing notation in plain words, by fixed rules.
 * Doses are never rephrased by the AI: a model that turns "1+0+1" into
 * "once a day" can hurt someone. When a pattern is not recognised, the
 * doctor's own words are shown unchanged.
 */

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
export const toLatinDigits = (s: string) => s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
const toBanglaDigits = (s: string) => s.replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)]!);

type Slot = 'MORNING' | 'NOON' | 'EVENING' | 'NIGHT';

const SLOT_NAMES: Record<ReplyLanguage, Record<Slot, string>> = {
  EN: { MORNING: 'morning', NOON: 'afternoon', EVENING: 'evening', NIGHT: 'night' },
  BN: { MORNING: 'সকালে', NOON: 'দুপুরে', EVENING: 'সন্ধ্যায়', NIGHT: 'রাতে' },
};

/** "1", "০", "½", "1/2", "0.5", "1½" → a number. */
function parseAmount(raw: string): number | null {
  const s = toLatinDigits(raw.trim()).replace(/\s+/g, '');
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === '½') return 0.5;
  const mixed = /^(\d+)½$/.exec(s);
  if (mixed) return Number(mixed[1]) + 0.5;
  const frac = /^(\d+)\/(\d+)$/.exec(s);
  if (frac && Number(frac[2]) > 0) return Number(frac[1]) / Number(frac[2]);
  return null;
}

function formatAmount(n: number, lang: ReplyLanguage): string {
  const whole = Math.floor(n);
  const half = n - whole === 0.5;
  if (lang === 'BN') {
    if (half && whole === 0) return 'আধা';
    if (half) return `${toBanglaDigits(String(whole))}টি ও আধা`;
    return `${toBanglaDigits(String(n))}টি`;
  }
  if (half && whole === 0) return 'half';
  if (half) return `${whole} and a half`;
  return String(n);
}

/** "1+0+1", "১-০-১", "½+0+½", "1+1+1+1". Three parts = morning/noon/night; four = morning/noon/evening/night. */
export function parseSlotPattern(text: string): { slot: Slot; amount: number }[] | null {
  const m = /(?:^|[^\d০-৯½/.])([\d০-৯½/.]+(?:\s*[+\-–]\s*[\d০-৯½/.]+){2,3})(?![\d০-৯½/.])/.exec(` ${text} `);
  if (!m) return null;
  const parts = m[1]!.split(/\s*[+\-–]\s*/);
  const amounts = parts.map(parseAmount);
  if (amounts.some((a) => a === null || a > 10)) return null;
  const slots: Slot[] = parts.length === 3 ? ['MORNING', 'NOON', 'NIGHT'] : ['MORNING', 'NOON', 'EVENING', 'NIGHT'];
  return slots.map((slot, i) => ({ slot, amount: amounts[i]! })).filter((s) => s.amount > 0);
}

const ABBREVIATIONS: { pattern: RegExp; EN: string; BN: string }[] = [
  { pattern: /\b(od|qd|once\s+daily|once\s+a\s+day)\b/i, EN: 'once a day', BN: 'দিনে ১ বার' },
  { pattern: /\b(bd|bid|twice\s+daily|twice\s+a\s+day)\b/i, EN: 'twice a day', BN: 'দিনে ২ বার' },
  { pattern: /\b(tds|tid|thrice\s+daily|three\s+times\s+a\s+day)\b/i, EN: 'three times a day', BN: 'দিনে ৩ বার' },
  { pattern: /\b(qds|qid|four\s+times\s+a\s+day)\b/i, EN: 'four times a day', BN: 'দিনে ৪ বার' },
  { pattern: /\b(hs|at\s+bedtime)\b/i, EN: 'at bedtime', BN: 'ঘুমানোর আগে' },
  { pattern: /\b(sos|prn|as\s+needed|when\s+required)\b/i, EN: 'only when needed', BN: 'শুধু প্রয়োজন হলে' },
  { pattern: /\b(stat)\b/i, EN: 'once, straight away', BN: 'এখনই একবার' },
];

const MEAL_HINTS: { pattern: RegExp; EN: string; BN: string }[] = [
  { pattern: /\b(ac|before\s+(meals?|food|eating))\b|খাবারের\s*আগে|খাওয়ার\s*আগে/i, EN: 'before meals', BN: 'খাবারের আগে' },
  { pattern: /\b(pc|after\s+(meals?|food|eating))\b|খাবারের\s*পরে|খাওয়ার\s*পরে/i, EN: 'after meals', BN: 'খাবারের পরে' },
  { pattern: /\b(empty\s+stomach)\b|খালি\s*পেটে/i, EN: 'on an empty stomach', BN: 'খালি পেটে' },
];

export interface DoseInput {
  dosage: string;
  frequency: string;
  duration?: string | null;
  instructions?: string | null;
  route?: string | null;
}

export interface DoseExplanation {
  /** Times of day and how much, when the notation was understood. */
  schedule: { time: Slot; label: string; amount: string }[] | null;
  /** One plain sentence. Built from fixed phrases; falls back to the doctor's words. */
  text: string;
  /** false = shown as the doctor wrote it; the patient should ask if unsure. */
  recognised: boolean;
  /** Exactly what the doctor wrote, always shown alongside. */
  asWritten: { dosage: string; frequency: string; duration: string | null; instructions: string | null };
}

export function explainDose(input: DoseInput, lang: ReplyLanguage): DoseExplanation {
  const asWritten = {
    dosage: input.dosage,
    frequency: input.frequency,
    duration: input.duration ?? null,
    instructions: input.instructions ?? null,
  };
  const combined = `${input.frequency} ${input.dosage}`;
  const slots = parseSlotPattern(input.frequency) ?? parseSlotPattern(input.dosage);
  const meal = MEAL_HINTS.find((h) => h.pattern.test(`${combined} ${input.instructions ?? ''}`));
  const duration = input.duration?.trim() || null;

  const parts: string[] = [];
  let schedule: DoseExplanation['schedule'] = null;
  if (slots && slots.length) {
    // "1+0+1" counts units when the dose is one unit (or not given). With a larger
    // dose ("2 tablets", "10 ml") each 1 is one dose of that size: say the dose.
    const perDose = doseQuantity(input.dosage);
    const amountFor = (n: number) =>
      perDose === null || perDose === 1 ? formatAmount(n, lang) : n === 1 ? input.dosage.trim() : `${formatAmount(n, lang)} × ${input.dosage.trim()}`;
    schedule = slots.map((s) => ({ time: s.slot, label: SLOT_NAMES[lang][s.slot], amount: amountFor(s.amount) }));
    parts.push(
      lang === 'BN'
        ? schedule.map((s) => `${s.label} ${s.amount}`).join(', ')
        : schedule.map((s) => `${s.amount} in the ${s.label}`.replace('in the night', 'at night')).join(', '),
    );
  } else {
    const abbr = ABBREVIATIONS.find((a) => a.pattern.test(combined));
    if (abbr) parts.push(`${input.dosage.trim()}, ${abbr[lang]}`);
  }

  if (!parts.length) {
    return { schedule: null, text: [input.dosage, input.frequency, duration].filter(Boolean).join(' · '), recognised: false, asWritten };
  }
  if (meal) parts.push(meal[lang]);
  if (duration) parts.push(lang === 'BN' ? `${durationBn(duration)} ধরে` : `for ${duration}`);
  return { schedule, text: parts.join(', '), recognised: true, asWritten };
}

/** The number in a dose like "2 tablets" or "১০ ml"; null when there is none or it is itself a slot pattern. */
function doseQuantity(dosage: string): number | null {
  if (parseSlotPattern(dosage)) return null;
  const m = /([\d০-৯]+(?:\.\d+)?|½)/.exec(dosage);
  return m ? parseAmount(m[1]!) : null;
}

function durationBn(duration: string): string {
  return toBanglaDigits(duration)
    .replace(/\bdays?\b/i, 'দিন')
    .replace(/\bweeks?\b/i, 'সপ্তাহ')
    .replace(/\bmonths?\b/i, 'মাস');
}
