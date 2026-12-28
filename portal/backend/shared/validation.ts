import crypto from 'node:crypto';
import type { ParsedStudentInput, StudentSessionPayload } from './types.js';

/**
 * Strict backend email regex: accepts @isep.fr addresses and riviere.herve.isep@gmail.com.
 */
export const ALLOWED_EMAIL_REGEX =
  /^(?:[a-z0-9._%+-]+@isep\.fr|riviere\.herve\.isep@gmail\.com)$/i;

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isAllowedEmail(raw: string): boolean {
  const email = normalizeEmail(raw);
  if (email.length === 0 || email.length > 254) return false;
  return ALLOWED_EMAIL_REGEX.test(email);
}

export function normalizeStudentNumber(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

export function studentNumberHint(raw: string): string {
  const normalized = normalizeStudentNumber(raw);
  if (normalized.length <= 2) return '**';
  return `${'*'.repeat(Math.max(2, normalized.length - 2))}${normalized.slice(-2)}`;
}

export function hashStudentNumber(rawStudentNumber: string, secret: string): string {
  const normalized = normalizeStudentNumber(rawStudentNumber);
  return crypto.createHmac('sha256', secret).update(`student-num:${normalized}`).digest('hex');
}

export function verifyStudentNumber(
  rawInput: string,
  storedHashHex: string,
  secret: string,
): boolean {
  const candidateHex = hashStudentNumber(rawInput, secret);
  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(storedHashHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function constantTimeStringEquals(aStr: string, bStr: string): boolean {
  const a = crypto.createHash('sha256').update(aStr).digest();
  const b = crypto.createHash('sha256').update(bStr).digest();
  return crypto.timingSafeEqual(a, b);
}

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%+=_-';

export function generateStrongPassword(length = 16): string {
  const bytes = crypto.randomBytes(length * 2);
  const chars: string[] = [];
  for (let i = 0; i < bytes.length && chars.length < length; i++) {
    const idx = bytes[i]! % PASSWORD_ALPHABET.length;
    chars.push(PASSWORD_ALPHABET[idx]!);
  }
  return chars.join('');
}

export function generateStudentCredentials(username = 'student'): {
  username: string;
  password: string;
  authToken: string;
} {
  const safeUser = username.trim().replace(/[^a-zA-Z0-9._-]/g, '') || 'student';
  const password = generateStrongPassword(16);
  const authToken = crypto.randomBytes(16).toString('hex');
  return { username: safeUser, password, authToken };
}

export function buildDcvUrl(publicIp: string, authToken?: string, sessionName = 'lab'): string {
  return authToken
    ? `https://${publicIp}:8443/?authToken=${authToken}#${sessionName}`
    : `https://${publicIp}:8443`;
}

export function isPortalEffectivelyOpen(
  config: { isOpen: boolean; closesAt: string | null },
  nowMs = Date.now(),
): boolean {
  if (!config.isOpen) return false;
  if (config.closesAt) {
    const closesMs = Date.parse(config.closesAt);
    if (Number.isFinite(closesMs) && nowMs >= closesMs) {
      return false;
    }
  }
  return true;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function base64UrlDecode(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function signStudentToken(
  email: string,
  secret: string,
  ttlSeconds = 6 * 3600,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadObj: StudentSessionPayload = {
    email: normalizeEmail(email),
    iat: now,
    exp: now + ttlSeconds,
  };
  const payload = base64UrlEncode(JSON.stringify(payloadObj));
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyStudentToken(
  token: string,
  secret: string,
): StudentSessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${payload}`)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  try {
    const decoded = JSON.parse(base64UrlDecode(payload)) as Partial<StudentSessionPayload>;
    if (
      typeof decoded.email !== 'string' ||
      typeof decoded.exp !== 'number' ||
      typeof decoded.iat !== 'number'
    ) {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    if (decoded.exp <= now) return null;
    if (!isAllowedEmail(decoded.email)) return null;
    return {
      email: normalizeEmail(decoded.email),
      iat: decoded.iat,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export interface CsvParseResult {
  valid: ParsedStudentInput[];
  errors: Array<{ line: number; raw: string; reason: string }>;
}

/**
 * Parses CSV or pasted rows in format:
 *   email,studentNumber[,fullName]
 * Supports comma, semicolon, or tab delimiters and skips common header rows.
 */
export function parseStudentsCsv(csvText: string): CsvParseResult {
  const lines = csvText.split(/\r?\n/);
  const dedup = new Map<string, ParsedStudentInput>();
  const errors: Array<{ line: number; raw: string; reason: string }> = [];
  let seenNonEmptyRow = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim() ?? '';
    if (rawLine.length === 0 || rawLine.startsWith('#')) continue;

    const delimiter = rawLine.includes(';') ? ';' : rawLine.includes('\t') ? '\t' : ',';
    const cols = rawLine.split(delimiter).map((c) => c.trim().replace(/^["']|["']$/g, ''));

    // Skip header row if detected on the first non-empty line
    if (!seenNonEmptyRow) {
      seenNonEmptyRow = true;
      if (cols[0] && /^(e-?mail|adresse|mail)$/i.test(cols[0])) {
        continue;
      }
    }

    const rawEmail = cols[0] ?? '';
    const rawStudentNumber = cols[1] ?? '';
    const fullName = cols[2]?.trim() || undefined;

    if (!isAllowedEmail(rawEmail)) {
      errors.push({
        line: i + 1,
        raw: rawLine,
        reason: 'Invalid email (must be @isep.fr or riviere.herve.isep@gmail.com)',
      });
      continue;
    }

    const normalizedNum = normalizeStudentNumber(rawStudentNumber);
    if (normalizedNum.length < 3 || normalizedNum.length > 32) {
      errors.push({
        line: i + 1,
        raw: rawLine,
        reason: 'Missing or invalid student number (3 to 32 characters)',
      });
      continue;
    }

    const email = normalizeEmail(rawEmail);
    dedup.set(email, {
      email,
      studentNumber: normalizedNum,
      fullName,
    });
  }

  return {
    valid: Array.from(dedup.values()),
    errors,
  };
}
