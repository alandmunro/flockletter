import { randomUUID } from 'node:crypto';
import { Webhook } from 'standardwebhooks';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startDatabase } from '../scripts/database-fixture.js';
import { Database } from '../src/server/db.js';
import {
  CustomerAudience, productionConsentEligible, redeemCustomerOptOut,
} from '../src/server/customer-audience/service.js';
import { CustomerConfirmationFeedback } from '../src/server/customer-audience/feedback.js';
import { CustomerConfirmationProvider } from '../src/server/customer-audience/resend.js';
import { CustomerResendFeedback } from '../src/server/customer-delivery/resend-feedback.js';
import { CustomerResendProvider } from '../src/server/customer-delivery/resend.js';
import { parseResendRoute } from '../src/server/customer-delivery/resend-route.js';
import type { AudienceSettingsView } from '../src/shared/customer-audience.js';
import type { DeliveryView } from '../src/shared/customer-delivery.js';
import { defaultDesign } from '../src/shared/signup-design.js';
import { addCampaignPhoto } from './helpers/delivery-profile.js';
import { createTestSendFixture } from './helpers/test-send-fixture.js';

let fixture: Awaited<ReturnType<typeof startDatabase>>, db: Database;
beforeAll(async () => { fixture = await startDatabase(); db = new Database(fixture.url); });
afterAll(async () => { await db?.close(); await fixture?.stop(); });

type Sent = {
  id: string; from: string; to: string[]; text: string; subject: string;
  headers?: Record<string, string>; tags: { name: string; value: string }[];
};
const origin = 'https://mail.example.test';
const confirmationSender = 'confirm@mail.example.test';
const reader = 'new-reader@shop.test';
const confirmationSecret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const campaignSecret = 'whsec_' + Buffer.alloc(32, 8).toString('base64');

function event(message: Sent) {
  const at = new Date();
  const body = Buffer.from(JSON.stringify({
    type: 'email.delivered', created_at: at.toISOString(),
    data: { email_id: message.id, from: message.from, to: message.to,
      tags: Object.fromEntries(message.tags.map(({name, value}) => [name, value])) },
  }));
  const id = 'evt_' + randomUUID();
  return (secret: string) => ({
    body, headers: { 'svix-id': id, 'svix-timestamp': String(Math.floor(at.getTime() / 1000)),
      'svix-signature': new Webhook(secret).sign(id, at, body.toString()) },
  });
}

it('links consent, one welcome, reviewed campaign feedback and unsubscribing for the same reader', async () => {
  const f = await createTestSendFixture(db, {
    mode: 'resend', scope: 'tests', origin, liveConsent: productionConsentEligible,
  });
  const { workspaceId, brandId, actor, campaign, delivery } = f;
  const messages: Sent[] = [], retrievals: string[] = [];
  // Every adapter gets this fake transport: no live credentials, recipients or network requests.
  const providerHttp: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://api.resend.com') throw Error('Unexpected test transport origin');
    if (init?.method === 'POST' && url.pathname === '/emails') {
      const message = { ...JSON.parse(String(init.body)), id: randomUUID() } as Sent;
      messages.push(message);
      return Response.json({ id: message.id });
    }
    const message = messages.find(sent => url.pathname === '/emails/' + sent.id);
    if (init?.method !== undefined || !message) throw Error('Unexpected test provider request');
    retrievals.push(message.id);
    return Response.json({ ...message, cc: null, bcc: null });
  };
  const confirmationFeedback = new CustomerConfirmationFeedback(db, {
    sender: confirmationSender, webhookSecret: confirmationSecret, retrieveKey: 'confirmation-retrieve',
    sendingKey: 'confirmation-send', routeKey: Buffer.alloc(32, 9), send: providerHttp,
  });
  const audience = new CustomerAudience(db, {
    mode: 'live', origin, checkOwner: async () => true, confirmationKey: Buffer.alloc(32, 10),
    feedback: confirmationFeedback,
    provider: new CustomerConfirmationProvider('confirmation-send', confirmationSender, origin, providerHttp),
  });
  const route = parseResendRoute({
    workspaceId, brandId, from: 'news@shop.example.com', domainId: randomUUID(),
    webhookId: randomUUID(), region: 'us-east-1',
  });
  const campaignProvider = new CustomerResendProvider(route, origin, 'campaign-send', async () => true, 'tests', providerHttp);
  f.options.provider = () => campaignProvider;
  const campaignFeedback = new CustomerResendFeedback(db, {
    register: () => Promise.resolve(), entries: [{route, provider: campaignProvider}],
    retrieveKey: 'campaign-retrieve', webhookSecret: campaignSecret, send: providerHttp,
  }, delivery.worker);
  async function fanOut(message: Sent, expected: 'confirmation' | 'campaign') {
    const sign = event(message), a = sign(confirmationSecret), b = sign(campaignSecret);
    const before = retrievals.length;
    const first = await confirmationFeedback.receive(a.body, a.headers);
    const second = await campaignFeedback.receive(b.body, b.headers);
    expect(first).toMatchObject(expected === 'campaign' ? {received:true,ignored:true} : {received:true});
    expect(second).toMatchObject(expected === 'confirmation' ? {received:true,ignored:true} : {received:true});
    expect(retrievals.slice(before)).toEqual([message.id]);
    return { confirmation: a, campaign: b };
  }
  const currentReader = () => db.brand(workspaceId, brandId, async sql =>
    (await sql.query<{id: string; state: string}>(
      'SELECT id,state FROM subscribers WHERE email_normalized=$1', [reader])).rows[0]!);

  await audience.execute('audienceOnboarding.configure', {
    operationKey: randomUUID(), brandId, enabled: true, purpose: 'shop_news', policyVersion: 'v1',
    consentText: 'Send me occasional news. I can unsubscribe anytime.', sourceDomain: 'shop.example.com',
  }, actor);
  const settings = await audience.execute('audienceOnboarding.status', {brandId}, actor) as AudienceSettingsView;
  await audience.execute('audienceOnboarding.saveDesign', {
    operationKey: randomUUID(), brandId, expectedRevision: settings.designRevision ?? 0,
    design: {...defaultDesign, welcome: {enabled: true, subject: 'Welcome to Trail', promoCode: 'HELLO'}},
  }, actor);
  const form = settings.publicUrl!.split('/newsletter/')[1]!;
  await audience.publicSignup(form, {email: reader, consentAffirmed: true, policyVersion: 'v1'});
  expect((await currentReader()).state).toBe('pending');
  expect(await audience.tickWelcome(workspaceId, brandId)).toEqual({processed:false});
  await audience.tick(workspaceId, brandId);
  expect(messages).toHaveLength(1);
  const confirmation = messages[0]!;
  await fanOut(confirmation, 'confirmation');
  expect((await currentReader()).state).toBe('pending'); // Delivery is not consent.
  const confirmLink = confirmation.text.match(/https:\/\/mail\.example\.test\/newsletter\/[^\s]+\/confirm\?t=[A-Za-z0-9_.-]+/)?.[0];
  expect(confirmLink).toBeDefined();
  const token = new URL(confirmLink!).searchParams.get('t')!;
  await audience.confirm(form, token);
  await audience.confirm(form, token); // A repeated click cannot produce a second welcome.
  const subscriber = await currentReader();
  expect(subscriber.state).toBe('confirmed');
  expect(await audience.tickWelcome(workspaceId, brandId)).toEqual({processed:true});
  expect(await audience.tickWelcome(workspaceId, brandId)).toEqual({processed:false});
  expect(messages).toHaveLength(2);
  expect(messages[1]).toMatchObject({to:[reader],subject:'Welcome to Trail',text:expect.stringContaining('HELLO')});
  await fanOut(messages[1]!, 'confirmation');

  await delivery.execute('delivery.saveSender', {
    operationKey: randomUUID(), brandId, fromName: 'Trail', fromEmail: route.from,
    replyTo: route.from, organization: 'Synthetic Shop', postalAddress: '123 Example Road Denver CO 80202',
  }, actor);
  await addCampaignPhoto(db, actor, brandId, campaign.id);
  await db.brand(workspaceId, brandId, sql => sql.query(
    "INSERT INTO sender_domains(workspace_id,brand_id,domain,challenge,verified_at) VALUES($1,$2,'shop.example.com',gen_random_uuid(),now())",
    [workspaceId, brandId]));
  const reviewTest = () => delivery.execute('delivery.reviewTest', {
    operationKey: randomUUID(), brandId, campaignId: campaign.id, expectedVersion: 1, subscriberId: subscriber.id,
  }, actor) as Promise<DeliveryView>;
  const review = await reviewTest();
  expect(review.selected).toBe(1);
  expect(messages).toHaveLength(2); // Review alone does not send.
  await delivery.execute('delivery.approveTest', {
    operationKey: randomUUID(), brandId, id: review.id, expectedVersion: 1, subscriberId: subscriber.id,
  }, actor);
  await delivery.worker.tick(workspaceId, review.id);
  await delivery.worker.tick(workspaceId, review.id);
  expect(messages).toHaveLength(3);
  const newsletter = messages[2]!;
  expect(newsletter).toMatchObject({to:[reader],subject:expect.stringContaining('Trail news')});
  const report = () => delivery.execute('delivery.outcomes', {brandId,id:review.id}, actor);
  expect(await report()).toMatchObject({total:1,items:[{state:'accepted',feedback:null}]});
  const receipt = await fanOut(newsletter, 'campaign');
  await campaignFeedback.receive(receipt.campaign.body, receipt.campaign.headers);
  expect(await report()).toMatchObject({total:1,items:[{state:'accepted',feedback:'delivered'}]});
  expect((await f.billing.status(workspaceId)).usage.emails).toBe(1);

  expect(newsletter.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  const unsubscribe = new URL(newsletter.headers!['List-Unsubscribe']!.slice(1, -1));
  expect(unsubscribe.origin + unsubscribe.pathname).toBe(origin + '/newsletter/opt-out');
  await redeemCustomerOptOut(db, unsubscribe.searchParams.get('t')!);
  expect((await currentReader()).state).toBe('unsubscribed');
  const suppressed = await delivery.execute('delivery.contactOutcomes', {
    brandId, id: review.id, suppressedOnly: true,
  }, actor);
  expect(suppressed).toMatchObject({
    total: 1, items: [{state: 'accepted', feedback: 'delivered',
      contact: {id: subscriber.id, state: 'unsubscribed'}}],
  });
  await expect(reviewTest()).rejects.toMatchObject({code:'test_recipient_ineligible'});
  expect(messages).toHaveLength(3);
  expect(await report()).toMatchObject({total:1,items:[{state:'accepted',feedback:'delivered'}]});
});
