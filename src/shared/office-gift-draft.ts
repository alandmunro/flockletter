import { z } from 'zod';
import { readImportCsv } from './import-preview.js';

export const officeRosterLimit = 1000;
const privateEmail = z.email();
export const repeatedNameIssue =
  'Review this repeated name. Remove a repeat or confirm a different teammate.';
const person = z
  .object({
    id: z.uuid(),
    name: z.string().trim().max(120),
    method: z.enum(['print', 'email']),
    email: z.string().trim().max(254),
    distinctName: z.boolean(),
  })
  .strict();
export const officeDraft = z
  .object({
    title: z.string().trim().min(1).max(100),
    sender: z.string().trim().max(120),
    note: z.string().trim().max(600),
    face: z.number().int().min(1).max(10_000_000),
    days: z.union([z.literal(15), z.literal(30), z.literal(60)]),
    products: z.array(z.string().regex(/^[A-Z0-9]{4,20}$/)).max(10),
    people: z.array(person).max(officeRosterLimit),
  })
  .strict();
export type OfficeDraft = z.infer<typeof officeDraft>;
export type OfficePerson = z.infer<typeof person>;
export type OfficeProduct = { id: string; name: string };
export type SavedOfficeDraft = {
  campaignId?: string | null;
  id: string;
  version: number;
  content: OfficeDraft;
};
export type DraftSummary = { id: string; title: string; version: number };

export function draftWordingIssue(draft: OfficeDraft) {
  // Inspect each field separately so a word split across fields is never matched.
  return [draft.title, draft.sender, draft.note].some((text) =>
    /\b(?:refer(?:s|red|ring|ral|rals)?|kick[ -]?backs?)\b/i.test(text.normalize('NFKC')),
  )
    ? 'Use thank-you wording without referrals or incentives for referrals.'
    : undefined;
}

export function rosterIssues(people: OfficePerson[]) {
  const names = new Map<string, number>();
  const emails = new Set<string>();
  const shared = new Set<string>();
  const nameKey = (p: OfficePerson) => p.name.trim().replace(/\s+/g, ' ').toLowerCase();
  for (const p of people) {
    const name = nameKey(p);
    names.set(name, (names.get(name) ?? 0) + 1);
    const email = p.email.trim().toLowerCase();
    if (p.method === 'email' && email) {
      if (emails.has(email)) shared.add(email);
      emails.add(email);
    }
  }
  return people.map((p) => {
    const issues: string[] = [];
    if (!p.name.trim()) issues.push('Enter a name.');
    if (p.method === 'email' && !privateEmail.safeParse(p.email.trim()).success)
      issues.push('Enter a private email address or choose print.');
    if (p.method === 'email' && shared.has(p.email.trim().toLowerCase()))
      issues.push('Two entries share this email. Correct the address, choose print or remove the repeat.');
    if ((names.get(nameKey(p)) ?? 0) > 1 && !p.distinctName) issues.push(repeatedNameIssue);
    return issues;
  });
}

export function officeDraftIssues(draft: OfficeDraft, catalog: OfficeProduct[]) {
  const issues: string[] = [];
  const wording = draftWordingIssue(draft);
  if (wording) issues.push(wording);
  if (!draft.sender || !draft.note) issues.push('Add the sender and a thank-you note.');
  if (!draft.people.length) issues.push('Add at least one teammate.');
  if (rosterIssues(draft.people).some((row) => row.length))
    issues.push('Resolve the marked staff list entries.');
  const { products } = draft;
  if (
    new Set(products).size !== products.length ||
    !(products.length === 1 || (products.length >= 5 && products.length <= 10))
  )
    issues.push('Choose one gift card or five to ten different cards.');
  const offered = new Set(catalog.map((p) => p.id));
  const missing = products.filter((id) => !offered.has(id));
  if (missing.length) issues.push('Replace unavailable gift cards: ' + missing.join(', ') + '.');
  return issues;
}

export function readOfficeRoster(bytes: Uint8Array): OfficePerson[] {
  const csv = readImportCsv(bytes);
  const headers = csv.headers.map((h) => h.trim().toLowerCase());
  if (!headers.includes('name') || !headers.includes('method') || new Set(headers).size !== headers.length)
    throw Error('Include unique name and method columns, and an email column for email delivery.');
  const rows = csv.rows.filter((row) => row.some((cell) => cell.trim()));
  if (rows.length > officeRosterLimit) throw Error('Use at most 1,000 teammates.');
  return rows.map((row, i) => {
    const cell = (header: string) => row[headers.indexOf(header)]?.trim() ?? '';
    const method = cell('method').toLowerCase();
    if (row.length !== headers.length || (method !== 'print' && method !== 'email'))
      throw Error('Review CSV row ' + (i + 2) + '. Choose print or email and match the header columns.');
    const parsed = person.safeParse({
      id: crypto.randomUUID(),
      name: cell('name'),
      method,
      email: method === 'email' ? cell('email') : '',
      distinctName: false,
    });
    if (!parsed.success) throw Error('Review the field lengths in CSV row ' + (i + 2) + '.');
    return parsed.data;
  });
}

export type OfficeDeliveryState = 'ready' | 'prepared' | 'submitting' | 'unknown' | 'accepted' | 'failed' | 'suppressed';
export type OfficePlan = {
  available: number; required: number; shortfall: number; purchaseFace: number; fee: number; total: number;
  purchaseId?: string; campaignId: string | null; eligible: boolean; brokerRequired: boolean;
  recipients: { id: string; name: string; method: 'print' | 'email'; delivery: OfficeDeliveryState; revision:string|null; state: string }[];
};
export type OfficePrintCard = { name: string; note: string; sender: string; face: number; expires: string; qr: string };
