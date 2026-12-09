import { OfficeHandoff } from './OfficeHandoff.js';
import { useRef, useState } from 'react';
import { parseDollars } from './gift-amount.js';
import { operationKey } from './api.js';
import type { WorkspaceGiftCommand } from '../shared/workspace-gifts.js';
import {
  draftWordingIssue,
  officeRosterLimit,
  readOfficeRoster,
  rosterIssues,
  repeatedNameIssue,
  type DraftSummary,
  type OfficeDraft,
  type OfficePerson,
  type OfficeProduct,
  type SavedOfficeDraft,
} from '../shared/office-gift-draft.js';

type Props = {
  api: { call<T>(name: WorkspaceGiftCommand, input: unknown): Promise<T> };
  brandId: string;
  refreshBalances:()=>Promise<void>;
};
type Review = { version: number; issues: string[]; products: OfficeProduct[] };
const blank = (): OfficeDraft => ({
  title: '',
  sender: '',
  note: '',
  face: 5000,
  days: 30,
  products: [],
  people: [],
});
const person = (): OfficePerson => ({
  id: crypto.randomUUID(),
  name: '',
  method: 'print',
  email: '',
  distinctName: false,
});

export function OfficeGiftPreparation({ api, brandId, refreshBalances }: Props) {
  const [summaries, setSummaries] = useState<DraftSummary[]>();
  const [draft, setDraft] = useState<OfficeDraft>(blank);
  const [id, setId] = useState(() => crypto.randomUUID() as string);
  const [version, setVersion] = useState(0);
  const [amount, setAmount] = useState('50.00');
  const [catalog, setCatalog] = useState<OfficeProduct[]>();
  const [review, setReview] = useState<Review>();
  const [launched,setLaunched] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState('Print insert');
  const lock = useRef(false);
  const retry = useRef<{ signature: string; key: string } | null>(null);
  const issues = rosterIssues(draft.people);

  async function run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to complete the request.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function change(patch: Partial<OfficeDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setReview(undefined);
    setNotice('');
    setDirty(true);
  }
  function load(saved?: SavedOfficeDraft) {
    const content = saved?.content ?? blank();
    setId(saved?.id ?? crypto.randomUUID());
    setVersion(saved?.version ?? 0);
    setLaunched(Boolean(saved?.campaignId));
    setDraft(content);
    setAmount((content.face / 100).toFixed(2));
    setCatalog(undefined);
    setReview(undefined);
    setDirty(false);
    retry.current = null;
  }
  async function open(id: string) {
    if (dirty && !window.confirm('Discard the unsaved changes to this draft?')) return;
    load(id ? await api.call<SavedOfficeDraft>('gifts.officeDraft', { brandId, id }) : undefined);
  }
  function editPerson(id: string, patch: Partial<OfficePerson>) {
    change({
      people: draft.people.map((p) => (p.id === id ? { ...p, ...patch } : p)),
    });
  }
  async function save() {
    const wording = draftWordingIssue(draft);
    if (wording) throw Error(wording);
    if (!draft.title.trim() || !draft.face) throw Error('Enter a campaign title and a valid USD amount.');
    const input = { brandId, id, version, content: draft };
    const signature = JSON.stringify(input);
    if (retry.current?.signature !== signature) retry.current = { signature, key: operationKey() };
    const result = await api.call<{ version: number }>('gifts.saveOfficeDraft', {
      ...input,
      operationKey: retry.current.key,
    });
    setVersion(result.version);
    retry.current = null;
    setDirty(false);
    setSummaries((current) => [
      { id, title: draft.title.trim(), version: result.version },
      ...(current ?? []).filter((x) => x.id !== id),
    ]);
    setNotice('Draft saved.');
  }
  return (
    <section className="wg-card office-prep" aria-label="Office gift preparation">
      <h2>Office gift drafts</h2>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {summaries === undefined ? (
        <button
          className="btn secondary"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const result = await api.call<{ drafts: DraftSummary[] }>('gifts.officeDrafts', { brandId });
              setSummaries(result.drafts);
            })
          }
        >
          Prepare an office gift
        </button>
      ) : (
        <fieldset disabled={busy}>
          <legend>Prepare a one-time office gift</legend>
          {summaries.length > 0 && (
            <label className="wg-field">
              Saved office drafts
              <select value={version ? id : ''} onChange={(e) => void run(() => open(e.target.value))}>
                <option value="">New office gift</option>
                {summaries.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <fieldset disabled={launched}><legend>{launched?'Launched campaign terms':'Campaign details'}</legend>
          <label className="wg-field">
            Office campaign title
            <input value={draft.title} maxLength={100} onChange={(e) => change({ title: e.target.value })} />
          </label>
          <label className="wg-field">
            Sender display name
            <input
              value={draft.sender}
              maxLength={120}
              onChange={(e) => change({ sender: e.target.value })}
            />
          </label>
          <label className="wg-field">
            Thank-you note
            <textarea
              value={draft.note}
              maxLength={600}
              rows={3}
              onChange={(e) => change({ note: e.target.value })}
            />
          </label>
          <fieldset>
            <legend>Preview with sample data</legend>
            <label className="wg-field">
              Preview format
              <select value={preview} onChange={(e) => setPreview(e.target.value)}>
                {['Print insert', 'Private email', 'Recipient welcome'].map((label) => (
                  <option key={label}>{label}</option>
                ))}
              </select>
            </label>
            <div className="office-preview">
              {preview === 'Private email' && <small>To: teammate@example.test</small>}
              <h3>
                {preview === 'Print insert'
                  ? 'For Maya'
                  : preview === 'Private email'
                    ? 'A gift for you, Maya'
                    : 'Welcome, Maya'}
              </h3>
              <p>{draft.note || 'Your thank-you note'}</p>
              <p>— {draft.sender || 'Your name'}</p>
              <small>
                {preview === 'Print insert'
                  ? 'Personal invitation inside'
                  : preview === 'Private email'
                    ? 'View your personal invitation'
                    : 'Your gift'}{' '}
                · Sample preview
              </small>
            </div>
          </fieldset>
          <fieldset>
            <legend>Private staff list</legend>
            <p>
              {draft.people.length} teammates · {draft.people.filter((p) => p.method === 'print').length}{' '}
              print · {draft.people.filter((p) => p.method === 'email').length} email
            </p>
            <label className="wg-field">
              Import staff CSV{' '}
              <small>Use name, method and email columns. Choose print or email for each row.</small>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file)
                    void run(async () => {
                      if (file.size > 1024 * 1024) throw Error('Choose a CSV file of 1 MiB or less.');
                      const people = [
                        ...draft.people,
                        ...readOfficeRoster(new Uint8Array(await file.arrayBuffer())),
                      ];
                      if (people.length > officeRosterLimit) throw Error('Use at most 1,000 teammates.');
                      change({ people });
                      setNotice('Staff list imported. Review the entries before saving.');
                    });
                }}
              />
            </label>
            {draft.people.map((p, index) => (
              <fieldset key={p.id}>
                <legend>Teammate {index + 1}</legend>
                <label className="wg-field">
                  Name
                  <input
                    value={p.name}
                    maxLength={120}
                    onChange={(e) =>
                      editPerson(p.id, {
                        name: e.target.value,
                        distinctName: false,
                      })
                    }
                  />
                </label>
                <label className="wg-field">
                  Delivery method
                  <select
                    value={p.method}
                    onChange={(e) => {
                      const method = e.target.value === 'email' ? 'email' : 'print';
                      editPerson(p.id, {
                        method,
                        email: method === 'print' ? '' : p.email,
                      });
                    }}
                  >
                    <option value="print">Print</option>
                    <option value="email">Email</option>
                  </select>
                </label>
                {p.method === 'email' && (
                  <label className="wg-field">
                    Private email address
                    <input
                      type="email"
                      value={p.email}
                      maxLength={254}
                      onChange={(e) => editPerson(p.id, { email: e.target.value })}
                    />
                  </label>
                )}
                {issues[index]?.map((issue) => (
                  <p key={issue}>{issue}</p>
                ))}
                {(issues[index]?.includes(repeatedNameIssue) || p.distinctName) && (
                  <label>
                    <input
                      type="checkbox"
                      checked={p.distinctName}
                      onChange={(e) => editPerson(p.id, { distinctName: e.target.checked })}
                    />{' '}
                    I verified this is a distinct teammate
                  </label>
                )}
                <button
                  className="btn secondary"
                  onClick={() =>
                    change({
                      people: draft.people.filter((other) => other.id !== p.id),
                    })
                  }
                >
                  Remove teammate {index + 1}
                </button>
              </fieldset>
            ))}
            <button
              className="btn secondary"
              disabled={draft.people.length >= officeRosterLimit}
              onClick={() => change({ people: [...draft.people, person()] })}
            >
              Add teammate
            </button>
          </fieldset>
          <fieldset>
            <legend>Gift card choices</legend>
            <label className="wg-field">
              Amount per teammate (USD)
              <input
                inputMode="decimal"
                value={amount}
                onChange={(e) => {
                  const next = parseDollars(e.target.value);
                  setAmount(e.target.value);
                  if (next !== draft.face) {
                    setCatalog(undefined);
                    change({ face: next, products: [] });
                  }
                }}
              />
            </label>
            <label className="wg-field">
              Claim window
              <select
                value={draft.days}
                onChange={(e) =>
                  change({
                    days: Number(e.target.value) as OfficeDraft['days'],
                  })
                }
              >
                {[15, 30, 60].map((n) => (
                  <option value={n} key={n}>
                    {n} days
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn secondary"
              disabled={!draft.face}
              onClick={() =>
                void run(async () => {
                  const result = await api.call<{ products: OfficeProduct[] }>('gifts.catalog', {
                    brandId,
                    face: draft.face,
                  });
                  setCatalog(result.products);
                  setReview(undefined);
                })
              }
            >
              Load eligible gift cards
            </button>
            <p>{draft.products.length} selected · Choose one or five to ten.</p>
            {catalog?.length === 0 && <p>No cards are available for this amount.</p>}
            {catalog?.map((p) => (
              <label key={p.id} className="office-product">
                <input
                  type="checkbox"
                  checked={draft.products.includes(p.id)}
                  disabled={draft.products.length >= 10 && !draft.products.includes(p.id)}
                  onChange={() =>
                    change({
                      products: draft.products.includes(p.id)
                        ? draft.products.filter((id) => id !== p.id)
                        : [...draft.products, p.id],
                    })
                  }
                />
                {p.name}
              </label>
            ))}
            {draft.products
              .filter((id) => !catalog?.some((p) => p.id === id))
              .map((id) => (
                <button
                  className="btn secondary"
                  key={id}
                  onClick={() => change({ products: draft.products.filter((p) => p !== id) })}
                >
                  Remove {catalog ? 'unavailable ' : ''}card {id}
                </button>
              ))}
          </fieldset>
          <div className="wg-actions">
            <button className="btn" onClick={() => void run(save)}>
              Save office draft
            </button>
            {version > 0 && (
              <button className="btn secondary" onClick={() => void run(() => open(id))}>
                Reopen saved version
              </button>
            )}
            <button
              className="btn secondary"
              disabled={!version || dirty}
              onClick={() =>
                void run(async () => {
                  setReview(undefined);
                  setReview(
                    await api.call<Review>('gifts.reviewOfficeDraft', {
                      brandId,
                      id,
                      version,
                    }),
                  );
                })
              }
            >
              Review saved draft
            </button>
          </div>
          </fieldset>
          {review && (
            <div role="status">
              <h3>{review.issues.length ? 'Needs review' : 'Ready for funding review'}</h3>
              <p>
                {draft.people.length} teammates · ${(draft.face / 100).toFixed(2)} each · {draft.days} days
              </p>
              <p>{review.products.map((p) => p.name).join(', ')}</p>
              {review.issues.map((issue) => (
                <p key={issue}>{issue}</p>
              ))}
            </div>
          )}
          {!dirty && (launched || (review && !review.issues.length)) && <OfficeHandoff key={id+':'+version} api={api} brandId={brandId} id={id} version={version} refreshBalances={refreshBalances} onLaunch={()=>setLaunched(true)}/>}
        </fieldset>
      )}
    </section>
  );
}
