import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { applyMigrations } from '../scripts/apply-migrations.mjs';
import { stagingOfficeCoverage } from '../src/server/workspace-gifts/funding.js';
import { WorkspaceGiftProvider } from '../src/server/workspace-gifts/provider.js';
import { lockSandboxReservations } from '../src/server/workspace-gifts/ledger.js';
import { Database } from '../src/server/db.js';

const env = {
  APP_ENV: 'staging',
  FLOCKLETTER_PLATFORM_MODE: 'capture',
  FLOCKLETTER_GIFT_FUNDING_BALANCE_ID: 'DEMO1234',
  FLOCKLETTER_GIFT_FUNDING_BUFFER_CENTS: '500',
};
const gateway = () =>
  new WorkspaceGiftProvider(
    'rk_test_local',
    'acct_local',
    'TEST_local',
    false,
    'https://office.example.test',
  );
const account = {
  id: 'DEMO1234',
  status: 'active',
  method: 'balance',
  usage_permissions: ['api_orders'],
  meta: { currency_code: 'USD', available_cents: 10500, pending_cents: 50000 },
};

it('never installs the verifier outside sandbox capture with a pinned identity and positive buffer', () => {
  const provider = gateway();
  for (const overrides of [
    { APP_ENV: 'production' },
    { FLOCKLETTER_PLATFORM_MODE: 'live' },
    { FLOCKLETTER_GIFT_FUNDING_BALANCE_ID: '' },
    { FLOCKLETTER_GIFT_FUNDING_BUFFER_CENTS: '0' },
    { FLOCKLETTER_GIFT_FUNDING_BUFFER_CENTS: '9007199254740991' },
  ])
    expect(stagingOfficeCoverage(provider, { ...env, ...overrides })).toBeUndefined();
  expect(stagingOfficeCoverage(Object.assign(provider, { live: true }), env)).toBeUndefined();
});

it('requires locked complete inventory and freshly settled USD capacity without exposing lots', async () => {
  const fixture = await startDatabase();
  const root = new pg.Client({ connectionString: fixture.adminUrl });
  const url = new URL(fixture.adminUrl);
  const password = randomBytes(24).toString('hex');
  url.pathname = '/flockletter_staging';
  url.password = password;
  url.username = 'flockletter_staging_migrator';
  const owner = new pg.Client({ connectionString: url.href });
  url.username = 'flockletter_staging_runtime';
  const db = new Database(url.href);
  try {
    await root.connect();
    const routine = 'public.flockletter_staging_office_capacity(boolean)';
    expect((await root.query('SELECT to_regprocedure($1) AS f', [routine])).rows[0].f).toBeNull();
    await root.query(`CREATE ROLE flockletter_staging_migrator LOGIN PASSWORD '${password}'`);
    await root.query(`CREATE ROLE flockletter_staging_runtime LOGIN PASSWORD '${password}'`);
    await root.query('CREATE DATABASE flockletter_staging OWNER flockletter_staging_migrator');
    await owner.connect();
    await applyMigrations(owner, url.username);
    await db.verifyBoundary();
    await expect(
      db.pool.query('SELECT flockletter_retention_control.gift_funding_liability()'),
    ).rejects.toThrow();
    const provider = gateway();
    const read = vi.spyOn(provider, 'officeBalance').mockResolvedValue({ funding_source: account });
    const check = stagingOfficeCoverage(provider, env)!;
    const covered = (additional: number) =>
      db.tenant('org_pilot', async (sql) => {
        await lockSandboxReservations(sql);
        return check(additional, sql);
      });
    expect(await check(500, db.pool)).toBe(false);
    expect(await covered(501)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(await covered(500)).toBe(true);
    for (const delta of [
      { id: 'OTHER123' },
      { status: 'closed' },
      { usage_permissions: [] },
      { meta: { ...account.meta, available_cents: 10499 } },
      { meta: { ...account.meta, currency_code: 'CAD' } },
    ]) {
      read.mockResolvedValueOnce({ funding_source: { ...account, ...delta } });
      expect(await covered(0)).toBe(false);
    }
    await owner.query(
      "INSERT INTO flockletter_retention_control.gift_funding_lots VALUES ('org_other','lot','v1',9501,NULL)",
    );
    await expect(covered(500)).rejects.toThrow('gift_funding_inventory_unverified');
    await owner.query(
      "UPDATE flockletter_retention_control.gift_funding_lots SET expected_lots=1 WHERE workspace_id=''",
    );
    expect(await covered(500)).toBe(false);
    expect(await covered(0)).toBe(true);
    await owner.query(
      "UPDATE flockletter_retention_control.gift_funding_lots SET reserved_cents=10001 WHERE workspace_id='org_other'",
    );
    expect(await covered(0)).toBe(false);
    await owner.query(await readFile('migrations/rollback/057_staging_office_capacity.down.sql', 'utf8'));
    await expect(covered(0)).rejects.toThrow();
  } finally {
    await db.close();
    await owner.end();
    await root.end();
    await fixture.stop();
  }
});
