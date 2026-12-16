import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import type { Sql } from '../db.js';
import type { ReviewInsights } from '../../shared/customer-delivery.js';
import { recipientZones } from '../date-automations/calendar.js';
import { validZone } from '../texting/storage.js';
import type { DeliveryRow } from './types.js';

// Inspect the frozen render, including Studio buttons and preserved HTML. Neither HTML
// nor link parameters are copied into operation results or the review panel.
function destinations(html: string) {
  const links: string[] = [];
  const pending: Tree.Node[] = [parse(html)];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node && node.tagName === 'a')
      links.push(node.attrs.find((a) => a.name === 'href')?.value ?? '');
    if ('childNodes' in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
  }
  return links;
}

function differences(before: DeliveryRow, now: DeliveryRow, segment: string | null, scheduled: boolean) {
  const details: NonNullable<ReviewInsights['details']> = [];
  const compare = (label: string, previous: string, current: string) => {
    if (previous !== current) details.push({ label, previous, current });
  };
  const changed: string[] = [],
    a = before.content,
    b = now.content;
  compare('Subject', a.subject, b.subject);
  compare(
    'Sender',
    before.sender_profile?.fromName ?? a.fromName,
    now.sender_profile?.fromName ?? b.fromName,
  );
  compare('Route', before.mode, now.mode);
  compare(
    'Schedule',
    before.review_context?.scheduled ? before.due_at.toISOString() : 'Upon approval',
    scheduled ? now.due_at.toISOString() : 'Upon approval',
  );
  if (before.review_context?.segment !== segment) {
    const oldGroup = before.review_context?.segment;
    details.push({
      label: 'Audience',
      previous: oldGroup ? 'Selected group' : 'All confirmed',
      current: segment ? (oldGroup ? 'Different group' : 'Selected group') : 'All confirmed',
    });
  }
  if (a.subject !== b.subject) changed.push('Subject');
  if (a.preheader !== b.preheader) changed.push('Preview text');
  if (
    a.fromName !== b.fromName ||
    a.replyTo !== b.replyTo ||
    JSON.stringify(before.sender_profile) !== JSON.stringify(now.sender_profile)
  )
    changed.push('Sender or reply address');
  if (before.mode !== now.mode || before.provider_revision !== now.provider_revision)
    changed.push('Delivery route');
  if (before.review_context?.segment !== segment) changed.push('Audience selection');
  if (
    before.review_context?.scheduled !== scheduled ||
    (scheduled && before.due_at.getTime() !== now.due_at.getTime())
  )
    changed.push('Schedule');
  if (a.giftCampaignId !== b.giftCampaignId) changed.push('Attached gift');
  if (JSON.stringify(before.asset_digests) !== JSON.stringify(now.asset_digests)) changed.push('Images');
  if (before.rendered_html !== now.rendered_html || before.rendered_text !== now.rendered_text) {
    const oldLinks = destinations(before.rendered_html),
      newLinks = destinations(now.rendered_html);
    const indexes = Array.from({ length: Math.max(oldLinks.length, newLinks.length) }, (_, i) => i).filter(
      (i) => oldLinks[i] !== newLinks[i],
    );
    // Keep paths, queries and fragments private. A same-host change is still visible.
    const host = (value: string | undefined) => {
      if (value === undefined) return 'No link';
      try {
        return new URL(value).hostname.slice(0, 255) || 'Other destination';
      } catch {
        return 'Other destination';
      }
    };
    for (const i of indexes.slice(0, 8)) {
      const left = host(oldLinks[i]),
        right = host(newLinks[i]);
      details.push({
        label: 'Link ' + (i + 1),
        previous: left,
        current: left === right ? right + ' (destination changed)' : right,
      });
    }
    if (indexes.length)
      changed.push(
        'Link destinations (positions ' +
          indexes
            .slice(0, 8)
            .map((i) => i + 1)
            .join(', ') +
          (indexes.length > 8 ? '…' : '') +
          ')',
      );
    changed.push('Rendered message');
  }
  return { changes: changed, ...(details.length ? { details } : {}) };
}

async function overlaps(sql: Sql, row: DeliveryRow): Promise<ReviewInsights['overlap']> {
  const params = [row.brand_id, row.id, row.due_at];
  // Only compare frozen members of this brand. Count a recipient once even with
  // multiple queued campaigns or both kinds of greeting. No dispatch writes.
  const candidates = await sql.query<{
    id: string;
    due_at: Date;
    time_zone: string | null;
    phone_e164: string | null;
    fallback: string | null;
  }>(
    `
    WITH other AS (
      SELECT DISTINCT p.subscriber_id id,d.due_at
      FROM customer_deliveries d JOIN customer_delivery_recipients p
        ON (d.workspace_id,d.brand_id,d.id)=(p.workspace_id,p.brand_id,p.delivery_id)
      JOIN customer_delivery_recipients mine ON mine.delivery_id=$2 AND mine.brand_id=$1 AND mine.subscriber_id=p.subscriber_id
      WHERE d.brand_id=$1 AND d.id<>$2 AND d.state='queued' AND d.purpose='broadcast' AND NOT d.date_automation
        AND p.state IN ('pending','preparing','prepared','submitting')
        AND d.due_at BETWEEN $3::timestamptz-interval '26 hours' AND $3::timestamptz+interval '26 hours'
    )
    SELECT o.*, c.time_zone,c.phone_e164,(SELECT time_zone FROM sms_workspace_profile) fallback
    FROM other o LEFT JOIN sms_contact_subscribers l ON l.brand_id=$1 AND l.subscriber_id=o.id
    LEFT JOIN LATERAL (SELECT id FROM sms_contacts WHERE brand_id=$1 AND subscriber_id=o.id ORDER BY updated_at DESC,id LIMIT 1) legacy ON l.contact_id IS NULL
    LEFT JOIN sms_contacts c ON c.id=coalesce(l.contact_id,legacy.id)`,
    params,
  );
  const greetings = await sql.query<{ id: string; zone: string; due_at: Date }>(
    `
    SELECT DISTINCT d.subscriber_id id,o.zone,o.due_at
    FROM date_occurrences o JOIN contact_dates d ON d.id=o.date_id AND d.brand_id=o.brand_id AND d.cleared_at IS NULL
    JOIN date_automations a ON (a.workspace_id,a.brand_id,a.kind,a.revision)=(o.workspace_id,o.brand_id,o.kind,o.revision)
    JOIN customer_delivery_recipients mine ON mine.delivery_id=$2 AND mine.brand_id=$1 AND mine.subscriber_id=d.subscriber_id
    WHERE o.brand_id=$1 AND a.enabled AND o.state IN ('planned','queued')
      AND o.due_at BETWEEN $3::timestamptz-interval '26 hours' AND $3::timestamptz+interval '26 hours'`,
    params,
  );
  const campaigns = new Set<string>(),
    dates = new Set<string>();
  const clocks = new Map<string, Intl.DateTimeFormat>(),
    zones = new Map<string, string>();
  function sameDay(at: Date, zone: string) {
    let clock = clocks.get(zone);
    if (!clock) {
      clock = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      clocks.set(zone, clock);
    }
    return clock.format(row.due_at) === clock.format(at);
  }
  for (const p of candidates.rows) {
    const key = [p.time_zone, p.phone_e164?.slice(0, 5), p.fallback].join('|');
    let zone = zones.get(key);
    if (!zone) {
      zone = recipientZones(
        p.time_zone,
        p.phone_e164,
        p.fallback && validZone(p.fallback) ? p.fallback : 'America/New_York',
      ).clock;
      zones.set(key, zone);
    }
    if (sameDay(p.due_at, zone)) campaigns.add(p.id);
  }
  for (const g of greetings.rows)
    if ((clocks.has(g.zone) || validZone(g.zone)) && sameDay(g.due_at, g.zone)) dates.add(g.id);
  return {
    campaigns: campaigns.size,
    greetings: dates.size,
    unique: new Set([...campaigns, ...dates]).size,
  };
}

export async function buildReviewContext(
  sql: Sql,
  row: DeliveryRow,
  segment: string | null,
  scheduled: boolean,
) {
  const insights: ReviewInsights = { overlap: await overlaps(sql, row) };
  const previous = (
    await sql.query<DeliveryRow>(
      `SELECT * FROM customer_deliveries
    WHERE brand_id=$1 AND campaign_id=$2 AND id<>$3 AND review_context IS NOT NULL
    AND purpose='broadcast' AND NOT date_automation
    ORDER BY created_at DESC,id DESC LIMIT 1`,
      [row.brand_id, row.campaign_id, row.id],
    )
  ).rows[0];
  if (previous) Object.assign(insights, differences(previous, row, segment, scheduled));
  const baseline = (
    await sql.query<{ id: string; selected: number }>(
      `SELECT id,selected FROM customer_deliveries
    WHERE brand_id=$1 AND review_context IS NOT NULL AND (review_context->>'segment') IS NOT DISTINCT FROM $2::text
      AND approved_at IS NOT NULL AND purpose='broadcast' AND NOT date_automation
      AND state IN ('queued','paused','completed') AND (mode='capture')=$3
    ORDER BY approved_at DESC,id DESC LIMIT 1`,
      [row.brand_id, segment, row.mode === 'capture'],
    )
  ).rows[0];
  if (baseline) {
    const common = (
      await sql.query<{ n: number }>(
        `SELECT count(*)::int n FROM customer_delivery_recipients p
      JOIN customer_delivery_recipients old USING(workspace_id,brand_id,subscriber_id)
      WHERE p.brand_id=$1 AND p.delivery_id=$2 AND old.delivery_id=$3`,
        [row.brand_id, row.id, baseline.id],
      )
    ).rows[0]!.n;
    insights.comparison = {
      previous: baseline.selected,
      current: row.selected,
      added: row.selected - common,
      removed: baseline.selected - common,
    };
  }
  return { segment, scheduled, insights };
}
