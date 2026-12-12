import { z } from 'zod';
import { officeDraft } from './office-gift-draft.js';
import { commandDefinition as command } from './command-definition.js';

const brandId = z.uuid(),
  operationKey = z.uuid();
const face = z.number().int().min(1).max(10000000);
const savedDraft = {brandId, id: z.uuid(), version: z.number().int().positive()};
const handoff = {...savedDraft, operationKey, personId: z.uuid()};
export const workspaceGiftCommands = {
  'gifts.officePlan': command('Review the funding and delivery status of this office draft.', 'owner', false, savedDraft),
  'gifts.officeFund': command('Open or resume Checkout for the reviewed office credit shortfall.', 'owner', true, {
    ...savedDraft, operationKey, expectedFace: face,
  }),
  'gifts.officeLaunch': command('Reserve the reviewed office gifts and freeze their invitations.', 'owner', true, {
    ...savedDraft, operationKey, brokerConfirmed: z.boolean(),
  }),
  'gifts.officePrint': command('Prepare personal gift inserts for the selected print recipients.', 'owner', true, {
    ...savedDraft, operationKey, people: z.array(z.uuid()).min(1).max(25),
  }),
  'gifts.officeEmail': command('Hand off one private office gift email.', 'owner', true, handoff),
  'gifts.officeChannel': command('Correct an undelivered gift invitation.', 'owner', true, {
    ...handoff, expectedRevision:z.uuid().nullable(), method:z.enum(['print','email']), email:z.email().max(254).optional(),
  }),
  'gifts.officeDrafts': command('List office gift drafts for the brand owner.', 'owner', false, { brandId }),
  'gifts.officeDraft': command('Open a private office gift draft.', 'owner', false, { brandId, id: z.uuid() }),
  'gifts.saveOfficeDraft': command('Save an office gift draft without issuing offers.', 'owner', true, {
    brandId, id: z.uuid(), version: z.number().int().nonnegative(), operationKey, content: officeDraft,
  }),
  'gifts.reviewOfficeDraft': command('Review a saved office draft against the current catalog.', 'owner', false, {
    brandId, id: z.uuid(), version: z.number().int().positive(),
  }),
  'gifts.status': command('Read gift balances and results for the selected brand.', 'read', false, {
    brandId,
  }),
  'gifts.notificationPreferences': command(
    'Change optional workspace-owner gift alerts for email and in-app delivery.',
    'owner',
    true,
    {
      brandId,
      operationKey,
      lowCredit: z.boolean(),
      campaignEnded: z.boolean(),
    },
  ),
  'gifts.catalog': command(
    'List eligible provider products at the selected USD value.',
    'owner',
    false,
    {
      brandId,
      face,
      office: z.boolean().optional(),
    },
  ),
  'gifts.purchase': command(
    'Prepare or recover hosted checkout for USD gift credit including the purchase fee.',
    'owner',
    true,
    { brandId, operationKey, face: face.min(100) },
  ),
  'gifts.reconcile': command(
    'Retrieve a gift purchase from Stripe and post verified credit.',
    'owner',
    true,
    { brandId, operationKey, purchaseId: z.uuid() },
  ),
  'gifts.launch': command('Reserve gift offers for eligible contacts in this brand.', 'owner', true, {
    brandId,
    operationKey,
    title: z.string().trim().min(1).max(100),
    face,
    days: z.union([z.literal(15), z.literal(30), z.literal(60)]),
    products: z
      .array(z.string().regex(/^[A-Z0-9]{4,20}$/))
      .max(10)
      .refine((xs) => xs.length === 1 || xs.length >= 5),
    personIds: z.array(z.uuid()).min(1).max(1000),
    brokerConfirmed: z.boolean(),
  }),
  'gifts.close': command(
    'Close workspace gifting and reconcile refunds of unused credit.',
    'owner',
    true,
    {
      brandId,
      operationKey,
    },
  ),
  'gifts.link': command('Retrieve the existing claim link for one funded recipient.', 'owner', false, {
    brandId,
    campaignId: z.uuid(),
    personId: z.uuid(),
  }),
};
export type WorkspaceGiftCommand = keyof typeof workspaceGiftCommands;

const handoffCommands = ['gifts.officePlan','gifts.officeFund','gifts.officeLaunch','gifts.officePrint','gifts.officeEmail','gifts.officeChannel'] as const;
export type OfficeHandoffCommand = typeof handoffCommands[number];
export const isOfficeHandoffCommand = (name:string): name is OfficeHandoffCommand => handoffCommands.some(value=>value===name);
const officeCommands = ['gifts.officeDrafts', 'gifts.officeDraft', 'gifts.saveOfficeDraft', 'gifts.reviewOfficeDraft'] as const;
export type OfficeDraftCommand = typeof officeCommands[number];
export function isOfficeDraftCommand(name: string): name is OfficeDraftCommand {
  return officeCommands.some(command => command === name);
}

export type GiftAlertPreferences = { lowCredit: boolean; campaignEnded: boolean };
export type GiftNoticeSummary = {
  id: string;
  message: string;
  at: string;
  email: 'queued' | 'captured' | 'accepted' | 'review' | 'suppressed';
};
export type GiftNotificationView = { preferences: GiftAlertPreferences; notices: GiftNoticeSummary[] };
