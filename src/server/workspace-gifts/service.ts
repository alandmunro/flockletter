import {firstWorkspacePayment} from './eligibility-receipt.js';
import {configuredGiftNotificationEmail, giftNotificationView, processGiftNotifications, recordGiftNotice, saveGiftNotificationPreferences, type GiftNotificationEmail} from './notifications.js';
import { createHash } from 'node:crypto';
import type { Database, Sql } from '../db.js';
import type { Actor } from '../service.js';
import { AppError, requireCondition } from '../errors.js';
import { giftServiceEnded, reconcileGiftServiceEnd } from './retention.js';
import { retentionServiceEndSql } from '../customer-billing/service.js';
import { lockWorkspace } from '../workspace-lock.js';
import { workspaceGiftCommands as cmds, isOfficeDraftCommand, isOfficeHandoffCommand, type WorkspaceGiftCommand } from '../../shared/workspace-gifts.js';
import { eligibleGiftRecipients, giftWorkspaceOnboardingFacts } from './audience.js';
import { all, available, entry, feeFor, one, put, unused, type GiftOffer, type Lot } from './store.js';
import { authenticateOffer, fund, inputHash, offerPath, reserve, transition } from './ledger.js';
import { TerminalGiftOrder, WorkspaceGiftProvider, type GiftGateway } from './provider.js';

import { executeOfficeDraft } from './office-drafts.js';

import { configuredOfficeMail, executeOfficeHandoff } from './office-handoff.js';
type Options = {
  officeMail?: ReturnType<typeof configuredOfficeMail>;
  officeOrigin?:string;
  officeCoverage?:(additional:number, sql:Sql)=>Promise<boolean>;
  officeDrafts?: boolean;
  /** D-073: live office gifts also need this explicit production opt-in. */
  officeLive?: boolean;
  email?:GiftNotificationEmail;
  live: boolean;
  waitMs: number | null;
  monthlyCap: number | null;
  clock?: () => Date;
  fixture?: boolean;
  verifiedBrands?: ReadonlySet<string>;
  completedProbation?: ReadonlySet<string>;
};
const day = 86400000;
function operationId(w: string, b: string, key: string) {
  const h = createHash('sha256')
    .update(JSON.stringify(['flockletter:gifts:v1', w, b, key]))
    .digest('hex');
  return (
    h.slice(0, 8) +
    '-' +
    h.slice(8, 12) +
    '-5' +
    h.slice(13, 16) +
    '-8' +
    h.slice(17, 20) +
    '-' +
    h.slice(20, 32)
  );
}
export async function giftSendingHold(sql: Sql) {
  const r = await one(sql, 'signal', 'access');
  return r && ['paused', 'suspended', 'closed'].includes(r.kind) ? r.kind : null;
}
export class WorkspaceGifts {
  constructor(
    readonly db: Database,
    readonly provider: GiftGateway,
    readonly opts: Options,
  ) {}
  private officeOn() {
    return this.opts.officeDrafts === true && (!this.opts.live || this.opts.officeLive === true);
  }
  private now() {
    return this.opts.clock?.() ?? new Date();
  }
  private fixture(w: string) {
    return (
      this.opts.fixture === true &&
      !this.opts.live &&
      ['test', 'local', 'staging'].includes(process.env.APP_ENV ?? '') &&
      /^fixture:gifting:audience:v1:(studio|orchard)$/.test(w)
    );
  }
  private tx<T>(w: string, fn: (sql: Sql) => Promise<T>) {
    return this.db.tenant(w, async (sql) => {
      await lockWorkspace(sql, w);
      return fn(sql);
    });
  }
  private inProbation(brand:string, state:string|null, decision?:{kind:string}) {
    if (decision) return decision.kind !== 'complete';
    return this.opts.live ? !this.opts.completedProbation?.has(brand) : state !== 'complete';
  }
  private async eligibility(sql: Sql, w: string, b: string, lots: Lot[], extra = 0, office = false) {
    const f = await giftWorkspaceOnboardingFacts(sql, w, b),
      subscriptionPayment = await firstWorkspacePayment(sql,w,this.opts.live),
      first = [...lots.filter(l=>l.account===this.provider.account && l.paidAt).map(l=>Date.parse(l.paidAt!)),
        ...(subscriptionPayment?[Date.parse(subscriptionPayment)]:[])].sort((a,b)=>a-b)[0];
    const decision=await one(sql,'signal','eligibility:'+b);
    const now = this.now(),
      reasons: string[] = [];
    if (await one(sql, 'closure', 'closed') || giftServiceEnded(await retentionServiceEndSql(sql,w,undefined,now),now))
      reasons.push('gifting_closed');
    if (await giftSendingHold(sql)) reasons.push('account_on_hold');
    const fixture = this.fixture(w);
    // D-073: live email or print office gifts from an operator-verified brand need no texting
    // registration. Pauses, suspensions, the payment wait and the probation cap still apply.
    const officeExempt = office && this.opts.live && this.opts.officeLive === true && this.opts.verifiedBrands?.has(b) === true;
    if (officeExempt) {
      if (f.probationState === 'paused' || f.probationState === 'suspended' || decision?.kind === 'paused')
        reasons.push('registration_required');
    } else if (
      !fixture &&
      (!f.companyId ||
        f.registrationState !== 'approved' ||
        !f.industry ||
        f.probationState === 'paused' || f.probationState === 'suspended' || decision?.kind==='paused' ||
        (!this.opts.live && !f.probationState))
    )
      reasons.push('registration_required');
    if (this.opts.live && !officeExempt && (!(decision ? ['probation','complete'].includes(decision.kind) : this.opts.verifiedBrands?.has(b)) || f.registrationSource !== 'sms_registration'))
      reasons.push('operator_verification_required');
    if (first === undefined || this.opts.waitMs === null || now.getTime() - first < this.opts.waitMs)
      reasons.push('cleared_payment_wait');
    if (this.inProbation(b,f.probationState,decision)) {
      const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      const reserved = (await all(sql, 'entry'))
        .filter((e) => e.kind === 'reserved' && Date.parse(e.at) >= start)
        .reduce((n, e) => n + e.amount, 0);
      if (this.opts.monthlyCap === null || extra + reserved > this.opts.monthlyCap)
        reasons.push('probation_budget');
    }
    return {
      eligible: reasons.length === 0,
      reasons,
      brokerRequired: f.industry === 'REAL_ESTATE' || (!f.industry && !fixture && !officeExempt),
    };
  }
  async reserveOccurrence(
    sql: Sql,
    w: string,
    b: string,
    id: string,
    kind: string,
    person: string,
    gift: import('../../shared/date-automations.js').RecurringGift,
    now: Date,
  ) {
    const terms = {
      ...gift,
      brandId: b,
      operationKey: id,
      title: kind === 'birthday' ? 'Birthday gift' : 'Anniversary gift',
      personIds: [person],
    };
    const prior = await one(sql, 'campaign', id);
    if (prior) {
      requireCondition(
        prior.hash === inputHash(terms),
        409,
        'gift_terms_changed',
        'The annual gift terms have changed.',
      );
      return;
    }
    const recipients = await eligibleGiftRecipients(sql, w, b, this.opts.live ? 'live' : 'exercise');
    const target = recipients.find((candidate) => candidate.id === person);
    const eligibility = await this.eligibility(sql, w, b, await all(sql, 'lot'), gift.face);
    requireCondition(
      target && eligibility.eligible && (!eligibility.brokerRequired || gift.brokerConfirmed),
      409,
      'gift_ineligible',
      'Review the annual gift eligibility.',
    );
    const catalog = await this.provider.products(gift.face);
    requireCondition(
      gift.products.every((id) => catalog.some((p) => p.id === id)),
      409,
      'gift_product_unavailable',
      'Review the annual gift choices.',
    );
    await reserve(sql, w, terms, [target], now, { live: this.opts.live, account: this.provider.account });
  }
  async execute(name: WorkspaceGiftCommand, raw: unknown, actor: Actor) {
    const input = cmds[name].schema.parse(raw),
      w = actor.workspaceId,
      b = input.brandId;
    requireCondition(
      actor.kind === 'session'
        ? name === 'gifts.status' || actor.owner
        : name === 'gifts.status' && actor.owner && actor.scopes.includes('gifts:read'),
      403,
      'gift_access',
      'Current workspace gift access is required.',
    );
    requireCondition(
      actor.brandIds === null || actor.brandIds.includes(b),
      404,
      'gift_unavailable',
      'The brand is unavailable.',
    );
    await this.db.brand(w, b, async (sql) => {
      requireCondition(
        (await sql.query('SELECT FROM brands WHERE id=$1', [b])).rowCount,
        404,
        'gift_unavailable',
        'The brand is unavailable.',
      );
    });
    if (isOfficeHandoffCommand(name)) {
      requireCondition(this.officeOn() && this.opts.officeOrigin,404,'office_handoff_off','Office gift handoff is unavailable.');
      return executeOfficeHandoff({db:this.db,gateway:this.provider,origin:this.opts.officeOrigin,now:()=>this.now(),
        coverage:this.opts.officeCoverage,mail:this.opts.officeMail,
        eligibility:(sql,lots,extra)=>this.eligibility(sql,w,b,lots,extra,true),
        preparePurchase:(sql,key,face)=>this.preparePurchase(sql,w,b,key,face),
        checkout:lot=>this.openCheckout(w,lot), purchaseId:key=>operationId(w,b,key)},w,name,raw);
    }
    if (isOfficeDraftCommand(name)) {
      requireCondition(this.officeOn(), 404, 'office_drafts_off', 'Office gift preparation is unavailable.');
      return executeOfficeDraft(this.db, this.provider, w, name, raw);
    }
    switch (name) {
      case 'gifts.status':
        return this.status(w, b, actor.owner && actor.kind === 'session',actor.kind==='session');
      case 'gifts.notificationPreferences': {
        const d=cmds[name].schema.parse(raw);
        await this.db.tenant(w,sql=>saveGiftNotificationPreferences(sql,w,d.operationKey,{lowCredit:d.lowCredit,campaignEnded:d.campaignEnded}));
        return {saved:true};
      }
      case 'gifts.catalog': {
        const { face, office } = cmds[name].schema.parse(raw);
        return { products: await this.provider.products(face, office) };
      }
      case 'gifts.purchase': {
        const d = cmds[name].schema.parse(raw);
        return this.purchase(w, b, d.operationKey, d.face);
      }
      case 'gifts.reconcile': {
        const d = cmds[name].schema.parse(raw);
        return this.reconcile(w, b, d.purchaseId);
      }
      case 'gifts.launch': {
        const terms = cmds[name].schema.parse(raw);
        const checkPrior = async (sql: Sql) => {
          const c = await one(sql, 'campaign', terms.operationKey);
          if (c)
            requireCondition(
              c.brand === b && c.hash === inputHash(terms),
              409,
              'gift_terms_changed',
              'The campaign terms differ from the original.',
            );
          return c;
        };
        const old = await this.db.read(w, checkPrior);
        if (old) return { id: old.id };
        const choices = new Set((await this.provider.products(terms.face)).map((p) => p.id));
        requireCondition(
          new Set(terms.products).size === terms.products.length &&
            terms.products.every((id) => choices.has(id)),
          422,
          'gift_product_unavailable',
          'Review the product selection for this amount.',
        );
        return this.db.brand(w, b, async (sql) => {
          await lockWorkspace(sql, w);
          const existing = await checkPrior(sql);
          if (existing) return { id: existing.id };
          const requested = new Set(terms.personIds),
            people = (await eligibleGiftRecipients(sql, w, b, this.opts.live ? 'live' : 'exercise')).filter(
              (p) => requested.has(p.id),
            );
          requireCondition(
            people.length === requested.size,
            422,
            'gift_audience_changed',
            'Review eligible contacts again.',
          );
          const e = await this.eligibility(sql, w, b, await all(sql, 'lot'), people.length * terms.face);
          requireCondition(
            e.eligible,
            409,
            'gift_ineligible',
            'Gifting eligibility or the probation budget requires review.',
          );
          requireCondition(
            !e.brokerRequired || terms.brokerConfirmed,
            422,
            'broker_approval_required',
            'Confirm your broker has approved thank-you gifts.',
          );
          const c = await reserve(sql, w, terms, people, this.now(), {live:this.opts.live,account:this.provider.account});
          return { id: c.id };
        });
      }
      case 'gifts.link': {
        const d = cmds[name].schema.parse(raw);
        return this.db.read(w, async (sql) => {
          const o = (await all(sql, 'offer')).find(
            (o) => o.brand === b && o.campaign === d.campaignId && o.person === d.personId,
          );
          const camp = await one(sql,'campaign',d.campaignId);
          requireCondition(!camp?.office && o && o.state !== 'expired', 404, 'gift_unavailable', 'The offer is unavailable.');
          return { path: offerPath(w, o) };
        });
      }
      case 'gifts.close':
        await this.tx(w, async (sql) => {
          if (!(await one(sql, 'closure', 'closed')))
            await put(sql, w, 'closure', 'closed', { brand: b, at: this.now().toISOString() });
        });
        await this.tick(w);
        return this.status(w, b, true);
    }
  }
  private async status(w: string, b: string, manage: boolean, showNames=manage) {
    return this.db.brand(w, b, async (sql) => {
      const lots = await all(sql, 'lot'),
        offers = await all(sql, 'offer'),
        campaigns = await all(sql, 'campaign'),
        ledger = await all(sql, 'entry');
      const visibleLots = manage ? lots : lots.filter((l) => l.brand === b);
      const balance = visibleLots.reduce((n, l) => n + available(l), 0);
      const eligibility = await this.eligibility(sql, w, b, lots);
      const rows = offers.filter((o) => o.brand === b);
      const names = rows.length && showNames ? (await sql.query<{id:string; label:string}>(
        `SELECT id,coalesce(nullif(trim(concat_ws(' ',first_name,last_name)),''),email_normalized) label
         FROM subscribers WHERE brand_id=$1 AND id=ANY($2::uuid[])
         UNION ALL SELECT id,coalesce(nullif(name,''),'Phone ending '||right(phone_e164,4))
         FROM sms_contacts WHERE id=ANY($2::uuid[]) AND (brand_id=$1 OR brand_id IS NULL)`,
        [b,rows.map(o=>o.person)])).rows : [];
      const officeRows = manage && campaigns.some(c=>c.brand===b&&c.office) ? (await sql.query<{
        campaign_id:string; people:{id:string;name:string}[]
      }>("SELECT campaign_id, content->'people' AS people FROM office_gift_drafts WHERE campaign_id IS NOT NULL")).rows : [];
      const officeNames = new Map(officeRows.map(d=>[d.campaign_id,new Map(d.people.map(p=>[p.id,p.name]))]));
      const labels = new Map(names.map(person=>[person.id,person.label]));
      return {
        currency: 'USD',
        canManage: manage,
        ...(manage && this.officeOn() ? { officeDrafts: true } : {}),
        eligibility,
        available: balance,
        reserved: visibleLots.reduce((n, l) => n + l.reserved, 0),
        spent: visibleLots.reduce((n, l) => n + l.spent, 0),
        refunded: visibleLots.reduce((n, l) => n + l.returned + (l.externalRefundGross ?? 0), 0),
        purchases: lots
          .filter((l) => l.brand === b)
          .map((l) => ({ id: l.id, face: l.face, total: l.total, state: l.state })),
        closed: !!(await one(sql, 'closure', 'closed')),
        people: manage
          ? (await eligibleGiftRecipients(sql, w, b, this.opts.live ? 'live' : 'exercise')).map(
              ({ id, label }) => ({ id, label }),
            )
          : [],
        campaigns: campaigns
          .filter((c) => c.brand === b && (manage || !c.office))
          .map((c) => {
            const members = rows.filter((o) => o.campaign === c.id);
            const count = (s: GiftOffer['state']) => members.filter((o) => o.state === s).length;
            return {
              id: c.id,
              title: c.title,
              ...(c.office?{office:true}:{}),
              face: c.face,
              open: count('offered') + count('pending'),
              offered: members.length,
              claimed: count('claimed'),
              expired: count('expired'),
              reserved: (count('offered') + count('pending')) * c.face,
              spent: count('claimed') * c.face,
              fees: feeFor(count('claimed') * c.face),
              released: (count('expired') + count('canceled')) * c.face,
              expiresAt: c.expires,
              recipients: members.map((o) => ({
                id: o.person,
                label: (c.office ? officeNames.get(c.id)?.get(o.person) : labels.get(o.person)) ?? o.person,
                expires: o.expires,
                state: o.state,
                claimedAt: o.claimedAt ?? null,
              })),
            };
          }),
        ledger: ledger.filter((e) => e.brand === b),
        ...(manage?{ownerNotifications:await giftNotificationView(sql)}:{}),
        alerts: [
          ...(balance < 2000 && lots.length ? ['Gift credit is low.'] : []),
          ...new Set(
            rows
              .filter((o) => o.state === 'pending' && o.reason)
              .map(() => 'A claim is awaiting provider reconciliation.'),
          ),
        ],
      };
    });
  }
  private async preparePurchase(sql: Sql, w: string, b: string, key: string, face: number) {
    const id = operationId(w, b, key);
    const now = this.now();
    requireCondition(
      !(await one(sql, 'closure', 'closed')) && !giftServiceEnded(await retentionServiceEndSql(sql,w,undefined,now),now),
      409,
      'gift_closed',
      'Workspace gifting is closed.',
    );
    const old = await one(sql, 'lot', id);
    if (old) {
      requireCondition(
        old.face === face && old.brand === b,
        409,
        'gift_terms_changed',
        'The original purchase amount differs.',
      );
      return old;
    }
    const fee = feeFor(face);
    const l: Lot = {
      id,
      brand: b,
      account: this.provider.account,
      live: this.opts.live === true,
      face,
      fee,
      total: face + fee,
      created: this.now().toISOString(),
      state: 'checkout',
      spent: 0,
      reserved: 0,
      returned: 0,
      disputed: 0,
      lost: 0,
      disputes: {},
    };
    await put(sql, w, 'lot', id, l);
    return l;
  }
  private async purchase(w: string, b: string, key: string, face: number) {
    const lot = await this.tx(w, sql => this.preparePurchase(sql, w, b, key, face));
    return this.openCheckout(w, lot);
  }
  private async openCheckout(w: string, lot: Lot) {
    const id = lot.id;
    if (lot.state !== 'checkout') return { id, url: null, state: lot.state };
    const checkout = await this.provider.checkout(w, lot);
    await this.tx(w, async (sql) => {
      const current = (await one(sql, 'lot', id))!;
      requireCondition(
        !current.session || current.session === checkout.id,
        409,
        'gift_payment_conflict',
        'The original session needs review.',
      );
      current.session = checkout.id;
      if (checkout.expired && current.state === 'checkout') current.state = 'expired';
      await put(sql, w, 'lot', id, current);
    });
    return { id, url: checkout.url, state: checkout.expired ? 'expired' : 'checkout' };
  }
  async externalRefund(
    binding: { workspace: string; brand: string; lot: string; charge: string; payment: string },
    eventId: string,
    snapshot: (lot: Lot) => Promise<{ settled: number; held: number }>,
  ) {
    const w = binding.workspace;
    await this.tx(w, async (sql) => {
      if (await one(sql, 'event', eventId)) return;
      const l = await one(sql, 'lot', binding.lot);
      requireCondition(
        l &&
          l.brand === binding.brand &&
          l.payment === binding.payment &&
          l.charge === binding.charge &&
          l.account === this.provider.account,
        409,
        'gift_refund_review',
        'The original funded purchase needs reconciliation.',
      );
      const { settled, held } = await snapshot(l);
      requireCondition(
        [settled, held].every((value) => Number.isSafeInteger(value) && value >= 0) &&
          settled + held <= l.total,
        409,
        'gift_refund_review',
        'Review the refund amounts.',
      );
      const delta = settled - (l.externalRefundGross ?? 0);
      if (delta || held !== (l.externalRefundHeld ?? 0)) {
        const faceMinor = Math.abs(
          Math.round((settled * l.face) / l.total) -
            Math.round(((l.externalRefundGross ?? 0) * l.face) / l.total),
        );
        l.externalRefundGross = settled;
        l.externalRefundHeld = held;
        l.externalRefundFace = Math.round(((settled + held) * l.face) / l.total);
        await put(sql, w, 'lot', l.id, l);
        await entry(sql, w, 'external-refund:' + eventId, {
          kind: delta < 0 ? 'refund_reversed' : delta > 0 ? 'external_refund' : 'refund_hold_changed',
          faceMinor,
          amount: Math.abs(delta),
          ref: l.id,
          brand: l.brand,
          at: this.now().toISOString(),
        });
        await this.recheckHold(sql, w);
      }
      await put(sql, w, 'event', eventId, { at: this.now().toISOString() });
    });
  }
  async paymentFailure(w:string,b:string,id:string,eventId:string){
    await this.tx(w,async sql=>{
      const l=await one(sql,'lot',id);
      requireCondition(l?.brand===b&&l.account===this.provider.account,409,'gift_payment_conflict','The failed payment needs review.');
      if(l.state==='checkout')await recordGiftNotice(sql,w,{kind:'paymentFailed',reference:eventId,at:this.now().toISOString()});
    });
  }
  async processed(w: string, id: string) {
    return this.db.read(w, async (sql) => Boolean(await one(sql, 'event', id)));
  }
  async markProcessed(w: string, id: string) {
    await this.tx(w, async (sql) => {
      if (!(await one(sql, 'event', id))) await put(sql, w, 'event', id, { at: this.now().toISOString() });
    });
  }
  async checkoutEvent(w: string, b: string, id: string, session: string) {
    const lot = await this.db.read(w, (sql) => one(sql, 'lot', id));
    requireCondition(
      lot && lot.brand === b && (!lot.session || lot.session === session),
      409,
      'gift_payment_conflict',
      'The purchase binding requires review.',
    );
    if (!lot.session) {
      const verified = await this.provider.checkout(w, { ...lot, session });
      requireCondition(
        verified.id === session,
        409,
        'gift_payment_conflict',
        'The checkout requires review.',
      );
      await this.tx(w, async (sql) => {
        const current = (await one(sql, 'lot', id))!;
        requireCondition(
          !current.session || current.session === session,
          409,
          'gift_payment_conflict',
          'The checkout binding changed.',
        );
        current.session = session;
        await put(sql, w, 'lot', id, current);
      });
    }
    return this.reconcile(w, b, id);
  }
  async reconcile(w: string, b: string, id: string) {
    let lot = await this.db.read(w, (sql) => one(sql, 'lot', id));
    requireCondition(lot && lot.brand === b, 404, 'gift_purchase_missing', 'This purchase is unavailable.');
    if (lot.state !== 'checkout') return { id, state: lot.state };
    if (!lot.session) {
      const session = await this.provider.checkout(w, lot);
      await this.tx(w, async (sql) => {
        const l = (await one(sql, 'lot', id))!;
        requireCondition(
          !l.session || l.session === session.id,
          409,
          'gift_payment_conflict',
          'This purchase needs review.',
        );
        l.session = session.id;
        await put(sql, w, 'lot', id, l);
      });
      lot = { ...lot, session: session.id };
    }
    const payment = await this.provider.payment(w, lot);
    if (!payment) {
      const s = await this.provider.checkout(w, lot);
      if (s.expired)
        await this.tx(w, async (sql) => {
          const l = (await one(sql, 'lot', id))!;
          if (l.state === 'checkout') {
            l.state = 'expired';
            await put(sql, w, 'lot', id, l);
          }
        });
      return { id, state: s.expired ? 'expired' : 'checkout' };
    }
    await this.tx(w, async (sql) => fund(sql, w, (await one(sql, 'lot', id))!, payment));
    return { id, state: 'funded' };
  }
  async recipient(w: string, id: string, token: string, claim: boolean) {
    const before = await this.tx(w, async (sql) => {
      const o = await authenticateOffer(sql, id, token);
      const now = this.now();
      if (o.state === 'offered' && (Date.parse(o.expires) <= now.getTime()
        || giftServiceEnded(await retentionServiceEndSql(sql,w,undefined,now),now)))
        await transition(sql, w, o, 'expired', now);
      if (claim && o.state === 'offered') {
        o.state = 'pending';
        await put(sql, w, 'offer', id, o);
      }
      return o;
    });
    if (claim && before.state === 'pending') await this.settle(w, before);
    const value = await this.db.read(w, async (sql) => {
      const o = await authenticateOffer(sql, id, token);
      const brand =
        (await sql.query<{ name: string }>('SELECT name FROM brands WHERE id=$1', [o.brand])).rows[0]?.name ??
        'Your gift';
      return { state: o.state, brand, face: o.face, expiresAt: o.expires, reward: o.reward };
    });
    const { reward, ...projection } = value;
    return {
      ...projection,
      ...(reward && value.state === 'claimed' ? { rewardUrl: await this.provider.link(reward) } : {}),
    };
  }
  private async settle(w: string, o: GiftOffer) {
    const c = await this.db.read(w, (sql) => one(sql, 'campaign', o.campaign));
    requireCondition(c, 409, 'gift_campaign_missing', 'Gift terms require review.');
    let receipt: { order: string; reward: string };
    try {
      receipt = await this.provider.order(o, c);
    } catch (e) {
      await this.tx(w, async (sql) => {
        const latest = (await one(sql, 'offer', o.id))!;
        if (latest.state !== 'pending') return;
        if (e instanceof TerminalGiftOrder) {
          latest.order = e.orderId;
          await transition(sql,w,latest,'canceled',this.now());
          await put(sql,w,'signal','claim:'+o.id,{kind:'order_'+e.outcome.toLowerCase(),ref:o.id,at:this.now().toISOString()});
          return;
        }
        latest.reason = e instanceof AppError ? e.code : 'gift_provider_pending';
        latest.retryAt = new Date(this.now().getTime() + 60000).toISOString();
        await put(sql, w, 'offer', o.id, latest);
        await put(sql, w, 'signal', 'claim:' + o.id, {
          kind: latest.reason,
          at: this.now().toISOString(),
          ref: o.id,
        });
      });
      return;
    }
    await this.tx(w, async (sql) => {
      const latest = (await one(sql, 'offer', o.id))!;
      if (latest.state === 'claimed') {
        requireCondition(
          latest.order === receipt.order && latest.reward === receipt.reward,
          409,
          'gift_order_conflict',
          'Order references require review.',
        );
        return;
      }
      await transition(sql, w, latest, 'claimed', this.now(), receipt);
    });
  }
  private async reconcileOrderEvents(w: string) {
    if (!this.provider.canceledReceipt) return;
    const offers = (await this.db.read(w, (sql) => all(sql, 'offer'))).filter(
      (o) => o.state === 'claimed' && o.order,
    );
    const resources = new Map(offers.flatMap((o) => [o.order!, o.reward!].map((id) => [id, o] as const)));
    if (!resources.size) return;
    const inbox = 'system:workspace-gifts:provider-events';
    const events = await this.db.read(
      inbox,
      async (sql) =>
        (
          await sql.query<{ id: string; resource: string }>(
            `SELECT operation_key id,result->>'resource' resource FROM operations WHERE workspace_id=$1
       AND actor_id='workspace-gifts:vendor-event' AND result->>'kind' IN ('ORDERS.CANCELED','REWARDS.CANCELED')
       AND result->>'resource'=ANY($2::text[])`,
            [inbox, [...resources.keys()]],
          )
        ).rows,
    );
    for (const event of events) {
      const offer = resources.get(event.resource)!;
      const key = 'tremendous:' + event.id;
      if (await this.processed(w, key)) continue;
      let settled = false;
      try {
        settled = await this.provider.canceledReceipt(offer);
      } catch {
        /* Preserve the original claim until confirmed. */
      }
      if (!settled) {
        await this.tx(w, async (sql) => {
          if (!(await one(sql, 'signal', key)))
            await put(sql, w, 'signal', key, {
              kind: 'order_refund_review',
              ref: offer.id,
              at: this.now().toISOString(),
            });
        });
        continue;
      }
      await this.tx(w, async (sql) => {
        const current = await one(sql, 'offer', offer.id);
        if (current?.state !== 'claimed') return;
        for (const allocation of current.alloc) {
          const lot = await one(sql, 'lot', allocation.id);
          requireCondition(
            lot && lot.spent >= allocation.amount,
            409,
            'gift_order_conflict',
            'Review the canceled order allocation.',
          );
          lot.spent -= allocation.amount;
          await put(sql, w, 'lot', lot.id, lot);
        }
        current.state = 'canceled';
        await put(sql, w, 'offer', current.id, current);
        await entry(sql, w, 'canceled:' + current.id, {
          kind: 'canceled',
          ref: current.id,
          brand: current.brand,
          amount: current.face,
          at: this.now().toISOString(),
        });
        await put(sql, w, 'event', key, { at: this.now().toISOString() });
      });
    }
  }
  private async closeLots(w: string) {
    const refunds = await this.tx(w, async (sql) => {
      if (!(await one(sql, 'closure', 'closed'))) return [];
      const lots = await all(sql, 'lot'),
        offers = await all(sql, 'offer');
      if (
        offers.some((o) => o.state === 'offered' || o.state === 'pending') ||
        lots.some((l) => l.disputed || l.externalRefundHeld || l.state === 'checkout')
      )
        return [];
      // A lost dispute can exceed the free face value on its original purchase.
      // Settle that deficit from other lots before fixing any additional refund.
      let remaining = Math.max(
        0,
        lots.reduce((sum, l) => sum + available(l), 0),
      );
      const due: Lot[] = [];
      for (const l of lots) {
        if (l.state === 'refunding') {
          due.push(l);
          continue;
        }
        if (l.state !== 'funded' && l.state !== 'refunded') continue;
        const face = Math.min(remaining, Math.max(0, available(l)));
        if (!face) continue;
        l.settledRefundFace = l.state === 'refunded' ? (l.refundFace ?? unused(l)) : 0;
        l.refundFace = l.settledRefundFace + face;
        l.state = 'refunding';
        l.refundStarted = this.now().toISOString();
        await put(sql, w, 'lot', l.id, l);
        due.push(l);
        remaining -= face;
      }
      return due;
    });
    for (const l of refunds) {
      const face = l.refundFace ?? unused(l),
        totalRefund = Math.min(
          l.total - (l.externalRefundGross ?? 0),
          face + Math.round((l.fee * face) / l.face),
        ),
        amount = totalRefund - l.returned,
        result = await this.provider.refund(w, l, amount);
      requireCondition(
        result.amount === amount,
        503,
        'gift_refund_unverified',
        'The refund requires reconciliation.',
      );
      await this.tx(w, async (sql) => {
        const current = (await one(sql, 'lot', l.id))!;
        if (current.state === 'refunded') return;
        requireCondition(
          current.state === 'refunding' &&
            !current.disputed &&
            current.refundFace === face &&
            current.returned === l.returned &&
            unused(current) - current.lost - (current.externalRefundFace ?? 0) >= face,
          409,
          'gift_refund_review',
          'The settled refund requires review.',
        );
        current.returned = totalRefund;
        current.settledRefundFace = face;
        current.state = 'refunded';
        current.refundId = result.id;
        await put(sql, w, 'lot', current.id, current);
        await entry(sql, w, 'refund:' + l.id + (l.returned ? '/' + result.id : ''), {
          faceMinor: face - (l.settledRefundFace ?? 0),
          kind: 'refunded',
          amount,
          brand: l.brand,
          at: this.now().toISOString(),
          ref: l.id,
        });
      });
    }
  }
  async tick(w: string) {
    if (w.startsWith('fixture:gifting:audience:') && !this.fixture(w)) return;
    const lots = await this.db.read(w, (sql) => all(sql, 'lot'));
    if (!lots.length) return;
    const now = this.now();
    const closing = await this.tx(w, async (sql) => {
      await reconcileGiftServiceEnd(sql,w,await retentionServiceEndSql(sql,w,undefined,now),now);
      return one(sql,'closure','closed');
    });
    const checks = lots
      .filter((l) => l.state === 'checkout' && (!l.nextCheck || Date.parse(l.nextCheck) <= now.getTime()))
      .sort((a, b) => (a.nextCheck ?? '').localeCompare(b.nextCheck ?? ''))
      .slice(0, 10);
    for (const l of checks) {
      // Other lots, expiry and uncertain claims continue while one purchase awaits a provider.
      await this.tx(w, async (sql) => {
        const current = await one(sql, 'lot', l.id);
        if (current?.state === 'checkout') {
          current.nextCheck = new Date(now.getTime() + 300000).toISOString();
          await put(sql, w, 'lot', l.id, current);
        }
      });
      try {
        await this.reconcile(w, l.brand, l.id);
      } catch {
        await this.tx(w, async (sql) => {
          if (!(await one(sql, 'signal', 'payment:' + l.id)))
            await put(sql, w, 'signal', 'payment:' + l.id, {
              kind: 'payment_review',
              at: now.toISOString(),
              ref: l.id,
            });
        });
      }
    }
    const pending = await this.tx(w, async (sql) => {
      const offers = await all(sql, 'offer');
      for (const o of offers)
        if (o.state === 'offered' && Date.parse(o.expires) <= now.getTime())
          await transition(sql, w, o, 'expired', now);
      return offers
        .filter((o) => o.state === 'pending' && (!o.retryAt || Date.parse(o.retryAt) <= now.getTime()))
        .slice(0, 20);
    });
    for (const o of pending) await this.settle(w, o);
    await this.reconcileOrderEvents(w);
    if (closing) await this.closeLots(w);
    await this.tx(w, (sql) => this.recheckHold(sql, w));
    if(this.opts.email)await processGiftNotifications(this.db,w,this.opts.email,now);
  }
  private async recheckHold(sql: Sql, w: string) {
    const lots = await all(sql, 'lot'),
      prior = await one(sql, 'signal', 'access');
    const debt = lots.reduce((n, l) => n + available(l), 0) < 0;
    const hadProbationLoss = await one(sql, 'signal', 'probation_loss');
    const hasLoss = hadProbationLoss?.kind === 'review_required';
    if (!debt && !hasLoss && !prior) return;
    const now = this.now(),
      since = prior && prior.kind !== 'clear' ? prior.at : now.toISOString();
    const age = now.getTime() - Date.parse(since);
    const kind =
      prior?.kind === 'closed' || (debt && age >= 30 * day)
        ? 'closed'
        : hasLoss || (debt && age >= 6 * day)
          ? 'suspended'
          : debt
            ? 'paused'
            : 'clear';
    if (prior?.kind !== kind) {
      await put(sql,w,'signal','access',{kind,at:since,ref:'gift_dispute'});
      if(kind!=='clear')await recordGiftNotice(sql,w,{kind,at:now.toISOString(),reference:'hold/'+since+'/'+kind});
    }
    if (kind === 'closed' && !(await one(sql, 'closure', 'closed')))
      await put(sql, w, 'closure', 'closed', { at: now.toISOString(), brand: lots[0]!.brand });
  }
  async disputeEvidence(w: string, id: string, disputeId: string) {
    return this.tx(w, async (sql) => {
      const previous = await one(sql, 'evidence', disputeId);
      if (previous) return previous.summary;
      const lot = await one(sql, 'lot', id);
      requireCondition(
        lot?.paidAt,
        409,
        'gift_payment_unverified',
        'Verified purchase evidence is required.',
      );
      const claims = (await all(sql, 'offer')).filter(
        (o) => o.state === 'claimed' && o.alloc.some((a) => a.id === id),
      );
      const rows = claims.map((o) => [o.claimedAt, o.alloc.find((a) => a.id === id)!.amount, o.order]);
      const summary = JSON.stringify({
        description: 'Flockletter prepaid gift credit',
        currency: 'USD',
        purchase: lot.id,
        paidAt: lot.paidAt,
        total: lot.total,
        face: lot.face,
        purchaseFee: lot.fee,
        claimed: lot.spent,
        refunded: lot.returned,
        totalClaims: claims.length,
        claims: rows.slice(0, 100),
      });
      await put(sql, w, 'evidence', disputeId, { summary });
      return summary;
    });
  }
  async dispute(d: {
    id: string;
    workspace: string;
    lot: string;
    charge: string;
    payment: string;
    amount: number;
    state: string;
    opened: string;
  }) {
    return this.tx(d.workspace, async (sql) => {
      const l = await one(sql, 'lot', d.lot);
      requireCondition(
        l && l.charge === d.charge && l.payment === d.payment && l.account === this.provider.account,
        409,
        'gift_dispute_unmatched',
        'This dispute needs reconciliation.',
      );
      const face = Math.min(l.face, Math.round((d.amount * l.face) / l.total)),
        prior = l.disputes[d.id];
      if (prior?.state === d.state) return;
      if (prior && ['won', 'lost', 'warning_closed'].includes(prior.state)) return;
      l.disputes[d.id] = { amount: face, state: d.state, opened: d.opened };
      const allDisputes = Object.values(l.disputes);
      l.disputed = Math.min(
        l.face,
        allDisputes
          .filter((v) => !['won', 'lost', 'warning_closed'].includes(v.state))
          .reduce((n, v) => n + v.amount, 0),
      );
      l.lost = Math.min(
        l.face,
        allDisputes.filter((v) => v.state === 'lost').reduce((n, v) => n + v.amount, 0),
      );
      if (d.state === 'lost') {
        await sql.query("SELECT set_config('app.intake_brand_id',$1,true)", [l.brand]);
        const f = await giftWorkspaceOnboardingFacts(sql, d.workspace, l.brand);
        const decision = await one(sql, 'signal', 'eligibility:' + l.brand);
        if (this.inProbation(l.brand,f.probationState,decision)) {
          await put(sql, d.workspace, 'signal', 'probation-incident:' + d.id, {
            kind: 'probation_dispute_unreviewed',
            at: this.now().toISOString(),
            ref: d.id,
          });
          await put(sql, d.workspace, 'signal', 'probation_loss', {
            kind: 'review_required',
            at: this.now().toISOString(),
            ref: d.id,
          });
        }
      }
      if (!prior)
        await recordGiftNotice(sql, d.workspace, {
          kind: 'disputeOpened',
          at: this.now().toISOString(),
          reference: d.id,
        });
      await put(sql, d.workspace, 'lot', l.id, l);
      await entry(sql, d.workspace, 'dispute:' + d.id + ':' + d.state, {
        kind: 'dispute_' + d.state,
        amount: face,
        brand: l.brand,
        at: this.now().toISOString(),
        ref: l.id,
      });
      await this.recheckHold(sql, d.workspace);
    });
  }
}
/** D-073: office gifts run in production only with live workspace gifting and their own flag. */
export function liveOfficeGifts(environment: string, providerLive: boolean, env: NodeJS.ProcessEnv) {
  return environment === 'production' && env.APP_ENV === 'production' && providerLive && env.FLOCKLETTER_OFFICE_GIFTS === 'live';
}
export function configuredWorkspaceGifts(
  db: Database,
  config: Parameters<typeof WorkspaceGiftProvider.configured>[0],
  env = process.env,
) {
  const provider = WorkspaceGiftProvider.configured(config, env);
  if (!provider) return null;
  const integer = (s: string | undefined) =>
    s && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null;
  const days = integer(env.FLOCKLETTER_GIFT_WAIT_DAYS);
  const officeLive = liveOfficeGifts(config.environment, provider.live, env);
  return new WorkspaceGifts(db, provider, {
    live: provider.live,
    officeOrigin: config.origin,
    officeMail:configuredOfficeMail(env, officeLive),
    officeDrafts: (config.environment !== 'production' && !provider.live) || officeLive,
    officeLive,
    email:configuredGiftNotificationEmail(config,env),
    waitMs: days === null ? null : days * day,
    monthlyCap: integer(env.FLOCKLETTER_GIFT_PROBATION_CENTS),
    completedProbation: new Set(
      (env.FLOCKLETTER_GIFT_PROBATION_COMPLETED_BRANDS ?? '').split(',').filter(Boolean),
    ),
    verifiedBrands: new Set((env.FLOCKLETTER_GIFT_VERIFIED_BRANDS ?? '').split(',').filter(Boolean)),
  });
}
