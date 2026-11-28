import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import type { Authenticator } from '../src/server/auth.js';
import type { Config } from '../src/server/config.js';
import { CommandService, type Actor } from '../src/server/service.js';
import { DeliveryWorker } from '../src/server/campaign/delivery-worker.js';
import { SesSimulatorProvider } from '../src/server/campaign/ses-simulator.js';
import { CustomerResendProvider } from '../src/server/customer-delivery/resend.js';
import { CustomerSesProvider } from '../src/server/customer-delivery/ses.js';
import { legalFooter } from '../src/server/customer-delivery/sender.js';
import { parseResendRoute } from '../src/server/customer-delivery/resend-route.js';
import { parseSesRoute } from '../src/server/campaign/ses-runtime.js';
import { renderPreview } from '../src/server/content.js';
import { applyRecipientUnsubscribe } from '../src/server/imported-html.js';
import { loadMarketingLinks } from '../src/server/subscribers/marketing-links.js';
import { SubscriberIntake } from '../src/server/subscribers/intake.js';
import { ConfirmationWorker } from '../src/server/confirmation/worker.js';
import { CapturedConfirmation } from '../src/server/confirmation/provider.js';
import { consentPolicy } from '../src/shared/subscriber.js';
import {
  IMPORTED_HTML_ASSET_MARKER_PREFIX,
  IMPORTED_HTML_IMPORT_ENVELOPE_BYTES,
  IMPORTED_HTML_UNSUBSCRIBE_MARKER,
  IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF,
} from '../src/shared/imported-html.js';
import { limits, type AssetSummary, type Campaign } from '../src/shared/contracts.js';
import type { HtmlImportPreviewResult } from '../src/server/newsletter-import.js';
import { RecordingProvider, startDeliveryFixture } from './staging-delivery-fixture.js';

const fixturePath = path.resolve('tests/fixtures/newsletters/ffk-december-2026-with-discount.html');
const fixtureHtml = readFileSync(fixturePath, 'utf8');
const originalFilename = 'FFK_December_2026_Newsletter_with_discount(1).html';
const img1Sha = '1d43aee79d265c38024fd40ded33fbad4323b6182a9e1dc9982fe9f29c34feee';
const img2Sha = '42d73dcc97c90f394cbd3128c91f14e907d102174ca08cd3b7d86f0695823d27';

let site: Awaited<ReturnType<typeof startDeliveryFixture>>;
let serverUrl = '';
let closeServer: () => Promise<void>;
let activeService: CommandService;
const tokenMap = new Map<string, Actor>();

beforeAll(async () => {
  site = await startDeliveryFixture();
  activeService = new CommandService(site.db, undefined, site.identity.isOwner);
  const config: Config = {
    environment: 'test',
    host: '127.0.0.1',
    port: 0,
    origin: 'http://127.0.0.1',
    browserOrigins: ['http://127.0.0.1'],
    localIdentity: true,
    databaseUrl: undefined,
    databasePoolMax: 5,
  };
  const app = createApp(config, activeService, {
    authenticate: async (req: { get(name: string): string | undefined }) => {
      const auth = req.get('authorization') ?? '';
      const token = auth.replace(/^Bearer\s+/i, '');
      const actor = tokenMap.get(token);
      if (!actor) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      return actor;
    },
  } as unknown as Authenticator);
  const listener = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = listener.address() as { port: number };
  serverUrl = `http://127.0.0.1:${addr.port}`;
  closeServer = () => new Promise<void>((resolve, reject) => listener.close((e) => (e ? reject(e) : resolve())));
});

afterAll(async () => {
  await closeServer?.();
  await site?.close();
});

async function httpCommand(token: string, name: string, body: unknown) {
  const response = await fetch(`${serverUrl}/api/v1/commands/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

async function mcpCall(token: string, name: string, args: unknown) {
  const response = await fetch(`${serverUrl}/api/v1/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe('Preserve HTML design canonical HTTP, MCP, lifecycle, security, and delivery', () => {
  it('supports end-to-end HTTP preview, commit, idempotent retry, metadata update, replace, and stale-version rejection', async () => {
    const ws = await site.workspace();
    const ownerToken = `flk_owner_${randomUUID()}`;
    tokenMap.set(ownerToken, ws.owner);

    // Preview does not persist assets or create a draft.
    const previewRes = await httpCommand(ownerToken, 'campaign.previewHtmlImport', {
      brandId: ws.brandId,
      source: fixtureHtml,
      filename: originalFilename,
    });
    expect(previewRes.status).toBe(200);
    const preview = previewRes.json.result as HtmlImportPreviewResult;
    expect(preview.photoCount).toBe(2);
    expect(preview.tableCount).toBe(14);
    expect(preview.metadata.title).toBe('A little mountain magic awaits in Keystone');
    expect(preview.metadata.subject).toBe('A little mountain magic awaits in Keystone');
    expect(preview.metadata.replyTo).toBe('newsletter@frostyflamingokeystone.com');
    expect(preview.unsubscribe.mode).toBe('inline');
    expect(await activeService.execute('asset.list', { brandId: ws.brandId }, ws.owner)).toEqual([]);
    expect(await activeService.execute('campaign.list', {}, ws.owner)).toEqual([]);

    // Tampering with metadata invalidates the digest.
    const staleDigestRes = await httpCommand(ownerToken, 'campaign.commitHtmlImport', {
      brandId: ws.brandId,
      source: fixtureHtml,
      filename: originalFilename,
      ...preview.metadata,
      subject: 'Changed after preview',
      digest: preview.digest,
      operationKey: randomUUID(),
    });
    expect(staleDigestRes.status).toBe(409);
    expect((staleDigestRes.json.error as { code: string }).code).toBe('import_changed');

    // Commit exact reviewed digest; retry with same operationKey is idempotent.
    const opKey = randomUUID();
    const commitPayload = {
      brandId: ws.brandId,
      source: fixtureHtml,
      filename: originalFilename,
      ...preview.metadata,
      digest: preview.digest,
      operationKey: opKey,
    };
    const commitRes = await httpCommand(ownerToken, 'campaign.commitHtmlImport', commitPayload);
    expect(commitRes.status).toBe(200);
    const draft = commitRes.json.result as Campaign;
    expect(draft.version).toBe(1);
    expect(draft.content.importedHtml?.version).toBe(1);
    expect(draft.content.importedHtml?.originalFilename).toBe(originalFilename);
    expect(draft.content.assetIds).toHaveLength(2);

    const retryRes = await httpCommand(ownerToken, 'campaign.commitHtmlImport', commitPayload);
    expect(retryRes.status).toBe(200);
    expect((retryRes.json.result as Campaign).id).toBe(draft.id);

    const assets = (await activeService.execute('asset.list', { brandId: ws.brandId }, ws.owner)) as AssetSummary[];
    expect(assets).toHaveLength(2);
    expect(assets.map((a) => a.sha256).sort()).toEqual([img1Sha, img2Sha].sort());

    // Saved preview renders both original JPEGs and preview-only unsubscribe target.
    const savedPreview = (await activeService.execute(
      'campaign.preview',
      { id: draft.id, expectedVersion: draft.version },
      ws.owner,
    )) as { html: string; text: string };
    expect(savedPreview.html).toContain('data:image/jpeg;base64,');
    expect(savedPreview.html).toContain(IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF);
    expect(savedPreview.html).not.toContain(IMPORTED_HTML_ASSET_MARKER_PREFIX);
    expect(savedPreview.html).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);

    // Metadata update preserves importedHtml mode; stripping importedHtml is rejected.
    const stripRes = await httpCommand(ownerToken, 'campaign.update', {
      operationKey: randomUUID(),
      id: draft.id,
      expectedVersion: draft.version,
      content: { ...draft.content, importedHtml: undefined },
    });
    expect(stripRes.status).toBe(409);
    expect((stripRes.json.error as { code: string }).code).toBe('imported_html_required');

    const updated = (await activeService.execute(
      'campaign.update',
      {
        operationKey: randomUUID(),
        id: draft.id,
        expectedVersion: draft.version,
        content: { ...draft.content, title: 'December Keystone Final' },
      },
      ws.owner,
    )) as Campaign;
    expect(updated.version).toBe(2);
    expect(updated.content.title).toBe('December Keystone Final');
    expect(updated.content.importedHtml?.originalSha256).toBe(draft.content.importedHtml?.originalSha256);

    // Explicit replace with stale version fails cleanly.
    const staleReplaceRes = await httpCommand(ownerToken, 'campaign.previewHtmlImport', {
      brandId: ws.brandId,
      source: fixtureHtml,
      filename: originalFilename,
      replace: { id: draft.id, expectedVersion: 1 },
    });
    expect(staleReplaceRes.status).toBe(409);
    expect((staleReplaceRes.json.error as { code: string }).code).toBe('version_conflict');

    // Explicit replace with current version succeeds and deduplicates existing images.
    const replacePreview = (await activeService.execute(
      'campaign.previewHtmlImport',
      {
        brandId: ws.brandId,
        source: fixtureHtml,
        filename: originalFilename,
        replace: { id: draft.id, expectedVersion: 2 },
      },
      ws.owner,
    )) as HtmlImportPreviewResult;
    const replaced = (await activeService.execute(
      'campaign.commitHtmlImport',
      {
        brandId: ws.brandId,
        source: fixtureHtml,
        filename: originalFilename,
        ...replacePreview.metadata,
        replace: { id: draft.id, expectedVersion: 2 },
        digest: replacePreview.digest,
        operationKey: randomUUID(),
      },
      ws.owner,
    )) as Campaign;
    expect(replaced.version).toBe(3);
    const assetsAfterReplace = (await activeService.execute(
      'asset.list',
      { brandId: ws.brandId },
      ws.owner,
    )) as AssetSummary[];
    expect(assetsAfterReplace).toHaveLength(2);
  });

  it('works over hosted MCP with matching permissions, enforces assets:write, rejects foreign assets, and bounds oversized envelopes', async () => {
    const wsA = await site.workspace();
    const wsB = await site.workspace();

    // Connection with draft:write ONLY can preview, but cannot commit newly extracted images without assets:write.
    const draftOnlyToken = `flk_draft_${randomUUID()}`;
    tokenMap.set(draftOnlyToken, {
      ...wsA.owner,
      kind: 'connection',
      actorId: `connection:${randomUUID()}`,
      scopes: ['read', 'draft:write'],
      brandIds: [wsA.brandId],
    });
    const mcpPreview = await mcpCall(draftOnlyToken, 'campaign_previewHtmlImport', {
      brandId: wsA.brandId,
      source: fixtureHtml,
      filename: originalFilename,
    });
    expect(mcpPreview.status).toBe(200);
    const previewBody = JSON.parse(
      ((mcpPreview.json.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as HtmlImportPreviewResult;
    expect(previewBody.photoCount).toBe(2);

    const mcpDeniedCommit = await mcpCall(draftOnlyToken, 'campaign_commitHtmlImport', {
      brandId: wsA.brandId,
      source: fixtureHtml,
      filename: originalFilename,
      ...previewBody.metadata,
      digest: previewBody.digest,
      operationKey: randomUUID(),
    });
    expect(mcpDeniedCommit.status).toBe(200);
    expect((mcpDeniedCommit.json.result as { isError?: boolean }).isError).toBe(true);
    expect(
      ((mcpDeniedCommit.json.result as { content: Array<{ text: string }> }).content[0]!).text,
    ).toContain('scope_required');
    expect(await activeService.execute('asset.list', { brandId: wsA.brandId }, wsA.owner)).toEqual([]);

    // Connection with draft:write + assets:write succeeds over hosted MCP!
    const fullConnToken = `flk_full_${randomUUID()}`;
    tokenMap.set(fullConnToken, {
      ...wsA.owner,
      kind: 'connection',
      actorId: `connection:${randomUUID()}`,
      scopes: ['read', 'draft:write', 'assets:write'],
      brandIds: [wsA.brandId],
    });
    const mcpCommit = await mcpCall(fullConnToken, 'campaign_commitHtmlImport', {
      brandId: wsA.brandId,
      source: fixtureHtml,
      filename: originalFilename,
      ...previewBody.metadata,
      digest: previewBody.digest,
      operationKey: randomUUID(),
    });
    expect(mcpCommit.status).toBe(200);
    const savedViaMcp = JSON.parse(
      ((mcpCommit.json.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as Campaign;
    expect(savedViaMcp.content.importedHtml?.assets).toHaveLength(2);

    // Foreign-brand asset IDs in direct campaign.create fail server-side.
    const wsBToken = `flk_wsb_${randomUUID()}`;
    tokenMap.set(wsBToken, wsB.owner);
    const foreignCreate = await httpCommand(wsBToken, 'campaign.create', {
      operationKey: randomUUID(),
      brandId: wsB.brandId,
      content: savedViaMcp.content,
    });
    expect(foreignCreate.status).toBe(422);
    expect((foreignCreate.json.error as { code: string }).code).toBe('image_unavailable');

    // Over-limit HTTP request (> 16 MiB) fails with 413 before parsing; unrelated MCP tool > 1 MiB fails with 413.
    const hugeRes = await fetch(`${serverUrl}/api/v1/commands/campaign.previewHtmlImport`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fullConnToken}`, 'content-type': 'application/json' },
      body: '{"source":"' + 'x'.repeat(IMPORTED_HTML_IMPORT_ENVELOPE_BYTES + 1024) + '"}',
    });
    expect(hugeRes.status).toBe(413);

    const oversizedOtherMcp = await mcpCall(fullConnToken, 'campaign_list', {
      padding: 'x'.repeat(1_100_000),
    });
    expect(oversizedOtherMcp.status).toBe(413);
  });

  it('rolls back atomically on storage quota failure without committing a broken draft or orphan assets', async () => {
    const ws = await site.workspace();
    // Fill workspace storage so only 100 KiB remains (first photo is 247 KiB).
    const fillerBytes = Buffer.alloc(limits.fileBytes, 0x41);
    const fillerCount = Math.floor(limits.workspaceBytes / limits.fileBytes);
    await site.db.tenant(ws.workspaceId, async (sql) => {
      for (let i = 0; i < fillerCount; i++) {
        await sql.query(
          'INSERT INTO assets(workspace_id,id,brand_id,item_key,name,mime,bytes,sha256,width,height) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [
            ws.workspaceId,
            randomUUID(),
            ws.brandId,
            `filler-${i}`,
            `filler-${i}.png`,
            'image/png',
            fillerBytes,
            createHash('sha256').update(fillerBytes).digest('hex'),
            10,
            10,
          ],
        );
      }
    });
    const preview = (await activeService.execute(
      'campaign.previewHtmlImport',
      { brandId: ws.brandId, source: fixtureHtml, filename: originalFilename },
      ws.owner,
    )) as HtmlImportPreviewResult;

    await expect(
      activeService.execute(
        'campaign.commitHtmlImport',
        {
          brandId: ws.brandId,
          source: fixtureHtml,
          filename: originalFilename,
          ...preview.metadata,
          digest: preview.digest,
          operationKey: randomUUID(),
        },
        ws.owner,
      ),
    ).rejects.toMatchObject({ code: 'storage_limit' });

    // Zero drafts committed and zero new assets left behind.
    expect(await activeService.execute('campaign.list', {}, ws.owner)).toEqual([]);
    const remainingAssets = (await activeService.execute(
      'asset.list',
      { brandId: ws.brandId },
      ws.owner,
    )) as AssetSummary[];
    expect(remainingAssets).toHaveLength(fillerCount);
  });

  it('produces valid inline CID attachments, headers, and single working unsubscribe link across Resend, SES, and rehearsal capture', async () => {
    const ws = await site.workspace();
    const origin = 'https://mail.example.test';
    const recipientEmail = 'reader@campaign.test';
    const marketing = loadMarketingLinks(origin, {
      FLOCKLETTER_UNSUBSCRIBE_BINDINGS: JSON.stringify([{ workspaceId: ws.workspaceId, brandId: ws.brandId }]),
      FLOCKLETTER_UNSUBSCRIBE_SIGNING_KEY: randomBytes(32).toString('hex'),
    })!;
    const intakeBinding = {
      workspaceId: ws.workspaceId,
      brandId: ws.brandId,
      origin,
      sourceDomain: 'shop.example.test',
      key: randomBytes(32),
      sender: 'mail@example.test',
      mode: 'capture' as const,
      recipients: new Set([recipientEmail]),
    };
    const intake = new SubscriberIntake(site.db, intakeBinding);
    const confirmations = new CapturedConfirmation();
    const confirmWorker = new ConfirmationWorker(site.db, intakeBinding, confirmations, site.identity.isOwner);
    const service = new CommandService(
      site.db,
      intake,
      site.identity.isOwner,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      'test',
      marketing,
    );
    const capture = new RecordingProvider();
    const deliveryWorker = new DeliveryWorker(
      site.db,
      site.identity.isOwner,
      capture,
      undefined,
      undefined,
      marketing,
    );

    // Heartbeat the confirmation worker first, then sign up and confirm one recipient.
    await confirmWorker.tick();
    await service.execute('intake.configure', { operationKey: randomUUID(), brandId: ws.brandId, enabled: true }, ws.owner);
    const conn = (await service.execute(
      'connection.create',
      {
        operationKey: randomUUID(),
        name: 'Intake',
        scopes: ['subscriber:signup'],
        brandIds: [ws.brandId],
        expiresInDays: 1,
      },
      ws.owner,
    )) as { connection: { id: string } };
    await intake.signup(
      { ...ws.owner, kind: 'connection', actorId: `connection:${conn.connection.id}`, scopes: ['subscriber:signup'], brandIds: [ws.brandId] },
      ws.brandId,
      randomUUID(),
      {
        email: recipientEmail,
        purpose: consentPolicy.purpose,
        consentAffirmed: true,
        consentVersion: consentPolicy.version,
        consentText: consentPolicy.text,
        source: 'storefront-footer',
        sourceDomain: 'shop.example.test',
      },
    );
    await confirmWorker.tick();
    const confirmation = [...confirmations.messages.values()][0]!;
    await intake.act('confirm', new URL(confirmation.confirm).hash.slice(1));

    // Import and commit the exact December 2026 HTML newsletter.
    const preview = (await service.execute(
      'campaign.previewHtmlImport',
      { brandId: ws.brandId, source: fixtureHtml, filename: originalFilename },
      ws.owner,
    )) as HtmlImportPreviewResult;
    const draft = (await service.execute(
      'campaign.commitHtmlImport',
      {
        brandId: ws.brandId,
        source: fixtureHtml,
        filename: originalFilename,
        ...preview.metadata,
        digest: preview.digest,
        operationKey: randomUUID(),
      },
      ws.owner,
    )) as Campaign;

    // Review and run a rehearsal with unsubscribe enabled -> verify captured envelope.
    const rehearsal = (await service.execute(
      'rehearsal.review',
      {
        operationKey: randomUUID(),
        brandId: ws.brandId,
        campaignId: draft.id,
        expectedVersion: draft.version,
        audience: 'confirmed',
        includeUnsubscribe: true,
        transport: 'provider_test',
      },
      ws.owner,
    )) as { id: string };
    await service.execute('rehearsal.approve', { operationKey: randomUUID(), brandId: ws.brandId, id: rehearsal.id }, ws.owner);
    await deliveryWorker.tick(ws.workspaceId, ws.brandId, rehearsal.id);

    expect(capture.submitted).toHaveLength(1);
    const sent = capture.submitted[0]!;
    expect(sent.html).not.toContain('data:image/');
    expect(sent.html).not.toContain(IMPORTED_HTML_ASSET_MARKER_PREFIX);
    expect(sent.html).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);
    expect(sent.html).toContain(`cid:${img1Sha}`);
    expect(sent.html).toContain(`cid:${img2Sha}`);
    expect(sent.html).toContain(sent.unsubscribe!.url);
    expect(sent.html).not.toContain('Unsubscribe from this newsletter');
    expect(sent.images.map((i) => i.sha256)).toEqual([img1Sha, img2Sha]);
    expect(sent.text).toContain('Dec2026');
    expect(sent.text).toContain(`Unsubscribe: ${sent.unsubscribe!.url}`);

    // Now verify CustomerResendProvider, CustomerSesProvider, and SesSimulatorProvider with exact captured payloads!
    const assets = await site.db.tenant(ws.workspaceId, async (sql) =>
      (
        await sql.query<{ id: string; name: string; mime: string; sha256: string; bytes: Buffer }>(
          'SELECT id,name,mime,sha256,bytes FROM assets WHERE brand_id=$1 AND id=ANY($2::uuid[])',
          [ws.brandId, draft.content.assetIds],
        )
      ).rows,
    );
    const orderedImages = draft.content.assetIds.map((id) => assets.find((a) => a.id === id)!);
    const deliveryRender = renderPreview(
      draft,
      orderedImages.map(({ name, sha256 }) => ({ name, sha256 })),
      { target: 'delivery' },
    );
    const withLegal = legalFooter(
      deliveryRender.html,
      deliveryRender.text,
      {
        fromName: 'Frosty Flamingo Keystone',
        fromEmail: 'news@frostyflamingokeystone.com',
        replyTo: 'newsletter@frostyflamingokeystone.com',
        organization: 'Frosty Flamingo Hospitality, LLC',
        postalAddress: 'PO Box 1079, Keystone, CO 80435',
        revision: 1,
      },
      null,
    );
    const customerUnsubUrl = `${origin}/newsletter/opt-out?t=validToken_123`;
    const personalized = applyRecipientUnsubscribe(withLegal.html, withLegal.text, customerUnsubUrl)!;
    const envelope = {
      operationKey: randomUUID(),
      workspaceId: ws.workspaceId,
      brandId: ws.brandId,
      to: 'reader@example.com',
      subject: draft.content.subject,
      html: personalized.html,
      text: personalized.text,
      images: orderedImages,
      unsubscribe: { url: customerUnsubUrl },
      sender: { name: 'Frosty Flamingo Keystone', replyTo: 'newsletter@frostyflamingokeystone.com' },
      purpose: 'broadcast' as const,
    };

    // 1) Resend adapter payload verification.
    let resendBody: Record<string, unknown> | undefined;
    const resendRoute = parseResendRoute({
      workspaceId: ws.workspaceId,
      brandId: ws.brandId,
      from: 'news@frostyflamingokeystone.com',
      domainId: randomUUID(),
      webhookId: randomUUID(),
      region: 'us-east-1',
    });
    const resendProvider = new CustomerResendProvider(
      resendRoute,
      origin,
      're_test_key',
      async () => true,
      'all',
      async (_url, init) => {
        resendBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ id: randomUUID() }), { status: 200 });
      },
    );
    const resendOutcome = await resendProvider.submit(envelope);
    expect(resendOutcome.outcome).toBe('accepted');
    const resendAttachments = resendBody!.attachments as Array<{ content_id: string; content: string; content_type: string }>;
    expect(resendAttachments).toHaveLength(2);
    expect(resendAttachments.map((a) => a.content_id)).toEqual([img1Sha, img2Sha]);
    expect(resendAttachments.map((a) => createHash('sha256').update(Buffer.from(a.content, 'base64')).digest('hex'))).toEqual([
      img1Sha,
      img2Sha,
    ]);
    expect((resendBody!.headers as Record<string, string>)['List-Unsubscribe']).toBe(`<${customerUnsubUrl}>`);
    expect((resendBody!.headers as Record<string, string>)['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(String(resendBody!.html)).not.toContain('data:image/');
    expect(String(resendBody!.html)).not.toContain(IMPORTED_HTML_ASSET_MARKER_PREFIX);
    expect(String(resendBody!.html)).not.toContain(IMPORTED_HTML_UNSUBSCRIBE_MARKER);

    // 2) SES adapter payload verification.
    let sesInput: import('@aws-sdk/client-sesv2').SendEmailCommandInput | undefined;
    const sesRoute = parseSesRoute({
      workspaceId: ws.workspaceId,
      brandId: ws.brandId,
      region: 'us-east-1',
      accountId: '123456789012',
      tenant: 'flockletter-test',
      configurationSet: 'flockletter-cfg',
      from: 'news@frostyflamingokeystone.com',
      identityArn: 'arn:aws:ses:us-east-1:123456789012:identity/frostyflamingokeystone.com',
      topicArn: 'arn:aws:sns:us-east-1:123456789012:flockletter-topic',
    });
    const sesProvider = new CustomerSesProvider(
      sesRoute,
      origin,
      async (input) => {
        sesInput = input;
        return { MessageId: 'ses-msg-1' };
      },
      async () => true,
      'all',
    );
    const sesOutcome = await sesProvider.submit(envelope);
    expect(sesOutcome.outcome).toBe('accepted');
    const sesAttachments = sesInput!.Content!.Simple!.Attachments!;
    expect(sesAttachments).toHaveLength(2);
    expect(sesAttachments.map((a) => a.ContentId)).toEqual([img1Sha, img2Sha]);
    expect(
      sesAttachments.map((a) => createHash('sha256').update(Buffer.from(a.RawContent as Uint8Array)).digest('hex')),
    ).toEqual([img1Sha, img2Sha]);

    // 3) SES simulator adapter verification.
    let simInput: import('@aws-sdk/client-sesv2').SendEmailCommandInput | undefined;
    const simProvider = new SesSimulatorProvider(
      {
        workspaceId: ws.workspaceId,
        brandId: ws.brandId,
        region: 'us-east-1',
        accountId: '123456789012',
        tenant: 'flockletter-sim',
        configurationSet: 'flockletter-sim-cfg',
        from: 'news@frostyflamingokeystone.com',
        identityArn: 'arn:aws:ses:us-east-1:123456789012:identity/frostyflamingokeystone.com',
      },
      {
        send: async (input) => {
          simInput = input;
          return { MessageId: 'sim-msg-1' };
        },
      },
      { record: async () => {}, lookup: async () => false },
    );
    const simOutcome = await simProvider.submit({ ...envelope, to: 'reader@campaign.test' });
    expect(simOutcome).toBe('accepted');
    expect(simInput!.Content!.Simple!.Attachments!.map((a) => a.ContentId)).toEqual([img1Sha, img2Sha]);
  });
});
