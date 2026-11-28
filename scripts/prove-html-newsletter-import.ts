// End-to-end browser verification + desktop (640px) & mobile (375px) visual/layout comparison
// for the exact December 2026 HTML newsletter fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type FrameLocator, type Page } from 'playwright-core';
import type { AssetSummary, Campaign } from '../src/shared/contracts.js';
import { startStudioProof } from './studio-proof-fixture.js';
import { rejectOptionalCookies } from './browser-cookie-choice.js';

const fixturePath = path.resolve('tests/fixtures/newsletters/ffk-december-2026-with-discount.html');
const uploadName = 'FFK_December_2026_Newsletter_with_discount(1).html';
const expectedFixtureSha = '203cf91205d5209266601c195c9f37afe27cd19b8eef0ba734f752f88b6c6c51';
const img1Sha = '1d43aee79d265c38024fd40ded33fbad4323b6182a9e1dc9982fe9f29c34feee';
const img2Sha = '42d73dcc97c90f394cbd3128c91f14e907d102174ca08cd3b7d86f0695823d27';

async function measureEmailLayout(frame: FrameLocator) {
  return frame.locator('body').evaluate((body) => {
    const docEl = body.ownerDocument.documentElement;
    const main = body.querySelector('.main') as HTMLElement | null;
    const h1 = body.querySelector('h1') as HTMLElement | null;
    const hero = body.querySelector('.herohead') as HTMLElement | null;
    const cta = Array.from(body.querySelectorAll('a')).find(
      (a) => a.textContent?.trim() === 'Check availability and pricing',
    ) as HTMLElement | null;
    const imgs = Array.from(body.querySelectorAll('img')).map((img) => {
      const rect = img.getBoundingClientRect();
      return {
        alt: img.alt,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        top: Math.round(rect.top),
        complete: img.complete,
      };
    });
    return {
      tableCount: body.querySelectorAll('table').length,
      scrollWidth: docEl.scrollWidth,
      clientWidth: docEl.clientWidth,
      overflowPx: Math.max(0, docEl.scrollWidth - docEl.clientWidth),
      bodyBg: getComputedStyle(body).backgroundColor,
      mainWidth: main ? Math.round(main.getBoundingClientRect().width) : 0,
      mainRadius: main ? getComputedStyle(main).borderRadius : '',
      heroBg: hero ? getComputedStyle(hero).backgroundColor : '',
      h1FontSize: h1 ? getComputedStyle(h1).fontSize : '',
      h1Color: h1 ? getComputedStyle(h1).color : '',
      ctaBg: cta ? getComputedStyle(cta.parentElement!).backgroundColor : '',
      ctaText: cta?.textContent?.trim() ?? '',
      ctaHref: cta?.getAttribute('href') ?? '',
      imgs,
    };
  });
}

async function measureBaseline(browser: Browser, origin: string, html: string, width: number) {
  const page = await browser.newPage({ viewport: { width, height: 1200 } });
  const externalRequests: string[] = [];
  const baselineUrl = `${origin}/__html_import_baseline`;
  await page.route('**/*', (route) => {
    const reqUrl = route.request().url();
    if (reqUrl === baselineUrl) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><body style="margin:0"><iframe title="Baseline" sandbox="" style="border:0;width:${width}px;height:1200px"></iframe></body></html>`,
      });
    }
    const url = new URL(reqUrl);
    if (['about:', 'data:', 'blob:'].includes(url.protocol)) return route.continue();
    externalRequests.push(url.origin);
    return route.abort();
  });
  await page.goto(baselineUrl);
  await page.locator('iframe[title="Baseline"]').evaluate((el, doc) => {
    (el as HTMLIFrameElement).srcdoc = doc;
  }, html);
  const frame = page.frameLocator('iframe[title="Baseline"]');
  await frame.locator('img').nth(1).waitFor();
  const metrics = await measureEmailLayout(frame);
  await page.close();
  assert.deepEqual(externalRequests, []);
  return metrics;
}

const dir = await mkdtemp(path.join(tmpdir(), 'flockletter-html-import-browser-'));
const site = await startStudioProof();
let browser: Browser | undefined;

try {
  const rawBytes = await readFile(fixturePath);
  assert.equal(rawBytes.length, 698_814);
  assert.equal(createHash('sha256').update(rawBytes).digest('hex'), expectedFixtureSha);
  const fixtureHtml = rawBytes.toString('utf8');
  const uploadPath = path.join(dir, uploadName);
  await copyFile(fixturePath, uploadPath);

  browser = await chromium.launch({ channel: process.env.FLOCKLETTER_BROWSER_CHANNEL ?? 'chromium' });
  const baselineDesktop = await measureBaseline(browser, site.origin, fixtureHtml, 680);
  const baselineMobile = await measureBaseline(browser, site.origin, fixtureHtml, 375);

  const page: Page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(15000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === site.origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    errors.push('Unexpected network request to ' + url.origin);
    return route.abort();
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });

  const initialAssets = await site.command<AssetSummary[]>('asset.list', { brandId: site.brandId });
  await page.goto(site.origin);
  await rejectOptionalCookies(page);
  await button('Campaigns').click();
  await page.getByRole('combobox', { name: /^Brand for new campaign/ }).selectOption(site.brandId);
  await button('Import newsletter').click();

  // Select Preserve HTML design and upload the exact unmodified file with parentheses & spaces.
  await page.getByRole('combobox', { name: /^Import mode/ }).selectOption('preserve-html');
  await page.getByLabel('Newsletter file', { exact: true }).setInputFiles(uploadPath);

  // Verify automatic photo detection, metadata suggestions, unsubscribe notice, and preview.
  await page.getByText('2 embedded photos detected').waitFor();
  assert.equal(
    await page.getByLabel('Draft title', { exact: true }).inputValue(),
    'A little mountain magic awaits in Keystone',
  );
  assert.equal(
    await page.getByLabel('Email subject', { exact: true }).inputValue(),
    'A little mountain magic awaits in Keystone',
  );
  assert.equal(
    await page.getByLabel('Reply-to', { exact: true }).inputValue(),
    'newsletter@frostyflamingokeystone.com',
  );
  assert.equal(
    await page.getByLabel('Preheader', { exact: true }).inputValue(),
    'A holiday discount on your next stay, festive events and snowy adventures in Keystone.',
  );
  await page.getByText(/working recipient-specific unsubscribe link/).waitFor();

  // Preview alone must not create drafts or persist new assets.
  assert.deepEqual(await site.command('campaign.list', {}), []);
  assert.equal(
    (await site.command<AssetSummary[]>('asset.list', { brandId: site.brandId })).length,
    initialAssets.length,
  );

  // Create draft and verify reopening retains HTML mode, metadata, assets, and layout.
  await button('Create draft').click();
  await page.getByRole('heading', { name: 'Preserve HTML design' }).waitFor();
  await page.reload();
  await button('Campaigns').click();
  await button('Edit A little mountain magic awaits in Keystone').click();
  await page.getByRole('heading', { name: 'Preserve HTML design' }).waitFor();

  // Edit metadata and save draft -> version 2.
  await page.getByLabel('Title', { exact: true }).fill('Keystone December 2026');
  await button('Save draft').click();
  await page.getByText('Saved version 2.', { exact: true }).waitFor();

  // Open Preview & check and verify desktop + mobile layout fidelity vs isolated baseline!
  await button('Preview & check').click();
  const frame = page.frameLocator('iframe[title="Campaign email preview"]');
  await frame.locator('img').nth(1).waitFor();

  await button('Desktop').click();
  const importedDesktop = await measureEmailLayout(frame);
  await button('Mobile').click();
  const importedMobile = await measureEmailLayout(frame);

  for (const [label, actual, expected] of [
    ['Desktop (680px viewport / 640px card)', importedDesktop, baselineDesktop],
    ['Mobile (375px viewport)', importedMobile, baselineMobile],
  ] as const) {
    assert.equal(actual.tableCount, 14, `${label}: 14 tables preserved`);
    assert.equal(actual.overflowPx, 0, `${label}: zero horizontal overflow`);
    assert.equal(actual.bodyBg, expected.bodyBg, `${label}: body background color`);
    assert.equal(actual.heroBg, expected.heroBg, `${label}: hero background color`);
    assert.equal(actual.h1FontSize, expected.h1FontSize, `${label}: h1 font size (media query check)`);
    assert.equal(actual.h1Color, expected.h1Color, `${label}: h1 color`);
    assert.ok(
      Math.abs(actual.mainWidth - expected.mainWidth) <= 2,
      `${label}: main card width matches baseline (${actual.mainWidth} vs ${expected.mainWidth})`,
    );
    assert.equal(actual.mainRadius, expected.mainRadius, `${label}: main card border-radius`);
    assert.equal(actual.ctaText, 'Check availability and pricing', `${label}: CTA label`);
    assert.equal(actual.ctaHref, 'https://www.frostyflamingokeystone.com/', `${label}: CTA URL`);
    assert.equal(actual.imgs.length, 2, `${label}: 2 images rendered`);
    for (let i = 0; i < 2; i++) {
      assert.equal(actual.imgs[i]!.complete, true, `${label}: image ${i + 1} loaded`);
      assert.equal(actual.imgs[i]!.naturalWidth, expected.imgs[i]!.naturalWidth, `${label}: image ${i + 1} naturalWidth`);
      assert.equal(actual.imgs[i]!.naturalHeight, expected.imgs[i]!.naturalHeight, `${label}: image ${i + 1} naturalHeight`);
      assert.equal(actual.imgs[i]!.alt, expected.imgs[i]!.alt, `${label}: image ${i + 1} alt`);
      assert.ok(
        Math.abs(actual.imgs[i]!.width - expected.imgs[i]!.width) <= 2,
        `${label}: image ${i + 1} rendered width matches baseline (${actual.imgs[i]!.width} vs ${expected.imgs[i]!.width})`,
      );
      assert.ok(
        Math.abs(actual.imgs[i]!.top - expected.imgs[i]!.top) <= 6,
        `${label}: image ${i + 1} vertical position matches baseline (${actual.imgs[i]!.top} vs ${expected.imgs[i]!.top})`,
      );
    }
  }

  // Verify the footer Unsubscribe link in preview is the non-recipient placeholder (never a real token).
  const unsubHref = await frame.getByRole('link', { name: /Unsubscribe/ }).getAttribute('href');
  assert.equal(unsubHref, '#unsubscribe-preview');

  // Verify replacement HTML upload from reopened draft bumps version cleanly to v3.
  await button('Replace HTML file').click();
  await page.getByLabel('Newsletter file', { exact: true }).setInputFiles(uploadPath);
  await page.getByText('2 embedded photos detected').waitFor();
  await button('Replace draft').click();
  await page.getByText('Saved version 3.', { exact: true }).waitFor();

  // Verify stored assets & hashes without duplicates.
  const drafts = await site.command<Campaign[]>('campaign.list', {});
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.version, 3);
  assert.equal(drafts[0]!.content.importedHtml?.version, 1);
  const assets = await site.command<AssetSummary[]>('asset.list', { brandId: site.brandId });
  assert.equal(assets.length, initialAssets.length + 2);
  assert.deepEqual(
    drafts[0]!.content.assetIds.map((id) => assets.find((a) => a.id === id)?.sha256),
    [img1Sha, img2Sha],
  );
  assert.deepEqual(errors, []);

  console.info(
    JSON.stringify(
      {
        status: 'passed',
        fixture: uploadName,
        desktopComparison: { actual: importedDesktop, baseline: baselineDesktop },
        mobileComparison: { actual: importedMobile, baseline: baselineMobile },
        assetHashes: [img1Sha, img2Sha],
      },
      null,
      2,
    ),
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await site.close();
    await rm(dir, { recursive: true, force: true });
  }
}
