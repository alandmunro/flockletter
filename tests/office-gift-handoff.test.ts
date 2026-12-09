import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import express from 'express';
import Stripe from 'stripe';
import { createRequire } from 'node:module';
const jsQR: typeof import('jsqr').default = createRequire(import.meta.url)('jsqr');
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { Database } from '../src/server/db.js';
import { loadConfig } from '../src/server/config.js';
import type { Actor } from '../src/server/service.js';
import { WorkspaceGifts } from '../src/server/workspace-gifts/service.js';
import { WorkspaceGiftProvider } from '../src/server/workspace-gifts/provider.js';
import { seedStagingGiftAudience } from '../src/server/workspace-gifts/audience.js';
import { workspaceGiftRoutes } from '../src/server/workspace-gifts/routes.js';
import { all, one, put } from '../src/server/workspace-gifts/store.js';
import type { CustomerWorkflows } from '../src/server/customer-runtime.js';
import type { OfficeDraft, OfficePlan, OfficePrintCard } from '../src/shared/office-gift-draft.js';
import type { SupportEnvelope } from '../src/server/customer-support/provider.js';

it('funds the shortfall, freezes ten offers, hands out eight scannable inserts and two private emails, and refunds unused credit once', async () => {
  vi.stubEnv('APP_ENV', 'test');
  const fixture = await startDatabase(),
    db = new Database(fixture.url);
  const app = express(),
    web = app.listen(0, '127.0.0.1');
  try {
    if (!web.listening) await once(web, 'listening');
    const origin = 'http://127.0.0.1:' + (web.address() as AddressInfo).port;
    const { workspaceId, brandId } = await seedStagingGiftAudience(db, 'studio');
    const owner: Actor = {
      workspaceId,
      brandIds: [brandId],
      kind: 'session',
      owner: true,
      actorId: 'owner',
      userId: 'alex',
      scopes: [],
    };
    const now = new Date(),
      secret = 'whsec_office_fixture';
    const gateway = new WorkspaceGiftProvider('rk_test_local', 'acct_local', 'TEST_local', false, origin);
    const checkout = vi
      .spyOn(gateway, 'checkout')
      .mockResolvedValue({ id: 'cs_test_office', url: 'https://checkout.stripe.com/test', expired: false });
    const payment = vi
      .spyOn(gateway, 'payment')
      .mockResolvedValue({ charge: 'ch_office', payment: 'pi_office', paidAt: now.toISOString() });
    const catalog = Array.from({ length: 5 }, (_, i) => ({ id: 'SHOP' + i, name: 'Retailer ' + i }));
    const products = vi.spyOn(gateway, 'products').mockResolvedValue(catalog);
    const order = vi.spyOn(gateway, 'order').mockResolvedValue({ order: 'ORDERTEST', reward: 'REWARDTEST' });
    vi.spyOn(gateway, 'link').mockResolvedValue('https://testflight.tremendous.com/example');
    const refund = vi.spyOn(gateway, 'refund').mockResolvedValue({ id: 're_office', amount: 49500 });
    const mailboxes = new Map<string, SupportEnvelope>();
    let loseReply = true;
    const submit = vi.fn(async (message: SupportEnvelope) => {
      mailboxes.set(message.to, message);
      if (loseReply) {
        loseReply = false;
        throw Error('response lost after acceptance');
      }
      return { state: 'accepted' as const, id: 'accepted' };
    });
    let covered = true;
    const coverage = vi.fn(async () => covered);
    const service = new WorkspaceGifts(db, gateway, {
      officeOrigin: origin,
      officeDrafts: true,
      live: false,
      fixture: true,
      waitMs: 0,
      monthlyCap: 1_000_000,
      clock: () => now,
      officeCoverage: coverage,
      officeMail: {
        from: 'office@example.test',
        allowed: new Set(['staff8@example.test', 'staff9@example.test']),
        provider: { submit },
      },
    });
    workspaceGiftRoutes(app, loadConfig({ APP_ENV: 'test', APP_ORIGIN: origin }), {
      gifts: service,
      db,
      wake: async () => {},
      env: { FLOCKLETTER_GIFT_STRIPE_WEBHOOK_SECRET: secret },
    } as unknown as CustomerWorkflows);
    const content: OfficeDraft = {
      title: 'Office Christmas',
      sender: 'Alex',
      note: 'Thank you for this year.',
      face: 5000,
      days: 30,
      products: catalog.map((p) => p.id),
      people: Array.from({ length: 10 }, (_, i) => ({
        id: randomUUID(),
        name: 'Teammate ' + i,
        method: i < 8 ? 'print' : 'email',
        email: i < 8 ? '' : 'staff' + i + '@example.test',
        distinctName: false,
      })),
    };
    const id = randomUUID(),
      bind = { id, brandId, version: 1 };
    await service.execute(
      'gifts.saveOfficeDraft',
      { ...bind, version: 0, operationKey: randomUUID(), content },
      owner,
    );
    const plan = () => service.execute('gifts.officePlan', bind, owner) as Promise<OfficePlan>;
    expect(await plan()).toMatchObject({
      available: 0,
      required: 50000,
      purchaseFace: 50000,
      fee: 5000,
      total: 55000,
    });
    const fund = { ...bind, expectedFace: 50000, operationKey: randomUUID() };
    checkout.mockRejectedValueOnce(Error('Checkout response interrupted'));
    await expect(service.execute('gifts.officeFund', fund, owner)).rejects.toThrow('interrupted');
    const interrupted = await plan();
    expect(interrupted.purchaseId).toBeDefined();
    const persisted = await db.read(workspaceId, (sql) => one(sql, 'lot', interrupted.purchaseId!));
    expect(persisted).toMatchObject({ state: 'checkout', face: 50000, total: 55000 });
    const bought = (await service.execute('gifts.officeFund', fund, owner)) as { id: string };
    const resumed = await service.execute('gifts.officeFund', { ...fund, operationKey: randomUUID() }, owner);
    expect(resumed).toMatchObject({ id: bought.id });
    expect(checkout.mock.calls.map(([, lot]) => lot.id)).toEqual([bought.id, bought.id, bought.id]);
    const payload = JSON.stringify({
      id: 'evt_office',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: 'cs_test_office',
          metadata: {
            purpose: 'flockletter_workspace_gift_v1',
            workspace: workspaceId,
            brand: brandId,
            lot: bought.id,
          },
        },
      },
    });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    for (let i = 0; i < 2; i++)
      expect(
        (
          await fetch(origin + '/api/v1/workspace-gifts/stripe-events', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'stripe-signature': signature },
            body: payload,
          })
        ).status,
      ).toBe(200);
    expect(payment).toHaveBeenCalledTimes(1);
    expect(await plan()).toMatchObject({ available: 50000, shortfall: 0, purchaseFace: 0, fee: 0, total: 0 });
    await expect(service.execute('gifts.officeFund', fund, owner)).rejects.toThrow('funding summary');
    const launch = { ...bind, operationKey: randomUUID(), brokerConfirmed: true };
    const larger = { ...bind, id: randomUUID() };
    await service.execute(
      'gifts.saveOfficeDraft',
      {
        ...larger,
        version: 0,
        operationKey: randomUUID(),
        content: {
          ...content,
          people: [
            ...content.people,
            { id: randomUUID(), name: 'Teammate 11', method: 'print', email: '', distinctName: false },
          ],
        },
      },
      owner,
    );
    expect(await service.execute('gifts.officePlan', larger, owner)).toMatchObject({
      available: 50000,
      required: 55000,
      shortfall: 5000,
      fee: 500,
      total: 5500,
    });
    await expect(service.execute('gifts.officeLaunch', { ...launch, ...larger }, owner)).rejects.toThrow(
      'enough gift credit',
    );
    expect(submit).not.toHaveBeenCalled();
    expect(await db.read(workspaceId, (sql) => all(sql, 'offer'))).toHaveLength(0);
    covered = false;
    await expect(service.execute('gifts.officeLaunch', launch, owner)).rejects.toThrow(
      'settled gift funding',
    );
    covered = true;
    await db.tenant(workspaceId, (sql) =>
      put(sql, workspaceId, 'signal', 'access', { kind: 'paused', at: now.toISOString(), ref: 'fixture' }),
    );
    await expect(service.execute('gifts.officeLaunch', launch, owner)).rejects.toThrow('eligibility');
    await db.tenant(workspaceId, (sql) =>
      put(sql, workspaceId, 'signal', 'access', { kind: 'active', at: now.toISOString(), ref: 'fixture' }),
    );
    products.mockResolvedValueOnce(catalog.slice(1));
    await expect(service.execute('gifts.officeLaunch', launch, owner)).rejects.toThrow('SHOP0');
    expect(await db.read(workspaceId, (sql) => all(sql, 'offer'))).toHaveLength(0);
    const launches = await Promise.all([
      service.execute('gifts.officeLaunch', launch, owner),
      service.execute('gifts.officeLaunch', launch, owner),
    ]);
    expect(launches[0]).toEqual(launches[1]);
    const campaignId = (launches[0] as { campaignId: string }).campaignId;
    await expect(
      service.execute('gifts.saveOfficeDraft', { ...bind, operationKey: randomUUID(), content }, owner),
    ).rejects.toThrow('frozen');
    const inspect = () =>
      db.read(workspaceId, async (sql) => ({
        lots: await all(sql, 'lot'),
        entries: await all(sql, 'entry'),
        offers: await all(sql, 'offer'),
      }));
    const reserved = await inspect();
    expect(reserved.lots).toHaveLength(1);
    expect(reserved.lots[0]).toMatchObject({ reserved: 50000, total: 55000 });
    expect(reserved.entries.filter((e) => e.kind === 'reserved')).toHaveLength(1);
    expect(reserved.offers).toHaveLength(10);
    const print = {
      ...bind,
      operationKey: randomUUID(),
      people: content.people.slice(0, 8).map((p) => p.id),
    };
    await expect(service.execute('gifts.officePrint', print, { ...owner, owner: false })).rejects.toThrow(
      'access',
    );
    await expect(
      service.execute('gifts.officePrint', print, { ...owner, workspaceId: 'other_fixture' }),
    ).rejects.toThrow();
    covered = false;
    await expect(service.execute('gifts.officePrint', print, owner)).rejects.toThrow('settled gift funding');
    covered = true;
    const cards = (await service.execute('gifts.officePrint', print, owner)) as { cards: OfficePrintCard[] };
    const invitations: string[] = [];
    for (const card of cards.cards) {
      const { data, info } = await sharp(Buffer.from(card.qr.split(',')[1]!, 'base64'))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data;
      expect(!!decoded).toBe(true);
      invitations.push(decoded!);
      const offerId = new URLSearchParams(new URL(decoded!).hash.slice(1)).get('offer');
      expect(reserved.offers.find((o) => o.id === offerId)?.person).toBe(
        content.people.find((p) => p.name === card.name)?.id,
      );
    }
    expect(new Set(invitations).size).toBe(8);
    const email = (i: number) =>
      service.execute(
        'gifts.officeEmail',
        { ...bind, operationKey: randomUUID(), personId: content.people[i]!.id },
        owner,
      );
    expect(await email(8)).toEqual({ state: 'unknown' });
    expect(await email(8)).toEqual({ state: 'accepted' });
    expect(submit.mock.calls[0]![0].operationKey).toBe(submit.mock.calls[1]![0].operationKey);
    await email(8);
    const change = {
      ...bind,
      personId: content.people[9]!.id,
      expectedRevision: null,
      method: 'email',
      operationKey: randomUUID(),
    };
    await service.execute('gifts.officeChannel', { ...change, email: 'unapproved@example.test' }, owner);
    expect(await email(9)).toEqual({ state: 'suppressed' });
    await service.execute(
      'gifts.officeChannel',
      {
        ...change,
        email: 'staff9@example.test',
        expectedRevision: change.operationKey,
        operationKey: randomUUID(),
      },
      owner,
    );
    await expect(
      service.execute(
        'gifts.officeChannel',
        { ...change, email: 'old@example.test', operationKey: randomUUID() },
        owner,
      ),
    ).rejects.toThrow('Refresh');
    expect(await email(9)).toEqual({ state: 'accepted' });
    expect([...mailboxes.keys()].sort()).toEqual(['staff8@example.test', 'staff9@example.test']);
    expect(submit).toHaveBeenCalledTimes(3);
    for (const [i, address] of ['staff8@example.test', 'staff9@example.test'].entries()) {
      const url = mailboxes.get(address)!.text.match(/https?:\/\/\S+/)![0];
      const offerId = new URLSearchParams(new URL(url).hash.slice(1)).get('offer');
      expect(reserved.offers.find((o) => o.id === offerId)?.person).toBe(content.people[i + 8]!.id);
    }
    expect((await plan()).recipients.filter((p) => p.delivery === 'prepared')).toHaveLength(8);
    await expect(
      service.execute('gifts.link', { brandId, campaignId, personId: content.people[0]!.id }, owner),
    ).rejects.toThrow('unavailable');
    const claim = new URLSearchParams(new URL(invitations[0]!).hash.slice(1));
    expect(
      (await service.recipient(workspaceId, claim.get('offer')!, claim.get('token')!, false)).state,
    ).toBe('offered');
    expect(order).not.toHaveBeenCalled();
    await service.recipient(workspaceId, claim.get('offer')!, claim.get('token')!, true);
    const report = await service.execute('gifts.status', { brandId }, owner);
    expect(report).toMatchObject({
      reserved: 45000,
      spent: 5000,
      campaigns: [
        {
          claimed: 1,
          open: 9,
          fees: 500,
          office: true,
          recipients: expect.arrayContaining([
            expect.objectContaining({ label: 'Teammate 0', state: 'claimed' }),
          ]),
        },
      ],
    });
    expect(JSON.stringify(report)).not.toMatch(/token=|REWARDTEST|data:image/);
    now.setUTCDate(now.getUTCDate() + 31);
    await service.tick(workspaceId);
    await service.tick(workspaceId);
    expect(await service.execute('gifts.status', { brandId }, owner)).toMatchObject({
      available: 45000,
      reserved: 0,
      campaigns: [{ expired: 9, released: 45000 }],
    });
    await service.execute('gifts.close', { brandId, operationKey: randomUUID() }, owner);
    await service.tick(workspaceId);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund.mock.calls[0]![2]).toBe(49500);
    expect((await db.read(workspaceId, (sql) => one(sql, 'lot', bought.id)))?.returned).toBe(49500);
  } finally {
    web.close();
    await db.close();
    await fixture.stop();
    vi.unstubAllEnvs();
  }
});
