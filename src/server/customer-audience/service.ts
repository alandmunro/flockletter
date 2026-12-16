import { confirmationContent } from './verification-email.js';
import type { WelcomeEnvelope } from './welcome-email.js';
import type { CustomerConfirmationFeedback } from './feedback.js';
import {lockWorkspace} from '../workspace-lock.js';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { HostedPolicySnapshot } from '../../shared/texting-policy-pages.js';
import type { Database, Sql } from '../db.js';
import type { Actor } from '../service.js';
import { AppError, requireCondition } from '../errors.js';
import { customerAudienceCommands, type AudienceSettingsView } from '../../shared/customer-audience.js';
import { normalizedEmail } from '../../shared/subscriber.js';
import { reviewProfiles } from '../subscribers/import-review.js';
import { importRows } from '../subscribers/import-preview.js';
import { preparationContactLimit } from '../../shared/trial.js';
import { limits, plans } from '../../shared/contracts.js';
import { workspaceAccess } from '../campaign/access.js';

import { defaultDesign, type SignupDesign, type WelcomeDesign } from '../../shared/signup-design.js';

export async function brandIdentity(sql: Sql, brand: string) {
  const row = (await sql.query<{name:string; signup_design:SignupDesign|null; signup_design_revision:number}>(
    'SELECT name, signup_design, signup_design_revision FROM brands WHERE id=$1', [brand],
  )).rows[0];
  if (!row) throw invalidLink();
  return { brandName: row.name, design: row.signup_design ?? defaultDesign, designRevision: row.signup_design_revision };
}

type BrandImage = { mime: string; width: number; height: number; bytes: Buffer };
const eligibleBrandImage = `brand_id=$1 AND id=$2 AND mime IN ('image/png','image/jpeg','image/webp','image/gif')
  AND octet_length(bytes) BETWEEN 1 AND $3 AND width>0 AND height>0 AND width::bigint*height<=$4`;

function imageParams(brand: string, id: string) {
  return [brand, id, limits.fileBytes, limits.imagePixels];
}

export async function brandImage(sql: Sql, brand: string, id: string | null | undefined) {
  if (!id) return undefined;
  return (await sql.query<BrandImage>(
    'SELECT mime,width,height,bytes FROM assets WHERE ' + eligibleBrandImage, imageParams(brand, id),
  )).rows[0];
}

export async function emailIdentity(sql: Sql, brand: string) {
  const { brandName, design } = await brandIdentity(sql,brand);
  const logo = await brandImage(sql, brand, design.logoId);
  const photo = await brandImage(sql, brand, design.confirmation?.photoId);
  return {
    brandName: (design.displayName || brandName).replace(/[\r\n]+/g,' '),
    identity: { accent:design.accent, font:design.font, confirmation:design.confirmation, logo, photo },
  };
}

type Mode = 'exercise' | 'live' | 'off';
type Policy = { purpose: string; policyVersion: string; consentText: string; sourceDomain: string };
type Settings = {
  enabled: boolean;
  purpose: string;
  policy_version: string;
  consent_text: string;
  source_domain: string;
  form_token: string;
  signup_slug: string;
  exercise_key: Buffer;
  confirmation_mode: 'double_opt_in' | 'single_opt_in';
};
type Confirmation = {
  id: string;
  subscriber_id: string;
  token_hash: string;
  mode: 'exercise' | 'live';
  state: string;
  policy_snapshot: Policy;
  expires_at: Date;
  email_normalized: string;
  attempts: number;
  provider_id: string | null;
};
export type ConfirmationEnvelope = {
  operationKey: string;
  identity?: { accent:string; font:SignupDesign['font']; confirmation?:SignupDesign['confirmation']; logo?:BrandImage; photo?:BrandImage };
  routeToken?: string;
  to: string;
  brandName: string;
  confirmUrl: string;
  unsubscribeUrl: string;
  mode: 'live';
};
export interface CustomerConfirmationPort {
  submit(
    message: ConfirmationEnvelope,
  ): Promise<{ state: 'accepted' | 'rejected' | 'unknown'; providerId?: string }>;
  lookup(operationKey: string): Promise<{ state: 'accepted' | 'rejected' | 'unknown'; providerId?: string }>;
  /** Optional: one welcome message after a live double opt-in. Absent means welcomes stay queued. */
  submitWelcome?(
    message: WelcomeEnvelope,
  ): Promise<{ state: 'accepted' | 'rejected' | 'unknown'; providerId?: string }>;
}
export type CustomerAudienceOptions = {
  /** Texting add-on hook for the optional sign-up fields (FL-SMS-007). */
  texting?: import('../texting/service.js').Texting;
  mode: Mode;
  origin: string;
  checkOwner: (user: string, workspace: string) => Promise<boolean>;
  contactLimit?: (sql: Sql, workspace: string) => Promise<number>;
  confirmationKey?: Buffer;
  provider?: CustomerConfirmationPort;
  feedback?: CustomerConfirmationFeedback;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const phoneReceipt = {
  status: 'check_phone',
  message: 'Check your phone. If this number can receive our texts, we sent one asking you to reply YES.',
};
const genericReceipt = {
  status: 'pending_confirmation',
  message: 'Check your email for a confirmation if this address is eligible.',
};
const invalidLink = () =>
  new AppError(410, 'link_unavailable', 'This link is invalid, expired or already used.');
const scopePattern = /^org_[A-Za-z0-9_-]{1,120}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function parseForm(value: string) {
  if (value.length > 900 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalidLink();
  let fields: unknown;
  try {
    fields = JSON.parse(Buffer.from(value, 'base64url').toString());
  } catch {
    throw invalidLink();
  }
  if (
    !Array.isArray(fields) ||
    fields.length !== 3 ||
    !fields.every((v) => typeof v === 'string') ||
    !scopePattern.test(fields[0]!) ||
    !uuidPattern.test(fields[1]!) ||
    !/^[a-f0-9]{48}$/.test(fields[2]!)
  )
    throw invalidLink();
  return { workspace: fields[0] as string, brand: fields[1] as string };
}
function policy(row: Settings): Policy {
  return {
    purpose: row.purpose,
    policyVersion: row.policy_version,
    consentText: row.consent_text,
    sourceDomain: row.source_domain,
  };
}
async function settings(sql: Sql) {
  return (
    await sql.query<Settings>(
      'SELECT enabled,purpose,policy_version,consent_text,source_domain,form_token,public.flockletter_signup_slug(form_token) signup_slug,exercise_key,confirmation_mode FROM customer_audience_settings',
    )
  ).rows[0];
}
async function assertBrand(sql: Sql, actor: Actor, brand: string) {
  requireCondition(
    actor.brandIds === null || actor.brandIds.includes(brand),
    404,
    'brand_unavailable',
    'This brand is unavailable.',
  );
  const row = (await sql.query<{ name: string }>('SELECT name FROM brands WHERE id=$1', [brand])).rows[0];
  requireCondition(row, 404, 'brand_unavailable', 'This brand is unavailable.');
  return row.name;
}
export async function workspaceContactEmails(sql: Sql, selectedBrand: string) {
  const emails = new Set<string>();
  const brands = (await sql.query<{ id: string }>('SELECT id FROM brands ORDER BY id')).rows;
  for (const brand of brands) {
    await sql.query("SELECT set_config('app.intake_brand_id',$1,true)", [brand.id]);
    for (const row of (
      await sql.query<{ email_normalized: string }>(
        "SELECT email_normalized FROM subscribers WHERE state IN ('pending','confirmed')",
      )
    ).rows)
      emails.add(row.email_normalized);
  }
  await sql.query("SELECT set_config('app.intake_brand_id',$1,true)", [selectedBrand]);
  return emails;
}
export async function workspaceContactCount(sql: Sql, selectedBrand: string) {
  return (await workspaceContactEmails(sql, selectedBrand)).size;
}
export async function productionConsentEligible(sql: Sql, subscriberId: string) {
  const row = (
    await sql.query<{ exercise: boolean; live: boolean }>(
      `
    SELECT EXISTS(SELECT FROM subscriber_consent_events WHERE subscriber_id=$1 AND event='confirmed'
      AND source IN ('customer-exercise-confirmation','customer-exercise-single-opt-in','customer-exercise-owner-attestation')) AS exercise,
    EXISTS(SELECT FROM subscriber_consent_events WHERE subscriber_id=$1 AND event='confirmed'
      AND source IN ('customer-live-confirmation','customer-live-single-opt-in','customer-live-owner-attestation')) AS live`,
      [subscriberId],
    )
  ).rows[0]!;
  return !row.exercise || row.live;
}
/** The same exercise-vs-live provenance rule as productionConsentEligible, evaluated in one scoped query. */
export async function productionConsentEligibleBatch(sql:Sql,ids:string[]) {
 return (await sql.query<{id:string}>(`SELECT s.id FROM subscribers s WHERE s.id=ANY($1::uuid[]) AND (
  NOT EXISTS(SELECT FROM subscriber_consent_events e WHERE e.subscriber_id=s.id AND e.event='confirmed' AND e.source IN ('customer-exercise-confirmation','customer-exercise-single-opt-in','customer-exercise-owner-attestation'))
  OR EXISTS(SELECT FROM subscriber_consent_events e WHERE e.subscriber_id=s.id AND e.event='confirmed' AND e.source IN ('customer-live-confirmation','customer-live-single-opt-in','customer-live-owner-attestation')))`,[ids])).rows.map(row=>row.id);
}
// Imports share one operation receipt and transaction. Bound each writing statement separately:
// PostgreSQL runs the retention and foreign-key checks for every row within its statement timeout.
function* contactWriteBatches(values: string[]) {
  const rowsPerStatement = 100;
  for (let start = 0; start < values.length; start += rowsPerStatement)
    yield values.slice(start, start + rowsPerStatement);
}
async function factualEvents(
  sql: Sql,
  workspace: string,
  brand: string,
  subscribers: string[],
  event: string,
  p: Policy,
  source: string,
  evidenceSource = '',
  recordedBy = '',
) {
  const textDigest = hash(p.consentText);
  for (const batch of contactWriteBatches(subscribers)) {
    await sql.query(
      `INSERT INTO subscriber_consent_events(workspace_id,brand_id,id,subscriber_id,event,purpose,policy_version,text_digest,source,source_domain,evidence_source,recorded_by)
       SELECT $1,$2,gen_random_uuid(),id,$4,$5,$6,$7,$8,$9,$10,$11 FROM unnest($3::uuid[]) ids(id)`,
      [workspace, brand, batch, event, p.purpose, p.policyVersion, textDigest, source, p.sourceDomain, evidenceSource, recordedBy],
    );
  }
}

export class CustomerAudience {
  constructor(
    readonly db: Database,
    readonly options: CustomerAudienceOptions,
  ) {}
  private async owner(actor: Actor) {
    requireCondition(
      actor.kind === 'session' &&
        actor.owner &&
        (await this.options.checkOwner(actor.userId, actor.workspaceId)),
      403,
      'owner_required',
      'Use a current workspace owner session.',
    );
  }
  private async authority(sql: Sql, actor: Actor, brand: string, requiredScope: 'audience:write' | 'audience:confirm' | null) {
    if (actor.kind === 'session') return this.owner(actor);
    requireCondition(requiredScope, 403, 'owner_required', 'Use a current workspace owner session.');
    requireCondition(
      actor.owner &&
        actor.actorId.startsWith('connection:') &&
        actor.scopes.includes(requiredScope) &&
        actor.brandIds !== null &&
        actor.brandIds.includes(brand) &&
        (await this.options.checkOwner(actor.userId, actor.workspaceId)),
      403,
      'scope_required',
      'This action requires a current owner-issued audience write grant for this brand.',
    );
    const grant = await sql.query(
      `SELECT id FROM connections WHERE id::text=$1 AND issuer_id=$2
      AND revoked_at IS NULL AND expires_at>clock_timestamp() AND $4::text=ANY(scopes)
      AND $3::uuid=ANY(brand_ids) FOR SHARE`,
      [actor.actorId.slice('connection:'.length), actor.userId, brand, requiredScope],
    );
    requireCondition(
      grant.rowCount,
      403,
      'scope_required',
      'This audience write grant has expired, changed or been revoked.',
    );
  }
  private key(row: Settings, mode: 'exercise' | 'live') {
    const key = mode === 'exercise' ? row.exercise_key : this.options.confirmationKey;
    requireCondition(
      key?.length === 32,
      503,
      'confirmation_setup_required',
      'Configure the confirmation sender before enabling signup.',
    );
    return key;
  }
  private token(row: Settings, mode: 'exercise' | 'live', id: string, action = 'confirm') {
    return (
      id +
      '.' +
      createHmac('sha256', this.key(row, mode))
        .update('customer-confirmation-v1/' + action + '/' + row.form_token + '/' + id)
        .digest('base64url')
    );
  }
  private async maximum(sql: Sql, workspace: string) {
    if (this.options.contactLimit) return this.options.contactLimit(sql, workspace);
    const access = await workspaceAccess(sql);
    return plans.find((p) => p.id === access.plan)?.contacts ?? preparationContactLimit;
  }
  async execute(name: string, raw: unknown, actor: Actor): Promise<unknown> {
    if (!(name in customerAudienceCommands)) return undefined;
    const definition = customerAudienceCommands[name as keyof typeof customerAudienceCommands];
    const requiredScope = definition.scope === 'audience:write' || definition.scope === 'audience:confirm' ? definition.scope : null;
    const delegable = requiredScope !== null;
    if (!delegable)
      requireCondition(
        actor.kind === 'session' && actor.owner,
        403,
        'owner_required',
        'Use a current workspace owner session.',
      );
    const input = definition.schema.parse(raw) as { brandId: string; operationKey?: string } & Record<
      string,
      unknown
    >;
    return this.db.brand(actor.workspaceId, input.brandId, async (sql) => {
      if (definition.mutation || delegable)
        await lockWorkspace(sql,actor.workspaceId);
      await this.authority(sql, actor, input.brandId, requiredScope);
      await assertBrand(sql, actor, input.brandId);
      if (!definition.mutation) {
        if (name === 'audienceOnboarding.status') return this.status(sql, input.brandId);
        if (name === 'audienceOnboarding.importJob') {
          const job = (await sql.query(
            'SELECT id,state,result,error_code AS "errorCode" FROM customer_audience_import_jobs WHERE id=$1 AND ($2::boolean OR actor_id=$3)',
            [input.id, actor.kind === 'session', actor.actorId],
          )).rows[0];
          requireCondition(job, 404, 'import_unavailable', 'This import is unavailable for this brand.');
          return job;
        }
        if (name === 'audienceOnboarding.importResult') {
          const saved = (
            await sql.query<{ result: unknown }>(
              'SELECT result FROM customer_audience_imports WHERE id=$1 AND ($2::boolean OR actor_id=$3)',
              [input.id, actor.kind === 'session', actor.actorId],
            )
          ).rows[0];
          requireCondition(saved, 404, 'import_unavailable', 'This import is unavailable for this brand.');
          return saved.result;
        }
        return this.captured(sql, actor.workspaceId, input.brandId, String(input.id));
      }
      requireCondition(
        name === 'audienceOnboarding.saveDesign' || this.options.mode !== 'off',
        503,
        'audience_disabled',
        'Customer audience setup is disabled.',
      );
      if ((name === 'audienceOnboarding.import' || name === 'audienceOnboarding.queueImport') && input.confirmWithoutEmail)
        await this.authority(sql, actor, input.brandId, 'audience:confirm');
      const digest = hash(JSON.stringify([name, input]));
      const prior = (
        await sql.query<{ request_hash: string; result: unknown }>(
          'SELECT request_hash,result FROM operations WHERE actor_id=$1 AND operation_key=$2',
          [actor.actorId, input.operationKey],
        )
      ).rows[0];
      if (prior) {
        requireCondition(
          prior.request_hash === digest,
          409,
          'operation_conflict',
          'Use the original input for this request.',
        );
        return prior.result;
      }
      let result: unknown;
      if (name === 'audienceOnboarding.configure') result = await this.configure(sql, actor, input);
      else if (name === 'audienceOnboarding.saveDesign') {
        const { design, expectedRevision } = customerAudienceCommands['audienceOnboarding.saveDesign'].schema.parse(raw);
        for (const [id, code, label] of [
          [design.logoId, 'logo_unavailable', 'logo'],
          [design.confirmation?.photoId, 'confirmation_photo_unavailable', 'confirmation photo'],
        ] as const) {
          if (!id) continue;
          const image = await sql.query('SELECT id FROM assets WHERE ' + eligibleBrandImage, imageParams(input.brandId, id));
          requireCondition(image.rowCount === 1, 422, code, 'Choose a ' + label + ' from this brand’s image library.');
        }
        // Older clients save the signup-page fields alone. Keep any saved confirmation design unless supplied.
        const saved = await sql.query(`UPDATE brands SET signup_design=(coalesce(signup_design,'{}'::jsonb) || $2::jsonb),
          signup_design_revision=signup_design_revision+1 WHERE id=$1 AND signup_design_revision=$3`, [input.brandId, design, expectedRevision]);
        requireCondition(saved.rowCount === 1, 409, 'design_changed', 'The brand design changed. Reload it before saving.');
        result = { revision: expectedRevision + 1 };
      }
      else if (name === 'audienceOnboarding.queueImport') {
        const job = customerAudienceCommands[name].schema.parse(raw);
        const mode = this.options.mode;
        requireCondition(mode !== 'off', 503, 'audience_disabled', 'Customer audience setup is disabled.');
        importRows(job);
        requireCondition(!job.updateRows?.length || job.reviewToken, 422, 'review_required', 'Preview these profile changes first.');
        if (job.confirmWithoutEmail) await this.consentPolicy(sql, job.consentPolicyVersion);
        const id = randomUUID();
        const queued = await sql.query(`INSERT INTO customer_audience_import_jobs
          (workspace_id,brand_id,id,actor_id,user_id,actor_kind,mode,input)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT(workspace_id,brand_id) WHERE state='queued' DO NOTHING`,
        [actor.workspaceId, job.brandId, id, actor.actorId, actor.userId, actor.kind, mode, JSON.stringify(job)]);
        requireCondition(queued.rowCount, 409, 'import_in_progress', 'Wait for the queued import for this brand to finish.');
        result = { id, state: 'queued' };
      }
      else if (name === 'audienceOnboarding.import') result = await this.importContacts(sql, actor, raw);
      else if (name === 'audienceOnboarding.confirmContacts') result = await this.confirmContacts(sql, actor, raw);
      else if (name === 'audienceOnboarding.exerciseConfirm') {
        requireCondition(
          this.options.mode === 'exercise',
          403,
          'exercise_only',
          'Captured confirmation is available only in the exercise.',
        );
        result = await this.confirmInTransaction(
          sql,
          actor.workspaceId,
          input.brandId,
          String(input.id),
          undefined,
          true,
        );
      } else {
        const row = await settings(sql);
        requireCondition(
          row?.enabled,
          422,
          'signup_disabled',
          'Configure and enable this brand signup first.',
        );
        if (name === 'audienceOnboarding.signup') {
          requireCondition(
            this.options.mode === 'exercise',
            403,
            'exercise_only',
            'Use the public signup form for a live subscriber.',
          );
          const p = customerAudienceCommands['audienceOnboarding.signup'].schema.parse(raw);
          requireCondition(
            p.policyVersion === row.policy_version,
            409,
            'consent_changed',
            'Reload the current consent wording.',
          );
          result = await this.signupInTransaction(
            sql,
            actor.workspaceId,
            input.brandId,
            row,
            p.email,
            'owner-exercise',
          );
        } else {
          const id = String(input.subscriberId);
          const person = (
            await sql.query<{ email_normalized: string; state: string }>(
              'SELECT email_normalized,state FROM subscribers WHERE id=$1 FOR UPDATE',
              [id],
            )
          ).rows[0];
          requireCondition(
            person?.state === 'pending',
            422,
            'confirmation_ineligible',
            'Choose a pending contact.',
          );
          result = await this.queue(sql, actor.workspaceId, input.brandId, row, id);
        }
      }
      await sql.query(
        'INSERT INTO operations(workspace_id,actor_id,operation_key,request_hash,result) VALUES($1,$2,$3,$4,$5)',
        [actor.workspaceId, actor.actorId, input.operationKey, digest, JSON.stringify(result)],
      );
      await sql.query(
        'INSERT INTO audit(workspace_id,id,actor_id,action,resource_id) VALUES($1,$2,$3,$4,$5)',
        [actor.workspaceId, randomUUID(), actor.actorId, name, input.brandId],
      );
      return result;
    });
  }
  private async status(sql: Sql, brandId: string): Promise<AudienceSettingsView> {
    const row = await settings(sql);
    const messages = (
      await sql.query<{ id: string; email: string; state: string; mode: string; created_at: Date; transport_kind:'accepted'|'delivered'|'hard_bounce'|'complaint'|'failed'|'delayed'|null; transport_at:Date|null }>(`
      SELECT c.id,s.email_normalized AS email,c.state,c.mode,c.created_at,f.kind transport_kind,f.occurred_at transport_at FROM customer_audience_confirmations c
      JOIN subscribers s USING(workspace_id,brand_id)
      LEFT JOIN LATERAL(SELECT kind,occurred_at FROM customer_audience_feedback WHERE confirmation_id=c.id ORDER BY occurred_at DESC,created_at DESC LIMIT 1) f ON true
      WHERE s.id=c.subscriber_id ORDER BY c.created_at DESC LIMIT 50`)
    ).rows;
    const imports = (
      await sql.query<{ id: string; source: string; created_at: Date; rows: number }>(
        "SELECT id,source,created_at,jsonb_array_length(result->'rows') rows FROM customer_audience_imports ORDER BY created_at DESC LIMIT 20",
      )
    ).rows;
    const importJobs = (await sql.query<NonNullable<AudienceSettingsView['importJobs']>[number]>(
      `SELECT id,state,created_at AS "createdAt" FROM customer_audience_import_jobs WHERE state<>'complete'
       ORDER BY (state='queued') DESC,created_at DESC LIMIT 10`,
    )).rows;
    return {
      brandId,
      ...(await brandIdentity(sql, brandId)),
      mode: this.options.mode,
      enabled: row?.enabled ?? false,
      purpose: row?.purpose ?? 'brand_marketing',
      policyVersion: row?.policy_version ?? 'v1',
      consentText: row?.consent_text ?? '',
      sourceDomain: row?.source_domain ?? '',
      confirmationMode: row?.confirmation_mode ?? 'double_opt_in',
      signupUrl: row ? this.options.origin + '/signup/' + row.signup_slug : null,
      publicUrl: row ? this.options.origin + '/newsletter/' + row.form_token : null,
      trackingEnabled: false,
      importJobs,
      imports: imports.map(({ created_at, ...item }) => ({ ...item, createdAt: created_at.toISOString() })),
      messages: messages.map(({ created_at,transport_kind,transport_at, ...m }) => ({ ...m, createdAt: created_at.toISOString(),transport:transport_kind&&transport_at?{kind:transport_kind,occurredAt:transport_at.toISOString()}:null })),
    };
  }
  private async configure(sql: Sql, actor: Actor, raw: unknown) {
    const input = customerAudienceCommands['audienceOnboarding.configure'].schema.parse(raw),
      old = await settings(sql);
    const confirmationMode = input.confirmationMode ?? old?.confirmation_mode ?? 'double_opt_in';
    if (old && old.policy_version === input.policyVersion)
      requireCondition(
        old.consent_text === input.consentText && old.purpose === input.purpose && old.confirmation_mode === confirmationMode,
        409,
        'policy_version_required',
        'Use a new policy version when consent wording or confirmation mode changes.',
      );
    const form =
      old?.form_token ??
      Buffer.from(
        JSON.stringify([actor.workspaceId, input.brandId, randomBytes(24).toString('hex')]),
      ).toString('base64url');
    await sql.query(
      `INSERT INTO customer_audience_settings(workspace_id,brand_id,enabled,purpose,policy_version,consent_text,source_domain,form_token,exercise_key,confirmation_mode)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(workspace_id,brand_id) DO UPDATE SET
      enabled=excluded.enabled,purpose=excluded.purpose,policy_version=excluded.policy_version,consent_text=excluded.consent_text,
      source_domain=excluded.source_domain,confirmation_mode=excluded.confirmation_mode,updated_at=now()`,
      [
        actor.workspaceId,
        input.brandId,
        input.enabled,
        input.purpose,
        input.policyVersion,
        input.consentText,
        input.sourceDomain,
        form,
        randomBytes(32),
        confirmationMode,
      ],
    );
    return {
      configured: true,
      confirmationMode: confirmationMode,
      brandId: input.brandId,
      signupUrl: this.options.origin + '/signup/' + (await settings(sql))!.signup_slug,
      publicUrl: this.options.origin + '/newsletter/' + form,
      mode: this.options.mode,
    };
  }
  private async importContacts(sql: Sql, actor: Actor, raw: unknown) {
    const input = customerAudienceCommands['audienceOnboarding.import'].schema.parse(raw);
    const consent = input.confirmWithoutEmail ? await this.consentPolicy(sql, input.consentPolicyVersion) : undefined;
    const rows = importRows(input);
    const updates = new Set(input.updateRows ?? []);
    requireCondition(!updates.size || input.reviewToken, 422, 'review_required', 'Preview these profile changes first.');
    const addresses = rows.flatMap(row => 'address' in row ? [row.address] : []);
    const current = await workspaceContactEmails(sql, input.brandId);
    const maximum = await this.maximum(sql, actor.workspaceId);
    const readPeople = async (emails: string[]) => (await sql.query<{ email_normalized: string; id: string; state: string }>(
      'SELECT email_normalized,id,state FROM subscribers WHERE email_normalized=ANY($1::text[]) ORDER BY email_normalized FOR UPDATE',
      [emails],
    )).rows;
    const people = new Map((await readPeople(addresses)).map(person => [person.email_normalized, person]));
    const review = input.reviewToken ? await reviewProfiles(sql,actor,input,rows) : null;
    const excluded = new Map<string,string>();
    if (review) {
      requireCondition(review.token === input.reviewToken,409,'import_stale','Contact details or permissions changed. Preview the file again.');
      for (const row of updates) requireCondition(review.changes[row-2]?.action === 'update',422,'invalid_update_row','Only select proposed updates.');
      for (const item of rows) if ('address' in item) {
        const action = review.changes[item.row-2]!.action;
        if (action === 'conflict' || action === 'protected') {
          excluded.set(item.address,action==='conflict'?'phone_conflict':'protected_contact');
          people.delete(item.address);
        }
      }
    }
    const additions: string[] = [];
    for (const address of addresses) {
      if (people.has(address) || excluded.has(address)) continue;
      if (!current.has(address) && current.size >= maximum) continue;
      current.add(address);
      additions.push(address);
    }
    const insertedIds = new Set<string>();
    if (additions.length) {
      for (const batch of contactWriteBatches(additions.sort())) {
        const inserted = await sql.query<{id: string}>(`
          INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state)
          SELECT $1,$2,gen_random_uuid(),address,'pending' FROM unnest($3::text[]) addresses(address) ORDER BY address
          ON CONFLICT(workspace_id,brand_id,email_normalized) DO NOTHING RETURNING id`,
          [actor.workspaceId, input.brandId, batch]);
        for (const row of inserted.rows) insertedIds.add(row.id);
      }
      if (review) requireCondition(insertedIds.size === additions.length,409,'import_stale','A contact was added. Preview the file again.');
      // First-party intake can win the unique constraint; lock and recheck its actual state.
      for (const person of await readPeople(additions)) people.set(person.email_normalized, person);
    }
    if (input.profileColumns) {
      const profiles = rows.flatMap(row => {
        if (!('address' in row) || !row.profile) return [];
        const id = people.get(row.address)?.id;
        if (!id) return [];
        if (insertedIds.has(id)) return [{ id, ...row.profile }];
        if (!updates.has(row.row)) return [];
        const fields = review!.changes[row.row-2]!.fields;
        return [{id, ...Object.fromEntries(fields.map(field => [field,row.profile![field]]))}];
      });
      if (profiles.length) {
        const json = JSON.stringify(profiles);
        await sql.query(`UPDATE subscribers s SET first_name=coalesce(p."firstName",s.first_name),last_name=coalesce(p."lastName",s.last_name),updated_at=clock_timestamp()
          FROM jsonb_to_recordset($1::jsonb) p(id uuid,"firstName" text,"lastName" text) WHERE s.id=p.id`, [json]);
        // A phone link is identity data. It creates no consent record and sends nothing.
        await sql.query(`INSERT INTO sms_contacts(workspace_id,id,phone_e164,brand_id)
          SELECT $2,gen_random_uuid(),p.phone,$3 FROM (
            SELECT DISTINCT phone FROM jsonb_to_recordset($1::jsonb) p(phone text) WHERE phone IS NOT NULL
          ) p ORDER BY p.phone ON CONFLICT(workspace_id,phone_e164) DO NOTHING`, [json, actor.workspaceId, input.brandId]);
        await sql.query(`INSERT INTO sms_contact_subscribers(workspace_id,contact_id,brand_id,subscriber_id)
          SELECT $2,c.id,$3,p.id FROM jsonb_to_recordset($1::jsonb) p(id uuid,phone text)
          JOIN sms_contacts c ON c.workspace_id=$2 AND c.phone_e164=p.phone`, [json, actor.workspaceId, input.brandId]);
        await sql.query(`INSERT INTO contact_dates(workspace_id,id,brand_id,subscriber_id,type,label,month,day,year)
          SELECT $2,gen_random_uuid(),$3,p.id,d.type,
            CASE WHEN d.type='birthday' THEN 'Birthday' ELSE coalesce((SELECT anniversary_label FROM sms_workspace_profile),'Anniversary') END,
            (d.value->>'month')::int,(d.value->>'day')::int,(d.value->>'year')::int
          FROM jsonb_to_recordset($1::jsonb) p(id uuid,birthday jsonb,anniversary jsonb)
          CROSS JOIN LATERAL (VALUES ('birthday',p.birthday),('anniversary',p.anniversary)) d(type,value)
          WHERE d.value IS NOT NULL
          ON CONFLICT (workspace_id,brand_id,subscriber_id,type) WHERE subscriber_id IS NOT NULL
          DO UPDATE SET month=EXCLUDED.month,day=EXCLUDED.day,
            year=coalesce(EXCLUDED.year,CASE WHEN contact_dates.cleared_at IS NULL THEN contact_dates.year END),
            cleared_at=NULL,updated_at=clock_timestamp()`, [json, actor.workspaceId, input.brandId]);
      }
    }
    let subscribed: Map<string,string> | undefined;
    if (consent) {
      await factualEvents(sql, actor.workspaceId, input.brandId, [...insertedIds], 'signup_requested', policy(consent),
        'customer-' + this.options.mode + '-import', input.source, actor.actorId);
      subscribed = await this.subscribeWithoutEmail(sql, actor.workspaceId, input.brandId, [...people.values()].map(p => p.id),
        consent, 'owner-attestation', input.source, actor.actorId);
    }
    const outcomes = rows.map(row => {
      if ('issue' in row) return { row: row.row, outcome: row.issue };
      const skipped = excluded.get(row.address);
      if (skipped) return {row:row.row,outcome:skipped};
      const person = people.get(row.address);
      if (!person) return { row: row.row, outcome: 'contact_limit' };
      if (insertedIds.has(person.id)) return { row: row.row, outcome: consent ? 'subscribed_added' : 'pending_added', subscriberId: person.id };
      return { row: row.row, outcome: subscribed?.get(person.id) ?? 'kept_' + person.state, subscriberId: person.id,
        ...(updates.has(row.row) ? {updatedFields: review!.changes[row.row-2]!.fields} : {}) };
    });
    const id = randomUUID(),
      result = {
        id,
        brandId: input.brandId,
        source: input.source,
        mode: this.options.mode,
        confirmationRequired: !input.confirmWithoutEmail,
        rows: outcomes,
      };
    await sql.query(
      'INSERT INTO customer_audience_imports(workspace_id,brand_id,id,operation_key,actor_id,source,file_digest,result) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        actor.workspaceId,
        input.brandId,
        id,
        input.operationKey,
        actor.actorId,
        input.source,
        hash(input.csvBase64),
        JSON.stringify(result),
      ],
    );
    return result;
  }
  private async consentPolicy(sql: Sql, version: unknown) {
    const row = await settings(sql);
    requireCondition(row?.enabled, 422, 'signup_disabled', 'Configure and enable the brand consent policy first.');
    requireCondition(version === row.policy_version, 409, 'consent_changed', 'Review the current consent policy before subscribing contacts.');
    return row;
  }
  private async confirmContacts(sql: Sql, actor: Actor, raw: unknown) {
    const input = customerAudienceCommands['audienceOnboarding.confirmContacts'].schema.parse(raw);
    const row = await this.consentPolicy(sql, input.policyVersion);
    const outcomes = await this.subscribeWithoutEmail(sql, actor.workspaceId, input.brandId, input.subscriberIds,
      row, 'owner-attestation', input.source, actor.actorId);
    const results = input.subscriberIds.map(subscriberId => ({ subscriberId, outcome: outcomes.get(subscriberId) ?? 'unavailable' }));
    return { brandId: input.brandId, mode: this.options.mode, emailVerificationPerformed: false, results };
  }
  private async subscribeWithoutEmail(sql: Sql, workspace: string, brand: string, ids: string[], row: Settings,
    method: 'single-opt-in' | 'owner-attestation', evidenceSource: string, recordedBy: string) {
    const people = (await sql.query<{id: string; state: string}>(
      'SELECT id,state FROM subscribers WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])).rows;
    const confirmed = people.filter(person => person.state === 'confirmed').map(person => person.id);
    const eligibleConfirmed = new Set(this.options.mode === 'live' && confirmed.length
      ? await productionConsentEligibleBatch(sql, confirmed) : confirmed);
    const outcomes = new Map<string, string>();
    const toConfirm: string[] = [];
    for (const person of people) {
      if (person.state === 'pending' || (person.state === 'confirmed' && !eligibleConfirmed.has(person.id))) {
        toConfirm.push(person.id);
        outcomes.set(person.id, 'subscribed_without_email');
      } else {
        outcomes.set(person.id, 'kept_' + person.state);
      }
    }
    if (toConfirm.length) {
      for (const batch of contactWriteBatches(toConfirm)) {
        await sql.query("UPDATE subscribers SET state='confirmed',confirmed_at=now(),updated_at=now() WHERE workspace_id=$2 AND brand_id=$3 AND id=ANY($1::uuid[]) AND state IN ('pending','confirmed')", [batch, workspace, brand]);
      }
      await factualEvents(sql, workspace, brand, toConfirm, 'confirmed', policy(row), 'customer-' + this.options.mode + '-' + method, evidenceSource, recordedBy);
      // An in-flight confirmation must retain its provider outcome and remain available for reconciliation.
      await sql.query("UPDATE customer_audience_confirmations SET state='cancelled',consumed_at=now() WHERE subscriber_id=ANY($1::uuid[]) AND attempts=0 AND state IN ('queued','captured')", [toConfirm]);
      await sql.query("UPDATE subscriber_outbox SET state='cancelled',lease_id=NULL,lease_until=NULL WHERE subscriber_id=ANY($1::uuid[]) AND attempts=0 AND state IN ('pending','leased')", [toConfirm]);
    }
    return outcomes;
  }
  private async signupInTransaction(
    sql: Sql,
    workspace: string,
    brand: string,
    row: Settings,
    email: string,
    source: string,
  ) {
    const receipt = row.confirmation_mode === 'single_opt_in'
      ? { status: 'request_received', message: 'Your signup request has been received. You can unsubscribe from any newsletter.' }
      : genericReceipt;
    const prior = (
      await sql.query<{ id: string; state: string }>(
        'SELECT id,state FROM subscribers WHERE email_normalized=$1 FOR UPDATE',
        [email],
      )
    ).rows[0];
    if (prior && ['unsubscribed', 'hard_bounced', 'complained'].includes(prior.state)) return receipt;
    let id = prior?.id;
    if (!id) {
      const emails = await workspaceContactEmails(sql, brand);
      requireCondition(
        emails.has(email) || emails.size < (await this.maximum(sql, workspace)),
        429,
        'contact_limit',
        'This brand cannot accept another subscription right now.',
      );
      id = randomUUID();
      await sql.query(
        "INSERT INTO subscribers(workspace_id,brand_id,id,email_normalized,state) VALUES($1,$2,$3,$4,'pending')",
        [workspace, brand, id, email],
      );
    }
    if (prior?.state === 'confirmed' && (await productionConsentEligible(sql, id))) return receipt;
    await factualEvents(sql, workspace, brand, [id], 'signup_requested', policy(row), source);
    if (row.confirmation_mode === 'single_opt_in')
      await this.subscribeWithoutEmail(sql, workspace, brand, [id], row, 'single-opt-in', source, 'subscriber-form');
    else await this.queue(sql, workspace, brand, row, id);
    return receipt;
  }
  private async queue(sql: Sql, workspace: string, brand: string, row: Settings, subscriber: string) {
    const existing = (
      await sql.query<{ id: string }>(
        `SELECT id FROM customer_audience_confirmations WHERE subscriber_id=$1 AND state IN
      ('queued','submitting','uncertain') OR subscriber_id=$1 AND state IN ('captured','accepted')
      AND created_at>now()-interval '10 minutes' ORDER BY created_at DESC LIMIT 1`,
        [subscriber],
      )
    ).rows[0];
    if (existing) return { id: existing.id, status: 'confirmation_exists' };
    const daily = (
      await sql.query<{ n: number }>(
        "SELECT count(*)::int n FROM customer_audience_confirmations WHERE subscriber_id=$1 AND created_at>now()-interval '24 hours'",
        [subscriber],
      )
    ).rows[0]!.n;
    requireCondition(daily < 5, 429, 'confirmation_limit', 'Wait before requesting another confirmation.');
    const mode = this.options.mode;
    requireCondition(
      mode === 'exercise' || (mode === 'live' && this.options.provider && this.options.confirmationKey),
      503,
      'confirmation_setup_required',
      'Configure the confirmation provider.',
    );
    const id = randomUUID(),
      token = this.token(row, mode, id);
    await sql.query(
      `INSERT INTO customer_audience_confirmations(workspace_id,brand_id,id,subscriber_id,token_hash,mode,state,policy_snapshot,unsubscribe_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '24 hours')`,
      [
        workspace,
        brand,
        id,
        subscriber,
        hash(token),
        mode,
        mode === 'exercise' ? 'captured' : 'queued',
        JSON.stringify(policy(row)),
        hash(this.token(row, mode, id, 'unsubscribe')),
      ],
    );
    return { id, status: mode === 'exercise' ? 'captured' : 'queued' };
  }
  private async captured(sql: Sql, workspace: string, brand: string, id: string) {
    const row = await settings(sql),
      message = (
        await sql.query<Confirmation>(
          'SELECT c.*,s.email_normalized FROM customer_audience_confirmations c JOIN subscribers s USING(workspace_id,brand_id) WHERE c.id=$1 AND s.id=c.subscriber_id',
          [id],
        )
      ).rows[0];
    requireCondition(
      row && message?.mode === 'exercise',
      404,
      'capture_unavailable',
      'This captured confirmation is unavailable.',
    );
    const prefix=this.options.origin+'/newsletter/'+row.form_token;
    const confirmUrl=prefix+'/confirm?t='+this.token(row,'exercise',id);
    const unsubscribeUrl=prefix+'/unsubscribe?t='+this.token(row,'exercise',id,'unsubscribe');
    const {mail,attachments}=await confirmationContent({...await emailIdentity(sql,brand),confirmUrl,unsubscribeUrl},true);
    const html = attachments.reduce((body, image) => body.replaceAll(
      'src="cid:' + image.content_id + '"',
      'src="data:' + image.content_type + ';base64,' + image.content + '"',
    ), mail.html);
    return {id,to:message.email_normalized,state:message.state,mode:'exercise',confirmationUrl:confirmUrl,unsubscribeUrl,
      subject:mail.subject,text:mail.text,html};
  }
  private async confirmInTransaction(
    sql: Sql,
    workspace: string,
    brand: string,
    id: string,
    token?: string,
    exercise = false,
  ) {
    const row = await settings(sql);
    requireCondition(row?.enabled, 410, 'link_unavailable', 'This signup is unavailable.');
    const message = (
      await sql.query<Confirmation>(
        `SELECT c.*,s.email_normalized FROM customer_audience_confirmations c JOIN subscribers s
      USING(workspace_id,brand_id) WHERE c.id=$1 AND s.id=c.subscriber_id FOR UPDATE OF c,s`,
        [id],
      )
    ).rows[0];
    if (!message) throw invalidLink();
    const candidate = exercise ? this.token(row, 'exercise', id) : (token ?? '');
    if (exercise && message.mode !== 'exercise') throw invalidLink();
    const digest = hash(candidate);
    if (
      !timingSafeEqual(Buffer.from(digest), Buffer.from(message.token_hash)) ||
      message.expires_at.getTime() < Date.now()
    )
      throw invalidLink();
    const person = (
      await sql.query<{ state: string }>('SELECT state FROM subscribers WHERE id=$1', [message.subscriber_id])
    ).rows[0];
    if (!person || !['pending', 'confirmed'].includes(person.state)) throw invalidLink();
    if (message.state === 'confirmed') return { confirmed: true, mode: message.mode };
    if (!['captured', 'accepted', 'submitting', 'uncertain'].includes(message.state)) throw invalidLink();
    const changed = await sql.query(
      "UPDATE subscribers SET state='confirmed',confirmed_at=now(),updated_at=now() WHERE id=$1 AND state IN ('pending','confirmed') RETURNING id",
      [message.subscriber_id],
    );
    if (!changed.rowCount) throw invalidLink();
    await factualEvents(
      sql,
      workspace,
      brand,
      [message.subscriber_id],
      'confirmed',
      message.policy_snapshot,
      'customer-' + message.mode + '-confirmation',
    );
    await sql.query(
      "UPDATE customer_audience_confirmations SET state='confirmed',consumed_at=now() WHERE id=$1",
      [id],
    );
    if (message.mode === 'live' && this.options.mode === 'live') {
      const { design } = await brandIdentity(sql, brand);
      // One welcome per subscriber, ever; a repeat signup does not earn a second message.
      if (design.welcome?.enabled)
        await sql.query(
          `INSERT INTO customer_audience_welcomes(workspace_id,brand_id,id,subscriber_id,confirmation_id,welcome_snapshot)
           VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,brand_id,subscriber_id) DO NOTHING`,
          [workspace, brand, randomUUID(), message.subscriber_id, id, JSON.stringify(design.welcome)],
        );
    }
    return { confirmed: true, mode: message.mode };
  }
  async resolveSignupSlug(slug: string) {
    if (!/^[A-Za-z0-9]{1,100}(?:-[a-f0-9]{12})?$/i.test(slug) || this.options.mode === 'off') throw invalidLink();
    const token = (await this.db.pool.query<{token:string|null}>('SELECT public.flockletter_signup_token($1) token',[slug])).rows[0]?.token;
    if (!token) throw invalidLink();
    return token;
  }
  /** Public projection of policy copy explicitly accepted for this company's signup page. */
  async publicTextingPolicy(slug: string, revision?: number, workspaceShortName?: string): Promise<HostedPolicySnapshot> {
    const unavailable = () => new AppError(404, 'business_page_unavailable', 'This business page is unavailable.');
    const form = await this.resolveSignupSlug(slug);
    const { workspace, brand } = parseForm(form);
    return this.db.brand(workspace, brand, async sql => {
      const row = await settings(sql);
      if (!row?.enabled || row.form_token !== form || !row.signup_slug) throw unavailable();
      const ownSignup = new URL('/signup/' + row.signup_slug, this.options.origin).href;
      const record = (await sql.query<{ id: string; policy: HostedPolicySnapshot | null }>(
        `SELECT carrier.id, carrier.profile->'hostedPolicy' policy
           FROM company_brands b JOIN sms_carrier_brands carrier ON carrier.company_id=b.company_id
           WHERE b.brand_id=$1 AND carrier.privacy_policy_confirmed_at IS NOT NULL
             AND carrier.sms_terms_confirmed_at IS NOT NULL
             AND ($2::text IS NULL OR EXISTS (SELECT FROM sms_workspace_profile WHERE short_name=$2))`,
        [brand, workspaceShortName ?? null])).rows[0];
      if (record?.policy?.signupUrl !== ownSignup) throw unavailable();
      if (revision === undefined || revision === record.policy.revision) return record.policy;
      const older = (await sql.query<{ policy: HostedPolicySnapshot }>(
        `SELECT new_value policy FROM sms_audit WHERE action='onboarding.policy_published'
           AND target=$1 AND new_value->>'revision'=$2 AND new_value->>'signupUrl'=$3 LIMIT 1`,
        [record.id, String(revision), ownSignup])).rows[0];
      if (!older) throw unavailable();
      return older.policy;
    });
  }
  async publicForm(form: string, options: { smsPreview?: boolean } = {}) {
    const { workspace, brand } = parseForm(form);
    return this.db.brand(workspace, brand, async (sql) => {
      const row = await settings(sql);
      if (!row?.enabled || row.form_token !== form || this.options.mode === 'off') throw invalidLink();
      const texting = this.options.texting ? await this.options.texting.signupView(sql, workspace, brand, options.smsPreview === true) : null;
      const identity = await brandIdentity(sql, brand);
      // The welcome promo code is only for confirmed subscribers; never hand it to public pages.
      const design = { ...identity.design };
      delete design.welcome;
      return { ...identity, design, ...policy(row), mode: this.options.mode, confirmationMode: row.confirmation_mode, texting };
    });
  }
  publicLogo(form: string) {
    return this.publicBrandImage(form, 'logo');
  }
  publicConfirmationPhoto(form: string) {
    return this.publicBrandImage(form, 'confirmationPhoto');
  }
  private async publicBrandImage(form: string, placement: 'logo' | 'confirmationPhoto') {
    const { workspace, brand } = parseForm(form);
    return this.db.brand(workspace, brand, async sql => {
      const row = await settings(sql);
      if (!row?.enabled || row.form_token !== form || this.options.mode === 'off') throw invalidLink();
      const { design } = await brandIdentity(sql, brand);
      const image = await brandImage(sql, brand, placement === 'logo' ? design.logoId : design.confirmation?.photoId);
      if (!image) throw invalidLink();
      return image;
    });
  }
  async publicSignup(form: string, raw: unknown) {
    const { workspace, brand } = parseForm(form),
      input = raw as Record<string, unknown>;
    const texting = input?.texting as { phone?: string; smsConsent?: boolean } | undefined;
    const typedEmail = typeof input?.email === 'string' && input.email.trim() !== '';
    // D1: where the workspace allows it, a sign-up for texts alone needs no email.
    if (!typedEmail && texting?.phone && texting.smsConsent && this.options.texting) return this.textOnlySignup(form, workspace, brand, input.texting);
    const email = normalizedEmail.safeParse(input?.email);
    requireCondition(
      email.success && input?.consentAffirmed === true,
      422,
      'consent_required',
      texting ? 'Enter your email and affirm the displayed consent, or sign up for texts with your mobile number.' : 'Enter your email and affirm the displayed consent.',
    );
    return this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql,workspace);
      const row = await settings(sql);
      if (!row?.enabled || row.form_token !== form || this.options.mode === 'off') throw invalidLink();
      requireCondition(
        input.policyVersion === row.policy_version,
        409,
        'consent_changed',
        'Reload the current consent wording.',
      );
      const budget = (
        await sql.query<{ requests: number }>(
          `INSERT INTO subscriber_rate_buckets(workspace_id,brand_id,bucket,window_at,requests)
        VALUES($1,$2,$3,now(),1) ON CONFLICT(workspace_id,brand_id,bucket) DO UPDATE SET
        requests=CASE WHEN subscriber_rate_buckets.window_at<now()-interval '24 hours' THEN 1 ELSE least(subscriber_rate_buckets.requests+1,11) END,
        window_at=CASE WHEN subscriber_rate_buckets.window_at<now()-interval '24 hours' THEN now() ELSE subscriber_rate_buckets.window_at END RETURNING requests`,
          [workspace, brand, 'customer-signup/' + hash(email.data)],
        )
      ).rows[0]!;
      if (budget.requests > 10) return row.confirmation_mode === 'single_opt_in'
        ? { status: 'request_received', message: 'Your signup request has been received. You can unsubscribe from any newsletter.' } : genericReceipt;
      const receipt = await this.signupInTransaction(
        sql,
        workspace,
        brand,
        row,
        email.data,
        'customer-' + (input.channel === 'embed' ? 'embed' : 'public') + '-' + this.options.mode + '-signup',
      );
      // Optional texting fields ride in the same transaction; email confirmation is unchanged (D-054).
      if (this.options.texting && input.texting) {
        const subscriber = (await sql.query<{ id: string }>('SELECT id FROM subscribers WHERE email_normalized=$1 AND removed_at IS NULL', [email.data])).rows[0]?.id;
        if (subscriber) await this.options.texting.recordSignup(sql, workspace, brand, subscriber, input.texting as Parameters<NonNullable<CustomerAudienceOptions['texting']>['recordSignup']>[4]);
      }
      return receipt;
    });
  }
  /** A sign-up with a phone and the text box ticked, and no email (D1). It must subscribe to texts or it is refused. */
  private async textOnlySignup(form: string, workspace: string, brand: string, fields: unknown) {
    const texting = this.options.texting!;
    return this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql, workspace);
      const row = await settings(sql);
      if (!row?.enabled || row.form_token !== form || this.options.mode === 'off') throw invalidLink();
      const view = await texting.signupView(sql, workspace, brand);
      requireCondition(view?.phoneOnly, 422, 'consent_required', 'Enter your email and affirm the displayed consent.');
      const digits = String((fields as { phone?: string }).phone ?? '').replace(/\D/g, '');
      const budget = (
        await sql.query<{ requests: number }>(
          `INSERT INTO subscriber_rate_buckets(workspace_id,brand_id,bucket,window_at,requests)
        VALUES($1,$2,$3,now(),1) ON CONFLICT(workspace_id,brand_id,bucket) DO UPDATE SET
        requests=CASE WHEN subscriber_rate_buckets.window_at<now()-interval '24 hours' THEN 1 ELSE least(subscriber_rate_buckets.requests+1,11) END,
        window_at=CASE WHEN subscriber_rate_buckets.window_at<now()-interval '24 hours' THEN now() ELSE subscriber_rate_buckets.window_at END RETURNING requests`,
          [workspace, brand, 'customer-signup/' + hash('phone:' + digits)],
        )
      ).rows[0]!;
      if (budget.requests > 10) return phoneReceipt;
      const result = await texting.recordSignup(sql, workspace, brand, null, fields as Parameters<typeof texting.recordSignup>[4]);
      requireCondition(result.text !== 'none', 422, 'text_consent_required', 'Tick the text message box, or enter your email.');
      // The receipt is the same whatever the number's history, so it reveals nothing about who is subscribed.
      return phoneReceipt;
    });
  }
  async confirm(form: string, token: string) {
    const { workspace, brand } = parseForm(form),
      id = token.split('.')[0] ?? '';
    if (!uuidPattern.test(id) || token.length !== 80) throw invalidLink();
    return this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql,workspace);
      const row = await settings(sql);
      if (!row || row.form_token !== form) throw invalidLink();
      return this.confirmInTransaction(sql, workspace, brand, id, token);
    });
  }
  async unsubscribeConfirmation(form: string, token: string) {
    const { workspace, brand } = parseForm(form),
      id = token.split('.')[0] ?? '';
    if (!uuidPattern.test(id) || token.length !== 80) return;
    await this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql,workspace);
      const row = await settings(sql);
      if (!row || row.form_token !== form) return;
      const message = (
        await sql.query<{ subscriber_id: string; unsubscribe_hash: string; policy_snapshot: Policy }>(
          'SELECT subscriber_id,unsubscribe_hash,policy_snapshot FROM customer_audience_confirmations WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0];
      if (!message || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(message.unsubscribe_hash)))
        return;
      await applyCustomerUnsubscribe(sql, workspace, brand, message.subscriber_id, message.policy_snapshot);
    });
  }
  async tickImport(workspace: string, brand: string) {
    return this.db.brand(workspace, brand, async sql => {
      await lockWorkspace(sql, workspace);
      const job = (await sql.query<{
        id: string; user_id: string; actor_id: string; actor_kind: Actor['kind'];
        mode: AudienceSettingsView['mode']; input: unknown; attempts: number; expired: boolean;
      }>(`SELECT id,user_id,actor_id,actor_kind,mode,input,attempts,
           created_at < clock_timestamp() - interval '24 hours' AS expired
           FROM customer_audience_import_jobs WHERE state='queued' AND next_check_at<=clock_timestamp()
           LIMIT 1 FOR UPDATE`)).rows[0];
      if (!job) return;
      const actor: Actor = {
        workspaceId: workspace, userId: job.user_id, actorId: job.actor_id, kind: job.actor_kind,
        owner: true, brandIds: [brand], scopes: ['audience:write', 'audience:confirm'],
      };
      // The existing authority path reads the live owner and connection, including any revoked scope.
      await sql.query('SAVEPOINT import_write');
      try {
        requireCondition(!job.expired && job.mode === this.options.mode, 409, 'import_stale', 'Queue a new import in the current audience mode.');
        const input = customerAudienceCommands['audienceOnboarding.queueImport'].schema.parse(job.input);
        requireCondition(input.brandId === brand, 409, 'import_scope_changed', 'Queue a new import for this brand.');
        await this.authority(sql, actor, brand, 'audience:write');
        if (input.confirmWithoutEmail) await this.authority(sql, actor, brand, 'audience:confirm');
        const result = await this.importContacts(sql, actor, input);
        await sql.query("UPDATE customer_audience_import_jobs SET state='complete',input=NULL,result=$2 WHERE id=$1",
          [job.id, JSON.stringify(result)]);
      } catch (error) {
        await sql.query('ROLLBACK TO SAVEPOINT import_write');
        if (error instanceof AppError && error.status < 500 || job.attempts >= 2) {
          const code = error instanceof AppError && error.status < 500 ? error.code : 'import_processing_failed';
          await sql.query("UPDATE customer_audience_import_jobs SET state='failed',input=NULL,error_code=$2,attempts=attempts+1 WHERE id=$1",
            [job.id, code]);
        } else {
          await sql.query(`UPDATE customer_audience_import_jobs SET attempts=attempts+1,
            next_check_at=clock_timestamp()+interval '30 seconds' WHERE id=$1`, [job.id]);
        }
      }
      await sql.query('RELEASE SAVEPOINT import_write');
    });
  }
  async tick(workspace: string, brand: string) {
    if (this.options.mode !== 'live' || !this.options.provider) return { processed: false };
    const claim = await this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql,workspace);
      const row = await settings(sql);
      if (!row) return;
      const job = (
        await sql.query<Confirmation>(`SELECT c.*,s.email_normalized FROM customer_audience_confirmations c
        JOIN subscribers s USING(workspace_id,brand_id) WHERE s.id=c.subscriber_id AND c.mode='live'
        AND c.state IN ('queued','submitting','uncertain') AND (c.next_check_at IS NULL OR c.next_check_at<now())
        ORDER BY c.created_at,c.id LIMIT 1 FOR UPDATE OF c,s`)
      ).rows[0];
      if (!job) return;
      const person = (
        await sql.query<{ state: string }>('SELECT state FROM subscribers WHERE id=$1', [job.subscriber_id])
      ).rows[0];
      const submit = job.state === 'queued';
      const erased = Boolean((await sql.query('SELECT FROM customer_retention_receipts LIMIT 1')).rowCount);
      const eligible =
        person?.state === 'pending' ||
        (person?.state === 'confirmed' && !(await productionConsentEligible(sql, job.subscriber_id)));
      if (submit && (erased || !row.enabled || !eligible || job.expires_at.getTime() < Date.now())) {
        await sql.query("UPDATE customer_audience_confirmations SET state='cancelled' WHERE id=$1", [job.id]);
        return { cancelled: true };
      }
      await sql.query(
        "UPDATE customer_audience_confirmations SET state=$2,attempts=attempts+$3,next_check_at=now()+interval '1 minute' WHERE id=$1",
        [job.id, submit ? 'submitting' : 'uncertain', Number(submit)],
      );
      const token = this.token(row, 'live', job.id);
      requireCondition(
        hash(token) === job.token_hash,
        503,
        'confirmation_key_changed',
        'Restore the configured confirmation signer before processing.',
      );
      const routeToken=submit&&this.options.feedback?await this.options.feedback.register(sql,workspace,brand,job.id,job.email_normalized,job.expires_at):undefined;
      return {
        job,
        submit,
        message: {
          operationKey: job.id,
          routeToken,
          to: job.email_normalized,
          ...(submit ? await emailIdentity(sql,brand) : {brandName:'Newsletter'}),
          confirmUrl: this.options.origin + '/newsletter/' + row.form_token + '/confirm?t=' + token,
          unsubscribeUrl:
            this.options.origin +
            '/newsletter/' +
            row.form_token +
            '/unsubscribe?t=' +
            this.token(row, 'live', job.id, 'unsubscribe'),
          mode: 'live' as const,
        },
      };
    });
    if (!claim) return { processed: false };
    if ('cancelled' in claim) return { processed: true };
    let result: Awaited<ReturnType<CustomerConfirmationPort['submit']>> = { state: 'unknown' };
    try {
      result = claim.submit
        ? await this.db.brand(workspace, brand, async (sql) => {
            await lockWorkspace(sql,workspace);
            if ((await sql.query('SELECT FROM customer_retention_receipts LIMIT 1')).rowCount) {
              await sql.query(
                "UPDATE customer_audience_confirmations SET state='cancelled',attempts=greatest(attempts-1,0) WHERE id=$1 AND state='submitting'",
                [claim.job.id],
              );
              return { state: 'rejected' as const };
            }
            return this.options.provider!.submit(claim.message);
          })
        : await this.options.provider.lookup(claim.job.id);
    } catch {
      /* Reconcile the committed attempt. */
    }
    await this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql,workspace);
      await sql.query(
        `UPDATE customer_audience_confirmations SET state=$2,provider_id=coalesce($3,provider_id),
        next_check_at=now()+interval '1 minute' WHERE id=$1 AND state IN ('submitting','uncertain')`,
        [
          claim.job.id,
          result.state === 'accepted' ? 'accepted' : result.state === 'rejected' ? 'cancelled' : 'uncertain',
          result.providerId ?? null,
        ],
      );
    });
    return { processed: true };
  }

  /** Sends at most one queued welcome. An unknown provider outcome is never resubmitted. */
  async tickWelcome(workspace: string, brand: string) {
    const submitWelcome = this.options.provider?.submitWelcome?.bind(this.options.provider);
    if (this.options.mode !== 'live' || !submitWelcome) return { processed: false };
    const claim = await this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql, workspace);
      const job = (
        await sql.query<{ id: string; subscriber_id: string; confirmation_id: string; welcome_snapshot: WelcomeDesign;
          stale: boolean; email_normalized: string; state: string }>(
          `SELECT w.id,w.subscriber_id,w.confirmation_id,w.welcome_snapshot,s.email_normalized,s.state,
             w.created_at<clock_timestamp()-interval '3 days' AS stale
           FROM customer_audience_welcomes w JOIN subscribers s ON s.workspace_id=w.workspace_id AND s.brand_id=w.brand_id AND s.id=w.subscriber_id
           WHERE w.state='queued' AND w.next_check_at<=clock_timestamp() ORDER BY w.created_at,w.id LIMIT 1 FOR UPDATE OF w,s`,
        )
      ).rows[0];
      if (!job) return;
      const cancel = async (code: string) => {
        await sql.query("UPDATE customer_audience_welcomes SET state='cancelled',error_code=$2 WHERE id=$1", [job.id, code]);
        return { cancelled: true } as const;
      };
      if ((await sql.query('SELECT FROM customer_retention_receipts LIMIT 1')).rowCount) return cancel('workspace_erased');
      if (job.stale) return cancel('expired');
      if (job.state !== 'confirmed' || !(await productionConsentEligible(sql, job.subscriber_id)))
        return cancel('recipient_ineligible');
      const identity = await emailIdentity(sql, brand);
      if (!(await brandIdentity(sql, brand)).design.welcome?.enabled) return cancel('welcome_disabled');
      const optOut = await createCustomerOptOut(sql, workspace, brand, job.subscriber_id, this.options.origin);
      await sql.query("UPDATE customer_audience_welcomes SET state='submitting',attempts=1 WHERE id=$1 AND state='queued'", [job.id]);
      const message: WelcomeEnvelope = {
        operationKey: job.id,
        routeToken: this.options.feedback?.routeToken(workspace, brand, job.confirmation_id),
        to: job.email_normalized,
        brandName: identity.brandName,
        identity: { accent: identity.identity.accent, font: identity.identity.font, logo: identity.identity.logo },
        welcome: job.welcome_snapshot,
        unsubscribeUrl: optOut.url,
        preferencesUrl: optOut.preferencesUrl,
      };
      return { id: job.id, message };
    });
    if (!claim) return { processed: false };
    if ('cancelled' in claim) return { processed: true };
    let result: Awaited<ReturnType<NonNullable<CustomerConfirmationPort['submitWelcome']>>> = { state: 'unknown' };
    try {
      result = await this.db.brand(workspace, brand, async (sql) => {
        await lockWorkspace(sql, workspace);
        if ((await sql.query('SELECT FROM customer_retention_receipts LIMIT 1')).rowCount) return { state: 'rejected' as const };
        return submitWelcome(claim.message);
      });
    } catch {
      /* Keep the committed attempt as uncertain for reconciliation. */
    }
    await this.db.brand(workspace, brand, async (sql) => {
      await lockWorkspace(sql, workspace);
      await sql.query(
        `UPDATE customer_audience_welcomes SET state=$2,provider_id=coalesce($3,provider_id),error_code=$4
         WHERE id=$1 AND state='submitting'`,
        [
          claim.id,
          result.state === 'accepted' ? 'accepted' : result.state === 'rejected' ? 'cancelled' : 'uncertain',
          result.providerId ?? null,
          result.state === 'rejected' ? 'provider_rejected' : result.state === 'unknown' ? 'reconciliation_required' : null,
        ],
      );
    });
    return { processed: true };
  }
}

export const customerAudienceTables = [
  { name: 'customer_audience_settings', scope: 'brand', permissions: ['SELECT', 'INSERT', 'UPDATE'] },
  { name: 'customer_audience_imports', scope: 'brand', permissions: ['SELECT', 'INSERT'] },
  { name: 'customer_audience_confirmations', scope: 'brand', permissions: ['SELECT', 'INSERT', 'UPDATE'] },
  { name: 'customer_audience_optouts', scope: 'brand', permissions: ['SELECT', 'INSERT', 'UPDATE'] },
  { name: 'customer_audience_welcomes', scope: 'brand', permissions: ['SELECT', 'INSERT', 'UPDATE'] },
  { name: 'customer_audience_feedback', scope: 'brand', permissions: ['SELECT', 'INSERT'] },
] as const;

export async function createCustomerOptOut(
  sql: Sql,
  workspace: string,
  brand: string,
  subscriberId: string,
  origin: string,
) {
  const person = (
    await sql.query("SELECT id FROM subscribers WHERE id=$1 AND state='confirmed' FOR UPDATE", [subscriberId])
  ).rowCount;
  requireCondition(person, 409, 'recipient_ineligible', 'The recipient is no longer confirmed.');
  const secret = randomBytes(32).toString('base64url'),
    id = randomUUID();
  const token = Buffer.from(JSON.stringify([workspace, brand, id, secret])).toString('base64url');
  const canManageGroups = (await sql.query('SELECT 1 FROM audience_segments WHERE subscriber_selectable LIMIT 1')).rowCount;
  const preferenceToken = canManageGroups
    ? Buffer.from(JSON.stringify([workspace, brand, id, randomBytes(32).toString('base64url')])).toString('base64url')
    : undefined;
  await sql.query(
    'INSERT INTO customer_audience_optouts(workspace_id,brand_id,id,subscriber_id,token_hash,preference_hash) VALUES($1,$2,$3,$4,$5,$6)',
    [workspace, brand, id, subscriberId, hash(token), preferenceToken ? hash(preferenceToken) : null],
  );
  return {
    url: origin + '/newsletter/opt-out?t=' + token,
    ...(preferenceToken ? { preferencesUrl: origin + '/newsletter/preferences?t=' + preferenceToken } : {}),
  };
}

function readOptOutScope(token: string) {
  if (token.length > 1000 || !/^[A-Za-z0-9_-]+$/.test(token)) return;
  let fields: unknown;
  try {
    fields = JSON.parse(Buffer.from(token, 'base64url').toString());
  } catch {
    return;
  }
  if (
    !Array.isArray(fields) || fields.length !== 4 || !fields.every((s) => typeof s === 'string') ||
    !scopePattern.test(fields[0]!) || !uuidPattern.test(fields[1]!) || !uuidPattern.test(fields[2]!)
  ) return;
  return { workspace: String(fields[0]), brand: String(fields[1]), id: String(fields[2]) };
}

type PreferenceView = { brand: string; groups: { id: string; name: string; selected: boolean }[]; version: string };
type PreferenceChange = { groups: string[]; version: string; unsubscribe: boolean };
type PreferenceReceipt = { saved: true } | { unsubscribed: true };
export function customerPreferences(db: Database, token: string): Promise<PreferenceView | undefined>;
export function customerPreferences(db: Database, token: string, change: PreferenceChange): Promise<PreferenceReceipt | undefined>;
export async function customerPreferences(db: Database, token: string, change?: PreferenceChange) {
  const scope = readOptOutScope(token);
  if (!scope) return;
  const { workspace, brand, id } = scope;
  try {
    return await db.brand(workspace, brand, async sql => {
      if (change) await lockWorkspace(sql, workspace);
      const capability = (await sql.query<{ subscriber_id: string; preference_hash: string }>(
        `SELECT subscriber_id,preference_hash FROM customer_audience_optouts
         WHERE id=$1 AND used_at IS NULL AND preference_hash IS NOT NULL
           AND created_at>clock_timestamp()-interval '30 days'`, [id],
      )).rows[0];
      if (!capability || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(capability.preference_hash))) return;
      const person = (await sql.query<{ id: string; state: string }>(
        'SELECT id,state FROM subscribers WHERE id=$1' + (change ? ' FOR UPDATE' : ''), [capability.subscriber_id],
      )).rows[0];
      if (person?.state !== 'confirmed') return;
      const groups = (await sql.query<{ id: string; name: string; selected: boolean }>(
        `SELECT g.id,g.name,m.subscriber_id IS NOT NULL AS selected FROM audience_segments g
         LEFT JOIN audience_segment_members m ON m.segment_id=g.id AND m.subscriber_id=$1
         WHERE g.subscriber_selectable ORDER BY lower(g.name),g.id`, [person.id],
      )).rows;
      const version = hash(JSON.stringify(groups));
      const identity = await brandIdentity(sql, brand);
      if (!change) return { brand: identity.brandName, groups, version };
      if (change.unsubscribe) {
        await applyCustomerUnsubscribe(sql, workspace, brand, person.id, {
          purpose: 'brand_marketing', policyVersion: 'customer-opt-out-v1',
          consentText: 'Stop email for this brand.', sourceDomain: '',
        });
        return { unsubscribed: true } as const;
      }
      const selected = new Set(change.groups);
      requireCondition(change.version === version && change.groups.every(group => groups.some(g => g.id === group)),
        409, 'preferences_changed', 'The available preferences changed. Reload the original preferences link.');
      const added = groups.filter(g => !g.selected && selected.has(g.id)).map(g => g.id);
      const removed = groups.filter(g => g.selected && !selected.has(g.id)).map(g => g.id);
      if (added.length) await sql.query(
        `INSERT INTO audience_segment_members(workspace_id,brand_id,segment_id,subscriber_id)
         SELECT $1,$2,g,$3 FROM unnest($4::uuid[]) g ON CONFLICT DO NOTHING`, [workspace, brand, person.id, added],
      );
      if (removed.length) await sql.query(
        'DELETE FROM audience_segment_members WHERE subscriber_id=$1 AND segment_id=ANY($2::uuid[])', [person.id, removed],
      );
      if (added.length || removed.length) await sql.query(
        'INSERT INTO audit(workspace_id,id,actor_id,action,resource_id) VALUES($1,$2,$3,$4,$5)',
        [workspace, randomUUID(), 'subscriber:' + person.id, 'audience.preferencesChanged', brand],
      );
      return { saved: true } as const;
    });
  } catch (error) {
    if (error instanceof AppError && ['workspace_retention_blocked', 'link_unavailable'].includes(error.code)) return;
    throw error;
  }
}

export async function redeemCustomerOptOut(db: Database, token: string) {
  const scope = readOptOutScope(token);
  if (!scope) return;
  const { workspace, brand, id } = scope;
  await db.brand(workspace!, brand!, async (sql) => {
    await lockWorkspace(sql,workspace!);
    const row = (
      await sql.query<{ subscriber_id: string; token_hash: string }>(
        'SELECT subscriber_id,token_hash FROM customer_audience_optouts WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0];
    if (!row || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(row.token_hash))) return;
    await applyCustomerUnsubscribe(sql, workspace!, brand!, row.subscriber_id, {
      purpose: 'brand_marketing',
      policyVersion: 'customer-opt-out-v1',
      consentText: 'Stop email for this brand.',
      sourceDomain: '',
    });
    await sql.query('UPDATE customer_audience_optouts SET used_at=coalesce(used_at,now()) WHERE id=$1', [id]);
  });
}

async function applyCustomerUnsubscribe(
  sql: Sql,
  workspace: string,
  brand: string,
  subscriber: string,
  p: Policy,
) {
  const person = (
    await sql.query<{ state: string }>('SELECT state FROM subscribers WHERE id=$1 FOR UPDATE', [subscriber])
  ).rows[0];
  if (!person || !['pending', 'confirmed'].includes(person.state)) return;
  await sql.query("UPDATE subscribers SET state='unsubscribed',updated_at=now() WHERE id=$1", [subscriber]);
  await factualEvents(sql, workspace, brand, [subscriber], 'unsubscribed', p, 'customer-unsubscribe-link');
  await sql.query(
    "UPDATE customer_audience_confirmations SET state='cancelled',consumed_at=now() WHERE subscriber_id=$1 AND state NOT IN ('confirmed','cancelled')",
    [subscriber],
  );
  await sql.query(
    "UPDATE subscriber_confirmation_tokens SET consumed_at=now() WHERE subscriber_id=$1 AND consumed_at IS NULL AND action='confirm'",
    [subscriber],
  );
  await sql.query(
    "UPDATE subscriber_outbox SET state='cancelled',lease_id=NULL,lease_until=NULL WHERE subscriber_id=$1 AND attempts=0 AND state IN ('pending','leased')",
    [subscriber],
  );
}
