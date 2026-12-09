import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { Database } from '../src/server/db.js';
import type { Actor } from '../src/server/service.js';
import type { GiftGateway } from '../src/server/workspace-gifts/provider.js';
import { WorkspaceGifts } from '../src/server/workspace-gifts/service.js';
import {
  officeDraftIssues,
  readOfficeRoster,
  rosterIssues,
  type OfficeDraft,
} from '../src/shared/office-gift-draft.js';

const csv = (text: string) => readOfficeRoster(new TextEncoder().encode(text));
const products = Array.from({ length: 11 }, (_, i) => ({
  id: 'CARD' + i,
  name: 'Shop ' + i,
}));
const content = (): OfficeDraft => ({
  title: 'Office party',
  sender: 'Alex',
  note: 'Thank you for this year.',
  face: 5000,
  days: 30,
  products: products.slice(0, 5).map((p) => p.id),
  people: csv('name,method,email\nMaya,print,'),
});

it('preserves quoted names and stable entries until explicitly removed or corrected', () => {
  const people = csv(
    '\uFEFFname,method,email\r\n"Reed, Maya",print,\r\n"Sam ""Sunny"" Gray",email,sam@example.test\r\n"Reed, Maya",print,\r\n',
  );
  expect(people.map((p) => p.name)).toEqual(['Reed, Maya', 'Sam "Sunny" Gray', 'Reed, Maya']);
  expect(new Set(people.map((p) => p.id)).size).toBe(3);
  expect(rosterIssues(people).map((i) => i.length)).toEqual([1, 0, 1]);
  people[0]!.distinctName = people[2]!.distinctName = true;
  expect(rosterIssues(people).flat()).toEqual([]);
  const duplicate = {
    ...people[1]!,
    id: randomUUID(),
    name: 'Another teammate',
  };
  expect(
    rosterIssues([...people, duplicate])
      .flat()
      .filter((x) => x.includes('share this email')),
  ).toHaveLength(2);
  expect(rosterIssues([{ ...duplicate, email: '' }]).flat()[0]).toContain('private email');
  expect(csv('name,method,email\nMaya,print,unneeded@example.test')[0]?.email).toBe('');
  expect(() => csv('name,email\nx,x@example.test')).toThrow('method');
});

it('checks card counts, duplicates and unavailable products against the current catalog', () => {
  for (const n of [0, 1, 2, 5, 10, 11]) {
    const draft = {
      ...content(),
      products: products.slice(0, n).map((p) => p.id),
    };
    expect(officeDraftIssues(draft, products).length === 0).toBe([1, 5, 10].includes(n));
  }
  const draft = content();
  expect(
    officeDraftIssues({ ...draft, products: [...draft.products, draft.products[0]!] }, products).length,
  ).toBeGreaterThan(0);
  expect(officeDraftIssues(draft, products.slice(1)).join()).toContain('CARD0');
});

let fixture: Awaited<ReturnType<typeof startDatabase>>, db: Database, service: WorkspaceGifts;
let owner: Actor, brandId: string, otherBrand: string;
const unavailable = vi.fn(async () => {
  throw Error('Unexpected provider mutation');
});
const catalog = vi.fn(async () => products);
const gateway: GiftGateway = {
  account: 'fixture',
  products: catalog,
  checkout: unavailable,
  payment: unavailable,
  order: unavailable,
  refund: unavailable,
  link: unavailable,
};
beforeAll(async () => {
  fixture = await startDatabase();
  db = new Database(fixture.url);
  const workspaceId = 'office-' + randomUUID();
  owner = {
    workspaceId,
    actorId: 'alex',
    userId: 'alex',
    owner: true,
    kind: 'session',
    brandIds: null,
    scopes: [],
  };
  brandId = randomUUID();
  otherBrand = randomUUID();
  await db.tenant(workspaceId, async (sql) => {
    await sql.query("INSERT INTO workspaces(workspace_id,name) VALUES($1,'Office')", [workspaceId]);
    await sql.query("INSERT INTO brands(workspace_id,id,name) VALUES($1,$2,'Studio'),($1,$3,'Other')", [
      workspaceId,
      brandId,
      otherBrand,
    ]);
  });
  service = new WorkspaceGifts(db, gateway, {
    officeDrafts: true,
    live: false,
    waitMs: null,
    monthlyCap: null,
  });
});
afterAll(async () => {
  await db?.close();
  await fixture?.stop();
});

it('saves, reopens and reviews privately with repeatable writes, scoped reads and no financial or marketing records', async () => {
  const request = {
    brandId,
    id: randomUUID(),
    operationKey: randomUUID(),
    version: 0,
    content: content(),
  };
  const get = { brandId, id: request.id };
  const save = () => service.execute('gifts.saveOfficeDraft', request, owner);
  const forbiddenNote = {
    ...request,
    content: { ...request.content, note: 'Thank you for your referrals.' },
  };
  await expect(service.execute('gifts.saveOfficeDraft', forbiddenNote, owner)).rejects.toThrow('thank-you');
  expect(await Promise.all([save(), save()])).toEqual([
    { id: request.id, version: 1 },
    { id: request.id, version: 1 },
  ]);
  expect(await service.execute('gifts.officeDraft', get, owner)).toEqual({
    id: request.id,
    version: 1,
    content: request.content,
  });
  const loser = {
    ...request,
    operationKey: randomUUID(),
    content: { ...request.content, title: 'Stale edit' },
  };
  await expect(service.execute('gifts.saveOfficeDraft', loser, owner)).rejects.toThrow('changed');
  const revised = {
    ...request,
    version: 1,
    operationKey: randomUUID(),
    content: { ...request.content, sender: 'Alex Gray' },
  };
  expect(await service.execute('gifts.saveOfficeDraft', revised, owner)).toEqual({
    id: request.id,
    version: 2,
  });
  await expect(service.execute('gifts.reviewOfficeDraft', { ...get, version: 1 }, owner)).rejects.toThrow(
    'latest version',
  );
  expect(await service.execute('gifts.reviewOfficeDraft', { ...get, version: 2 }, owner)).toMatchObject({
    issues: [],
  });
  catalog.mockResolvedValueOnce(products.slice(1));
  expect(await service.execute('gifts.reviewOfficeDraft', { ...get, version: 2 }, owner)).toMatchObject({
    issues: [expect.stringContaining('CARD0')],
  });
  await expect(service.execute('gifts.officeDraft', get, { ...owner, owner: false })).rejects.toThrow(
    'access',
  );
  await expect(service.execute('gifts.officeDraft', { ...get, brandId: otherBrand }, owner)).rejects.toThrow(
    'unavailable',
  );
  expect(await service.execute('gifts.officeDrafts', { brandId: otherBrand }, owner)).toEqual({ drafts: [] });
  await expect(
    service.execute('gifts.officeDraft', get, {
      ...owner,
      workspaceId: 'another-office',
    }),
  ).rejects.toThrow('unavailable');
  const live = new WorkspaceGifts(db, gateway, {
    officeDrafts: true,
    live: true,
    waitMs: null,
    monthlyCap: null,
  });
  await expect(live.execute('gifts.officeDraft', get, owner)).rejects.toThrow('unavailable');
  expect(unavailable).not.toHaveBeenCalled();
  await db.brand(owner.workspaceId, brandId, async (sql) => {
    for (const table of [
      'operations',
      'subscribers',
      'subscriber_consent_events',
      'subscriber_outbox',
      'customer_audience_optouts',
    ]) {
      expect((await sql.query('SELECT count(*)::int AS n FROM ' + table)).rows[0].n).toBe(0);
    }
  });
});

it('reads a quoted display name from a BOM-prefixed office email CSV', () => {
  const rows = csv('\uFEFFname,method,email\r\n"Alma, ""Ace""",email,alma.ace@example.test\r\n');
  expect(rows).toMatchObject([{ name: 'Alma, "Ace"', method: 'email', email: 'alma.ace@example.test' }]);
});
