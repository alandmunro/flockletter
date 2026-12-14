import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import {
  workspaceGiftCommands as commands,
  type OfficeHandoffCommand,
} from '../../shared/workspace-gifts.js';
import {
  officeDraftIssues,
  type OfficeDraft,
  type OfficeDeliveryState,
  type OfficePlan,
} from '../../shared/office-gift-draft.js';
import type { Database, Sql } from '../db.js';
import { requireCondition } from '../errors.js';
import { lockWorkspace } from '../workspace-lock.js';
import { ResendSupportProvider, type SupportProvider } from '../customer-support/provider.js';
import { lockSandboxReservations, offerPath, reserve } from './ledger.js';
import { all, available, feeFor, one, type GiftOffer, type Lot } from './store.js';
import type { GiftGateway } from './provider.js';

type Dispatch = {
  method: 'email' | 'print';
  email?: string;
  state: OfficeDeliveryState;
  key?: string;
  started?: number;
  action?: string;
  attemptedAt?: number;
  revision?: string;
};
type Draft = {
  id: string;
  version: number;
  content: OfficeDraft;
  campaign_id: string | null;
  funding_intent: { key: string; face: number } | null;
  handoffs: Record<string, Dispatch>;
};
// Staging limits office email to controlled inboxes. Live office gifts (D-073) send to the
// owner's reviewed roster address; `allowed: null` means no inbox allowlist applies.
type OfficeMail = { from: string; allowed: ReadonlySet<string> | null; provider: Pick<SupportProvider, 'submit'> };
export function configuredOfficeMail(env: NodeJS.ProcessEnv, live = false): OfficeMail | undefined {
  if (live) {
    const key = env.FLOCKLETTER_OFFICE_GIFT_EMAIL_KEY,
      from = env.FLOCKLETTER_OFFICE_GIFT_EMAIL_FROM;
    if (!key || !z.email().safeParse(from).success) return;
    return { from: from!, allowed: null, provider: new ResendSupportProvider(key) };
  }
  if (env.APP_ENV !== 'staging') return;
  const key = env.FLOCKLETTER_OFFICE_GIFT_EMAIL_KEY,
    from = env.FLOCKLETTER_OFFICE_GIFT_EMAIL_FROM;
  const addresses = (env.FLOCKLETTER_OFFICE_GIFT_TEST_INBOXES ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (
    !key ||
    !z.email().safeParse(from).success ||
    !addresses.length ||
    !addresses.every((a) => z.email().safeParse(a).success)
  )
    return;
  return { from: from!, allowed: new Set(addresses), provider: new ResendSupportProvider(key) };
}
type Ports = {
  db: Database;
  gateway: GiftGateway;
  origin: string;
  now: () => Date;
  mail?: OfficeMail;
  coverage?: (extra: number, sql: Sql) => Promise<boolean>;
  eligibility: (
    sql: Sql,
    lots: Lot[],
    extra: number,
  ) => Promise<{ eligible: boolean; brokerRequired: boolean }>;
  preparePurchase: (sql: Sql, key: string, face: number) => Promise<Lot>;
  checkout: (lot: Lot) => Promise<{ id: string; url: string | null; state: string }>;
  purchaseId: (key: string) => string;
};

export async function executeOfficeHandoff(
  ports: Ports,
  workspace: string,
  name: OfficeHandoffCommand,
  raw: unknown,
) {
  const input = commands[name].schema.parse(raw);
  const { brandId, id, version } = input;
  async function transaction<T>(fn: (sql: Sql, d: Draft) => Promise<T>) {
    return ports.db.brand(workspace, brandId, async (sql) => {
      await lockWorkspace(sql, workspace);
      const draft = (
        await sql.query<Draft>(
          'SELECT id,version,content,campaign_id,funding_intent,handoffs FROM office_gift_drafts WHERE id=$1',
          [id],
        )
      ).rows[0];
      requireCondition(
        draft && draft.version === version,
        409,
        'office_draft_changed',
        'Reopen and review the current office draft.',
      );
      return fn(sql, draft);
    });
  }
  async function funding(sql: Sql, d: Draft) {
    const lots = await all(sql, 'lot');
    const balance = lots
      .filter((l) => l.account === ports.gateway.account && !l.live)
      .reduce((sum, l) => sum + available(l), 0);
    const required = d.content.face * d.content.people.length;
    const shortfall = d.campaign_id ? 0 : Math.max(0, required - balance);
    const intent = d.funding_intent;
    const purchaseId = intent ? ports.purchaseId(intent.key) : undefined;
    const lot = lots.find((l) => l.id === purchaseId);
    const pending = intent && (!lot || lot.state === 'checkout') ? intent : null;
    // Workspace credit purchases have a $1 minimum and a $100,000 single-purchase limit.
    const target = shortfall ? Math.min(10_000_000, Math.max(100, shortfall)) : 0;
    const purchaseFace = pending && pending.face > target ? 0 : (pending?.face ?? target);
    const fee = feeFor(purchaseFace);
    return {
      lots,
      pending,
      quote: {
        available: balance,
        required,
        shortfall,
        purchaseFace,
        fee,
        total: purchaseFace + fee,
        ...(pending && purchaseId ? { purchaseId } : {}),
      },
    };
  }
  async function release(sql: Sql, extra: number, broker: boolean) {
    const eligibility = await ports.eligibility(sql, await all(sql, 'lot'), extra);
    requireCondition(
      eligibility.eligible && (!eligibility.brokerRequired || broker),
      409,
      'office_gift_hold',
      'Review workspace eligibility and broker confirmation before handoff.',
    );
    await lockSandboxReservations(sql);
    const covered = await ports.coverage?.(extra, sql).catch(() => false);
    requireCondition(
      covered,
      409,
      'office_funding_hold',
      'The operator must verify settled gift funding before handoff.',
    );
  }
  async function members(sql: Sql, d: Draft) {
    return (await all(sql, 'offer')).filter((o) => o.brand === brandId && o.campaign === d.campaign_id);
  }
  function active(o: GiftOffer | undefined): asserts o is GiftOffer {
    requireCondition(
      o && o.state === 'offered' && Date.parse(o.expires) > ports.now().getTime(),
      409,
      'office_offer_closed',
      'This invitation is no longer open.',
    );
  }
  async function write(sql: Sql, person: string, state: Dispatch) {
    await sql.query(
      'UPDATE office_gift_drafts SET handoffs=jsonb_set(handoffs,ARRAY[$2::text],$3::jsonb) WHERE id=$1',
      [id, person, JSON.stringify(state)],
    );
  }
  if (name === 'gifts.officePlan')
    return transaction(async (sql, d): Promise<OfficePlan> => {
      const { quote, lots } = await funding(sql, d);
      const gate = await ports.eligibility(sql, lots, d.campaign_id ? 0 : quote.required);
      const states = new Map((d.campaign_id ? await members(sql, d) : []).map((o) => [o.person, o.state]));
      return {
        ...quote,
        eligible: gate.eligible,
        brokerRequired: gate.brokerRequired,
        campaignId: d.campaign_id,
        recipients: d.campaign_id
          ? d.content.people.map((p) => ({
              id: p.id,
              name: p.name,
              method: d.handoffs[p.id]!.method,
              delivery: d.handoffs[p.id]!.state,
              revision: d.handoffs[p.id]!.revision ?? null,
              state: states.get(p.id) ?? 'unavailable',
            }))
          : [],
      };
    });
  if (name === 'gifts.officeFund') {
    const { expectedFace, operationKey } = commands[name].schema.parse(raw);
    const lot = await transaction(async (sql, d) => {
      requireCondition(!d.campaign_id, 409, 'office_launched', 'This campaign has already launched.');
      const { pending, quote } = await funding(sql, d);
      requireCondition(
        quote.shortfall > 0 && quote.purchaseFace === expectedFace,
        409,
        'office_quote_changed',
        'Refresh the funding summary before checkout.',
      );
      if (pending) return ports.preparePurchase(sql, pending.key, pending.face);
      const issues = officeDraftIssues(d.content, await ports.gateway.products(d.content.face, true));
      requireCondition(!issues.length, 422, 'office_draft_review', issues.join(' '));
      const next = { key: ports.purchaseId(id + operationKey), face: expectedFace };
      await sql.query('UPDATE office_gift_drafts SET funding_intent=$2 WHERE id=$1', [
        id,
        JSON.stringify(next),
      ]);
      return ports.preparePurchase(sql, next.key, next.face);
    });
    return ports.checkout(lot);
  }
  if (name === 'gifts.officeLaunch') {
    const { brokerConfirmed } = commands[name].schema.parse(raw);
    return transaction(async (sql, d) => {
      if (d.campaign_id) return { campaignId: d.campaign_id };
      const catalog = await ports.gateway.products(d.content.face, true);
      const issues = officeDraftIssues(d.content, catalog);
      requireCondition(!issues.length, 422, 'office_draft_review', issues.join(' '));
      const cost = d.content.people.length * d.content.face;
      await release(sql, cost, brokerConfirmed);
      const campaign = await reserve(
        sql,
        workspace,
        {
          brandId,
          operationKey: randomUUID(),
          title: d.content.title,
          face: d.content.face,
          days: d.content.days,
          products: d.content.products,
          personIds: d.content.people.map((p) => p.id),
          brokerConfirmed,
        },
        d.content.people.map((p) => ({ id: p.id, label: p.name })),
        ports.now(),
        { live: false, account: ports.gateway.account, office: true },
      );
      const handoffs = Object.fromEntries(
        d.content.people.map((p) => [
          p.id,
          { method: p.method, state: 'ready', ...(p.method === 'email' ? { email: p.email } : {}) },
        ]),
      );
      await sql.query('UPDATE office_gift_drafts SET campaign_id=$2,handoffs=$3 WHERE id=$1', [
        id,
        campaign.id,
        JSON.stringify(handoffs),
      ]);
      return { campaignId: campaign.id };
    });
  }
  async function handoffGate(sql: Sql, d: Draft) {
    const c = d.campaign_id && (await one(sql, 'campaign', d.campaign_id));
    requireCondition(
      c && c.office && c.brand === brandId,
      409,
      'office_unlaunched',
      'Launch this office draft first.',
    );
    await release(sql, 0, c.brokerConfirmed);
  }
  if (name === 'gifts.officePrint') {
    const { people } = commands[name].schema.parse(raw);
    return transaction(async (sql, d) => {
      await handoffGate(sql, d);
      const offers = await members(sql, d);
      const cards = [];
      for (const personId of new Set(people)) {
        const entry = d.handoffs[personId],
          person = d.content.people.find((p) => p.id === personId);
        requireCondition(
          person && entry?.method === 'print',
          422,
          'office_print_recipient',
          'Choose only print recipients from this campaign.',
        );
        const offer = offers.find((o) => o.person === personId);
        active(offer);
        const qr = await QRCode.toDataURL(new URL(offerPath(workspace, offer), ports.origin).href, {
          margin: 4,
          width: 420,
          errorCorrectionLevel: 'M',
        });
        cards.push({
          name: person.name,
          note: d.content.note,
          sender: d.content.sender,
          face: offer.face,
          expires: offer.expires,
          qr,
        });
        await write(sql, personId, { method: 'print', state: 'prepared' });
      }
      return { cards };
    });
  }
  if (name === 'gifts.officeChannel') {
    const { method, email, personId, operationKey, expectedRevision } = commands[name].schema.parse(raw);
    return transaction(async (sql, d) => {
      const entry = d.handoffs[personId];
      if (entry?.revision === operationKey) {
        requireCondition(
          entry.method === method && entry.email === email,
          409,
          'office_correction_conflict',
          'Refresh the current delivery details.',
        );
        return { state: entry.state };
      }
      requireCondition(
        (entry?.revision ?? null) === expectedRevision,
        409,
        'office_delivery_changed',
        'Refresh the current delivery details before correcting them.',
      );
      requireCondition(
        entry && ['ready', 'failed', 'suppressed'].includes(entry.state),
        409,
        'office_delivery_locked',
        'Only an undelivered invitation can be corrected.',
      );
      active((await members(sql, d)).find((o) => o.person === personId));
      requireCondition(
        method === 'print' ||
          (email &&
            !Object.entries(d.handoffs).some(
              ([other, e]) => other !== personId && e.email?.toLowerCase() === email.toLowerCase(),
            )),
        422,
        'office_email_identity',
        'Choose a distinct private email destination.',
      );
      await write(sql, personId, {
        method,
        revision: operationKey,
        state: 'ready',
        ...(method === 'email' ? { email } : {}),
      });
      return { state: 'ready' };
    });
  }
  const { personId, operationKey } = commands['gifts.officeEmail'].schema.parse(raw);
  const intent = await transaction(async (sql, d) => {
    const entry = d.handoffs[personId];
    requireCondition(
      entry?.method === 'email' && entry.email,
      422,
      'office_email_recipient',
      'Choose an email recipient from this campaign.',
    );
    if (entry.state === 'accepted' || (entry.state === 'failed' && entry.action === operationKey))
      return { state: entry.state } as const;
    if (
      entry.state === 'submitting' &&
      entry.attemptedAt &&
      ports.now().getTime() - entry.attemptedAt < 60_000
    )
      return { state: entry.state } as const;
    await handoffGate(sql, d);
    const offer = (await members(sql, d)).find((o) => o.person === personId);
    active(offer);
    const mail = ports.mail;
    const address = entry.email;
    const retry = entry.state === 'unknown' || entry.state === 'submitting';
    requireCondition(
      !retry || (entry.started && ports.now().getTime() - entry.started < 23 * 3600000),
      409,
      'office_delivery_review',
      'Reconcile the original email with the provider before retrying.',
    );
    const suppressed = await sql.query(
      "SELECT FROM subscribers WHERE lower(email_normalized)=lower($1) AND (removed_at IS NOT NULL OR state IN ('unsubscribed','complained','hard_bounced')) LIMIT 1",
      [address],
    );
    if (!mail || (mail.allowed !== null && !mail.allowed.has(address.toLowerCase())) || suppressed.rowCount) {
      // An uncertain submission may already have been accepted. Preserve its original identity.
      if (retry) return { state: entry.state } as const;
      await write(sql, personId, { ...entry, state: 'suppressed' });
      return { state: 'suppressed' } as const;
    }
    const key = retry ? entry.key! : randomUUID(),
      started = retry ? entry.started! : ports.now().getTime();
    await write(sql, personId, {
      ...entry,
      key,
      started,
      attemptedAt: ports.now().getTime(),
      action: operationKey,
      state: 'submitting',
    });
    const url = new URL(offerPath(workspace, offer), ports.origin).href;
    const person = d.content.people.find((p) => p.id === personId)!;
    return {
      key,
      mail,
      retry,
      message: {
        workspaceId: workspace,
        operationKey: key,
        from: mail.from,
        to: address,
        subject: 'A private gift from ' + d.content.sender.replace(/[\r\n]+/g, ' '),
        text:
          'For ' +
          person.name +
          '\n\n' +
          d.content.note +
          '\n— ' +
          d.content.sender +
          '\n\nOpen your private gift invitation: ' +
          url +
          '\nPlease keep this invitation private.',
      },
    };
  });
  if (!('message' in intent) || !intent.message) return { state: intent.state };
  const result = await intent.mail.provider
    .submit(intent.message)
    .catch(() => ({ state: 'unknown' as const }));
  return transaction(async (sql, d) => {
    const current = d.handoffs[personId]!;
    if (
      current.key !== intent.key ||
      current.state === 'accepted' ||
      (current.action !== operationKey && result.state !== 'accepted')
    )
      return { state: current.state };
    const state = result.state === 'rejected' ? (intent.retry ? 'unknown' : 'failed') : result.state;
    await write(sql, personId, { ...current, state });
    return { state };
  });
}
