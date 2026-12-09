import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { officeDraftIssues, type OfficeDeliveryState, type SavedOfficeDraft } from '../src/shared/office-gift-draft.js';
import { rejectOptionalCookies } from './browser-cookie-choice.js';
import { workspaceGiftCommands, type WorkspaceGiftCommand } from '../src/shared/workspace-gifts.js';

// Browser contract proof. Every request, including the Stripe navigation, is intercepted.
const origin = 'https://gifts.example.test';
const brand = randomUUID(),
  otherBrand = randomUUID(),
  campaign = randomUUID(),
  purchase = randomUUID();
const people = Array.from({ length: 22 }, (_, i) => ({ id: randomUUID(), label: 'Reader ' + (i + 1) }));
const products = Array.from({ length: 6 }, (_, i) => ({ id: 'GIFT0' + i, name: 'Product ' + (i + 1) }));
const identity = { workspace: 'proof-workspace', offer: randomUUID(), token: '1'.repeat(64) };
const path = '/workspace-gift.html#' + new URLSearchParams(identity);
const bundle = await build({
  configFile: false,
  logLevel: 'error',
  publicDir: false,
  plugins: [react()],
  build: { write: false },
});
const result = Array.isArray(bundle) ? bundle[0] : bundle;
assert(result && 'output' in result);
const assets = new Map(result.output.map((file) => [file.fileName, file]));
const files = new Map(
  await Promise.all(
    ['workspace-gift.html', 'workspace-gift.js', 'subscriber-action.css', 'signup-postcard.css'].map(
      async (name) => [name, await readFile(resolve('public', name), 'utf8')] as const,
    ),
  ),
);
const browser = await chromium.launch({ channel: process.env.FLOCKLETTER_BROWSER_CHANNEL ?? 'chrome' });
try {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let configEnabled = false,
    statusReads = 0;
  let eligible = true,
    closed = false,
    launched = false,
    reconciled = false,
    failLaunch = true,
    invalidCheckout = true;
  let recipientState = 'offered',
    claimCount = 0,
    inspectCount = 0,
    loseClaimReply = true;
  let memberSession = false,
    memberHasGrant = true;
  let noticePreferences = { lowCredit: true, campaignEnded: true };
  let office: SavedOfficeDraft | undefined;
  const officeCampaign = randomUUID();
  let officePaid = false, officePending = false, officeLaunched = false, showOfficeReport = true;
  const delivery = new Map<string, OfficeDeliveryState>();
  let rewardUrl = 'https://rewards.tremendous.com/proof';
  const mutations: { name: string; key: string }[] = [];
  const button = (name: string) => page.getByRole('button', { name, exact: true });

  await context.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (url.origin === 'https://checkout.stripe.com' && url.pathname === '/proof') {
      return route.fulfill({ contentType: 'text/html', body: '<title>Intercepted checkout</title>' });
    }
    assert.equal(url.origin, origin);
    const asset = assets.get(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (asset)
      return route.fulfill({
        contentType:
          asset.type === 'chunk'
            ? 'text/javascript'
            : asset.fileName.endsWith('.css')
              ? 'text/css'
              : 'text/html',
        body:
          asset.type === 'chunk'
            ? asset.code
            : typeof asset.source === 'string'
              ? asset.source
              : Buffer.from(asset.source),
      });
    if (url.pathname === '/brand/frosty-flamingo-software.png')
      return route.fulfill({
        contentType: 'image/png',
        body: await readFile(resolve('public/brand/frosty-flamingo-software.png')),
      });
    if (url.pathname === '/api/config')
      return json({
        localIdentity: true,
        environment: 'test',
        setupGaps: [],
        workspaceGifts: configEnabled,
      });
    if (url.pathname === '/api/v1/commands/workspace.get')
      return json({
        result: {
          name: 'Gift proof workspace',
          canManageConnections: !memberSession,
          brands: memberSession
            ? memberHasGrant
              ? [{ id: brand, name: 'Alpine' }]
              : []
            : [
                { id: otherBrand, name: 'Other' },
                { id: brand, name: 'Alpine' },
              ],
        },
      });
    if (url.pathname === '/api/v1/commands/campaign.list') return json({ result: [] });
    if (url.pathname === '/api/v1/commands/workspace.preflight')
      return json({ error: { message: 'No setup data in this proof.' } }, 503);
    const file = files.get(url.pathname.slice(1));
    if (file) {
      assert.equal(url.search, '');
      const contentType = url.pathname.endsWith('.html')
        ? 'text/html'
        : url.pathname.endsWith('.js')
          ? 'text/javascript'
          : 'text/css';
      return route.fulfill({ contentType, body: file });
    }
    if (url.pathname === '/api/v1/commands/gifting.captureStatus')
      return json({
        result: { available: 0, reserved: 0, spent: 0, offers: [], funded: false, closed: false },
      });
    if (url.pathname === '/api/v1/commands/connection.list') return json({ result: [] });
    if (url.pathname === '/api/v1/commands/intake.status')
      return json({ error: { message: 'Intake is unavailable in this proof.' } }, 503);
    if (url.pathname === '/api/v1/commands/connection.create') {
      const input = req.postDataJSON();
      assert.deepEqual(input.scopes, ['read', 'gifts:read']);
      assert.deepEqual(input.brandIds, [brand]);
      assert.equal(input.name, 'Gift reporting');
      return json({ result: { token: 'fixture-only' } });
    }
    if (url.pathname.startsWith('/api/v1/workspace-gifts/')) {
      assert.equal(req.method(), 'POST');
      assert.deepEqual(req.postDataJSON(), identity);
      assert.equal(req.headers().authorization, undefined);
      assert.equal(req.headers().cookie, undefined);
      if (url.pathname.endsWith('/claim')) {
        assert.equal(req.headers().origin, origin);
        claimCount++;
        if (loseClaimReply) {
          loseClaimReply = false;
          recipientState = 'pending';
          return route.abort('failed');
        }
        recipientState = 'claimed';
      } else {
        assert(url.pathname.endsWith('/inspect'));
        inspectCount++;
      }
      return json({
        state: recipientState,
        face: 505,
        brand: 'Alpine',
        expiresAt: '2030-10-04T12:00:00Z',
        ...(recipientState === 'claimed' ? { rewardUrl } : {}),
      });
    }
    const name = url.pathname.replace('/api/v1/commands/', '') as WorkspaceGiftCommand;
    const definition = workspaceGiftCommands[name];
    assert(definition, 'Unexpected browser command');
    const input = req.postDataJSON();
    definition.schema.parse(input);
    assert.equal(req.method(), 'POST');
    assert.equal(req.headers().authorization, 'Bearer local-development-only');
    const managing = !memberSession && input.brandId === brand;
    if (memberSession) {
      assert(memberHasGrant);
      assert.equal(input.brandId, brand);
      assert.equal(name, 'gifts.status');
    }
    if (name === 'gifts.status') {
      assert(configEnabled);
      statusReads++;
      return json({
        result: {
          canManage: managing,
          officeDrafts: managing,
          ownerNotifications: managing
            ? {
                preferences: noticePreferences,
                notices: [
                  {
                    id: 'notice-1',
                    at: '2026-11-25T12:00:00Z',
                    message: 'A gift credit purchase was disputed.',
                    email: 'captured',
                  },
                ],
              }
            : undefined,
          eligibility: {
            eligible,
            reasons: eligible ? [] : ['registration_required'],
            brokerRequired: true,
          },
          closed,
          available: reconciled ? 5005 - (launched ? 1010 : 0) : 0,
          reserved: launched ? 1010 : 0,
          spent: 0,
          refunded: 0,
          purchases: managing
            ? [{ id: purchase, face: 5005, total: 5506, state: reconciled ? 'funded' : 'checkout' }]
            : [],
          campaigns: officeLaunched && managing && showOfficeReport && office ? [{
            id:officeCampaign,title:office.content.title,office:true,face:5000,offered:10,claimed:1,expired:0,
            open:9,reserved:45000,spent:5000,fees:500,released:0,expiresAt:'2027-01-20T17:00:00.000Z',
            recipients:office.content.people.map((p,i)=>({id:p.id,label:p.name,state:i?'offered':'claimed',
              claimedAt:i?null:'2026-12-21T17:10:00.000Z'}))
          }] :
            launched && managing
              ? [
                  {
                    id: campaign,
                    title: 'November thanks',
                    offered: 2,
                    claimed: 0,
                    expired: 0,
                    reserved: 1010,
                    spent: 0,
                    released: 0,
                    recipients: [people[0], people[20]].map((p) => ({
                      id: p!.id,
                      state: 'offered',
                      claimedAt: null,
                    })),
                  },
                ]
              : [],
          people: managing ? people : [],
          ledger: reconciled ? [{ kind: 'purchased', amount: 5005, at: '2026-11-25T15:00:00Z' }] : [],
        },
      });
    }
    assert(managing);
    if (definition.mutation) mutations.push({ name, key: input.operationKey });
    switch (name) {
      case 'gifts.officeDrafts':
        return json({ result: { drafts: office ? [{id:office.id,version:office.version,title:office.content.title}] : [] } });
      case 'gifts.saveOfficeDraft': {
        const checked = workspaceGiftCommands[name].schema.parse(input);
        office = {id:checked.id, version:checked.version+1, content:checked.content};
        return json({result:{id:office.id,version:office.version}});
      }
      case 'gifts.officeDraft':
        assert(office && office.id === input.id);
        return json({result:office});
      case 'gifts.reviewOfficeDraft':
        assert(office && office.version === input.version);
        return json({result:{version:office.version,issues:officeDraftIssues(office.content,products),
          products:products.filter(p=>office!.content.products.includes(p.id))}});
      case 'gifts.officePlan':
        assert(office && input.id===office.id && input.version===office.version);
        return json({result:{required:50000,available:officePaid&&!officeLaunched?50000:0,
          shortfall:officePaid?0:50000,purchaseFace:officePaid?0:50000,fee:officePaid?0:5000,total:officePaid?0:55000,
          ...(officePending?{purchaseId:purchase}:{}),eligible:true,brokerRequired:true,campaignId:officeLaunched?officeCampaign:null,
          recipients:officeLaunched?office.content.people.map(p=>({...p,delivery:delivery.get(p.id)??'ready',revision:null,state:'offered'})):[]}});
      case 'gifts.officeFund':
        assert.equal(input.expectedFace,50000);officePending=true;
        return json({result:{id:purchase,url:'https://checkout.stripe.com/proof',state:'checkout'}});
      case 'gifts.officeLaunch':
        assert(officePaid && input.brokerConfirmed);officeLaunched=true;
        return json({result:{campaignId:officeCampaign}});
      case 'gifts.officePrint':
        assert(office && officeLaunched);
        assert.equal(input.people.length,8);
        return json({result:{cards:input.people.map((id:string)=>{
          const p=office!.content.people.find(p=>p.id===id);assert(p?.method==='print');delivery.set(id,'prepared');
          return {name:p.name,note:office!.content.note,sender:office!.content.sender,face:5000,
            expires:'2027-01-20T17:00:00.000Z',qr:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='};
        })}});
      case 'gifts.officeEmail':
        assert(office?.content.people.some(p=>p.id===input.personId && p.method==='email'));
        delivery.set(input.personId,'accepted');return json({result:{state:'accepted'}});
      case 'gifts.notificationPreferences':
        assert.equal(input.lowCredit, false);
        assert.equal(input.campaignEnded, true);
        noticePreferences = { lowCredit: input.lowCredit, campaignEnded: input.campaignEnded };
        return json({ result: {} });
      case 'gifts.purchase':
        assert.equal(input.face, 5005);
        if (invalidCheckout) {
          invalidCheckout = false;
          return json({ result: { url: 'https://checkout.stripe.com.example.test/proof' } });
        }
        return json({ result: { url: 'https://checkout.stripe.com/proof' } });
      case 'gifts.reconcile':
        assert.equal(input.purchaseId, purchase);
        if(officePending){officePaid=true;officePending=false;return json({result:{}});}
        reconciled = true;
        return json({ result: {} });
      case 'gifts.catalog':
        assert([505,5000].includes(input.face));
        return json({ result: { products } });
      case 'gifts.launch':
        assert.deepEqual(
          input.products,
          products.slice(0, 5).map((p) => p.id),
        );
        assert.deepEqual(input.personIds, [people[0]!.id, people[20]!.id].sort());
        assert.equal(input.days, 15);
        assert.equal(input.title, 'November thanks');
        assert.equal(input.face, 505);
        assert.equal(input.brokerConfirmed, true);
        if (failLaunch) {
          failLaunch = false;
          return route.abort('failed');
        }
        launched = true;
        return json({ result: {} });
      case 'gifts.link':
        assert.equal(input.campaignId, campaign);
        assert.equal(input.personId, people[0]!.id);
        return json({ result: { path } });
      case 'gifts.close':
        closed = true;
        return json({ result: {} });
    }
  });

  await page.goto(origin + '/?gifts=1&brand=' + brand);
  await rejectOptionalCookies(page);
  await button('Gift lab').waitFor();
  assert.equal(await button('Gifts').count(), 0);
  await button('Gift lab').click();
  await button('Simulate $550 purchase for $500 credit').waitFor();
  assert.equal(statusReads, 0);
  configEnabled = true;
  await page.goto(origin);
  await button('Gifts').click();
  await page.getByLabel('Gift brand').selectOption(brand);
  await page.getByText(/A gift credit purchase was disputed.*Email captured/).waitFor();
  await button('Prepare an office gift').click();
  const prep = page.getByRole('region', {name:'Office gift preparation'});
  await prep.getByLabel('Office campaign title').fill('Christmas gifts');
  await prep.getByLabel('Sender display name').fill('Alex');
  await prep.getByLabel('Thank-you note').fill('Thanks for your referrals.');
  await button('Save office draft').click();
  await prep.getByRole('alert').filter({hasText:'thank-you wording'}).waitFor();
  await prep.getByLabel('Thank-you note').fill('You made this year brighter.');
  for (const format of ['Print insert','Private email','Recipient welcome']) {
    await prep.getByLabel('Preview format').selectOption(format);
    await prep.getByRole('paragraph').filter({hasText:'You made this year brighter.'}).waitFor();
    await prep.getByText('— Alex',{exact:true}).waitFor();
  }
  const team = ['Maya,print,','Maya,print,',...Array.from({length:6},(_,i)=>'Teammate '+i+',print,'),'Rowan,email,rowan@example.test','Sky,email,sky@example.test','Maya,print,'];
  await prep.getByLabel('Import staff CSV').setInputFiles({name:'office.csv',mimeType:'text/csv',buffer:Buffer.from(['name,method,email',...team].join('\n'))});
  await button('Remove teammate 11').click();
  for (const checkbox of await prep.getByLabel('I verified this is a distinct teammate').all()) await checkbox.check();
  await prep.getByText('10 teammates · 8 print · 2 email',{exact:true}).waitFor();
  await button('Load eligible gift cards').click();
  for (const p of products.slice(0,5)) await prep.getByLabel(p.name,{exact:true}).check();
  await button('Save office draft').click();
  await prep.getByText('Draft saved.',{exact:true}).waitFor();
  await button('Reopen saved version').click();
  await button('Review saved draft').click();
  await prep.getByRole('heading',{name:'Ready for funding review'}).waitFor();
  assert.equal(await prep.getByLabel('Sender display name').inputValue(),'Alex');
  await prep.getByText('10 teammates · $50.00 each · 30 days',{exact:true}).waitFor();
  assert.deepEqual(mutations.map(m=>m.name),['gifts.saveOfficeDraft']);
  assert(await button('Launch and reserve $500.00').isDisabled());
  await button('Buy gift credit · $550.00').click();
  await page.waitForURL('https://checkout.stripe.com/proof');
  await page.goto(origin+'/?gifts=1&brand='+brand);
  await button('Prepare an office gift').click();
  await prep.getByLabel('Saved office drafts').selectOption({label:'Christmas gifts'});
  await button('Review saved draft').click();
  await button('Resume checkout · $550.00').waitFor();
  await button('Check existing payment').click();
  await prep.getByLabel('My broker approved these thank-you gifts').check();
  await button('Launch and reserve $500.00').click();
  await button('Prepare 8 print inserts').waitFor();
  const popupReady=page.waitForEvent('popup');
  await button('Prepare 8 print inserts').click();
  const inserts=await popupReady;
  await inserts.getByRole('button',{name:'Print and seal these cards'}).waitFor();
  assert.equal(await inserts.locator('article').count(),8);
  assert.equal(await inserts.getByRole('img',{name:'Private gift invitation'}).count(),8);
  assert.equal(await inserts.evaluate(()=>window.opener),null);
  await inserts.close();
  for(const name of ['Rowan','Sky']){
    await button('Send or retry for '+name).click();
    await prep.locator('li').filter({hasText:name+' · email · accepted'}).waitFor();
  }
  const officeReport=page.locator('article').filter({has:page.getByRole('heading',{name:'Christmas gifts'})});
  await officeReport.getByText('Recipient results (10)').click();
  await officeReport.getByText(/9 open.*55.00/).waitFor();
  const csvReady=page.waitForEvent('download');
  await officeReport.getByRole('button',{name:'Export recipient CSV'}).click();
  const officeCsv=await csvReady;
  const exported=await readFile((await officeCsv.path())!,'utf8');
  const rows=exported.split('\r\n');assert.equal(rows.length,11);
  assert(rows[0]!.includes('"Spent (USD)","Reserved (USD)","Returned to credit (USD)"'));
  assert(rows[1]!.includes('"claimed","2026-12-21T17:10:00.000Z","2027-01-20T17:00:00.000Z","$55.00","50.00","0.00","0.00"'));
  assert(rows.slice(2).every(row=>row.endsWith('"0.00","50.00","0.00"')));
  assert(!/token=|https:|data:image/.test(exported));
  showOfficeReport=false;
  console.log('Office funding, checkout recovery, launch, eight private inserts, two email handoffs and ten-row CSV verified in Chromium.');
  await page.reload();
  await page.getByLabel('Gift brand').selectOption(brand);
  await page.getByLabel('Low gift credit', { exact: true }).uncheck();
  await button('Save alert preferences').click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('button')).some(
      (b) => b.textContent === 'Save alert preferences' && b.disabled,
    ),
  );
  assert.equal(noticePreferences.lowCredit, false);
  await page.getByLabel('Gift credit to buy (USD)').fill('50.05');
  await page.getByText('$5.01', { exact: true }).waitFor();
  await button('Continue to Stripe · $55.06').click();
  await page.getByRole('alert').filter({ hasText: 'Stripe checkout could not be opened' }).waitFor();
  await button('Continue to Stripe · $55.06').click();
  await page.waitForURL('https://checkout.stripe.com/proof');
  assert.equal(new Set(mutations.filter((m) => m.name === 'gifts.purchase').map((m) => m.key)).size, 1);
  await page.goto(origin + '/?gifts=1&purchase=' + purchase);
  await page.getByLabel('Gift brand').selectOption(brand);
  await button('Check returned purchase').waitFor();
  assert.equal(reconciled, false);
  await button('Check returned purchase').click();
  await page.getByText(/total · funded/).waitFor();
  await page.getByLabel('Campaign title').fill('November thanks');
  await page.getByLabel('Value per gift (USD)').fill('5.05');
  await page.getByLabel('Offer duration').selectOption('15');
  await button('Load products for this value').click();
  await page.getByLabel('Product 1', { exact: true }).check();
  await page.getByLabel('Value per gift (USD)').fill('5.06');
  assert.equal(await page.getByLabel('Product 1', { exact: true }).count(), 0);
  await page.getByLabel('Value per gift (USD)').fill('5.05');
  await button('Load products for this value').click();
  await page.getByLabel('Reader 1', { exact: true }).check();
  await button('Next recipients').click();
  await page.getByLabel('Reader 21', { exact: true }).check();
  await page.getByLabel(/My broker has approved/).check();
  for (const n of [1, 2]) await page.getByLabel('Product ' + n, { exact: true }).check();
  assert(await button('Review offers').isDisabled());
  for (const n of [3, 4, 5]) await page.getByLabel('Product ' + n, { exact: true }).check();
  await button('Review offers').click();
  await page.getByText(/Reserve \$10\.10 for 2 recipients/).waitFor();
  await button('Create funded offers').click();
  await page.getByRole('alert').waitFor();
  await button('Create funded offers').click();
  await page.getByRole('heading', { name: 'November thanks' }).waitFor();
  assert.equal(new Set(mutations.filter((m) => m.name === 'gifts.launch').map((m) => m.key)).size, 1);
  await page.getByText('Recipient results (2)', { exact: true }).click();
  const resultTable = page.getByRole('table').filter({ has: page.getByRole('columnheader', {name:'Claimed at'}) });
  assert.equal(await resultTable.getByRole('row').count(), 3);
  const [csv] = await Promise.all([page.waitForEvent('download'), button('Export recipient CSV').click()]);
  assert.equal(csv.suggestedFilename(), 'gift-results-' + campaign + '.csv');
  const file = await csv.path();
  assert(file);
  const content = await readFile(file, 'utf8');
  assert.equal(content.split('\r\n').length, 3);
  for(const p of [people[0]!,people[20]!]) assert(content.includes(p.id));
  assert(content.includes('Claimed at (UTC)') && content.includes('Expires (UTC)') && content.includes('offered'));
  console.log('Recipient report, sandboxed CSV download and both recipient rows verified.');
  await page.getByLabel('Gift campaign', { exact: true }).selectOption(campaign);
  await page.getByLabel('Gift recipient', { exact: true }).selectOption(people[0]!.id);
  await button('Get recipient link').click();
  const link = page.getByRole('link', { name: 'Open private recipient link' });
  assert.equal(await link.getAttribute('href'), path);
  await page.getByLabel('Gift brand').selectOption(otherBrand);
  await page.getByText(/read-only access/).waitFor();
  assert.equal(await link.count(), 0);
  assert.equal(await button('Review gifting closure').count(), 0);
  assert.equal(await button('Check returned purchase').count(), 0);
  eligible = false;
  await page.getByLabel('Gift brand').selectOption(brand);
  await page.getByText('Complete the business registration.').waitFor();
  assert.equal(await page.getByLabel('Campaign title').count(), 0);
  await page.getByLabel('Gift credit to buy (USD)').waitFor();
  await button('Review gifting closure').click();
  assert.equal(closed, false);
  await button('Confirm closure and request refund').click();
  await page.getByText(/Workspace gifting is closed/).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.goto(origin + '/?gifts=1&purchase=' + purchase + '&brand=' + brand);
  await page.getByText(/Workspace gifting is closed/).waitFor();
  assert.equal(await page.getByLabel('Gift brand').inputValue(), brand);
  await button('Overview').click();
  assert.equal(new URL(page.url()).search, '');
  await page.goto(origin + '/?gifts=1&brand=' + randomUUID());
  await page.getByText('Choose a brand to view its gift activity.').waitFor();
  assert.equal(await page.getByRole('region', { name: 'Workspace gifts' }).count(), 0);

  await button('API & MCP').click();
  const read = page.getByLabel('Read drafts, previews and images', { exact: true });
  const giftRead = page.getByLabel(/View gift credit and campaign reports for selected brands/);
  assert(await read.isChecked());
  assert(!(await giftRead.isChecked()));
  await giftRead.check();
  await read.uncheck();
  assert(!(await giftRead.isChecked()));
  assert(await giftRead.isDisabled());
  await read.check();
  await giftRead.check();
  await page.getByLabel('Connection name').fill('Gift reporting');
  await page.getByRole('checkbox', { name: 'Other', exact: true }).uncheck();
  assert(await button('Create connection').isDisabled());
  await page.getByRole('checkbox', { name: 'Alpine', exact: true }).check();
  await button('Create connection').click();
  await page.getByText('Copy this token now. It is shown only once.').waitFor();

  memberSession = true;
  await page.goto(origin);
  await button('Gifts').click();
  await page.getByText(/read-only access/).waitFor();
  assert.equal(await page.getByLabel('Gift brand').locator('option').count(), 1);
  assert.equal(await page.getByLabel('Gift brand').inputValue(), brand);
  for (const name of [
    'Owner gift alerts',
    'Buy gift credit',
    'Create gift offers',
    'Recipient link',
    'Close workspace gifting',
  ]) {
    assert.equal(await page.getByRole('heading', { name, exact: true }).count(), 0);
  }
  assert.equal(await button('Gift lab').count(), 0);
  await button('Refresh gift credit balances').click();
  await button('Campaigns').click();
  assert.equal(new URL(page.url()).search, '');
  const beforeForeign = statusReads;
  await page.goto(origin + '/?gifts=1&brand=' + otherBrand);
  await page.getByText('Choose a brand to view its gift activity.').waitFor();
  assert.equal(statusReads, beforeForeign);
  memberHasGrant = false;
  await page.goto(origin + '/?gifts=1');
  await button('Campaigns').waitFor();
  assert.equal(await button('Gifts').count(), 0);
  assert.equal(statusReads, beforeForeign);

  await page.goto(origin + '/workspace-gift.html#token=incomplete');
  await page.getByText(/link is incomplete/).waitFor();
  assert.equal(inspectCount, 0);
  await page.goto('about:blank');
  await page.goto(origin + path);
  await page.getByText('A thank-you from Alpine').waitFor();
  await page.getByText(/\$5\.05 gift · Offer expires/).waitFor();
  assert.equal(claimCount, 0);
  await button('Claim gift').focus();
  await page.keyboard.press('Enter');
  await page.getByText(/couldn’t confirm your claim/).waitFor();
  await button('Check gift status').click();
  await page.getByText(/Your claim is pending/).waitFor();
  assert.equal(claimCount, 1);
  recipientState = 'claimed';
  await button('Check gift status').click();
  const reward = page.getByRole('link', { name: 'Open my reward at Tremendous' });
  assert.equal(await reward.getAttribute('href'), rewardUrl);
  await page.reload();
  await reward.waitFor();
  assert.equal(claimCount, 1);
  rewardUrl = 'https://tremendous.com.example.test/unsafe';
  await page.reload();
  await page.getByText(/Check again for your reward link/).waitFor();
  assert.equal(await reward.count(), 0);
  recipientState = 'expired';
  await button('Check gift status').click();
  await page.getByText(/offer has expired/).waitFor();
  assert.equal(await button('Claim gift').count(), 0);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  recipientState = 'offered';
  rewardUrl = 'https://testflight.tremendous.com/proof';
  await page.reload();
  await button('Claim gift').click();
  await reward.waitFor();
  assert.equal(await reward.getAttribute('href'), rewardUrl);
  assert.equal(claimCount, 2);
  assert.deepEqual(errors, []);
  console.log('Workspace gift browser contract passed with intercepted provider requests.');
} finally {
  await browser.close();
}
