import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetMapping, loadMapping, saveMapping } from '../src/client/import-mapping.js';

const brandA = '3f2b8c1e-9a4d-4e7b-8c2a-1d5f6e7a8b90';
const brandB = 'a7c4d2e9-1b6f-4a3c-9e8d-2f0b5c4a7d12';
const headers = ['Private Email Header', 'Secret First', 'Secret Last'];
const mapping = { emailColumn: 0, profileColumns: { firstName: 1, lastName: 2 } };

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('import mapping', () => {
  it('round-trips only for the same header order', async () => {
    await saveMapping(brandA, headers, mapping);
    await expect(loadMapping(brandA, headers)).resolves.toEqual(mapping);
    await expect(loadMapping(brandA, [...headers].reverse())).resolves.toBeNull();
  });

  it('isolates brands', async () => {
    const other = { emailColumn: 2, profileColumns: { firstName: 0 } };
    await saveMapping(brandA, headers, mapping);
    await expect(loadMapping(brandB, headers)).resolves.toBeNull();
    await saveMapping(brandB, headers, other);
    await expect(loadMapping(brandA, headers)).resolves.toEqual(mapping);
    await expect(loadMapping(brandB, headers)).resolves.toEqual(other);
  });

  it('does not store raw headers', async () => {
    await saveMapping(brandA, headers, mapping);
    expect(store.size).toBeGreaterThan(0);
    const stored = JSON.stringify([...store]).toLowerCase();
    for (const header of headers) expect(stored).not.toContain(header.toLowerCase());
  });

  it.each([
    ['duplicate', ['Email', 'Email', 'Last']],
    ['ambiguous', ['Email', ' EMAIL ', 'Last']],
    ['blank', ['Email', '', 'Last']],
    ['whitespace-only', ['Email', '   ', 'Last']],
  ])('refuses to save %s headers', async (_label, invalid) => {
    await expect(saveMapping(brandA, invalid, mapping)).rejects.toThrow('unique');
    expect(store.size).toBe(0);
    await expect(loadMapping(brandA, invalid)).resolves.toBeNull();
  });

  it('rejects conflicts and ignores a tampered preset', async () => {
    await expect(
      saveMapping(brandA, headers, { emailColumn: 0, profileColumns: { firstName: 0 } }),
    ).rejects.toThrow('different');
    await saveMapping(brandA, headers, mapping);
    for (const [key, raw] of store) store.set(key, JSON.stringify({ ...JSON.parse(raw), emailColumn: 101 }));
    expect(await loadMapping(brandA, headers)).toBeNull();
  });

  it('forgets one brand only', async () => {
    await saveMapping(brandA, headers, mapping);
    await saveMapping(brandB, headers, mapping);
    forgetMapping(brandA);
    await expect(loadMapping(brandA, headers)).resolves.toBeNull();
    await expect(loadMapping(brandB, headers)).resolves.toEqual(mapping);
  });

  it('returns null for corrupt JSON', async () => {
    await saveMapping(brandA, headers, mapping);
    expect(store.size).toBeGreaterThan(0);
    for (const key of store.keys()) store.set(key, '{not json');
    await expect(loadMapping(brandA, headers)).resolves.toBeNull();
  });

  it('tolerates blocked storage', async () => {
    const blocked = (): never => {
      throw new Error('SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
    await expect(saveMapping(brandA, headers, mapping)).rejects.toThrow('save');
    await expect(loadMapping(brandA, headers)).resolves.toBeNull();
    expect(() => forgetMapping(brandA)).toThrow('unavailable');
  });
});
