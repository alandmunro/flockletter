import { createHash } from 'node:crypto';
import type { Actor } from '../service.js';
import type { Sql } from '../db.js';
import {
  importProfileFields,
  type ImportPreviewInput,
  type ImportReview,
  type ProfileChange,
} from '../../shared/import-preview.js';
import { importRows } from './import-preview.js';

type Stored = {
  email: string;
  id: string;
  state: string;
  removed: boolean;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  optedOut: boolean;
  birthday: string | null;
  anniversary: string | null;
};

// This projection stays within the authorized brand. No names, dates, addresses or phone
// numbers are returned to the client. The worker computes the same digest under the write lock.
export async function reviewProfiles(
  sql: Sql,
  actor: Actor,
  input: ImportPreviewInput,
  parsed = importRows(input),
): Promise<ImportReview> {
  const addresses: string[] = [],
    counts = new Map<string, number>();
  for (const item of parsed)
    if ('address' in item) {
      addresses.push(item.address);
      const phone = item.profile?.phone;
      if (phone) counts.set(phone, (counts.get(phone) ?? 0) + 1);
    }
  const { rows } = await sql.query<Stored>(
    `
    SELECT s.email_normalized email,s.id,s.state,s.removed_at IS NOT NULL removed,
      s.first_name "firstName",s.last_name "lastName",c.phone_e164 phone,
      EXISTS(SELECT FROM sms_consents x JOIN company_brands b ON b.company_id=x.company_id
        WHERE b.brand_id=$1 AND x.contact_id=c.id AND x.state IN ('opted_out','pending_reenrollment')) "optedOut",
      (bd.month||'-'||bd.day) birthday,(an.month||'-'||an.day||'-'||coalesce(an.year,0)) anniversary
    FROM subscribers s
    LEFT JOIN sms_contact_subscribers l ON l.brand_id=$1 AND l.subscriber_id=s.id
    LEFT JOIN LATERAL (SELECT id FROM sms_contacts WHERE brand_id=$1 AND subscriber_id=s.id
      ORDER BY updated_at DESC,id LIMIT 1) legacy ON l.contact_id IS NULL
    LEFT JOIN sms_contacts c ON c.id=coalesce(l.contact_id,legacy.id)
    LEFT JOIN contact_dates bd ON bd.brand_id=$1 AND bd.subscriber_id=s.id AND bd.type='birthday' AND bd.cleared_at IS NULL
    LEFT JOIN contact_dates an ON an.brand_id=$1 AND an.subscriber_id=s.id AND an.type='anniversary' AND an.cleared_at IS NULL
    WHERE s.brand_id=$1 AND s.email_normalized=ANY($2::text[]) ORDER BY s.id`,
    [input.brandId, addresses],
  );
  const byEmail = new Map(rows.map((person) => [person.email, person]));
  const known = new Set(
    counts.size
      ? (
          await sql.query<{ phone_e164: string }>(
            `
    SELECT c.phone_e164 FROM sms_contacts c WHERE c.phone_e164=ANY($2::text[])
    AND (c.brand_id=$1 OR EXISTS(SELECT FROM sms_contact_subscribers l WHERE l.contact_id=c.id AND l.brand_id=$1)
      OR EXISTS(SELECT FROM sms_consents x JOIN company_brands b USING(company_id)
        WHERE x.contact_id=c.id AND b.brand_id=$1))`,
            [input.brandId, [...counts.keys()]],
          )
        ).rows.map((r) => r.phone_e164)
      : [],
  );
  const changes = parsed.map((item): ProfileChange => {
    const { row } = item;
    if ('issue' in item)
      return {
        row,
        action: item.issue === 'duplicate' ? 'duplicate' : 'invalid',
        fields: [],
        reason: item.issue,
      };
    const person = byEmail.get(item.address),
      profile = item.profile ?? {};
    if (person && (person.removed || person.optedOut || !['confirmed', 'pending'].includes(person.state)))
      return {
        row,
        action: 'protected',
        fields: [],
        reason: 'protected_contact',
      };
    const phone = profile.phone;
    // A shared household number is never evidence of a matching email identity.
    if (
      phone &&
      person?.phone !== phone &&
      (person?.phone || known.has(phone) || (counts.get(phone) ?? 0) > 1)
    )
      return { row, action: 'conflict', fields: [], reason: 'phone_conflict' };
    const fields = importProfileFields.filter((field) => {
      const value = profile[field];
      if (value === undefined) return false;
      if (!person) return true;
      if (typeof value === 'string') return value !== person[field];
      const date = value.month + '-' + value.day;
      if (field === 'birthday') return person.birthday !== date;
      // An omitted year preserves the year already recorded.
      return value.year === undefined
        ? !person.anniversary?.startsWith(date + '-')
        : person.anniversary !== date + '-' + value.year;
    });
    return {
      row,
      action: !person ? 'new' : fields.length ? 'update' : 'unchanged',
      fields,
    };
  });
  const token = createHash('sha256')
    .update(
      JSON.stringify([
        'profile-v1',
        actor.workspaceId,
        actor.actorId,
        actor.userId,
        input.brandId,
        input.csvBase64,
        input.emailColumn,
        importProfileFields.map((k) => input.profileColumns?.[k] ?? null),
        rows,
        changes,
      ]),
    )
    .digest('hex');
  return { token, changes };
}
