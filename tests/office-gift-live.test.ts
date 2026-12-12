import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { Database } from '../src/server/db.js';
import { WorkspaceGiftProvider } from '../src/server/workspace-gifts/provider.js';
import { liveOfficeGifts, WorkspaceGifts } from '../src/server/workspace-gifts/service.js';
import { configuredOfficeMail } from '../src/server/workspace-gifts/office-handoff.js';

// D-073: email-only office gifts from an operator-verified brand need no texting registration.
const workspace = 'org_office_live_personal',
  verified = randomUUID(),
  unverified = randomUUID();
let fixture: Awaited<ReturnType<typeof startDatabase>>, db: Database;
beforeAll(async () => {
  fixture = await startDatabase();
  db = new Database(fixture.url);
  await db.tenant(workspace, async (sql) => {
    await sql.query('INSERT INTO workspaces(workspace_id,name) VALUES($1,$2)', [workspace, 'Personal']);
    for (const [id, name] of [[verified, 'Verified owner'], [unverified, 'Unverified owner']])
      await sql.query('INSERT INTO brands(workspace_id,id,name) VALUES($1,$2,$3)', [workspace, id, name]);
  });
});
afterAll(async () => {
  await db?.close();
  await fixture?.stop();
});

type Eligibility = { eligible: boolean; reasons: string[]; brokerRequired: boolean };
function gifts(live: boolean, officeLive = live) {
  const provider = live
    ? new WorkspaceGiftProvider('rk_live_office', 'acct_office', 'PROD_office', true, 'https://example.test')
    : new WorkspaceGiftProvider('rk_test_office', 'acct_office', 'TEST_office', false, 'https://example.test');
  return new WorkspaceGifts(db, provider, {
    live,
    officeLive,
    waitMs: 0,
    monthlyCap: 100_000,
    verifiedBrands: new Set([verified]),
  });
}
async function check(service: WorkspaceGifts, brand: string, office: boolean) {
  const run = (service as unknown as {
    eligibility(sql: unknown, w: string, b: string, lots: [], extra: number, office: boolean): Promise<Eligibility>;
  }).eligibility.bind(service);
  return db.brand(workspace, brand, (sql) => run(sql, workspace, brand, [], 500, office));
}

it('lets live office gifts from a verified brand skip texting registration only', async () => {
  const live = gifts(true);
  const office = await check(live, verified, true);
  expect(office.reasons).not.toContain('registration_required');
  expect(office.reasons).not.toContain('operator_verification_required');
  expect(office.brokerRequired).toBe(false);
  // The payment wait still applies: no credit has been bought yet.
  expect(office.reasons).toContain('cleared_payment_wait');

  for (const result of [await check(live, verified, false), await check(live, unverified, true)]) {
    expect(result.reasons).toContain('registration_required');
    expect(result.reasons).toContain('operator_verification_required');
    expect(result.brokerRequired).toBe(true);
  }
  // Without the production office flag the full check applies.
  expect((await check(gifts(true, false), verified, true)).reasons).toContain('registration_required');
  // Staging behavior is unchanged.
  expect((await check(gifts(false), verified, true)).reasons).toContain('registration_required');
});

it('turns on production office gifts only with live gifting and its own flag', () => {
  const env = { APP_ENV: 'production', FLOCKLETTER_OFFICE_GIFTS: 'live' };
  expect(liveOfficeGifts('production', true, env)).toBe(true);
  expect(liveOfficeGifts('production', false, env)).toBe(false);
  expect(liveOfficeGifts('staging', true, env)).toBe(false);
  expect(liveOfficeGifts('production', true, { APP_ENV: 'production' })).toBe(false);
  expect(liveOfficeGifts('production', true, { ...env, APP_ENV: 'staging' })).toBe(false);
});

it('sends live office email to roster addresses but keeps the staging inbox allowlist', () => {
  const mail = { FLOCKLETTER_OFFICE_GIFT_EMAIL_KEY: 're_office', FLOCKLETTER_OFFICE_GIFT_EMAIL_FROM: 'gifts@example.test' };
  expect(configuredOfficeMail({ ...mail, APP_ENV: 'production' }, true)?.allowed).toBeNull();
  expect(configuredOfficeMail({ ...mail, APP_ENV: 'production' }, false)).toBeUndefined();
  expect(configuredOfficeMail({ FLOCKLETTER_OFFICE_GIFT_EMAIL_KEY: 're_office', APP_ENV: 'production' }, true)).toBeUndefined();
  const staging = configuredOfficeMail(
    { ...mail, APP_ENV: 'staging', FLOCKLETTER_OFFICE_GIFT_TEST_INBOXES: 'one@example.test' },
    false,
  );
  expect([...(staging?.allowed ?? [])]).toEqual(['one@example.test']);
});
