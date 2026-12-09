import { useEffect, useRef, useState } from 'react';
import type { WorkspaceGiftCommand } from '../shared/workspace-gifts.js';
import type { OfficePlan, OfficePrintCard } from '../shared/office-gift-draft.js';
import { operationKey } from './api.js';
import insertStyle from './office-inserts.css?inline';

type Props = {
  api: { call<T>(name: WorkspaceGiftCommand, input: unknown): Promise<T> };
  brandId: string;
  id: string;
  version: number;
  refreshBalances: () => Promise<void>;
  onLaunch: () => void;
};
const money = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
function printCards(tab: Window, cards: OfficePrintCard[]) {
  const doc = tab.document;
  tab.opener = null;
  doc.title = 'Private office gift inserts';
  const style = doc.createElement('style');
  style.textContent = insertStyle;
  doc.head.append(style);
  const ref = doc.createElement('meta');
  ref.name = 'referrer';
  ref.content = 'no-referrer';
  doc.head.append(ref);
  const print = doc.createElement('button');
  print.textContent = 'Print and seal these cards';
  print.onclick = () => tab.print();
  doc.body.append(print);
  for (const card of cards) {
    const insert = doc.createElement('article');
    insert.className = 'office-insert';
    function line(tag: string, value: string) {
      const el = doc.createElement(tag);
      el.textContent = value;
      insert.append(el);
    }
    line('h1', 'For ' + card.name);
    line('p', card.note);
    line('p', '— ' + card.sender);
    line('p', money(card.face) + ' gift · Claim by ' + new Date(card.expires).toLocaleString());
    const qr = doc.createElement('img');
    qr.alt = 'Private gift invitation';
    qr.src = card.qr;
    insert.append(qr);
    line('p', 'Scan to open your gift. Keep this card private.');
    doc.body.append(insert);
  }
}
export function OfficeHandoff({ api, brandId, id, version, refreshBalances, onLaunch }: Props) {
  const [plan, setPlan] = useState<OfficePlan>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [broker, setBroker] = useState(false);
  const [correct, setCorrect] = useState(''),
    [address, setAddress] = useState('');
  const alive = useRef(true),
    lock = useRef(false);
  const binding = { brandId, id, version };
  async function refresh() {
    const next = await api.call<OfficePlan>('gifts.officePlan', binding);
    if (alive.current) setPlan(next);
    return next;
  }
  useEffect(() => {
    alive.current = true;
    let active = true;
    api
      .call<OfficePlan>('gifts.officePlan', { brandId, id, version })
      .then((v) => {
        if (active) setPlan(v);
      })
      .catch(() => {
        if (active) setError('Funding details are unavailable. Refresh to try again.');
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [api, brandId, id, version]);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
      if (alive.current) {
        await refresh();
        await refreshBalances();
      }
    } catch (e) {
      if (alive.current) setError(e instanceof Error ? e.message : 'Gift handoff needs review.');
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function checkout() {
    if (!plan) return;
    void run(async () => {
      const p = await api.call<{ url: string | null }>('gifts.officeFund', {
        ...binding,
        expectedFace: plan.purchaseFace,
        operationKey: operationKey(),
      });
      if (!p.url || !alive.current) return;
      const url = new URL(p.url);
      if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password)
        throw Error('Check the existing purchase before retrying.');
      window.location.assign(url.href);
    });
  }
  function prepare(people: string[]) {
    const tab = window.open('about:blank', '_blank');
    if (!tab) {
      setError('Allow a new tab to prepare private print inserts.');
      return;
    }
    tab.opener = null;
    void run(async () => {
      try {
        const batch = await api.call<{ cards: OfficePrintCard[] }>('gifts.officePrint', {
          ...binding,
          people,
          operationKey: operationKey(),
        });
        if (alive.current && !tab.closed) printCards(tab, batch.cards);
        else tab.close();
      } catch (e) {
        tab.close();
        throw e;
      }
    });
  }
  const printable =
    plan?.recipients
      .filter((p) => p.method === 'print' && p.delivery === 'ready' && p.state === 'offered')
      .slice(0, 25) ?? [];
  return (
    <fieldset disabled={busy}>
      <legend>Funding and delivery</legend>
      {error && <p role="alert">{error}</p>}
      <button className="btn secondary" onClick={() => void run(async () => {})}>
        Refresh funding and delivery
      </button>
      {plan && !plan.campaignId && (
        <>
          <dl className="wg-balances">
            {Object.entries({
              'Gift value to reserve': plan.required,
              'Available gift credit': plan.available,
              'Additional credit needed': plan.shortfall,
              'Credit in this checkout': plan.purchaseFace,
              'Purchase fee': plan.fee,
              'Checkout total': plan.total,
            }).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{money(value)}</dd>
              </div>
            ))}
          </dl>
          {plan.purchaseFace > 0 && plan.shortfall > 0 && (
            <button className="btn" onClick={checkout}>
              {plan.purchaseId ? 'Resume checkout' : 'Buy gift credit'} · {money(plan.total)}
            </button>
          )}
          {plan.purchaseId && plan.shortfall > 0 && !plan.purchaseFace && (
            <p>
              The open checkout exceeds the current shortfall. Check its payment or expiry before starting
              another purchase.
            </p>
          )}
          {plan.purchaseId && (
            <button
              className="btn secondary"
              onClick={() =>
                void run(async () => {
                  await api.call('gifts.reconcile', {
                    brandId,
                    purchaseId: plan.purchaseId,
                    operationKey: operationKey(),
                  });
                })
              }
            >
              Check existing payment
            </button>
          )}
          {plan.brokerRequired && (
            <label>
              <input type="checkbox" checked={broker} onChange={(e) => setBroker(e.target.checked)} /> My
              broker approved these thank-you gifts
            </label>
          )}
          {!plan.eligible && <p>New gifts are on hold. Review workspace eligibility before launch.</p>}
          <button
            className="btn"
            disabled={!!plan.shortfall || !plan.eligible || (plan.brokerRequired && !broker)}
            onClick={() =>
              void run(async () => {
                await api.call('gifts.officeLaunch', {
                  ...binding,
                  brokerConfirmed: broker,
                  operationKey: operationKey(),
                });
                onLaunch();
              })
            }
          >
            Launch and reserve {money(plan.required)}
          </button>
        </>
      )}
      {plan?.campaignId && (
        <>
          <p>
            {money(plan.required)} in launched offers · {plan.recipients.length} teammates
          </p>
          {printable.length > 0 && (
            <button className="btn" onClick={() => prepare(printable.map((p) => p.id))}>
              Prepare {printable.length} print inserts
            </button>
          )}
          <ul>
            {plan.recipients.map((p) => (
              <li key={p.id}>
                <strong>{p.name}</strong> · {p.method} · {p.delivery} · {p.state}
                {p.state === 'offered' && p.method === 'print' && p.delivery === 'prepared' && (
                  <button className="btn secondary" onClick={() => prepare([p.id])}>
                    Reprint for {p.name}
                  </button>
                )}
                {p.state === 'offered' && p.method === 'email' && p.delivery !== 'accepted' && (
                  <button
                    className="btn secondary"
                    onClick={() =>
                      void run(async () => {
                        await api.call('gifts.officeEmail', {
                          ...binding,
                          personId: p.id,
                          operationKey: operationKey(),
                        });
                      })
                    }
                  >
                    Send or retry for {p.name}
                  </button>
                )}
                {p.state === 'offered' && ['ready', 'suppressed', 'failed'].includes(p.delivery) && (
                  <button
                    className="btn secondary"
                    onClick={() => {
                      setCorrect(p.id);
                      setAddress('');
                    }}
                  >
                    Correct delivery for {p.name}
                  </button>
                )}
                {correct === p.id && (
                  <div>
                    <label>
                      Private email for {p.name}
                      <input type="email" value={address} onChange={(e) => setAddress(e.target.value)} />
                    </label>
                    {(['print', 'email'] as const).map((method) => (
                      <button
                        key={method}
                        className="btn secondary"
                        disabled={method === 'email' && !address.trim()}
                        onClick={() =>
                          void run(async () => {
                            await api.call('gifts.officeChannel', {
                              ...binding,
                              personId: p.id,
                              expectedRevision: p.revision,
                              method,
                              ...(method === 'email' ? { email: address.trim() } : {}),
                              operationKey: operationKey(),
                            });
                            setCorrect('');
                          })
                        }
                      >
                        Use {method}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </fieldset>
  );
}
