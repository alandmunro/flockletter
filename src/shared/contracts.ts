import { dateCommands } from './date-automations.js';
import {senderSetupCommands} from './sender-setup.js';
import { z } from 'zod';
import { studioSchema, studioAssetIds } from './studio.js';
import { importedHtmlAssetIds, importedHtmlFilenameSchema, importedHtmlSchema } from './imported-html.js';
import { normalizedEmail } from './subscriber.js';
import { contactUpdate, dateFilter, emailStateFilter, textStateFilter } from './audience.js';
import { productFields, templateIds } from './authoring.js';
import { rehearsalAudiences, rehearsalTransports } from './rehearsal.js';
import { applyImportInput, importPreviewInput } from './import-preview.js';
import { exportPageInput } from './audience-export.js';
import { senderDomain } from './sender.js';
import { companyOrBrandName } from './companies.js';
import {segmentAction,segmentEmails,segmentName} from './segments.js';
import {clerkUserId,teamRole,invitationEmail} from './team.js';
import { customerBillingCommands } from './customer-billing.js';
import { customerAudienceCommands } from './customer-audience.js';
import { customerTeamCommands } from './customer-team.js';
import { customerSupportCommands } from './customer-support.js';
import { customerRetentionCommands } from './customer-retention.js';
import { customerDeliveryCommands } from './customer-delivery.js';
import { customerOperationsCommands } from './customer-operations.js';
import { customerInfrastructureCommands } from './customer-infrastructure.js';
import {workspaceGiftCommands} from './workspace-gifts.js';
import {giftAction} from './gifting.js';
import { textingCommands } from './texting.js';

export type { IntakeStatus } from './subscriber.js';
export const capabilities = ['read', 'draft:write', 'assets:write', 'subscriber:signup', 'audience:summary','campaign:rehearse','campaign:simulate','campaign:send','audience:write','audience:confirm','delivery:configure','sender:configure','sms:send','automation:manage','gifts:read'] as const;
export type Capability = typeof capabilities[number];
export const limits = { fileBytes: 5 * 1024 * 1024, batchBytes: 20 * 1024 * 1024, batchFiles: 10, imagePixels: 25_000_000, campaignImages: 6, workspaceBytes: 100 * 1024 * 1024, assets: 500, drafts: 100, connections: 10, preparationOperations: 2000 } as const;
export const plans = [
  { id: 'starter', name: 'Starter', currency: 'USD', priceMinor: 1500, contacts: 2500, recipients: 2500, campaigns: 2, emails: 5000, companies: 1, brands: 1, users: 1 },
  { id: 'growth', name: 'Growth', currency: 'USD', priceMinor: 2500, contacts: 5000, recipients: 5000, campaigns: 5, emails: 25000, companies: 3, brands: 3, users: 3 },
  { id: 'pro', name: 'Pro', currency: 'USD', priceMinor: 3900, contacts: 10000, recipients: 10000, campaigns: 20, emails: 100000, companies: 5, brands: 5, users: null },
] as const;
export const contentSchema = z.object({
  layout: z.enum(templateIds).optional(), studio: studioSchema.optional(), importedHtml: importedHtmlSchema.optional(),
  title: z.string().trim().max(120), subject: z.string().trim().max(150), preheader: z.string().trim().max(200),
  fromName: z.string().trim().max(100), replyTo: z.string().trim().max(254), heading: z.string().trim().max(150),
  body: z.string().max(12000), ctaLabel: z.string().trim().max(60), ctaUrl: z.string().trim().max(2048),
  assetIds: z.array(z.uuid()).max(limits.campaignImages).refine(ids => new Set(ids).size === ids.length, 'Choose each image once.'),
}).strict().superRefine((content,ctx)=>{
  if(content.studio!==undefined && content.importedHtml!==undefined){
    ctx.addIssue({code:'custom',path:['importedHtml'],message:'Choose either Newsletter Studio or Preserve HTML design, not both.'});
    return;
  }
  if(content.studio!==undefined){
    for(const field of ['subject','fromName','replyTo'] as const){
      if(/[\p{Cc}\p{Cs}]/u.test(content[field]))ctx.addIssue({code:'custom',path:[field],message:'Use a single line of printable text.'});
    }
    const referenced=studioAssetIds(content.studio);
    if(referenced.length!==content.assetIds.length||referenced.some((id,index)=>id!==content.assetIds[index]))
      ctx.addIssue({code:'custom',path:['assetIds'],message:'Match the ordered, distinct image IDs used in the Studio blocks.'});
    return;
  }
  if(content.importedHtml!==undefined){
    for(const field of ['subject','fromName','replyTo'] as const){
      if(/[\p{Cc}\p{Cs}]/u.test(content[field]))ctx.addIssue({code:'custom',path:[field],message:'Use a single line of printable text.'});
    }
    const referenced=importedHtmlAssetIds(content.importedHtml);
    if(referenced.length!==content.assetIds.length||referenced.some((id,index)=>id!==content.assetIds[index]))
      ctx.addIssue({code:'custom',path:['assetIds'],message:'Match the ordered, distinct image IDs referenced by the imported HTML document.'});
    if(/data:image\//i.test(content.importedHtml.html))
      ctx.addIssue({code:'custom',path:['importedHtml','html'],message:'Imported HTML drafts must not retain embedded data URIs.'});
  }
});
export type CampaignContent = z.infer<typeof contentSchema>;
export const emptyContent = (): CampaignContent => ({ title: '', subject: '', preheader: '', fromName: '', replyTo: '', heading: '', body: '', ctaLabel: '', ctaUrl: '', assetIds: [] });
export type AssetSummary = { id: string; name: string; mime: string; size: number; width: number; height: number; sha256: string; createdAt: string };
export type Campaign = { id: string; brandId: string; version: number; content: CampaignContent; createdAt: string; updatedAt: string; status: 'draft' };
export type Brand = { id: string; name: string };
export type Workspace = { name: string; accessLabel?:string; hasDraft?:boolean; canEdit?:boolean; canSendTexts?:boolean; brands: Brand[]; entitlement: 'not_activated'|'complimentary'; canManageConnections: boolean; preparationLimits: typeof limits; plans: typeof plans };
export type Gap = { code: string; title: string; detail: string; area: 'content' | 'sender' | 'audience' | 'billing' | 'delivery' };
export type Preflight = { campaignId: string; version: number; canSend: false; contentReady: boolean; gaps: Gap[]; audience?: { confirmed: number; excluded: number } };
export type Connection = { id: string; name: string; scopes: Capability[]; brandIds: string[]; createdAt: string; expiresAt: string; revokedAt: string | null };

const key = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/, 'Use a stable operation key of 16–128 letters, digits, dashes or underscores.');
const id = z.uuid();
const audienceId = id.toLowerCase();
const descriptor = <T extends z.ZodRawShape>(description: string, scope: Capability | 'owner', mutation: boolean, shape: T) => ({ description, scope, mutation, schema: z.object(shape).strict() });
const newsletterImportFields = {
  brandId: id,
  source: z.string().min(1).max(65536),
  format: z.enum(['markdown', 'html']),
  acceptMetadata: z.boolean(),
  buttonLinks: z.array(z.string().max(2048)).max(60),
  photoMapping: z.record(z.string().min(1).max(2048), id.nullable()),
  title: contentSchema.shape.title,
  subject: contentSchema.shape.subject,
  preheader: contentSchema.shape.preheader,
  fromName: contentSchema.shape.fromName,
  replyTo: contentSchema.shape.replyTo,
  replace: z.object({id, expectedVersion:z.number().int().positive()}).strict().optional(),
};
const htmlImportFields = {
  brandId: id,
  source: z.string().min(1),
  filename: importedHtmlFilenameSchema,
  title: contentSchema.shape.title.optional(),
  subject: contentSchema.shape.subject.optional(),
  preheader: contentSchema.shape.preheader.optional(),
  fromName: contentSchema.shape.fromName.optional(),
  replyTo: contentSchema.shape.replyTo.optional(),
  replace: z.object({id, expectedVersion:z.number().int().positive()}).strict().optional(),
};
export const commands = {
  ...workspaceGiftCommands,
  ...customerBillingCommands,
  ...customerAudienceCommands,
  ...dateCommands,
  ...customerTeamCommands,
  ...customerSupportCommands,
  ...customerRetentionCommands,
  ...customerDeliveryCommands,
  ...customerOperationsCommands,
  ...customerInfrastructureCommands,
  ...senderSetupCommands,
  ...textingCommands,
  'gifting.captureStatus': descriptor('View this workspace’s simulated prepaid gifts.', 'owner', false, {}),
  'gifting.captureAction': descriptor('Exercise a simulated gift operation in staging.', 'owner', true, {operationKey:key, action:giftAction}),
  'gifting.captureLink': descriptor('Open a synthetic recipient’s staging gift.', 'owner', false, {person:z.number().int().min(1).max(100)}),
  'workspace.get': descriptor('Inspect workspace, plan catalogue and preparation limits. Does not create records.', 'read', false, {}),
  'workspace.preflight': descriptor('Start here: inspect all workspace setup gaps and preparation limits before gathering content or photos. Never starts billing or sends.', 'read', false, {}),
  'workspace.initialize': descriptor('Create the current Clerk organization workspace and first brand once. Does not activate a subscription.', 'owner', true, { operationKey: key, name: z.string().trim().min(1).max(100), brandName: z.string().trim().min(1).max(100) }),
  'workspace.access': descriptor('Read the workspace access source and, for owners, practice usage. Live sends and payments are disabled.', 'read', false, {}),
  'workspace.operations': descriptor('View current rehearsal queue health, recorded feedback, actionable staging alerts and recent workspace actions. Owner session required.', 'owner',false,{}),
  'workspace.retention':descriptor('Preview the 90-day review date for a verified sandbox service end.', 'owner',false,{}),
  'team.list':descriptor('List verified Clerk workspace members, brand access and seat capacity.', 'owner',false,{offset:z.number().int().min(0).max(10000000).default(0)}),
  'team.invitations':descriptor('View pending Clerk invitations and remaining workspace seats in an owner session.', 'owner',false,{offset:z.number().int().min(0).max(10000000).default(0)}),
  'team.invite':descriptor('Request or reconcile one preconfigured staging Clerk member invitation.', 'owner',true,{operationKey:z.uuid(),email:invitationEmail}),
  'team.grant':descriptor('Give an existing Clerk workspace member explicit brand preparation access. smsSend lets an editor send texts; it defaults to off.', 'owner',true,{operationKey:key,userId:clerkUserId,permission:teamRole,brandIds:z.array(id).min(1).max(5),smsSend:z.boolean().optional()}),
  'team.revoke':descriptor('Remove a member’s Flockletter brand access without changing their Clerk account.', 'owner',true,{operationKey:key,userId:clerkUserId}),
  'company.list':descriptor('List workspace companies, brands and applicable plan limits.', 'owner',false,{}),
  'company.create':descriptor('Create a company within the workspace-wide plan cap.', 'owner',true,{operationKey:key,name:companyOrBrandName}),
  'company.rename':descriptor('Rename a workspace company.', 'owner',true,{operationKey:key,id,name:companyOrBrandName}),
  'brand.create':descriptor('Create a brand in a workspace company within the shared plan cap.', 'owner',true,{operationKey:key,companyId:id,name:companyOrBrandName}),
  'brand.rename':descriptor('Rename a workspace brand and preserve its audience identity.', 'owner',true,{operationKey:key,id,name:companyOrBrandName}),
  'brand.move':descriptor('Move an existing brand to another company in this workspace.', 'owner',true,{operationKey:key,id,companyId:id}),
  'billing.status': descriptor('View workspace-specific Stripe sandbox setup and verified status.', 'owner',false,{}),
  'billing.comparePlan': descriptor('Compare a hosted tier with this workspace’s members, companies, brands, confirmed contacts and rehearsal usage. Read-only.', 'owner',false,{plan:z.enum(['starter','growth','pro'])}),
  'billing.checkout': descriptor('Open or resume the workspace’s isolated Stripe test checkout.', 'owner',true,{operationKey:z.uuid(),plan:z.enum(['starter','growth','pro'])}),
  'billing.restart': descriptor('Restart a verified, unused expired Stripe test checkout with a new attempt.', 'owner',true,{operationKey:z.uuid(),expiredId:z.uuid(),plan:z.enum(['starter','growth','pro'])}),
  'billing.portal': descriptor('Open the billing portal for this workspace’s sandbox customer.', 'owner',true,{operationKey:z.uuid()}),
  'template.list': descriptor('List built-in newsletter layouts.', 'read', false, {}),
  'sender.status': descriptor('Read the sender ownership challenge and provider status for this brand.', 'owner',false,{brandId:id}),
  'sender.deliveryReadiness': descriptor('Inspect this brand’s staging worker and provider configuration. Returns setup gaps without submitting email.', 'campaign:simulate',false,{brandId:id}),
  'sender.register': descriptor('Create an ownership challenge for this brand domain.', 'owner',true,{operationKey:key,brandId:id,domain:senderDomain}),
  'sender.verify': descriptor('Check the public domain ownership TXT record. This never activates a provider.', 'owner',true,{operationKey:key,brandId:id}),
  'campaign.previewImport': descriptor('Convert the reviewed newsletter and validate photo mappings within this brand. Returns editable content and its digest.', 'draft:write', false, newsletterImportFields),
  'campaign.commitImport': descriptor('Create an editable draft from the exact reviewed import, or explicitly replace the specified revision. Retry an identical request with its original operation key.', 'draft:write', true, { ...newsletterImportFields, digest:z.string().regex(/^[a-f0-9]{64}$/), operationKey:key }),
  'campaign.previewHtmlImport': descriptor('Sanitize an HTML email while preserving table layout and supported CSS, extract embedded raster images in memory, and return an isolated preview, metadata suggestions, warnings and review digest. Source limit: 2 MiB UTF-8.', 'draft:write', false, htmlImportFields),
  'campaign.commitHtmlImport': descriptor('Save a versioned Preserve HTML design draft from the exact reviewed HTML import, or explicitly replace the specified revision. Automatically persists newly extracted brand images (requires assets:write when storing new images). Retry an identical request with its original operation key.', 'draft:write', true, { ...htmlImportFields, title: contentSchema.shape.title.min(1, 'Enter a draft title.'), digest:z.string().regex(/^[a-f0-9]{64}$/), operationKey:key }),
  'campaign.fromTemplate': descriptor('Create a campaign draft from a newsletter layout.', 'draft:write', true, {operationKey:key,brandId:id,templateId:z.enum(templateIds)}),
  'campaign.fromProduct': descriptor('Prepare a draft from approved product details and existing brand images.', 'draft:write', true, {operationKey:key,brandId:id,...productFields,assetIds:contentSchema.shape.assetIds}),
  'rehearsal.methods': descriptor('List rehearsal methods available to this brand. Ordinary customer delivery is never enabled.', 'campaign:rehearse', false, {brandId:id}),
  'rehearsal.review': descriptor('Freeze this draft, synthetic recipients and test transport. An omitted transport uses the original capture mailbox.', 'campaign:rehearse', true, {operationKey:key,brandId:audienceId,campaignId:id,expectedVersion:z.number().int().positive(),audience:z.enum(rehearsalAudiences),includeUnsubscribe:z.boolean().optional(),transport:z.enum(rehearsalTransports).optional(),segmentId:audienceId.optional(),dueAt:z.iso.datetime({offset:true}).optional()}),
  'rehearsal.approve': descriptor('Queue only the reviewed method. Local and private Listmonk rehearsals stay inside Flockletter. An explicitly reviewed SES method can reach only AWS simulator addresses.', 'campaign:rehearse', true, {operationKey:key,brandId:id,id}),
  'rehearsal.cancel': descriptor('Stop new submissions. An earlier uncertain attempt retains its reservation until a provider receipt resolves it.', 'campaign:rehearse', true, {operationKey:key,brandId:id,id}),
  'rehearsal.process': descriptor('Process a due capture or request one worker step on the chosen staging provider rehearsal. Uncertain attempts only check provider status.', 'campaign:rehearse', true, {operationKey:key,brandId:id,id}),
  'rehearsal.list': descriptor('List recent brand rehearsal results for a draft.', 'campaign:rehearse',false,{brandId:id,campaignId:id}),
  'rehearsal.report': descriptor('Read counts and outcome for one brand rehearsal.', 'campaign:rehearse',false,{brandId:id,id}),
  'rehearsal.outcomes': descriptor('Read submission attempts, private-renderer progress and reported delivery, bounce or complaint for each synthetic recipient. An uncertain result requires provider reconciliation before any new submission.', 'campaign:rehearse',false,{brandId:id,id}),
  'rehearsal.message': descriptor('Read the reviewed email captured inside Flockletter.', 'campaign:rehearse',false,{brandId:id,id}),
  'audience.previewImport': descriptor('Preview a CSV for one brand. Optionally review profile changes without exposing contact values.', 'owner', false, {...importPreviewInput.shape,reviewChanges:z.boolean().optional()}),
  'audience.applyPracticeImport': descriptor('Apply a staged CSV of fictional .test addresses as pending, with one outcome per row. Current owner session required.', 'owner', true, applyImportInput.shape),
  'audience.exportPage': descriptor('Read one bounded page for an explicitly requested owner export.', 'owner',false, exportPageInput.shape),
  'campaign.list': descriptor('List accessible draft campaigns, newest first.', 'read', false, {}),
  'campaign.get': descriptor('Read one authorized draft version.', 'read', false, { id }),
  'campaign.create': descriptor('Prepare a draft in an authorized brand. Optional versioned Studio blocks own the visual content, and assetIds lists their distinct IDs in order.', 'draft:write', true, { operationKey: key, brandId: id, content: contentSchema }),
  'campaign.update': descriptor('Save the exact expected revision. Preserve the full document when editing a Studio draft. Reuse the operation key only for an identical retry.', 'draft:write', true, { operationKey: key, id, expectedVersion: z.number().int().positive(), content: contentSchema }),
  'campaign.preflight': descriptor('Report all preparation and delivery gaps together. Preview success does not establish send eligibility.', 'read', false, { id }),
  'campaign.preview': descriptor('Render escaped HTML and plain text for the exact saved draft version. Does not send.', 'read', false, { id, expectedVersion: z.number().int().positive() }),
  'asset.list': descriptor('List private images for the authorized brand.', 'read', false, { brandId: id }),
  'asset.uploadBatch': descriptor('Upload JPEG, PNG, GIF, WebP or SVG with per-file outcomes. GIF/WebP animation is preserved; static SVG is safely converted to PNG. Max 10 files, 5 MiB each, 20 MiB total. Names are metadata; files are never fetched from URLs.', 'assets:write', true, { operationKey: key, brandId: id, files: z.array(z.object({ itemKey: key, name: z.string().trim().min(1).max(160), base64: z.string().max(Math.ceil(limits.batchBytes / 3) * 4) }).strict()).min(1).max(limits.batchFiles).refine(files => new Set(files.map(f => f.itemKey)).size === files.length, 'Each file needs a unique item key.') }),
  'connection.list': descriptor('List scoped API/MCP connections without secrets. Owner session required.', 'owner', false, {}),
  'intake.status': descriptor('Inspect subscriber intake readiness and aggregate counts for one brand.', 'owner', false, { brandId: id }),
  'segment.list': descriptor('List named groups and counts for the current owner and brand.', 'owner', false, { brandId: audienceId }),
  'segment.create': descriptor('Create a named group in the selected brand.', 'owner', true, { brandId: audienceId, operationKey: key, name: segmentName, subscriberSelectable: z.boolean().optional() }),
  'segment.rename': descriptor('Rename one group in the selected brand.', 'owner', true, { brandId: audienceId, operationKey: key, segmentId: audienceId, name: segmentName }),
  'segment.delete': descriptor('Delete one group and preserve its contacts and consent records.', 'owner', true, { brandId: audienceId, operationKey: key, segmentId: audienceId }),
  'segment.members': descriptor('Add or remove existing brand contacts from a group. Returns counts only.', 'owner', true, { brandId: audienceId, operationKey: key, segmentId: audienceId, action: segmentAction, emails: segmentEmails }),
  'segment.summary': descriptor('Read aggregate states for one known group in the granted brand.', 'audience:summary', false, { brandId: audienceId, segmentId: audienceId }),
  'audience.summary': descriptor('Count subscriber states for one granted brand. Returns counts only.', 'audience:summary', false, { brandId: audienceId }),
  'audience.list': descriptor('Find people for one brand by email status, text status, special dates, exact email, or a search of email, name and phone. Owner session required.', 'owner', false, {
    brandId: audienceId, state: emailStateFilter.optional(), text: textStateFilter.optional(), email: normalizedEmail.optional(),
    search: z.string().trim().min(1).max(100).optional(), dates: dateFilter.optional(), month: z.number().int().min(1).max(12).optional(),
    cursor: audienceId.optional(), limit: z.number().int().min(1).max(50).default(25),
  }),
  'audience.contact': descriptor('Read one contact and a page of its consent history. Owner session required.', 'owner', false, {
    brandId: audienceId, id: audienceId, cursor: audienceId.optional(),
  }),
  'audience.updateContact': descriptor('Edit one person: first and last name, phone (email subscribers only) and special dates. Null clears a field. Never changes email or text consent. Owner session required.', 'owner', true, {
    brandId: audienceId, id: audienceId, operationKey: key, ...contactUpdate,
  }),
  'audience.removeContact': descriptor('Permanently remove one contact from this brand’s directory and retain suppression history. Owner session required.', 'owner', true, {
    brandId: audienceId, id: audienceId, kind: z.enum(['subscriber','phone']), operationKey: key,
  }),
  'audience.stopTexts': descriptor('Stop all texts to this person\'s phone for the brand\'s company. There is no command that starts texts; only the person can, by signing up and replying YES, or texting START. Owner session required.', 'owner', true, {
    brandId: audienceId, id: audienceId, operationKey: key,
  }),
  'audience.unsubscribe': descriptor('Stop marketing for this contact and brand. The contact identity makes retries idempotent. Owner session required.', 'owner', true, { brandId: audienceId, id: audienceId }),
  'intake.configure': descriptor('Enable or pause subscriber intake for one configured brand. Does not enable campaigns.', 'owner', true, { brandId: id, enabled: z.boolean(), operationKey: key }),
  'connection.create': descriptor('Issue a scoped, expiring connection. Secret is displayed once and omitted from retries. Owner session required.', 'owner', true, { operationKey: key, name: z.string().trim().min(1).max(80), scopes: z.array(z.enum(capabilities)).min(1).max(capabilities.length).refine(values=>new Set(values).size===values.length,'Choose each permission once.'), brandIds: z.array(id).min(1).max(5), expiresInDays: z.number().int().min(1).max(90) }),
  'connection.revoke': descriptor('Revoke a connection immediately. Owner session required.', 'owner', true, { operationKey: key, id }),
} as const;
export type CommandName = keyof typeof commands;
export const isCommand = (name: string): name is CommandName => Object.hasOwn(commands, name);
