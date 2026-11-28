// Shared display-name and room-code rules.
//
// These checks run in the browser for immediate feedback and again on the
// server, which is the authority. Names are deliberately conservative:
// ASCII letters/numbers only, no spaces or symbols, and common evasions of the
// banned list are collapsed before the check.

export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 20;

export const ROOM_CODE_LENGTH = 6;
/** 0/O and 1/I are intentionally absent so codes can be read aloud. */
export const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export type DisplayNameIssue =
  | 'empty'
  | 'too_short'
  | 'too_long'
  | 'charset'
  | 'missing_letter'
  | 'reserved'
  | 'blocked';

export interface DisplayNameResult {
  ok: boolean;
  name: string;
  issue?: DisplayNameIssue;
  message: string;
}

const NAME_CHARS = /^[A-Za-z0-9]+$/;
const HAS_LETTER = /[A-Za-z]/;

/**
 * Terms that must not appear in a display name. This includes the owner's list
 * plus common leetspeak/obfuscation spellings. Longer terms match anywhere in
 * the name; three-letter terms are anchored to the start so ordinary names such
 * as Ash, Cass and Class remain usable. The server repeats this check.
 */
const BANNED_TERMS = [
  'fuck',
  'fuk',
  'fck',
  'fack',
  'fock',
  'fcuk',
  'phuck',
  'phuk',
  'fuq',
  'fux',
  'suck',
  'suc',
  'dick',
  'dik',
  'dicc',
  'sex',
  'sexy',
  'hot',
  'horny',
  'ass',
  'kill',
  'murder',
  'rape',
  'rapist',
  'love',
  'shit',
  'bitch',
  'slut',
  'whore',
  'cock',
  'penis',
  'vagina',
  'boob',
  'tits',
  'cum',
  'porn',
  'nude',
  'naked',
  'nazi',
  'nigger',
  'nigga',
  'faggot',
  'retard',
  'suicide',
  'molest',
  'pedo',
];

const RESERVED_NAMES = new Set([
  'solo',
  'host',
  'admin',
  'system',
  'official',
  'support',
  'mod',
  'moderator',
  'everyone',
  'nobody',
  'you',
  'dj',
]);

const LEET: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '2': 'z',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '6': 'g',
  '7': 't',
  '8': 'b',
  '9': 'g',
};

function normalizeForCheck(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[0-9]/g, (digit) => LEET[digit] ?? digit);
}

/**
 * Squash a stretched spelling ("hooost") for the reserved-name check. Banned
 * terms use a repeat-aware pattern instead, so a name like "Bob" is never
 * mistaken for "boob".
 */
function collapseRuns(value: string): string {
  return value.replace(/(.)\1+/g, '$1');
}

/**
 * Build a pattern that lets any letter stretch ("fuuuck") while still
 * requiring every letter in the term, and still requiring a double letter to
 * stay doubled ("boob" must not collapse into "bob"). Three-letter terms are
 * anchored to the start of the name so "Cass", "Class" and "Ash" stay usable;
 * a name such as "assman" or "sexy" is still caught.
 */
function bannedPattern(term: string): RegExp {
  let source = '';
  for (let index = 0; index < term.length; index += 1) {
    const char = term[index]!;
    let run = 1;
    while (term[index + run] === char) run += 1;
    source += run > 1 ? `${char}{${run},}` : `${char}+`;
    index += run - 1;
  }
  return new RegExp(`${term.length <= 3 ? '^' : ''}${source}`);
}

const BANNED_PATTERNS = BANNED_TERMS.map(bannedPattern);

function containsBannedTerm(value: string): boolean {
  const normalized = normalizeForCheck(value);
  return BANNED_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** Validate and normalize a public room display name. */
export function validateDisplayName(value: unknown): DisplayNameResult {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) {
    return {
      ok: false,
      name: '',
      issue: 'empty',
      message: `Use ${DISPLAY_NAME_MIN}–${DISPLAY_NAME_MAX} letters or numbers.`,
    };
  }
  if (name.length < DISPLAY_NAME_MIN) {
    return {
      ok: false,
      name,
      issue: 'too_short',
      message: `Use at least ${DISPLAY_NAME_MIN} characters.`,
    };
  }
  if (name.length > DISPLAY_NAME_MAX) {
    return {
      ok: false,
      name,
      issue: 'too_long',
      message: `Use at most ${DISPLAY_NAME_MAX} characters.`,
    };
  }
  if (!NAME_CHARS.test(name)) {
    return {
      ok: false,
      name,
      issue: 'charset',
      message: 'Use letters and numbers only — no spaces or symbols.',
    };
  }
  if (!HAS_LETTER.test(name)) {
    return {
      ok: false,
      name,
      issue: 'missing_letter',
      message: 'Add at least one letter to your name.',
    };
  }
  if (
    RESERVED_NAMES.has(normalizeForCheck(name)) ||
    RESERVED_NAMES.has(collapseRuns(normalizeForCheck(name)))
  ) {
    return {
      ok: false,
      name,
      issue: 'reserved',
      message: 'That name is reserved. Try another.',
    };
  }
  if (containsBannedTerm(name)) {
    return {
      ok: false,
      name,
      issue: 'blocked',
      message: 'That name is not allowed. Try another.',
    };
  }
  return { ok: true, name, message: '' };
}

/**
 * Normalize a room code typed or pasted by a person. Returns null when it
 * cannot be a valid code. The server still validates independently.
 */
export function normalizeRoomCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (code.length !== ROOM_CODE_LENGTH) return null;
  for (const char of code) {
    if (!ROOM_CODE_ALPHABET.includes(char)) return null;
  }
  return code;
}

/** Same-code comparison without revealing which character differed. */
export function roomCodesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
