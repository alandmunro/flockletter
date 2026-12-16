import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startDatabase } from './database-fixture.js';
import { rejectOptionalCookies } from './browser-cookie-choice.js';
import { createApp } from '../src/server/app.js';
import { Authenticator, localIdentity } from '../src/server/auth.js';
import { loadConfig } from '../src/server/config.js';
import { CustomerWorkflows } from '../src/server/customer-runtime.js';
import { Database } from '../src/server/db.js';
import { CommandService, type Actor } from '../src/server/service.js';
import type { CampaignInput } from '../src/server/texting/twilio.js';
import { Texting } from '../src/server/texting/service.js';
import { enrollmentPageReader } from '../src/server/texting/public-page-reader.js';
import { lockWorkspace } from '../src/server/workspace-lock.js';
import { hostedBusinessUrls, policyPreview } from '../src/shared/texting-policy-pages.js';
import type { Workspace } from '../src/shared/contracts.js';

// Only the fictional applicant's three external documents are fixtures. The signup preview,
// enrollment commands, revision records, payment capture and carrier worker are the actual app.
const applicantSite = 'https://orchard.example.test';
const privacy = applicantSite + '/privacy';
const terms = applicantSite + '/sms-terms';
const practice = policyPreview('Orchard Practice LLC', 'support@orchard.example.test', 'Seasonal news.');
const hosted = process.argv.includes('--hosted-pages');
const actor: Actor = { workspaceId: 'org_local_sample', actorId: 'user:local_owner', userId: 'local_owner',
  owner: true, scopes: ['read'], kind: 'session', brandIds: null };

async function prove(page: Page, origin: string, reviewEvidence: () => Promise<void>) {
  await page.goto(origin);
  await rejectOptionalCookies(page);
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Texting', exact: true }).click();
  if (!hosted) {
    await page.getByLabel('Start hour (local)',{exact:true}).fill('10');
    await page.getByLabel('Stop before hour (local)',{exact:true}).fill('18');
    await page.getByLabel('Monthly texts per contact',{exact:true}).fill('2');
    await page.getByRole('button',{name:'Save sending limits',exact:true}).click();
    await page.getByText('Effective hours 10:00 to 18:00 · Up to 2 marketing texts per month',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Use operator defaults',exact:true}).click();
    await page.getByText('Effective hours 9:00 to 20:00 · Up to 4 marketing texts per month',{exact:true}).waitFor();
  }
  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Set up business texting', exact: true }) });
  const field = (name: string) => panel.getByLabel(name, { exact: true });
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const values = {
    'Legal business name': 'Orchard Practice LLC', 'Employer identification number': '00-0010328',
    'Business website': applicantSite, 'Privacy policy URL': applicantSite + '/unfinished', 'SMS terms URL': terms,
    'Street address': '1 Example Street', 'City': 'Denver', 'State code': 'CO', 'ZIP code': '80202',
    'Authorized contact first name': 'Robin', 'Authorized contact last name': 'Sample', 'Job title': 'Owner',
    'Business email': 'owner@orchard.example.test', 'Business phone in +1 format': '+13035550126',
  };
  await button('Enable optional mobile number field').click();
  await panel.getByRole('heading',{name:'Prepare the signup form'}).waitFor({state:'hidden'});
  const picker = panel.getByRole('combobox',{name:/^Company to register/});
  const company = await picker.inputValue();
  const drafts = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('flockletter.texting.draft.')));
  await field('Legal business name').fill('Private unfinished orchard');
  await field('Employer identification number').fill(values['Employer identification number']);
  await button('Save unfinished draft').click();
  await panel.getByText('Private draft saved.').waitFor();
  const entries = await drafts();
  assert.equal(entries.length, 1);
  assert.doesNotMatch(JSON.stringify(entries), /Private unfinished orchard|00-0010328/);
  assert.deepEqual(Object.keys(JSON.parse(entries[0]![1])).sort(), ['ciphertext','iv','version']);
  await picker.selectOption({ label: 'Second practice company' });
  await panel.getByRole('heading',{name:'Prepare the signup form'}).waitFor();
  assert.equal(await field('Legal business name').inputValue(), '');
  await picker.selectOption(company);
  await panel.getByText('Private draft saved.').waitFor();
  await page.reload();
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', { name: 'Texting', exact: true }).click();
  await panel.getByText('Private draft saved.').waitFor();
  assert.equal(await field('Legal business name').inputValue(), 'Private unfinished orchard');
  assert.equal(await field('Employer identification number').inputValue(), '');
  assert.equal(await panel.getByRole('checkbox',{name:/I am authorized/}).isChecked(),false);
  if (!hosted) {
    const otherTab = await page.context().newPage();
    await otherTab.goto(origin);
    await otherTab.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Texting',exact:true}).click();
    await otherTab.getByText('Private draft saved.').waitFor();
    await otherTab.getByLabel('Legal business name',{exact:true}).fill('Newer orchard draft');
    await otherTab.getByRole('button',{name:'Save unfinished draft'}).click();
    await otherTab.getByText('Private draft saved.').waitFor();
    await button('Discard saved draft').click();
    await panel.getByRole('alert').filter({hasText:'Another tab changed this draft'}).waitFor();
    await otherTab.close();
    await page.reload();
    await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Texting',exact:true}).click();
    await panel.getByText('Private draft saved.').waitFor();
    assert.equal(await field('Legal business name').inputValue(),'Newer orchard draft');
  }
  await button('Discard saved draft').click();
  await panel.getByText('Private draft saved.').waitFor({state:'hidden'});
  assert.equal((await drafts()).length, 0);
  if (hosted) {
    await panel.getByRole('checkbox', { name: 'Publish practice business and policy pages' }).check();
    await field('Public support email').fill('support@orchard.example.test');
    await field('Public business description').fill('Seasonal news.');
  }
  for (const [name, value] of Object.entries(values)) {
    if (hosted && ['Business website','Privacy policy URL','SMS terms URL'].includes(name)) continue;
    await field(name).fill(value);
  }
  await panel.getByRole('combobox', { name: /^Industry/ }).selectOption(hosted ? 'FOOD_AND_BEVERAGE' : 'REAL_ESTATE');
  await button('Save unfinished draft').click();
  await panel.getByText('Private draft saved.').waitFor();
  const confirmName = panel.getByRole('checkbox', { name: /matches the name on the IRS EIN letter/ });
  await panel.getByRole('checkbox', { name: hosted ? /I authorize publishing/ : /I am authorized/ }).check();
  assert.equal(await button('Save business details').isEnabled(), false);
  await confirmName.check();
  await field('Employer identification number').fill('invalid');
  assert.equal(await field('Employer identification number').evaluate(input => (input as HTMLInputElement).validity.patternMismatch), true);
  assert.equal(await confirmName.isChecked(), false);
  await field('Employer identification number').fill(values['Employer identification number']);
  await confirmName.check();
  await panel.getByRole('checkbox', { name: hosted ? /I authorize publishing/ : /I am authorized/ }).check();
  await button('Save business details').click();
  if (!hosted) {
    await panel.getByText(/Explain how you use mobile opt-in data/).waitFor();
    assert.equal(await button('Confirm practice setup and submit').isEnabled(), false);
    await button('Edit business details').click();
    await field('Privacy policy URL').fill(privacy);
    await confirmName.check();
    await panel.getByRole('checkbox', { name: /I am authorized/ }).check();
    await button('Save business details').click();
  }
  await panel.getByText('All four pages passed the automated checks.').waitFor();
  const review = panel.locator('details').filter({ has: page.getByText('Review carrier campaign wording', { exact: true }) });
  await review.getByText('Review carrier campaign wording').click();
  const [description, messageFlow] = await review.locator('p').allTextContents();
  const [optInMessage, helpMessage, optOutMessage] = await review.locator('dd').allTextContents();
  const wording = { description, messageFlow, optInMessage, helpMessage, optOutMessage, samples: await review.locator('li').allTextContents() };
  assert.match(wording.description ?? '', hosted ? /menus and restaurant updates/ : /home care and closing anniversaries/);
  if (!hosted) {
    assert.match(wording.description ?? '', /past clients/);
    assert.match(wording.messageFlow ?? '', /Past clients sign up/);
    assert.doesNotMatch(JSON.stringify(wording), /advertis|open houses?|leads?|listings?|prospect|offers/i);
  }
  assert.match(wording.helpMessage ?? '', hosted ? /support@orchard/ : /owner@orchard/);
  assert.match(wording.messageFlow ?? '', /\?preview=sms/);
  assert.equal((await drafts()).length,0, 'Completing the form clears the local draft.');
  if (hosted) {
    const [publication] = await Promise.all([page.waitForEvent('popup'), panel.getByRole('link', { name: 'View published business and policy pages' }).click()]);
    await publication.getByRole('heading', { name: values['Legal business name'] }).waitFor();
    await publication.getByRole('button', { name: 'Subscribe' }).waitFor();
    await publication.getByRole('link', { name: 'Privacy policy', exact: true }).last().click();
    await publication.getByText(/will not be sold or shared with third parties for marketing/).waitFor();
    await publication.close();
    const evidence: Record<string, unknown>[] = [];
    page.on('request', req => {
      if (new URL(req.url()).pathname === '/api/v1/commands/sms.onboardingEvidence') evidence.push(req.postDataJSON());
    });
    assert.ok(await button('Attach practice ownership letter').isVisible());
    await panel.getByRole('combobox', { name: /^Practice IRS letter/ }).selectOption('147C');
    const [download] = await Promise.all([page.waitForEvent('download'), panel.getByRole('link', { name: 'Download practice 147C letter' }).click()]);
    const path = await download.path();
    assert.ok(path);
    const bytes = await readFile(path);
    assert.ok(bytes.length > 1 && bytes.length <= 1024);
    const upload = async (buffer: Buffer) => {
      await field('Select downloaded practice letter').setInputFiles({ name: 'local-fixture-name.txt', mimeType: 'text/plain', buffer });
      await button('Verify and attach file').click();
    };
    await upload(Buffer.alloc(1025));
    await panel.getByRole('alert').filter({ hasText: '1 KiB or less' }).waitFor();
    const changed = Buffer.from(bytes);
    changed[0] = changed[0]! ^ 1;
    await upload(changed);
    await panel.getByRole('alert').filter({ hasText: 'does not match the selected practice letter' }).waitFor();
    assert.equal(evidence.length, 0, 'Invalid files must stay in the browser.');
    await upload(bytes);
    await panel.getByText(/Practice letter 147C attached/).waitFor();
    assert.equal(evidence.length, 1);
    assert.deepEqual(Object.keys(evidence[0]!).sort(), ['companyId', 'contents', 'document', 'expectedRevision', 'operationKey']);
    assert.equal(evidence[0]!.contents, bytes.toString('utf8'));
    assert.equal(evidence[0]!.document, '147C');
    assert.equal(evidence[0]!.expectedRevision, 1);
    assert.equal(evidence[0]!.companyId, await panel.getByRole('combobox', { name: /^Company to register/ }).inputValue());
    assert.equal(await button('Confirm practice setup and submit').isEnabled(), false);
  }
  await button('Request email code').waitFor();
  // A temporary upstream error can hide a successful verification. One click must recover it.
  let originalVerification: string | null = null;
  let recoveredVerification = false;
  await page.route('**/api/v1/commands/sms.onboardingVerify', async route => {
    const body = route.request().postData();
    if (route.request().postDataJSON().channel !== 'email') return route.continue();
    if (originalVerification === null) {
      assert.ok(body);
      originalVerification = body;
      const accepted = await route.fetch();
      assert.equal(accepted.ok(), true);
      return route.fulfill({status: 500, json: {error: {code:'service_error', message:'Temporary practice response failure.'}}});
    }
    assert.equal(body, originalVerification);
    recoveredVerification = true;
    return route.continue();
  });
  for (const channel of ['email', 'phone'] as const) {
    await button('Request ' + channel + ' code').click();
    const codeText = panel.getByText(/Practice code/).last();
    await codeText.waitFor();
    const code = /\b\d{6}\b/.exec(await codeText.innerText())?.[0];
    assert.ok(code, 'The capture must show its own verification code');
    await field(channel === 'email' ? 'Email verification code' : 'Phone verification code').fill(code);
    await button('Verify ' + channel).click();
    await panel.getByText(channel === 'email' ? 'Business email verified' : 'Business phone verified', { exact: true }).waitFor();
  }
  assert.ok(recoveredVerification);
  if (hosted) await reviewEvidence();
  await button('Confirm practice setup and submit').click({ timeout: 35_000 });
  const progress = panel.getByRole('region', { name: 'Carrier registration progress' });
  await progress.getByText('Submitted · complete', { exact: true }).waitFor();
  await page.getByText(/registration approved.*\+1\d+.*ready to send/i).waitFor({ timeout: 90_000 });
  assert.deepEqual(await progress.locator('li').allTextContents(), ['Submitted', 'Brand approved', 'Campaign under review', 'Campaign approved', 'Number active'].map(stage => stage + ' · complete'));
  await panel.getByText('Enrollment updates', { exact: true }).click();
  await panel.getByText(/owner email notifications are captured/i).waitFor();
  await panel.getByRole('listitem').filter({ hasText: 'Your carrier registration was submitted.' }).waitFor();
  await panel.getByRole('listitem').filter({ hasText: 'Registration approved. Your assigned number is active.' }).waitFor();
  return wording;
}

const fixture = await startDatabase();
const db = new Database(fixture.url);
const server = createServer(), stop = new AbortController();
let browser: Browser | undefined, workflows: CustomerWorkflows | undefined, worker: Promise<void> | undefined;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const config = loadConfig({ APP_ENV: 'local', LOCAL_TEST_IDENTITY: 'true', DATABASE_URL: fixture.url, APP_ORIGIN: origin });
  const identity = localIdentity();
  workflows = new CustomerWorkflows(db, config, identity, { FLOCKLETTER_CUSTOMER_BILLING: 'exercise',
    FLOCKLETTER_CUSTOMER_AUDIENCE: 'exercise', FLOCKLETTER_TEXTING: 'mock', FLOCKLETTER_TEXTING_ONBOARDING: 'capture' });
  assert.ok(workflows.texting?.mock);
  const allowedSignup = new Set<string>();
  const readOwn = enrollmentPageReader(origin, allowedSignup);
  const documents = new Map([[applicantSite, '<p>Orchard Practice LLC</p>'], [privacy, '<p>' + practice.privacy + '</p>'],
    [terms, '<p>' + practice.terms + '</p>'], [applicantSite + '/unfinished', '<p>Privacy</p>']]);
  const texting = new Texting(db, { ...workflows.texting.options, evidenceReviewers:['fixture-reviewer'], readEnrollmentPage: async url => documents.get(url) ?? readOwn(url) });
  assert.ok(texting.mock);
  const submissions: CampaignInput[] = [];
  const submitCampaign = texting.mock.platform.submitCampaign.bind(texting.mock.platform);
  texting.mock.platform.submitCampaign = (...args) => { submissions.push(args[4]); return submitCampaign(...args); };
  Object.assign(workflows, { texting });
  Object.assign(workflows.audience.options, { texting });
  const service = new CommandService(db, undefined, identity.isOwner, undefined, undefined, identity.team, undefined, undefined, undefined, 'local', undefined, workflows);
  await service.execute('workspace.initialize', { name: 'Orchard Practice', brandName: 'Orchard', operationKey: randomUUID() }, actor);
  // Seed a sibling in this disposable database to verify draft isolation without a plan purchase.
  await db.tenant(actor.workspaceId,sql=>sql.query('INSERT INTO companies(workspace_id,id,name) VALUES($1,$2,$3)',
    [actor.workspaceId,randomUUID(),'Second practice company']));
  const workspace = await service.execute('workspace.get', {}, actor) as Workspace;
  for (const [key, value] of Object.entries({ carrier_daily_limit: 10, monthly_segment_allowance: 300,
    probation_canary_count: 1, probation_canary_minutes: 1, probation_min_days: 2, probation_delivered_min: 2,
    probation_risk_window_days: 2, probation_risk_minimum: 9, probation_pause_optout_bps: 2500, probation_suspend_optout_bps: 4000,
    probation_pause_filter_bps: 2500, probation_suspend_filter_bps: 4000, probation_initial_days: 1, probation_initial_daily_limit: 3, probation_daily_limit: 5 })) {
    await texting.operator('platform.textingSetSetting', { operationKey: randomUUID(), workspaceId: actor.workspaceId,
      key, value, expectedRevision: 0, reason: 'Synthetic browser exercise on loopback.' }, { userId: 'fixture', via: 'operator_api' });
  }
  const brandId = workspace.brands[0]!.id;
  const signup = await workflows.audience.execute('audienceOnboarding.configure', { brandId, operationKey: randomUUID(), enabled: true,
    purpose: 'orchard_news', policyVersion: 'v1', consentText: 'Email me orchard updates. I can unsubscribe at any time.', sourceDomain: 'orchard.example.test' }, actor) as { signupUrl: string };
  const allowed = new URL(signup.signupUrl);
  assert.equal(allowed.origin, origin);
  for (const url of Object.values(hostedBusinessUrls(allowed.href))) allowedSignup.add(url);
  allowed.searchParams.set('preview','sms');
  allowedSignup.add(allowed.href);
  server.on('request', createApp(config, service, new Authenticator(db, identity, workflows.billing.options)));
  worker = workflows.run(stop.signal);
  browser = await chromium.launch({ channel: process.env.FLOCKLETTER_BROWSER_CHANNEL ?? 'chrome' });
  const browserContext = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await browserContext.newPage();
  page.setDefaultTimeout(12_000);
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  const reviewEvidence = async () => {
    const companyId = await db.read(actor.workspaceId, async sql => (await sql.query<{ id: string }>('SELECT company_id AS id FROM company_brands WHERE brand_id=$1',[brandId])).rows[0]!.id);
    const evidence = await texting.execute('sms.onboardingStatus',{companyId},actor,'ui') as import('../src/shared/texting-onboarding.js').OnboardingView;
    const reviewer = {userId:'fixture-reviewer',via:'operator_api',mfaAt:new Date().toISOString()} as const;
    const letter=await texting.operator('platform.textingEvidenceCase',{workspaceId:actor.workspaceId,companyId,
      caseId:evidence.evidence!.caseId,action:'view',operationKey:randomUUID()},reviewer) as {contents:string};
    assert.ok(letter.contents.startsWith('FLOCKLETTER STAGING PRACTICE'));
    await texting.operator('platform.textingOnboardingReview', { operationKey: randomUUID(), workspaceId: actor.workspaceId,
      companyId, expectedRevision: 1, action: 'accept_evidence', reason: 'Reviewed fictional ownership letter in isolated practice.' },
    reviewer);
  };
  try {
    const review = await prove(page, origin, reviewEvidence);
    assert.equal(submissions.length, 1);
    const { description, messageFlow, samples, optInMessage, helpMessage, optOutMessage } = submissions[0]!;
    assert.deepEqual({ description, messageFlow, samples, optInMessage, helpMessage, optOutMessage }, review);
    const recipient = await browserContext.newPage();
    await recipient.goto(signup.signupUrl);
    if (!hosted) await recipient.getByRole('checkbox', { name: /As a past client/ }).waitFor();
    await recipient.locator('input[name=email]').fill('subscriber@orchard.example.test');
    const phone = '+13035550129';
    await recipient.locator('input[name=phone]').fill(phone);
    await recipient.locator('input[name=consentAffirmed]').check();
    await recipient.locator('input[name=smsConsent]').check();
    const [accepted] = await Promise.all([recipient.waitForResponse(r => r.request().method() === 'POST' && r.url() === signup.signupUrl),
      recipient.getByRole('button', { name: 'Subscribe' }).click()]);
    assert.ok(accepted.ok(), 'The public signup must accept the checked consent.');
    await db.tenant(actor.workspaceId, async sql => {
      // Match the inbound webhook's lock order while the delivery worker is still running.
      await lockWorkspace(sql, actor.workspaceId);
      const id = (await sql.query<{ id: string }>("SELECT id FROM sms_numbers WHERE state='active'")).rows[0]!.id;
      await texting.messaging.inbound(sql, actor.workspaceId, id, { From: phone, Body: 'HELP', MessageSid: 'SM-HELP-' + randomUUID() }, { help_words: ['HELP'] });
      const messages = await sql.query<{ purpose: string; rendered_body: string }>("SELECT purpose,rendered_body FROM sms_messages WHERE to_e164=$1 ORDER BY purpose", [phone]);
      assert.deepEqual(messages.rows, [{ purpose: 'confirmation', rendered_body: optInMessage }, { purpose: 'help', rendered_body: helpMessage }]);
    });
    await recipient.close();

    if (hosted) await page.setViewportSize({ width: 390, height: 844 });
    const composer = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Send a text', exact: true }) });
    const message = composer.locator('textarea');
    const reviewButton = composer.getByRole('button', { name: 'Review before sending' });
    await message.fill('Ask us about credit repair.');
    await composer.getByRole('button', { name: 'Save draft', exact: true }).click();
    await reviewButton.click();
    await composer.getByRole('alert').filter({ hasText: 'finance' }).waitFor();
    assert.ok(await composer.getByRole('button', { name: 'Send this text now' }).isDisabled());
    if (hosted) assert.ok(await composer.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await message.fill('New office hours this week.');
    assert.ok(await reviewButton.isDisabled());
    await composer.getByRole('button', { name: 'Save changes', exact: true }).click();
    await reviewButton.click();
    await composer.getByText(/Practice screening uses English keywords/).waitFor();
    assert.equal(await composer.getByRole('alert').count(), 0);
    console.log('Verified blocked practice broadcast, disabled stale review and review after correction.');
  } catch (error) {
    console.error((await page.locator('main').innerText()).slice(-3500));
    throw error;
  }
  assert.deepEqual(errors, []);
  console.log(hosted ? 'Verified actual hosted business, privacy, terms and opt-in pages, local rejection of two invalid files, downloaded letter attachment, fictional ownership review, one-step setup and submission, number activation and owner notices.'
    : 'Verified private draft recovery across reload, company isolation, stale-tab refusal, corrected policy, captured verification, number activation and owner notices.');
} finally {
  stop.abort();
  await worker;
  await browser?.close();
  await workflows?.close();
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  await db.close();
  await fixture.stop();
}
