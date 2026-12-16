import { studioFixtureImage } from '../scripts/studio-fixture-image.js';
import { defaultDesign, type SignupDesign } from '../src/shared/signup-design.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { Database, type Sql } from '../src/server/db.js';
import { CommandService, type Actor } from '../src/server/service.js';
import {
  CustomerAudience,
  customerPreferences,
  createCustomerOptOut,
  redeemCustomerOptOut,
  productionConsentEligible,
  productionConsentEligibleBatch,
} from '../src/server/customer-audience/service.js';
import type { AudienceSettingsView } from '../src/shared/customer-audience.js';
import { makeAudienceConnection } from './helpers/audience-connection.js';
import { authorize } from '../src/server/service.js';
import { recordRestoredErasure } from './helpers/restored-erasure.js';

let fixture: Awaited<ReturnType<typeof startDatabase>>, db: Database;
beforeAll(async () => {
  fixture = await startDatabase();
  db = new Database(fixture.url);
});
afterAll(async () => {
  await db?.close();
  await fixture?.stop();
});
async function setup(limit = 250) {
  const workspace = 'org_' + randomUUID().replaceAll('-', ''),
    owner: Actor = {
      workspaceId: workspace,
      userId: 'user_owner',
      actorId: 'user:owner',
      owner: true,
      kind: 'session',
      scopes: ['read'],
      brandIds: null,
    };
  const core = new CommandService(db);
  await core.execute(
    'workspace.initialize',
    { operationKey: randomUUID(), name: 'Owner shop', brandName: 'Alpine' },
    owner,
  );
  const brand = ((await core.execute('workspace.get', {}, owner)) as { brands: { id: string }[] }).brands[0]!
    .id;
  const customer = new CustomerAudience(db, {
    mode: 'exercise',
    origin: 'https://mail.example.test',
    checkOwner: async () => true,
    contactLimit: async () => limit,
  });
  await customer.execute(
    'audienceOnboarding.configure',
    {
      operationKey: randomUUID(),
      brandId: brand,
      enabled: true,
      purpose: 'shop_news',
      policyVersion: 'v1',
      consentText: 'Send me occasional news from the Alpine shop. I can unsubscribe anytime.',
      sourceDomain: 'shop.example.test',
    },
    owner,
  );
  return {
    workspace,
    owner,
    brand,
    customer,
    settings: () =>
      customer.execute(
        'audienceOnboarding.status',
        { brandId: brand },
        owner,
      ) as Promise<AudienceSettingsView>,
  };
}
it('uses only the selected brand’s saved image in an imported subscriber’s confirmation', async () => {
  const a = await setup();
  const otherBrand = randomUUID();
  await db.tenant(a.workspace, sql => sql.query('INSERT INTO brands(workspace_id,id,name) VALUES($1,$2,$3)',
    [a.workspace, otherBrand, 'Another brand']));
  const core = new CommandService(db);
  const bytes = (await studioFixtureImage('#773344')).toString('base64');
  const upload = async (brandId:string) => (await core.execute('asset.uploadBatch', {operationKey:randomUUID(), brandId,
    files:[{itemKey:randomUUID(),name:'hero.png',base64:bytes}]}, a.owner) as {results:{asset:{id:string}}[]}).results[0]!.asset.id;
  const save = (design:SignupDesign, expectedRevision:number) => a.customer.execute('audienceOnboarding.saveDesign',
    {operationKey:randomUUID(), brandId:a.brand, design, expectedRevision}, a.owner);
  const other = await upload(otherBrand), photoId = await upload(a.brand);
  await expect(save({...defaultDesign,confirmation:{photoId:other}},0)).rejects.toMatchObject({code:'confirmation_photo_unavailable'});
  const confirmation = {subject:'Confirm your Alpine news', heading:'Welcome to Alpine', photoId};
  await save({...defaultDesign,confirmation},0);
  await save({...defaultDesign,displayName:'Alpine Studio'},1);
  expect((await a.settings()).design?.confirmation).toEqual(confirmation);
  const token = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  expect((await a.customer.publicConfirmationPhoto(token)).bytes.toString('base64')).toBe(bytes);
  const imported = await a.customer.execute('audienceOnboarding.import',delegatedImport(a.brand),a.owner) as {rows:{subscriberId:string}[]};
  const {id} = await a.customer.execute('audienceOnboarding.requestConfirmation',{brandId:a.brand,operationKey:randomUUID(),
    subscriberId:imported.rows[0]!.subscriberId},a.owner) as {id:string};
  const captured = await a.customer.execute('audienceOnboarding.confirmation',{brandId:a.brand,id},a.owner) as {subject:string;html:string;text:string};
  expect(captured.subject).toBe(confirmation.subject);
  expect(captured.html).toContain('Welcome to Alpine');
  expect(captured.html).toContain('src="data:image/png;base64,' + bytes + '"');
  expect(captured.html).not.toContain('src="cid:');
  expect(captured.text).toContain('/confirm?t=');
  await save({...defaultDesign,confirmation:{}},2);
  await expect(a.customer.publicConfirmationPhoto(token)).rejects.toMatchObject({code:'link_unavailable'});
});
it('imports real-domain addresses as pending, reports all rows, preserves suppression and replays exactly', async () => {
  const a = await setup();
  const existing = randomUUID();
  await db.brand(a.workspace, a.brand, (sql) =>
    sql.query(
      "INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state) VALUES($1,$2,$3,'stopped@realshop.com','complained')",
      [a.workspace, a.brand, existing],
    ),
  );
  const input = {
    brandId: a.brand,
    operationKey: randomUUID(),
    csvBase64: Buffer.from(
      'email\nreader@realshop.com\nreader@realshop.com\nstopped@realshop.com\ninvalid',
    ).toString('base64'),
    emailColumn: 0,
    permissionAffirmed: true,
    source: 'Newsletter migration with permission',
  };
  const result = (await a.customer.execute('audienceOnboarding.import', input, a.owner)) as {
    rows: { outcome: string }[];
  };
  expect(result.rows.map((r) => r.outcome)).toEqual([
    'pending_added',
    'duplicate',
    'kept_complained',
    'invalid_email',
  ]);
  expect(await a.customer.execute('audienceOnboarding.import', input, a.owner)).toEqual(result);
  const saved = (await a.settings()).imports[0]!;
  expect(
    await a.customer.execute('audienceOnboarding.importResult', { brandId: a.brand, id: saved.id }, a.owner),
  ).toEqual(result);
  await expect(
    a.customer.execute('audienceOnboarding.import', { ...input, source: 'Different permission' }, a.owner),
  ).rejects.toMatchObject({ code: 'operation_conflict' });
  expect(await a.settings()).toMatchObject({ trackingEnabled: false, messages: [] });
});
it('imports mapped profiles, reports invalid dates, and leaves phone consent untouched', async () => {
  const a = await setup();
  const input = {
    brandId: a.brand, operationKey: randomUUID(), emailColumn: 0,
    profileColumns: { firstName: 1, lastName: 2, phone: 3, birthday: 4, anniversary: 5 },
    csvBase64: Buffer.from([
      'email,first,last,phone,birthday,anniversary',
      'reader@realshop.com,Pat,Lee,(212) 555-0199,02-29,2020-02-29',
      'invalid-date@realshop.com,Pat,Lee,,04-31,',
    ].join('\n')).toString('base64'),
    permissionAffirmed: true, source: 'Newsletter migration with permission',
  };
  const result = await a.customer.execute('audienceOnboarding.import', input, a.owner);
  expect(result).toMatchObject({ rows: [{ outcome: 'pending_added' }, { outcome: 'invalid_date' }] });
  expect(await a.customer.execute('audienceOnboarding.import', input, a.owner)).toEqual(result);
  await db.brand(a.workspace, a.brand, async sql => {
    const person = await sql.query(`SELECT s.first_name,s.last_name,s.state,c.phone_e164
      FROM subscribers s JOIN sms_contact_subscribers l ON l.subscriber_id=s.id
      JOIN sms_contacts c ON c.id=l.contact_id`);
    expect(person.rows).toEqual([{ first_name: 'Pat', last_name: 'Lee', state: 'pending', phone_e164: '+12125550199' }]);
    expect((await sql.query('SELECT type,month,day,year FROM contact_dates ORDER BY type')).rows).toEqual([
      { type: 'anniversary', month: 2, day: 29, year: 2020 }, { type: 'birthday', month: 2, day: 29, year: null },
    ]);
    expect((await sql.query('SELECT FROM sms_consents')).rowCount).toBe(0);
  });
});

it('resumes a queued CSV import once, then clears the stored input', async () => {
  const a = await setup();
  const input = {
    brandId: a.brand, operationKey: randomUUID(), emailColumn: 0,
    csvBase64: Buffer.from('email\nreader@realshop.com').toString('base64'),
    permissionAffirmed: true, source: 'Newsletter migration with permission',
  };
  const job = await a.customer.execute('audienceOnboarding.queueImport', input, a.owner) as { id: string; state: string };
  expect(job.state).toBe('queued');
  expect(await a.customer.execute('audienceOnboarding.queueImport', input, a.owner)).toEqual(job);
  await expect(a.customer.execute('audienceOnboarding.queueImport', { ...input, operationKey: randomUUID() }, a.owner))
    .rejects.toMatchObject({ code: 'import_in_progress' });
  expect((await db.brand(a.workspace, a.brand, sql => sql.query('SELECT FROM subscribers'))).rowCount).toBe(0);
  await Promise.all([a.customer.tickImport(a.workspace, a.brand), a.customer.tickImport(a.workspace, a.brand)]);
  expect(await a.customer.execute('audienceOnboarding.importJob', { brandId: a.brand, id: job.id }, a.owner))
    .toMatchObject({ state: 'complete', result: { rows: [{ outcome: 'pending_added' }] } });
  expect((await db.brand(a.workspace, a.brand, sql => sql.query('SELECT state,input FROM customer_audience_import_jobs'))).rows)
    .toEqual([{ state: 'complete', input: null }]);
  expect((await a.settings()).imports).toHaveLength(1);
  const revokedJob = await a.customer.execute('audienceOnboarding.queueImport', {
    ...input, operationKey: randomUUID(), csvBase64: Buffer.from('email\nrevoked@realshop.com').toString('base64'),
  }, a.owner) as { id: string };
  a.customer.options.checkOwner = async () => false;
  await a.customer.tickImport(a.workspace, a.brand);
  a.customer.options.checkOwner = async () => true;
  expect(await a.customer.execute('audienceOnboarding.importJob', { brandId: a.brand, id: revokedJob.id }, a.owner))
    .toMatchObject({ state: 'failed', errorCode: 'owner_required' });
  expect((await db.brand(a.workspace, a.brand, sql => sql.query('SELECT state,input FROM customer_audience_import_jobs WHERE id=$1', [revokedJob.id]))).rows)
    .toEqual([{ state: 'failed', input: null }]);
});

it('uses separate brand-scoped preference links and preserves suppression', async () => {
  const a = await setup();
  const core = new CommandService(db, undefined, async () => true);
  const group = await core.execute('segment.create', {
    operationKey: randomUUID(), brandId: a.brand, name: 'Shop updates', subscriberSelectable: true,
  }, a.owner) as { id: string };
  const id = randomUUID();
  const links = await db.brand(a.workspace, a.brand, async sql => {
    await sql.query(`INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state)
      VALUES($1,$2,$3,'reader@realshop.com','confirmed')`, [a.workspace, a.brand, id]);
    return createCustomerOptOut(sql, a.workspace, a.brand, id, 'https://mail.example.test');
  });
  const token = new URL(links.preferencesUrl!).searchParams.get('t')!;
  const optOut = new URL(links.url).searchParams.get('t')!;
  expect(await customerPreferences(db, optOut)).toBeUndefined();
  await redeemCustomerOptOut(db, token);
  await expect(core.execute('segment.members', {
    operationKey: randomUUID(), brandId: a.brand, segmentId: group.id, action: 'add', emails: ['reader@realshop.com'],
  }, a.owner)).rejects.toMatchObject({ code: 'subscriber_managed_group' });
  const view = await customerPreferences(db, token);
  expect(view).toMatchObject({ brand: 'Alpine', groups: [{ id: group.id, name: 'Shop updates', selected: false }] });
  if (!view) throw Error('Missing preferences');
  expect(await customerPreferences(db, token, { groups: [group.id], version: view.version, unsubscribe: false })).toEqual({ saved: true });
  await expect(customerPreferences(db, token, { groups: [], version: view.version, unsubscribe: false }))
    .rejects.toMatchObject({ code: 'preferences_changed' });
  const current = await customerPreferences(db, token);
  if (!current) throw Error('Missing preferences');
  expect(current.groups[0]?.selected).toBe(true);
  expect(await customerPreferences(db, token, { groups: [], version: current.version, unsubscribe: false })).toEqual({ saved: true });
  await db.brand(a.workspace, a.brand, sql =>
    sql.query("UPDATE customer_audience_optouts SET created_at=now()-interval '31 days'"));
  expect(await customerPreferences(db, token)).toBeUndefined();
  await redeemCustomerOptOut(db, optOut);
  expect(await customerPreferences(db, token)).toBeUndefined();
  expect((await db.brand(a.workspace, a.brand, sql => sql.query('SELECT state FROM subscribers'))).rows)
    .toEqual([{ state: 'unsubscribed' }]);
});

it('shares unique contact capacity across brands and safely handles simultaneous final slots', async () => {
  const a = await setup(1);
  const core = new CommandService(db);
  // Create the second brand through the database fixture because preparation mode intentionally permits one brand.
  const second = randomUUID();
  await db.tenant(a.workspace, (sql) =>
    sql.query('INSERT INTO brands(workspace_id,id,name) VALUES($1,$2,$3)', [
      a.workspace,
      second,
      'Second brand',
    ]),
  );
  const apply = (brand: string, email: string) =>
    a.customer.execute(
      'audienceOnboarding.import',
      {
        brandId: brand,
        operationKey: randomUUID(),
        csvBase64: Buffer.from('email\n' + email).toString('base64'),
        emailColumn: 0,
        permissionAffirmed: true,
        source: 'Authorized source',
      },
      a.owner,
    ) as Promise<{ rows: { outcome: string }[] }>;
  const results = await Promise.all([apply(a.brand, 'one@domain.com'), apply(second, 'two@domain.com')]);
  expect(results.flatMap((r) => r.rows.map((row) => row.outcome)).sort()).toEqual([
    'contact_limit',
    'pending_added',
  ]);
  const email = await db.brand(
    a.workspace,
    a.brand,
    async (sql) =>
      (await sql.query<{ email_normalized: string }>('SELECT email_normalized FROM subscribers')).rows[0]
        ?.email_normalized,
  );
  const source = email ? a.brand : second,
    target = email ? second : a.brand,
    address = email ?? 'two@domain.com';
  expect((await apply(target, address)).rows[0]?.outcome).toBe('pending_added');
  expect(await core.execute('audience.summary', { brandId: source }, a.owner)).toMatchObject({ total: 1 });
});
it('captures signup, confirms using the same token path, and never treats the exercise as production consent', async () => {
  const a = await setup(),
    form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  expect(await a.customer.publicForm(form)).toMatchObject({ mode: 'exercise', policyVersion: 'v1' });
  await a.customer.publicSignup(form, {
    email: 'reader@realshop.com',
    consentAffirmed: true,
    policyVersion: 'v1',
  });
  const message = (await a.settings()).messages[0]!;
  const captured = (await a.customer.execute(
    'audienceOnboarding.confirmation',
    { brandId: a.brand, id: message.id },
    a.owner,
  )) as { confirmationUrl: string; unsubscribeUrl: string };
  const token = new URL(captured.confirmationUrl).searchParams.get('t')!;
  expect(await a.customer.confirm(form, token)).toEqual({ confirmed: true, mode: 'exercise' });
  expect(await a.customer.confirm(form, token)).toEqual({ confirmed: true, mode: 'exercise' });
  const subscriber = await db.brand(
    a.workspace,
    a.brand,
    async (sql) => (await sql.query<{ id: string }>('SELECT id FROM subscribers')).rows[0]!.id,
  );
  expect(await db.brand(a.workspace, a.brand, (sql) => productionConsentEligible(sql, subscriber))).toBe(
    false,
  );
  const unsub = new URL(captured.unsubscribeUrl).searchParams.get('t')!;
  await a.customer.unsubscribeConfirmation(form, unsub);
  await expect(a.customer.confirm(form, token)).rejects.toMatchObject({ code: 'link_unavailable' });
  expect(
    await db.brand(
      a.workspace,
      a.brand,
      async (sql) => (await sql.query('SELECT state FROM subscribers')).rows[0]?.state,
    ),
  ).toBe('unsubscribed');
});
it('keeps opt-out capabilities durable, scoped and valid when intake is disabled', async () => {
  const a = await setup(),
    b = await setup(),
    id = randomUUID();
  for (const fixture of [a, b])
    await db.brand(fixture.workspace, fixture.brand, (sql) =>
      sql.query(
        "INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state) VALUES($1,$2,$3,'shared@realshop.com','confirmed')",
        [fixture.workspace, fixture.brand, id],
      ),
    );
  const link = await db.brand(a.workspace, a.brand, (sql) =>
    createCustomerOptOut(sql, a.workspace, a.brand, id, 'https://mail.example.test'),
  );
  await db.brand(a.workspace, a.brand, (sql) =>
    sql.query('UPDATE customer_audience_settings SET enabled=false'),
  );
  const token = new URL(link.url).searchParams.get('t')!;
  await redeemCustomerOptOut(db, token);
  await redeemCustomerOptOut(db, token);
  expect(
    await db.brand(
      a.workspace,
      a.brand,
      async (sql) => (await sql.query('SELECT state FROM subscribers WHERE id=$1', [id])).rows[0]?.state,
    ),
  ).toBe('unsubscribed');
  expect(
    await db.brand(
      b.workspace,
      b.brand,
      async (sql) => (await sql.query('SELECT state FROM subscribers WHERE id=$1', [id])).rows[0]?.state,
    ),
  ).toBe('confirmed');
});
it('rejects changed consent, unauthorized actors and foreign forms without mutation', async () => {
  const a = await setup(),
    b = await setup();
  const form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  await expect(
    a.customer.publicSignup(form, { email: 'reader@shop.com', consentAffirmed: true, policyVersion: 'old' }),
  ).rejects.toMatchObject({ code: 'consent_changed' });
  await expect(
    a.customer.execute('audienceOnboarding.status', { brandId: a.brand }, b.owner),
  ).rejects.toMatchObject({ code: 'brand_unavailable' });
  await expect(
    a.customer.execute('audienceOnboarding.status', { brandId: a.brand }, { ...a.owner, kind: 'connection' }),
  ).rejects.toMatchObject({ code: 'owner_required' });
  expect((await a.settings()).messages).toHaveLength(0);
});

it('reconciles live confirmation delivery without resending and requires real confirmation after exercise', async () => {
  const a = await setup();
  const form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  await a.customer.publicSignup(form, {
    email: 'reader@realshop.com',
    consentAffirmed: true,
    policyVersion: 'v1',
  });
  const captured = (await a.settings()).messages[0]!;
  await a.customer.execute(
    'audienceOnboarding.exerciseConfirm',
    { brandId: a.brand, id: captured.id, operationKey: randomUUID() },
    a.owner,
  );
  const subscriber = await db.brand(
    a.workspace,
    a.brand,
    async (sql) => (await sql.query<{ id: string }>('SELECT id FROM subscribers')).rows[0]!.id,
  );
  let submitted = 0,
    lookups = 0,
    confirmationUrl = '';
  const live = new CustomerAudience(db, {
    mode: 'live',
    origin: 'https://mail.example.test',
    checkOwner: async () => true,
    confirmationKey: Buffer.alloc(32, 7),
    provider: {
      submit: async (message) => {
        submitted++;
        confirmationUrl = message.confirmUrl;
        throw Error('lost delivery response');
      },
      lookup: async () => {
        lookups++;
        return { state: 'accepted', providerId: 'message_fixture' };
      },
    },
  });
  await live.publicSignup(form, { email: 'reader@realshop.com', consentAffirmed: true, policyVersion: 'v1' });
  await live.tick(a.workspace, a.brand);
  expect(submitted).toBe(1);
  expect(await db.brand(a.workspace, a.brand, (sql) => productionConsentEligible(sql, subscriber))).toBe(
    false,
  );
  expect(await db.brand(a.workspace,a.brand,sql=>productionConsentEligibleBatch(sql,[subscriber]))).toEqual([]);
  await db.brand(a.workspace, a.brand, (sql) =>
    sql.query(
      "UPDATE customer_audience_confirmations SET next_check_at=now()-interval '1 minute' WHERE mode='live'",
    ),
  );
  await live.tick(a.workspace, a.brand);
  expect(submitted).toBe(1);
  expect(lookups).toBe(1);
  await live.confirm(form, new URL(confirmationUrl).searchParams.get('t')!);
  expect(await db.brand(a.workspace, a.brand, (sql) => productionConsentEligible(sql, subscriber))).toBe(
    true,
  );
  expect(await db.brand(a.workspace,a.brand,sql=>productionConsentEligibleBatch(sql,[subscriber]))).toEqual([subscriber]);
});

it('labels a sign-up from the framed form on the brand site as the embed channel (FL-BRD-002)', async () => {
  const a = await setup();
  const form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  await a.customer.publicSignup(form, { email: 'framed@shop.com', consentAffirmed: true, policyVersion: 'v1', channel: 'embed' });
  await a.customer.publicSignup(form, { email: 'hosted@shop.com', consentAffirmed: true, policyVersion: 'v1' });
  const sources = await db.brand(a.workspace, a.brand, async (sql) => (await sql.query<{ email_normalized: string; source: string }>(
    `SELECT s.email_normalized,e.source FROM subscriber_consent_events e JOIN subscribers s ON s.id=e.subscriber_id
     WHERE e.event='signup_requested' ORDER BY s.email_normalized`)).rows);
  expect(sources).toEqual([
    { email_normalized: 'framed@shop.com', source: 'customer-embed-exercise-signup' },
    { email_normalized: 'hosted@shop.com', source: 'customer-public-exercise-signup' },
  ]);
  // Both still wait for the same email confirmation.
  expect((await a.settings()).messages).toHaveLength(2);
});

const delegatedImport = (brandId: string, address = 'delegated@retailer.test') => ({
  brandId,
  operationKey: randomUUID(),
  csvBase64: Buffer.from('email\n' + address).toString('base64'),
  emailColumn: 0,
  permissionAffirmed: true,
  source: 'Attested in-store opt-in',
});
it('permits only explicitly scoped imports, same-actor results and pending confirmation requests', async () => {
  const a = await setup(),
    otherBrand = randomUUID();
  await db.tenant(a.workspace, (sql) =>
    sql.query('INSERT INTO brands(workspace_id,id,name) VALUES($1,$2,$3)', [
      a.workspace,
      otherBrand,
      'Another brand',
    ]),
  );
  const writer = await makeAudienceConnection(db, a.owner, [a.brand]);
  expect(() => authorize(writer.actor, 'audienceOnboarding.import')).not.toThrow();
  expect(() => authorize(writer.actor, 'audienceOnboarding.status')).toThrow();
  expect(() => authorize(writer.actor, 'audience.list')).toThrow();
  expect(() => authorize(writer.actor, 'delivery.review')).toThrow();
  await expect(a.customer.execute('audienceOnboarding.configure', {}, writer.actor)).rejects.toMatchObject({
    code: 'owner_required',
  });
  const imported = (await a.customer.execute(
    'audienceOnboarding.import',
    delegatedImport(a.brand),
    writer.actor,
  )) as { id: string; rows: { subscriberId: string; outcome: string }[] };
  expect(imported.rows[0]?.outcome).toBe('pending_added');
  expect(JSON.stringify(imported)).not.toMatch(/token|confirmationUrl|unsubscribeUrl/);
  expect(
    await a.customer.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: imported.id },
      writer.actor,
    ),
  ).toEqual(imported);
  const confirmation = await a.customer.execute(
    'audienceOnboarding.requestConfirmation',
    { brandId: a.brand, subscriberId: imported.rows[0]!.subscriberId, operationKey: randomUUID() },
    writer.actor,
  );
  expect(confirmation).toMatchObject({ status: 'captured' });
  expect(JSON.stringify(confirmation)).not.toMatch(/token|Url/);
  const another = await makeAudienceConnection(db, a.owner, [a.brand]);
  await expect(
    a.customer.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: imported.id },
      another.actor,
    ),
  ).rejects.toMatchObject({ code: 'import_unavailable' });
  expect(
    await a.customer.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: imported.id },
      a.owner,
    ),
  ).toEqual(imported);
  await expect(
    a.customer.execute('audienceOnboarding.import', delegatedImport(otherBrand), writer.actor),
  ).rejects.toMatchObject({ code: 'scope_required' });
  const forgedScope = { ...writer.actor, brandIds: [a.brand, otherBrand] };
  await expect(
    a.customer.execute('audienceOnboarding.import', delegatedImport(otherBrand), forgedScope),
  ).rejects.toMatchObject({ code: 'scope_required' });
  const ownerImport = (await a.customer.execute(
    'audienceOnboarding.import',
    delegatedImport(a.brand, 'owner@retailer.test'),
    a.owner,
  )) as { id: string };
  await expect(
    a.customer.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: ownerImport.id },
      writer.actor,
    ),
  ).rejects.toMatchObject({ code: 'import_unavailable' });
  const message = (await a.settings()).messages[0]!;
  for (const [name, input] of [
    ['audienceOnboarding.status', { brandId: a.brand }],
    ['audienceOnboarding.confirmation', { brandId: a.brand, id: message.id }],
    ['audienceOnboarding.exerciseConfirm', { brandId: a.brand, id: message.id, operationKey: randomUUID() }],
    [
      'audienceOnboarding.signup',
      {
        brandId: a.brand,
        email: 'new@retailer.test',
        consentAffirmed: true,
        policyVersion: 'v1',
        operationKey: randomUUID(),
      },
    ],
  ] as const)
    await expect(a.customer.execute(name, input, writer.actor)).rejects.toMatchObject({
      code: 'owner_required',
    });
  const readOnly = await makeAudienceConnection(db, a.owner, [a.brand], ['read']);
  await expect(
    a.customer.execute('audienceOnboarding.import', delegatedImport(a.brand), readOnly.actor),
  ).rejects.toMatchObject({ code: 'scope_required' });
  const noLongerOwner = new CustomerAudience(db, { ...a.customer.options, checkOwner: async () => false });
  await expect(
    noLongerOwner.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: imported.id },
      writer.actor,
    ),
  ).rejects.toMatchObject({ code: 'scope_required' });
});

it('checks connection revocation and expiry after waiting for the workspace lock, including retries', async () => {
  const a = await setup(),
    writer = await makeAudienceConnection(db, a.owner, [a.brand]);
  const request = delegatedImport(a.brand);
  await a.customer.execute('audienceOnboarding.import', request, writer.actor);
  let unlock!: () => void, held!: () => void;
  const ready = new Promise<void>((resolve) => {
      held = resolve;
    }),
    release = new Promise<void>((resolve) => {
      unlock = resolve;
    });
  const blocker = db.tenant(a.workspace, async (sql) => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [a.workspace]);
    held();
    await release;
  });
  await ready;
  const waiting = a.customer.execute('audienceOnboarding.import', request, writer.actor);
  const rejected = expect(waiting).rejects.toMatchObject({ code: 'scope_required' });
  const admin = new Database(fixture.adminUrl);
  try {
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      blocked = Boolean(
        (await admin.pool.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rowCount,
      );
      if (blocked) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    expect(blocked).toBe(true);
    // Independent administrative revocation may occur while application operations wait.
    await admin.pool.query('UPDATE connections SET revoked_at=clock_timestamp() WHERE workspace_id=$1 AND id=$2',[a.workspace,writer.id]);
  } finally {
    unlock();
    await blocker;
    await admin.close();
  }
  await rejected;
  const expired = await makeAudienceConnection(db, a.owner, [a.brand]);
  await db.tenant(a.workspace, (sql) =>
    sql.query("UPDATE connections SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [
      expired.id,
    ]),
  );
  await expect(
    a.customer.execute('audienceOnboarding.import', delegatedImport(a.brand), expired.actor),
  ).rejects.toMatchObject({ code: 'scope_required' });
  await expect(
    a.customer.execute(
      'audienceOnboarding.importResult',
      { brandId: a.brand, id: (await a.settings()).imports[0]!.id },
      expired.actor,
    ),
  ).rejects.toMatchObject({ code: 'scope_required' });
});

it('uses the current clock when a grant expires during a workspace-lock wait', async () => {
  const a = await setup(),
    writer = await makeAudienceConnection(db, a.owner, [a.brand]);
  const imported = (await a.customer.execute(
    'audienceOnboarding.import',
    delegatedImport(a.brand),
    writer.actor,
  )) as { id: string };
  let unlock!: () => void, held!: () => void;
  const ready = new Promise<void>((resolve) => {
      held = resolve;
    }),
    release = new Promise<void>((resolve) => {
      unlock = resolve;
    });
  const blocker = db.tenant(a.workspace, async (sql) => {
    await sql.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [a.workspace]);
    held();
    await release;
  });
  await ready;
  const attempt = a.customer.execute(
    'audienceOnboarding.importResult',
    { brandId: a.brand, id: imported.id },
    writer.actor,
  );
  const rejected = expect(attempt).rejects.toMatchObject({ code: 'scope_required' });
  const admin = new Database(fixture.adminUrl);
  try {
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      blocked = Boolean(
        (await admin.pool.query("SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted")).rowCount,
      );
      if (blocked) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    expect(blocked).toBe(true);
    await admin.pool.query("UPDATE connections SET expires_at=clock_timestamp()+interval '20 milliseconds' WHERE workspace_id=$1 AND id=$2",[a.workspace,writer.id]);
    await admin.pool.query('SELECT pg_sleep(0.03)');
  } finally {
    unlock();
    await blocker;
    await admin.close();
  }
  await rejected;
});

it('blocks restored queued confirmations after erasure while preserving read-only unknown-outcome lookup', async () => {
  const a = await setup();
  let submitted = 0,
    lookedUp = 0;
  const live = new CustomerAudience(db, {
    ...a.customer.options,
    mode: 'live',
    confirmationKey: Buffer.alloc(32, 9),
    provider: {
      submit: async () => {
        submitted++;
        throw Error('lost provider reply');
      },
      lookup: async () => {
        lookedUp++;
        return { state: 'accepted', providerId: 'already-submitted' };
      },
    },
  });
  const form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  await live.publicSignup(form, {
    email: 'unknown@retailer.test',
    consentAffirmed: true,
    policyVersion: 'v1',
  });
  await live.tick(a.workspace, a.brand);
  expect(submitted).toBe(1);
  await live.publicSignup(form, {
    email: 'queued@retailer.test',
    consentAffirmed: true,
    policyVersion: 'v1',
  });
  await recordRestoredErasure(fixture.adminUrl, a.workspace);
  await db.brand(a.workspace, a.brand, (sql) =>
    sql.query(
      "UPDATE customer_audience_confirmations SET next_check_at=now()-interval '1 second' WHERE state='uncertain'",
    ),
  );
  await live.tick(a.workspace, a.brand);
  await live.tick(a.workspace, a.brand);
  expect(submitted).toBe(1);
  expect(lookedUp).toBe(1);
  const states = await db.brand(
    a.workspace,
    a.brand,
    async (sql) =>
      (
        await sql.query<{
          email: string;
          state: string;
          attempts: number;
        }>(`SELECT s.email_normalized email,c.state,c.attempts FROM customer_audience_confirmations c
    JOIN subscribers s USING(workspace_id,brand_id) WHERE s.id=c.subscriber_id ORDER BY email`)
      ).rows,
  );
  expect(states).toEqual([
    { email: 'queued@retailer.test', state: 'cancelled', attempts: 0 },
    { email: 'unknown@retailer.test', state: 'accepted', attempts: 1 },
  ]);
});

it('rechecks erasure after a confirmation claim commits and before contacting the provider', async () => {
  const a = await setup();
  let submitted = 0;
  const options = {
    ...a.customer.options,
    mode: 'live' as const,
    confirmationKey: Buffer.alloc(32, 3),
    provider: {
      submit: async () => {
        submitted++;
        return { state: 'accepted' as const };
      },
      lookup: async () => ({ state: 'unknown' as const }),
    },
  };
  const form = (await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  await new CustomerAudience(db, options).publicSignup(form, {
    email: 'claim-race@retailer.test',
    consentAffirmed: true,
    policyVersion: 'v1',
  });
  class RestoreAfterClaim extends Database {
    private pending = true;
    override async brand<T>(workspace: string, brand: string, action: (sql: Sql) => Promise<T>): Promise<T> {
      const result = await super.brand(workspace, brand, action);
      if (this.pending) {
        this.pending = false;
        await recordRestoredErasure(fixture.adminUrl, workspace);
      }
      return result;
    }
  }
  const restored = new RestoreAfterClaim(fixture.url);
  try {
    await new CustomerAudience(restored, options).tick(a.workspace, a.brand);
  } finally {
    await restored.close();
  }
  expect(submitted).toBe(0);
  expect(
    await db.brand(
      a.workspace,
      a.brand,
      async (sql) => (await sql.query('SELECT state,attempts FROM customer_audience_confirmations')).rows[0],
    ),
  ).toMatchObject({ state: 'cancelled', attempts: 0 });
});

it('keeps a removed contact suppressed through a fresh public signup and CSV import', async () => {
  const a=await setup();
  const email='removed-reader@example.test';
  const form=(await a.settings()).publicUrl!.split('/newsletter/')[1]!;
  const signup=()=>a.customer.publicSignup(form,{email,consentAffirmed:true,policyVersion:'v1'});
  await signup();
  const core=new CommandService(db,undefined,async()=>true);
  const directory=()=>core.execute('audience.list',{brandId:a.brand},a.owner) as Promise<{items:{id:string}[]}>;
  const [contact]=(await directory()).items;
  await core.execute('audience.removeContact',{brandId:a.brand,id:contact!.id,kind:'subscriber',operationKey:randomUUID()},a.owner);
  const messages=(await a.settings()).messages;
  await signup();
  const imported=await a.customer.execute('audienceOnboarding.import',{brandId:a.brand,operationKey:randomUUID(),
    csvBase64:Buffer.from('email\n'+email).toString('base64'),emailColumn:0,permissionAffirmed:true,source:'Synthetic list'},a.owner);
  expect(imported).toMatchObject({rows:[{outcome:'kept_unsubscribed'}]});
  expect((await directory()).items).toEqual([]);
  expect((await a.settings()).messages).toEqual(messages);
});

it('previews seven CSV outcomes and applies only selected, nonblank profile fields once',async()=>{
  const a=await setup(), core=new CommandService(db);
  const columns={brandId:a.brand,emailColumn:0,profileColumns:{firstName:1,lastName:2,phone:3,birthday:4,anniversary:5}};
  const encode=(...rows:string[])=>Buffer.from(['Email,First,Last,Phone,Birthday,Anniversary',...rows].join('\n')).toString('base64');
  const permission={source:'Synthetic permission list',permissionAffirmed:true};
  await a.customer.execute('audienceOnboarding.import',{...columns,...permission,operationKey:randomUUID(),
    csvBase64:encode('change@example.test,Jane,Old,,10-01,2020-02-01','same@example.test,John,Doe,2025550100,,',
      'protected@example.test,Alice,Smith,,,','other@example.test,Bob,Johnson,,,')},a.owner);
  await db.brand(a.workspace,a.brand,sql=>sql.query("UPDATE subscribers SET state='unsubscribed' WHERE email_normalized='protected@example.test'"));
  const file={...columns,csvBase64:encode('new@example.test,Kim,Lee,,02-29,','change@example.test,,New,,11-02,03-01',
    'same@example.test,John,Doe,2025550100,,','protected@example.test,Alice,Changed,,,','other@example.test,Bob,Changed,2025550100,,',
    'bad@example.test,Eve,Williams,,13-45,','new@EXAMPLE.test,Kim,Lee,,02-29,')};
  const preview=await core.execute('audience.previewImport',{...file,reviewChanges:true},a.owner) as import('../src/shared/import-preview.js').ImportPreviewResult;
  expect(preview.review!.changes.map(x=>x.action)).toEqual(['new','update','unchanged','protected','conflict','invalid','duplicate']);
  expect(JSON.stringify(preview)).not.toMatch(/@|Johnson|2025550100/);
  const list=()=>db.brand(a.workspace,a.brand,async sql=>(await sql.query('SELECT first_name,last_name,state FROM subscribers ORDER BY email_normalized')).rows);
  const before=await list();
  expect(before).toHaveLength(4);
  const request={...file,...permission,operationKey:randomUUID(),reviewToken:preview.review!.token,updateRows:[3]};
  const apply=(input:unknown)=>a.customer.execute('audienceOnboarding.import',input,a.owner);
  await expect(apply({...request,updateRows:[5]})).rejects.toMatchObject({code:'invalid_update_row'});
  await expect(apply({...request,reviewToken:undefined})).rejects.toMatchObject({code:'review_required'});
  await expect(apply({...request,csvBase64:encode('a@example.test,A,New,,,')})).rejects.toMatchObject({code:'import_stale'});
  expect(await list()).toEqual(before);
  const result=await apply(request) as {rows:{outcome:string;updatedFields?:string[]}[]};
  expect(result.rows.map(x=>x.outcome)).toEqual(['pending_added','kept_pending','kept_pending','protected_contact','phone_conflict','invalid_date','duplicate']);
  expect(result.rows[1]?.updatedFields).toEqual(['lastName','birthday','anniversary']);
  expect(await apply(request)).toEqual(result);
  expect(await list()).toEqual([{first_name:'Jane',last_name:'New',state:'pending'},{first_name:'Kim',last_name:'Lee',state:'pending'},...before.slice(1)]);
  await db.brand(a.workspace,a.brand,async sql=>{
    expect((await sql.query("SELECT month,day,year FROM contact_dates WHERE type='anniversary'")).rows).toEqual([{month:3,day:1,year:2020}]);
    expect((await sql.query('SELECT FROM sms_consents')).rowCount).toBe(0);
  });
});

it('rejects a queued update after opt-out without applying any other row',async()=>{
  const a=await setup(),core=new CommandService(db);
  const file={brandId:a.brand,emailColumn:0,profileColumns:{firstName:1},csvBase64:Buffer.from('Email,First\nkept@example.test,Updated\nnew@example.test,New').toString('base64')};
  await db.brand(a.workspace,a.brand,sql=>sql.query("INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state) VALUES($1,$2,gen_random_uuid(),'kept@example.test','pending')",[a.workspace,a.brand]));
  const {review}=await core.execute('audience.previewImport',{...file,reviewChanges:true},a.owner) as {review:{token:string}};
  const job=await a.customer.execute('audienceOnboarding.queueImport',{...file,source:'Synthetic permission',permissionAffirmed:true,
    operationKey:randomUUID(),reviewToken:review.token,updateRows:[2]},a.owner) as {id:string};
  await db.brand(a.workspace,a.brand,sql=>sql.query("UPDATE subscribers SET state='unsubscribed'"));
  await a.customer.tickImport(a.workspace,a.brand);
  expect(await a.customer.execute('audienceOnboarding.importJob',{id:job.id,brandId:a.brand},a.owner)).toMatchObject({state:'failed',errorCode:'import_stale'});
  expect(await db.brand(a.workspace,a.brand,async sql=>(await sql.query('SELECT state,first_name FROM subscribers')).rows)).toEqual([{state:'unsubscribed',first_name:null}]);
});

it('rechecks a full 2,500-row selection in the worker and leaves unselected profiles alone',async()=>{
  const a=await setup(2500),core=new CommandService(db);
  await db.brand(a.workspace,a.brand,sql=>sql.query(`
    INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state,first_name)
    SELECT $1,$2,gen_random_uuid(),'person'||i||'@sample.test','pending','Before' FROM generate_series(1,2500) i`,[a.workspace,a.brand]));
  const file={brandId:a.brand,emailColumn:0,profileColumns:{firstName:1},csvBase64:Buffer.from(
    ['Email,First',...Array.from({length:2500},(_,i)=>'person'+(i+1)+'@sample.test,After')].join('\n')).toString('base64')};
  const {review}=await core.execute('audience.previewImport',{...file,reviewChanges:true},a.owner) as {review:import('../src/shared/import-preview.js').ImportReview};
  expect(review.changes.filter(r=>r.action==='update')).toHaveLength(2500);
  const request={...file,operationKey:randomUUID(),source:'Synthetic repeat list',permissionAffirmed:true,reviewToken:review.token,
    updateRows:review.changes.filter(c=>c.row!==2500).map(c=>c.row)};
  const job=await a.customer.execute('audienceOnboarding.queueImport',request,a.owner) as {id:string};
  await a.customer.tickImport(a.workspace,a.brand);
  const saved=await a.customer.execute('audienceOnboarding.importJob',{brandId:a.brand,id:job.id},a.owner) as {state:string;result:{rows:{updatedFields?:string[]}[]}};
  expect(saved.state).toBe('complete');
  expect(saved.result.rows.filter(r=>r.updatedFields)).toHaveLength(2499);
  expect(await db.brand(a.workspace,a.brand,async sql=>(await sql.query(`
    SELECT first_name,state,count(*)::int n FROM subscribers GROUP BY first_name,state ORDER BY first_name`)).rows))
    .toEqual([{first_name:'After',state:'pending',n:2499},{first_name:'Before',state:'pending',n:1}]);
},60000);
