import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  IMPORTED_HTML_ASSET_MARKER_PREFIX,
  IMPORTED_HTML_CANONICAL_BYTES,
  IMPORTED_HTML_SOURCE_BYTES,
  IMPORTED_HTML_UNSUBSCRIBE_MARKER,
  IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF,
  IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER,
} from '../src/shared/imported-html.js';
import { convertNewsletter } from '../src/shared/newsletter-import.js';
import {
  analyzeImportedHtml,
  applyRecipientUnsubscribe,
  renderImportedHtmlMarkup,
  verifyStoredImportedHtml,
} from '../src/server/imported-html.js';

const fixturePath = path.resolve('tests/fixtures/newsletters/ffk-december-2026-with-discount.html');
const fixtureBytes = readFileSync(fixturePath);
const fixtureHtml = fixtureBytes.toString('utf8');
const originalFilename = 'FFK_December_2026_Newsletter_with_discount(1).html';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

describe('Exact December 2026 HTML fixture identity and baseline blockers', () => {
  it('matches the verified original byte length and SHA-256 and reproduces the legacy Studio blocker', () => {
    expect(fixtureBytes.length).toBe(698_814);
    expect(sha256(fixtureBytes)).toBe(
      '203cf91205d5209266601c195c9f37afe27cd19b8eef0ba734f752f88b6c6c51',
    );
    // Existing Studio converter rejects files over 64 KiB and cannot convert tables.
    expect(() => convertNewsletter({ format: 'html', source: fixtureHtml })).toThrow(/64 KiB/);
    expect(() =>
      convertNewsletter({ format: 'html', source: '<table><tr><td>Cell</td></tr></table>' }),
    ).toThrow(/table/);
  });
});

describe('Preserve HTML design analysis, sanitization, and photo extraction', () => {
  it('preserves the exact fixture layout, extracts both original JPEGs, parses metadata, and prepares inline unsubscribe', async () => {
    const result = await analyzeImportedHtml({
      source: fixtureHtml,
      filename: originalFilename,
    });

    expect(result.originalFilename).toBe(originalFilename);
    expect(result.originalSha256).toBe(
      '203cf91205d5209266601c195c9f37afe27cd19b8eef0ba734f752f88b6c6c51',
    );
    expect(result.tableCount).toBe(14);
    expect(result.warnings).toEqual([]);
    expect(result.canonicalBytes).toBeLessThan(20_000);
    expect(result.canonicalHtml).not.toMatch(/data:image\//i);
    expect(result.canonicalHtml).toContain('@media only screen and (max-width:640px)');
    expect(result.canonicalHtml).toContain('mso-hide:all');
    expect(result.canonicalHtml).toContain('-webkit-text-size-adjust:100%');
    expect(result.canonicalHtml).toContain('max-width:640px');
    expect(result.canonicalHtml).toContain('role="presentation"');
    expect(result.canonicalHtml).not.toContain('{{');
    expect(result.canonicalHtml).not.toContain('}}');

    // Metadata suggestions: subject and reply-to are cleanly separated.
    expect(result.suggestions).toEqual({
      title: 'A little mountain magic awaits in Keystone',
      subject: 'A little mountain magic awaits in Keystone',
      replyTo: 'newsletter@frostyflamingokeystone.com',
      preheader:
        'A holiday discount on your next stay, festive events and snowy adventures in Keystone.',
    });

    // Photos: exact decoded dimensions, byte counts, and SHA-256 hashes.
    expect(result.images).toHaveLength(2);
    expect(result.placementCount).toBe(2);
    expect(result.images[0]).toMatchObject({
      marker: `${IMPORTED_HTML_ASSET_MARKER_PREFIX}img-1`,
      mime: 'image/jpeg',
      width: 1280,
      height: 670,
      sha256: '1d43aee79d265c38024fd40ded33fbad4323b6182a9e1dc9982fe9f29c34feee',
      alt: 'Snowy Keystone Lake viewed from Lakeside Village',
      placements: 1,
    });
    expect(result.images[0]!.bytes.length).toBe(247_569);
    expect(result.images[1]).toMatchObject({
      marker: `${IMPORTED_HTML_ASSET_MARKER_PREFIX}img-2`,
      mime: 'image/jpeg',
      width: 1280,
      height: 853,
      sha256: '42d73dcc97c90f394cbd3128c91f14e907d102174ca08cd3b7d86f0695823d27',
      alt: 'Frosty Flamingo Keystone living room',
      placements: 1,
    });
    expect(result.images[1]!.bytes.length).toBe(265_349);

    // Structural unsubscribe slot recognized in place, preserving original inline style.
    expect(result.unsubscribeSlot).toBe('inline');
    expect(result.canonicalHtml).toContain(`href="${IMPORTED_HTML_UNSUBSCRIBE_MARKER}"`);
    expect(result.canonicalHtml).toContain('color:#FFC3D4;text-decoration:underline');

    // Key content & plain-text fidelity (no CSS, no comments, no preheader duplication).
    expect(result.plainText).toContain('A little mountain magic');
    expect(result.plainText).toContain('Dec2026');
    expect(result.plainText).toContain('Valid for bookings made before December 31, 2026.');
    expect(result.plainText).toContain(
      'Check availability and pricing (https://www.frostyflamingokeystone.com/)',
    );
    expect(result.plainText).toContain('Snowy Keystone Lake viewed from Lakeside Village');
    expect(result.plainText).toContain('Frosty Flamingo Keystone living room');
    expect(result.plainText).toContain(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER);
    expect(result.plainText).not.toContain('border-collapse');
    expect(result.plainText).not.toContain('data:image/');
    expect(result.plainText).not.toContain('Replace the preview-only unsubscribe placeholder');
    // Section order preserved in plain text.
    const idxHero = result.plainText.indexOf('A little mountain magic');
    const idxPromo = result.plainText.indexOf('Dec2026');
    const idxCalendar = result.plainText.indexOf('Holiday happenings in Keystone');
    const idxWassail = result.plainText.indexOf('12 sips of wassail');
    const idxGift = result.plainText.indexOf('Give memories, not more things');
    const idxFooter = result.plainText.indexOf('Frosty Flamingo Hospitality, LLC');
    expect(idxHero).toBeGreaterThan(-1);
    expect(idxPromo).toBeGreaterThan(idxHero);
    expect(idxCalendar).toBeGreaterThan(idxPromo);
    expect(idxWassail).toBeGreaterThan(idxCalendar);
    expect(idxGift).toBeGreaterThan(idxWassail);
    expect(idxFooter).toBeGreaterThan(idxGift);
  });

  it('deduplicates repeated embedded images while keeping both placements in HTML', async () => {
    const png = await sharp({
      create: { width: 12, height: 12, channels: 3, background: { r: 125, g: 10, b: 45 } },
    })
      .png()
      .toBuffer();
    const uri = `data:image/png;base64,${png.toString('base64')}`;
    const html = `<!doctype html><html><body>
      <p>Hello mountain friends</p>
      <img src="${uri}" alt="First placement">
      <img src="${uri}" alt="Second placement">
    </body></html>`;
    const result = await analyzeImportedHtml({ source: html, filename: 'repeat.html' });
    expect(result.images).toHaveLength(1);
    expect(result.images[0]!.placements).toBe(2);
    expect(result.placementCount).toBe(2);
    expect(result.canonicalHtml.match(/flockletter-asset:img-1/g)).toHaveLength(2);
    expect(result.canonicalHtml).toContain('alt="First placement"');
    expect(result.canonicalHtml).toContain('alt="Second placement"');
  });

  it('substitutes preview placeholder vs recipient unsubscribe cleanly without duplicating footers', async () => {
    const analysis = await analyzeImportedHtml({ source: fixtureHtml, filename: originalFilename });
    const sourcesByMarker = new Map(
      analysis.images.map((img) => [img.marker, `cid:${img.sha256}`]),
    );
    const preview = renderImportedHtmlMarkup({
      canonicalHtml: analysis.canonicalHtml,
      plainText: analysis.plainText,
      unsubscribeSlot: analysis.unsubscribeSlot,
      sourcesByMarker,
      target: 'preview',
    });
    expect(preview.html).toContain(`href="${IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF}"`);
    expect(preview.html).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);
    expect(preview.html).toContain('Content-Security-Policy');
    expect(preview.text).toContain('Unsubscribe (recipient-specific link added at send time)');

    const delivery = renderImportedHtmlMarkup({
      canonicalHtml: analysis.canonicalHtml,
      plainText: analysis.plainText,
      unsubscribeSlot: analysis.unsubscribeSlot,
      sourcesByMarker,
      target: 'delivery',
    });
    expect(delivery.html).toContain(`href="${IMPORTED_HTML_UNSUBSCRIBE_MARKER}"`);
    expect(delivery.html).not.toContain('Content-Security-Policy');
    const url = 'https://flockletter.example.com/newsletter/opt-out?t=token123';
    const personalized = applyRecipientUnsubscribe(delivery.html, delivery.text, url);
    expect(personalized).not.toBeNull();
    expect(personalized!.html).toContain(`href="${url}"`);
    expect(personalized!.html).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);
    expect(personalized!.html).not.toContain('Unsubscribe from this newsletter');
    expect(personalized!.html.match(new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(1);
    expect(personalized!.text).toContain(`Unsubscribe: ${url}`);
    expect(personalized!.text).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER);
  });

  it('does not replace the word Unsubscribe in ordinary prose and falls back to appended footer', async () => {
    const html = `<!doctype html><html><body>
      <p>You can tell readers how to <span>Unsubscribe</span> at any time in your notes.</p>
    </body></html>`;
    const analysis = await analyzeImportedHtml({ source: html, filename: 'prose.html' });
    expect(analysis.unsubscribeSlot).toBe('append');
    expect(analysis.canonicalHtml).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);
    const rendered = renderImportedHtmlMarkup({
      canonicalHtml: analysis.canonicalHtml,
      plainText: analysis.plainText,
      unsubscribeSlot: 'append',
      sourcesByMarker: new Map(),
      target: 'delivery',
    });
    const applied = applyRecipientUnsubscribe(
      rendered.html,
      rendered.text,
      'https://flockletter.example.com/newsletter/opt-out?t=abc',
    );
    expect(applied!.html).toContain('Unsubscribe from this newsletter');
    expect(applied!.html).toContain('https://flockletter.example.com/newsletter/opt-out?t=abc');
  });

  it('sanitizes or rejects adversarial HTML, CSS, links, forged markers, spoofed MIME, and bad base64', async () => {
    const hostile = `<!doctype html><html><head>
      <meta http-equiv="refresh" content="0;url=https://evil.example">
      <style>
        @import url("https://evil.example/a.css");
        @font-face { font-family: Evil; src: url("https://evil.example/f.woff2"); }
        body { color: #333; background-image: url("https://evil.example/track.png"); position: fixed; }
        a[href^="https://secret"] { background: red; }
        .ok { padding: 12px; width: expression(alert(1)); }
      </style>
    </head><body>
      <script>alert(1)</script>
      <iframe src="https://evil.example"></iframe>
      <form action="https://evil.example"><input name="x"></form>
      <object data="https://evil.example/x.swf"></object>
      <svg><script>alert(2)</script></svg>
      <p onclick="steal()" style="color:#4A0A1E;behavior:url(x.htc)">Safe paragraph text.</p>
    </body></html>`;
    const clean = await analyzeImportedHtml({ source: hostile, filename: 'hostile.html' });
    expect(clean.canonicalHtml).toContain('Safe paragraph text.');
    expect(clean.canonicalHtml).not.toMatch(/<script|<iframe|<form|<object|<svg|onclick|http-equiv|@import|@font-face|background-image|position:|expression|behavior|evil\.example|attribute/i);
    expect(clean.warnings.length).toBeGreaterThanOrEqual(5);

    // Executable/private links rejected safely.
    for (const href of [
      'javascript:alert(1)',
      'http://insecure.example.com',
      'https://127.0.0.1/internal',
      'https://chatgpt.com/share/private',
    ]) {
      await expect(
        analyzeImportedHtml({
          source: `<!doctype html><html><body><p><a href="${href}">Click</a></p></body></html>`,
          filename: 'bad-link.html',
        }),
      ).rejects.toMatchObject({ code: 'unsupported_resource' });
    }

    // Remote image URL is rejected without fetching.
    await expect(
      analyzeImportedHtml({
        source: '<!doctype html><html><body><p>Hi</p><img src="https://example.com/photo.jpg" alt="Remote"></body></html>',
        filename: 'remote-img.html',
      }),
    ).rejects.toMatchObject({ code: 'unsupported_resource' });

    // Forged server markers rejected.
    await expect(
      analyzeImportedHtml({
        source: `<!doctype html><html><body><p>Hi</p><img src="${IMPORTED_HTML_ASSET_MARKER_PREFIX}img-1"></body></html>`,
        filename: 'forged.html',
      }),
    ).rejects.toMatchObject({ code: 'forged_marker' });

    // MIME spoofing (JPEG bytes declared as image/png) rejected.
    const jpegBuf = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 30, b: 40 } },
    })
      .jpeg()
      .toBuffer();
    await expect(
      analyzeImportedHtml({
        source: `<!doctype html><html><body><p>Hi</p><img src="data:image/png;base64,${jpegBuf.toString('base64')}" alt="Spoof"></body></html>`,
        filename: 'spoof.html',
      }),
    ).rejects.toMatchObject({ code: 'invalid_image' });

    // Malformed / non-canonical base64 rejected with distinct code.
    await expect(
      analyzeImportedHtml({
        source: '<!doctype html><html><body><p>Hi</p><img src="data:image/jpeg;base64,not!!valid" alt="Bad"></body></html>',
        filename: 'bad-b64.html',
      }),
    ).rejects.toMatchObject({ code: 'invalid_base64' });

    // Active SVG data URI rejected.
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
    await expect(
      analyzeImportedHtml({
        source: `<!doctype html><html><body><p>Hi</p><img src="data:image/svg+xml;base64,${svgB64}" alt="Svg"></body></html>`,
        filename: 'svg-data.html',
      }),
    ).rejects.toMatchObject({ code: 'invalid_image' });
  });

  it('enforces exact UTF-8 byte boundaries (including multibyte UTF-8) and canonical size cap', async () => {
    const prefix = '<!doctype html><html><body><p>';
    const suffix = '</p></body></html>';
    const overhead = Buffer.byteLength(prefix + suffix, 'utf8');

    // Multibyte UTF-8: 4-byte emoji pushing bytes just over 2 MiB while JS string length stays well below 2M.
    const emojiCount = Math.floor((IMPORTED_HTML_SOURCE_BYTES - overhead) / 4) + 1;
    const over2MiB = prefix + '🏔'.repeat(emojiCount) + suffix;
    expect(over2MiB.length).toBeLessThan(IMPORTED_HTML_SOURCE_BYTES);
    expect(Buffer.byteLength(over2MiB, 'utf8')).toBeGreaterThan(IMPORTED_HTML_SOURCE_BYTES);
    await expect(
      analyzeImportedHtml({ source: over2MiB, filename: 'emoji-over.html' }),
    ).rejects.toMatchObject({ code: 'source_too_large', status: 413 });

    // Canonical sanitized HTML > 256 KiB rejected cleanly.
    const overCanonical = prefix + 'a'.repeat(IMPORTED_HTML_CANONICAL_BYTES + 100) + suffix;
    await expect(
      analyzeImportedHtml({ source: overCanonical, filename: 'canonical-over.html' }),
    ).rejects.toMatchObject({ code: 'canonical_too_large' });

    // Stored document verifier rejects forged markers or script tags.
    expect(
      verifyStoredImportedHtml({
        version: 1,
        html: '<!doctype html><html><body><script>bad()</script><p>x</p></body></html>',
        text: 'x',
        assets: [],
        sanitizerVersion: 'html-email-v1',
        originalFilename: 'x.html',
        originalSha256: 'a'.repeat(64),
      }),
    ).toMatch(/script/i);
  });
});
