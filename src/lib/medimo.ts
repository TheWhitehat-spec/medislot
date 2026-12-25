// Medimo's conversation rules: pure functions, no network. What the patient tells Medimo
// stays on the page until they agree to be registered.

/** Medimo asks this before offering a doctor: two of the doctors are specialists. */
export const CONCERNS = { heart: 'Heart problem', lungs: 'Lung problem', general: 'Neither' } as const;
export type Concern = keyof typeof CONCERNS;
export const isConcern = (v: unknown): v is Concern => typeof v === 'string' && Object.hasOwn(CONCERNS, v);

export type Field = 'name' | 'email' | 'issue' | 'concern' | 'doctor' | 'time';
export interface Doctor {
  id: string;
  name: string;
  specialty: string;
}

/** 'YYYY-MM-DD' to that day's free times (ISO). `null` = the day is over, `[]` = fully booked. */
export type SlotsByDay = Record<string, string[] | null>;
export interface OpenDoctor extends Doctor {
  times: SlotsByDay;
}
export const hasTimes = (d: OpenDoctor) => Object.values(d.times).some((day) => day?.length);

const EMAIL = /[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}/i;

export function readEmail(text: string): string | null {
  return text.match(EMAIL)?.[0].replace(/[.,;:]+$/, '').toLowerCase() ?? null;
}

/** "Hi, my name is asha rao." -> "asha rao" */
export function readName(text: string): string | null {
  const name = text
    .replace(EMAIL, '')
    .replace(/^\s*(hi|hello|hey|namaste)\b[\s,!.]*/i, '')
    .replace(/^\s*(my name is|my name's|i am|i'm|i’m|this is|it's|it’s)\s+/i, '')
    .replace(/[\s,.!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return name.length >= 2 && name.length <= 120 && /\p{L}/u.test(name) ? name : null;
}

/** Match typed text to a doctor by name or specialty; null when it fits none, or more than one. */
export function readDoctor(text: string, doctors: readonly Doctor[]): Doctor | null {
  const words = text.toLowerCase().replace(/\bdr\.?\b|\bdoctor\b/g, ' ').split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
  const hits = doctors.filter((d) => words.some((w) => `${d.name} ${d.specialty}`.toLowerCase().split(/[^\p{L}]+/u).includes(w)));
  return hits.length === 1 ? hits[0]! : null;
}

export const firstName = (name: string) => name.split(' ')[0]!;

// Deliberately broad: a false alarm costs one tap, a miss could cost much more. This is a prompt to
// seek help, never a diagnosis.
const EMERGENCY =
  /chest (pain|tight|pressure)|heart attack|can(no|')?t breathe|cannot breathe|can’t breathe|(trouble|difficulty|struggling) breathing|short(ness)? of breath|stroke|face droop|slurred|unconscious|passed out|not waking|seizure|convuls|(heavy|severe|won'?t stop|won’t stop) bleeding|bleeding (heavily|a lot|won'?t stop)|cough(ing)? (up )?blood|vomit(ing)? blood|overdose|poison|severe (burn|allerg)|anaphyla|snake ?bite/i;
const CRISIS = /suicid|kill (myself|me)|end my life|want to die|hurt(ing)? myself|self[- ]?harm/i;

export function urgency(text: string): 'crisis' | 'emergency' | null {
  return CRISIS.test(text) ? 'crisis' : EMERGENCY.test(text) ? 'emergency' : null;
}
