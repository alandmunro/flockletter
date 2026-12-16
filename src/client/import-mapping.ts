import { importProfileFields as FIELDS, type ImportProfileColumns } from '../shared/import-preview.js';

export type Mapping = { emailColumn: number; profileColumns: ImportProfileColumns };

const VERSION = 1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAVE_ERROR = 'We couldn’t save this column mapping. You can still continue your import.';
// Lets a later save or forget cancel a save that is still hashing.
const revisions = new Map<string, number>();

function keyFor(brandId: string): string | null {
  return UUID.test(brandId) ? `csv-header-mapping:${brandId.toLowerCase()}` : null;
}

function nextRevision(key: string): number {
  const revision = (revisions.get(key) ?? 0) + 1;
  revisions.set(key, revision);
  return revision;
}

function validHeaders(headers: string[]): boolean {
  const names = headers.map((header) => header.trim().replace(/\s+/g, ' ').toLowerCase());
  return names.length > 0 && names.every(Boolean) && new Set(names).size === names.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function parseMapping(email: unknown, profiles: unknown, count: number): Mapping | null {
  const used = new Set<number>();
  const claim = (index: unknown): index is number => {
    if (typeof index !== 'number' || !Number.isInteger(index)) return false;
    if (index < 0 || index >= count || used.has(index)) return false;
    used.add(index);
    return true;
  };
  if (!claim(email) || !isRecord(profiles) || !onlyKeys(profiles, FIELDS)) return null;
  const profileColumns: Mapping['profileColumns'] = {};
  for (const field of FIELDS) {
    const index = profiles[field];
    if (index === undefined) continue;
    if (!claim(index)) return null;
    profileColumns[field] = index;
  }
  return { emailColumn: email, profileColumns };
}

async function fingerprint(headers: string[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(headers));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function saveMapping(brandId: string, headers: string[], mapping: Mapping): Promise<void> {
  const key = keyFor(brandId);
  const clean = onlyKeys(mapping, ['emailColumn', 'profileColumns'])
    ? parseMapping(mapping.emailColumn, mapping.profileColumns, headers.length)
    : null;
  if (!validHeaders(headers))
    throw new Error('Use unique, nonblank column headings before saving this mapping.');
  if (!clean) throw new Error('Map each field to a different column before saving.');
  if (!key) throw new Error(SAVE_ERROR);
  const revision = nextRevision(key);
  try {
    const hash = await fingerprint([...headers]);
    if (revisions.get(key) !== revision) return;
    globalThis.localStorage.setItem(key, JSON.stringify({ version: VERSION, fingerprint: hash, ...clean }));
  } catch {
    throw new Error(SAVE_ERROR);
  }
}

export async function loadMapping(brandId: string, headers: string[]): Promise<Mapping | null> {
  const key = keyFor(brandId);
  const snapshot = [...headers];
  if (!key || !validHeaders(snapshot)) return null;
  try {
    const hash = await fingerprint(snapshot);
    const stored: unknown = JSON.parse(globalThis.localStorage.getItem(key) ?? 'null');
    if (!isRecord(stored) || !onlyKeys(stored, ['version', 'fingerprint', 'emailColumn', 'profileColumns']))
      return null;
    if (stored.version !== VERSION || stored.fingerprint !== hash) return null;
    return parseMapping(stored.emailColumn, stored.profileColumns, snapshot.length);
  } catch {
    return null;
  }
}

export function forgetMapping(brandId: string): void {
  const key = keyFor(brandId);
  if (!key) return;
  nextRevision(key);
  try {
    globalThis.localStorage.removeItem(key);
  } catch {
    throw new Error('Browser storage is unavailable.');
  }
}
