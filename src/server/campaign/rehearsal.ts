import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { normalizedEmail } from '../../shared/subscriber.js';
import { digest, contentGaps, renderPreview } from '../content.js';
import type { Sql } from '../db.js';
import { requireCondition } from '../errors.js';
import type { Actor } from '../service.js';
import { type Campaign, type CampaignContent } from '../../shared/contracts.js';
import {
  maxPracticeRecipients,
  practiceMailbox,
  type Rehearsal,
  type RehearsalAudience,
  type RehearsalTransport,
  type RecipientOutcome,
} from '../../shared/rehearsal.js';
import { simulatorDestination } from './ses-simulator.js';
import { reservePractice, utcPeriod, workspaceAccess } from './access.js';
import { requireSegment } from '../subscribers/segments.js';
import { buildMarketingMessageLinks, unsubscribeProfile, type MarketingLinks } from '../subscribers/marketing-links.js';

// Every rehearsal transport accepts only syntactically valid reserved-domain destinations.
export function isPracticeAddress(address: string) {
  if (!normalizedEmail.safeParse(address).success || address !== address.trim()) return false;
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return domain.endsWith('.test') || ['example.com', 'example.net', 'example.org'].includes(domain);
}
const maxDays = 30;
type Row = {
  id: string;
  campaign_id: string;
  version: number;
  content: CampaignContent & { unsubscribeProfile?: string };
  creator_id: string;
  actor_id: string;
  audience: RehearsalAudience;
  transport: RehearsalTransport;
  segment_id: string | null;
  segment_name: string | null;
  state: Rehearsal['state'];
  due_at: Date;
  reviewed_at: Date;
  selected: number;
  excluded: number;
  access_revision: number;
  reason: string | null;
  provider_binding: string | null;
  render_html: string;
  render_text: string;
};
type ReportRow = Pick<
  Row,
  | 'id'
  | 'campaign_id'
  | 'version'
  | 'audience'
  | 'transport'
  | 'segment_id'
  | 'segment_name'
  | 'state'
  | 'due_at'
  | 'selected'
  | 'excluded'
  | 'reason'
> &
  Pick<Rehearsal, 'pending' | 'captured' | 'skipped' | 'submitting' | 'uncertain' | 'accepted' | 'rejected'> &
  { includes_unsubscribe: boolean };
const reportColumns = `r.id,r.campaign_id,r.version,r.audience,r.transport,r.segment_id,r.segment_name,r.state,r.due_at,r.selected,r.excluded,r.reason,
  r.content ? 'unsubscribeProfile' AS includes_unsubscribe,counts.pending,counts.captured,counts.skipped,counts.submitting,counts.uncertain,counts.accepted,counts.rejected`;
const countRecipients = `CROSS JOIN LATERAL (
  SELECT count(*) FILTER(WHERE p.state='pending')::int pending,count(*) FILTER(WHERE p.state='captured')::int captured,
    count(*) FILTER(WHERE p.state IN('cancelled','excluded'))::int skipped,
    count(*) FILTER(WHERE p.state='submitting')::int submitting,count(*) FILTER(WHERE p.state='uncertain')::int uncertain,
    count(*) FILTER(WHERE p.state='accepted')::int accepted,count(*) FILTER(WHERE p.state='rejected')::int rejected
  FROM rehearsal_recipients p WHERE (p.workspace_id,p.brand_id,p.rehearsal_id)=(r.workspace_id,r.brand_id,r.id)
) counts`;
function reportView(row: ReportRow): Rehearsal {
  return {
    id: row.id,
    campaignId: row.campaign_id,
    version: row.version,
    audience: row.audience,
    transport: row.transport,
    ...(row.segment_id && row.segment_name
      ? { segment: { id: row.segment_id, name: row.segment_name } }
      : {}),
    state: row.state,
    dueAt: row.due_at.toISOString(),
    selected: row.selected,
    excluded: row.excluded,
    pending: row.pending,
    captured: row.captured,
    accepted: row.accepted,
    rejected: row.rejected,
    uncertain: row.uncertain,
    submitting: row.submitting,
    skipped: row.skipped,
    reason: row.reason,
    ...(row.includes_unsubscribe ? { includesUnsubscribe: true } : {}),
  };
}
export async function rehearsalReport(sql: Sql, id: string): Promise<Rehearsal> {
  const row = (
    await sql.query<ReportRow>(
      `SELECT ${reportColumns} FROM campaign_rehearsals r ${countRecipients} WHERE r.id=$1`,
      [id],
    )
  ).rows[0];
  requireCondition(row, 404, 'rehearsal_missing', 'This rehearsal is unavailable for this brand.');
  return reportView(row);
}
export async function rehearsalRow(sql: Sql, id: string) {
  const row = (await sql.query<Row>('SELECT * FROM campaign_rehearsals WHERE id=$1', [id])).rows[0];
  requireCondition(row, 404, 'rehearsal_missing', 'This rehearsal is unavailable for this brand.');
  return row;
}
export async function recipientOutcomes(sql: Sql, id: string) {
  await rehearsalRow(sql, id);
  const result = await sql.query<RecipientOutcome>(
    `SELECT p.id,p.state,p.reason,p.attempts,(SELECT kind FROM campaign_provider_events e
       WHERE (e.workspace_id,e.brand_id,e.operation_key)=(p.workspace_id,p.brand_id,p.id)
       ORDER BY CASE kind WHEN 'complaint' THEN 4 WHEN 'permanent_bounce' THEN 3 WHEN 'delivered' THEN 2 ELSE 1 END DESC LIMIT 1) feedback
       FROM rehearsal_recipients p WHERE rehearsal_id=$1 ORDER BY p.id`,
    [id],
  );
  return { recipients: result.rows.map(({ feedback, ...row }) => feedback ? { ...row, feedback } : row) };
}
export async function listRehearsals(sql: Sql, campaignId: string, includeConfirmed: boolean) {
  const result = await sql.query<ReportRow>(
    `SELECT ${reportColumns} FROM (
    SELECT * FROM campaign_rehearsals WHERE campaign_id=$1 AND ($2::boolean OR audience='test')
    ORDER BY reviewed_at DESC,id DESC LIMIT 15
  ) r ${countRecipients} ORDER BY r.reviewed_at DESC,r.id DESC`,
    [campaignId, includeConfirmed],
  );
  return result.rows.map(reportView);
}
export async function reviewRehearsal(
  sql: Sql,
  actor: Actor,
  draft: Campaign,
  expectedVersion: number,
  audience: RehearsalAudience,
  due?: string,
  segmentId?: string,
  transport: RehearsalTransport = 'capture',
  providerBinding: string | null = null,
  unsubscribe?: { settings: MarketingLinks | undefined },
) {
  requireCondition(
    !segmentId || audience === 'confirmed',
    422,
    'invalid_segment_audience',
    'Choose a group only for confirmed test contacts.',
  );
  requireCondition(
    draft.version === expectedVersion,
    409,
    'version_conflict',
    'Reload the current campaign before reviewing.',
  );
  requireCondition(
    contentGaps(draft).length === 0,
    422,
    'incomplete_content',
    'Complete the campaign content and preview it first.',
  );
  const now = new Date(),
    dueAt = due ? new Date(due) : now;
  requireCondition(
    !due || (dueAt > now && dueAt.getTime() <= now.getTime() + maxDays * 86400000),
    422,
    'invalid_schedule',
    'Choose a future time within 30 days.',
  );
  const access = await workspaceAccess(sql);
  requireCondition(
    audience === 'test' || access.plan,
    422,
    'access_required',
    'A complimentary plan is required for a brand audience rehearsal.',
  );
  const scope = {workspaceId:actor.workspaceId,brandId:draft.brandId};
  const profile = unsubscribe && unsubscribeProfile(unsubscribe.settings,scope);
  if (unsubscribe) requireCondition(audience === 'confirmed' && transport !== 'capture' && profile,422,
    'unsubscribe_unavailable','Choose confirmed test contacts, a provider rehearsal and a configured unsubscribe signer for this brand.');
  const id = randomUUID();
  let segment: { id: string; name: string } | undefined;
  let selected = 1,
    excluded = 0;
  let recipients: { id: string; email_normalized: string }[] = [];
  if (audience === 'confirmed') {
    requireCondition(
      actor.kind === 'session' || actor.scopes.includes('audience:summary'),
      403,
      'scope_required',
      'Grant audience totals to review a brand audience.',
    );
    if (segmentId) segment = await requireSegment(sql, segmentId, true);
    // Take audience totals and confirmed test contacts from the same statement snapshot.
    const hits = (
      await sql.query<{ id: string; email_normalized: string; total: number }>(
        `WITH population AS MATERIALIZED (
          SELECT s.id,s.email_normalized,s.state FROM subscribers s
          WHERE $2::uuid IS NULL OR EXISTS (
            SELECT FROM audience_segment_members m
            WHERE (m.workspace_id,m.brand_id,m.subscriber_id)=(s.workspace_id,s.brand_id,s.id) AND m.segment_id=$2
          )
        )
        SELECT id,email_normalized,(SELECT count(*)::int FROM population) AS total FROM population
        WHERE state='confirmed' AND (lower(split_part(email_normalized,'@',2)) LIKE '%.test'
          OR lower(split_part(email_normalized,'@',2)) IN ('example.com','example.net','example.org'))
        ORDER BY id LIMIT $1`,
        [maxPracticeRecipients + 1, segmentId ?? null],
      )
    ).rows;
    requireCondition(
      hits.length > 0 && hits.length <= maxPracticeRecipients,
      422,
      'practice_audience',
      'A rehearsal needs between 1 and 25 confirmed contacts with reserved test addresses.',
    );
    if(transport==='ses_simulator' || transport==='listmonk_ses') requireCondition(hits.every(p=>simulatorDestination(p.email_normalized)),422,'simulator_audience','Choose a group containing only the fixed SES simulator test aliases.');
    recipients = hits;
    if (unsubscribe?.settings) {
      // Commit each capability with the review. A later provider acknowledgment may be lost even when mail was accepted.
      for (const recipient of hits)
        await buildMarketingMessageLinks(sql,unsubscribe.settings,{...scope,subscriberId:recipient.id});
    }
    selected = hits.length;
    excluded = hits[0]!.total - selected;
  }
  const assetIds = draft.content.assetIds;
  const assets = (
    await sql.query<{ id: string; name: string; sha256: string }>(
      'SELECT id,name,sha256 FROM assets WHERE brand_id=$1 AND id=ANY($2::uuid[])',
      [draft.brandId, assetIds],
    )
  ).rows;
  const images = assetIds.map((asset) => assets.find((image) => image.id === asset));
  requireCondition(
    images.every(Boolean),
    422,
    'image_unavailable',
    'Review the campaign images before capture.',
  );
  const rendered = renderPreview(draft, images as typeof assets, {
    target: 'delivery',
    keepUnsubscribeSlot: Boolean(profile),
  });
  await sql.query(
    `INSERT INTO campaign_rehearsals(workspace_id,brand_id,id,campaign_id,version,content,creator_id,actor_id,
    audience,access_revision,selected,excluded,due_at,period,render_html,render_text,segment_id,segment_name,transport,provider_binding) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      actor.workspaceId,
      draft.brandId,
      id,
      draft.id,
      draft.version,
      JSON.stringify({...draft.content,unsubscribeProfile:profile || undefined}),
      actor.userId,
      actor.actorId,
      audience,
      access.revision,
      selected,
      excluded,
      dueAt,
      utcPeriod(dueAt),
      rendered.html,
      rendered.text,
      segment?.id ?? null,
      segment?.name ?? null,
      transport,
      providerBinding,
    ],
  );
  if (audience === 'test') {
    await sql.query(
      'INSERT INTO rehearsal_recipients(workspace_id,brand_id,rehearsal_id,id) VALUES($1,$2,$3,$4)',
      [actor.workspaceId, draft.brandId, id, randomUUID()],
    );
  } else {
    for (const person of recipients)
      await sql.query(
        `INSERT INTO rehearsal_recipients(workspace_id,brand_id,rehearsal_id,id,subscriber_id,email_digest)
      VALUES($1,$2,$3,$4,$5,$6)`,
        [actor.workspaceId, draft.brandId, id, randomUUID(), person.id, digest(person.email_normalized)],
      );
  }
  return rehearsalReport(sql, id);
}

export async function approveRehearsal(sql: Sql, actor: Actor, brand: string, id: string) {
  const row = await rehearsalRow(sql, id);
  requireCondition(
    row.actor_id === actor.actorId && row.creator_id === actor.userId,
    403,
    'reviewer_required',
    'Confirm a review prepared with this same account or connection.',
  );
  requireCondition(
    row.reason !== 'draft_changed',
    409,
    'version_conflict',
    'The draft changed. Review its current version.',
  );
  requireCondition(
    row.state === 'reviewed' && Date.now() - row.reviewed_at.getTime() <= 30 * 60000,
    409,
    'review_expired',
    'Prepare a fresh review before confirming.',
  );
  const version = (
    await sql.query<{ version: number }>('SELECT version FROM campaigns WHERE id=$1 AND brand_id=$2', [
      row.campaign_id,
      brand,
    ])
  ).rows[0]?.version;
  requireCondition(
    version === row.version,
    409,
    'version_conflict',
    'The draft changed. Review its current version.',
  );
  const access = await workspaceAccess(sql);
  requireCondition(
    row.access_revision === access.revision,
    409,
    'access_changed',
    'Service access changed. Prepare a fresh review.',
  );
  await reservePractice(
    sql,
    actor.workspaceId,
    brand,
    id,
    utcPeriod(row.due_at),
    row.selected,
    access,
    row.audience,
  );
  await sql.query("UPDATE campaign_rehearsals SET state='queued',approved_at=now() WHERE id=$1", [id]);
  return rehearsalReport(sql, id);
}

export async function finish(
  sql: Sql,
  id: string,
  state: 'completed' | 'blocked' | 'cancelled',
  reason: string | null,
) {
  await sql.query(
    `UPDATE rehearsal_recipients p SET state='cancelled',reason=$2,next_check_at=NULL WHERE rehearsal_id=$1
      AND (state='pending' OR (state='submitting' AND EXISTS (
        SELECT FROM listmonk_handoffs h WHERE (h.workspace_id,h.brand_id,h.rehearsal_id,h.operation_key)=(p.workspace_id,p.brand_id,p.rehearsal_id,p.id)
        AND h.provider_claim IS NULL)))`,
    [id, reason],
  );
  await settleReservation(sql, id);
  await sql.query('UPDATE campaign_rehearsals SET state=$2,reason=$3,finished_at=now() WHERE id=$1', [
    id,
    state,
    reason,
  ]);
}
// Unknown acceptances retain their practice allowance until the provider gives a definitive answer.
export async function settleReservation(sql: Sql, id: string) {
  await sql.query(
    `UPDATE rehearsal_reservations r
    SET settled=(counts.open=0), messages=counts.used+counts.open,
        slots=CASE WHEN counts.used+counts.open=0 THEN 0 ELSE r.slots END
    FROM (SELECT count(*) FILTER(WHERE state IN ('captured','accepted'))::int used,
                 count(*) FILTER(WHERE state IN ('pending','submitting','uncertain'))::int open
          FROM rehearsal_recipients WHERE rehearsal_id=$1) counts
    WHERE r.rehearsal_id=$1 AND r.brand_id::text=current_setting('app.intake_brand_id',true)`,
    [id],
  );
}
// Called under the workspace lock, in the same transaction as the new campaign revision.
export async function invalidateStudioReviews(
  sql: Sql,
  campaignId: string,
  version: number,
  providerOnly = false,
) {
  const { rows } = await sql.query<{ id: string }>(
    `SELECT id FROM campaign_rehearsals
    WHERE campaign_id=$1 AND version<>$2 AND state IN ('reviewed','queued')
      AND (NOT $3::boolean OR transport<>'capture')`,
    [campaignId, version, providerOnly],
  );
  for (const row of rows) await finish(sql, row.id, 'blocked', 'draft_changed');
}
export async function cancelRehearsal(sql: Sql, id: string) {
  const row = await rehearsalRow(sql, id);
  requireCondition(
    ['queued', 'reviewed', 'cancelled'].includes(row.state),
    409,
    'already_finished',
    'This rehearsal has already finished.',
  );
  if (row.state !== 'cancelled') await finish(sql, id, 'cancelled', 'cancelled_by_owner');
  return rehearsalReport(sql, id);
}
export type CheckOwner = (user: string, workspace: string) => Promise<boolean>;
export async function submissionBlock(
  sql: Sql,
  row: Row,
  workspace: string,
  brand: string,
  isOwner: CheckOwner,
) {
  const access = await workspaceAccess(sql);
  const version = (
    await sql.query<{ version: number }>('SELECT version FROM campaigns WHERE id=$1 AND brand_id=$2', [
      row.campaign_id,
      brand,
    ])
  ).rows[0]?.version;
  const conn = row.actor_id.startsWith('connection:')
    ? (
        await sql.query(
          `SELECT id FROM connections WHERE id=$1 AND issuer_id=$2
    AND revoked_at IS NULL AND expires_at>now() AND $3::uuid=ANY(brand_ids) AND 'campaign:rehearse'=ANY(scopes) AND 'read'=ANY(scopes)
    AND ($4::text='test' OR 'audience:summary'=ANY(scopes))
    AND ($5::text NOT IN ('feedback_test','ses_simulator','listmonk_test','listmonk_ses') OR 'campaign:simulate'=ANY(scopes))`,
          [row.actor_id.slice(11), row.creator_id, brand, row.audience, row.transport],
        )
      ).rowCount
    : true;
  let reason: string | null = null;
  if (!conn || !(await isOwner(row.creator_id, workspace))) reason = 'authority_revoked';
  else if (version !== row.version) reason = 'draft_changed';
  else if (access.revision !== row.access_revision || (row.audience === 'confirmed' && !access.plan))
    reason = 'access_changed';
  return reason;
}
export async function eligibleAddress(
  sql: Sql,
  audience: RehearsalAudience,
  recipient: { subscriber_id: string | null; email_digest: string | null },
): Promise<string | null> {
  if (audience === 'test') return recipient.subscriber_id === null ? practiceMailbox : null;
  if (!recipient.subscriber_id) return null;
  const person = (
    await sql.query<{ email_normalized: string; state: string }>(
      'SELECT email_normalized,state FROM subscribers WHERE id=$1 FOR UPDATE',
      [recipient.subscriber_id],
    )
  ).rows[0];
  if (
    !person ||
    person.state !== 'confirmed' ||
    !isPracticeAddress(person.email_normalized) ||
    digest(person.email_normalized) !== recipient.email_digest
  )
    return null;
  return person.email_normalized;
}
export async function processDue(
  sql: Sql,
  workspace: string,
  brand: string,
  isOwner: CheckOwner,
  id?: string,
) {
  // serialize with public opt-outs and owner commands within the same transaction.
  await sql.query('SELECT enabled FROM subscriber_intake_settings FOR UPDATE');
  const row = (
    await sql.query<Row>(
      `SELECT * FROM campaign_rehearsals WHERE transport='capture' AND state='queued' AND due_at<=now()
    AND ($1::uuid IS NULL OR id=$1) ORDER BY due_at,id LIMIT 1 FOR UPDATE`,
      [id ?? null],
    )
  ).rows[0];
  if (!row) return { processed: false };
  const reason = await submissionBlock(sql, row, workspace, brand, isOwner);
  if (reason) {
    await finish(sql, row.id, 'blocked', reason);
    return { processed: true, rehearsal: await rehearsalReport(sql, row.id) };
  }
  const recipients = (
    await sql.query<{ id: string; subscriber_id: string | null; email_digest: string | null }>(
      "SELECT id,subscriber_id,email_digest FROM rehearsal_recipients WHERE rehearsal_id=$1 AND state='pending' ORDER BY subscriber_id FOR UPDATE",
      [row.id],
    )
  ).rows;
  for (const recipient of recipients) {
    const eligible = await eligibleAddress(sql, row.audience, recipient);
    await sql.query(
      `UPDATE rehearsal_recipients SET state=$3,captured_at=CASE WHEN $3='captured' THEN now() END
      WHERE rehearsal_id=$1 AND id=$2 AND state='pending'`,
      [row.id, recipient.id, eligible ? 'captured' : 'excluded'],
    );
  }
  await finish(sql, row.id, 'completed', null);
  return { processed: true, rehearsal: await rehearsalReport(sql, row.id) };
}

export async function capturedMessage(sql: Sql, brand: string, id: string) {
  const row = await rehearsalRow(sql, id),
    report = await rehearsalReport(sql, id);
  requireCondition(
    report.captured > 0,
    409,
    'mailbox_empty',
    'No message has been captured for this rehearsal.',
  );
  const ids = row.content.assetIds;
  const assets = (
    await sql.query<{ mime: string; bytes: Buffer }>(
      'SELECT mime,bytes FROM assets WHERE brand_id=$1 AND id=ANY($2::uuid[])',
      [brand, ids],
    )
  ).rows;
  const sources = new Map(
    assets.map((im) => [digest(im.bytes), 'data:' + im.mime + ';base64,' + im.bytes.toString('base64')]),
  );
  const html = row.render_html.replace(/src="cid:([a-f0-9]{64})"/g, (_match, hash: string) => {
    const source = sources.get(hash);
    requireCondition(source, 409, 'image_unavailable', 'A reviewed image is unavailable.');
    return 'src="' + source + '"';
  });
  return {
    mailbox: practiceMailbox,
    subject: row.content.subject,
    version: row.version,
    html,
    text: row.render_text,
  };
}
export const workspaceIdentifier = z.string().regex(/^org_[A-Za-z0-9_-]{1,120}$/);
