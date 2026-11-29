import { useEffect, useState } from 'react';
import type { Brand } from '../shared/contracts.js';
import type { DeliveryView } from '../shared/customer-delivery.js';
import type { Api } from './api.js';
import { DeliveryOutcomes } from './DeliveryOutcomes.js';
import { CampaignResultSummary } from './CampaignResultSummary.js';

const pageSize = 25;

export function CampaignResults({ api, brands }: { api: Api; brands: Brand[] }) {
  const [selected, setSelected] = useState(brands[0]?.id);
  const brand = brands.find(item => item.id === selected) ?? brands[0];
  return <>
    <h1 className="page-heading">Campaign results</h1>
    {brands.length > 1 && <label>Sending brand
      <select value={brand?.id} onChange={event => setSelected(event.target.value)}>
        {brands.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>}
    {brand ? <BrandResults key={brand.id} api={api} brand={brand} /> : <p>No sending brand is available.</p>}
  </>;
}

function BrandResults({ api, brand }: { api: Api; brand: Brand }) {
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const [deliveries, setDeliveries] = useState<DeliveryView[]>([]);
  const [selected, setSelected] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const after = pages.at(-1);
  useEffect(() => {
    let current = true;
    setError('');
    setLoading(true);
    void api.call<DeliveryView[]>('delivery.list', { brandId: brand.id, purpose: 'broadcast', limit: pageSize + 1, ...(after ? { after } : {}) })
      .then(items => { if (current) setDeliveries(items); })
      .catch((reason: unknown) => { if (current) setError(reason instanceof Error ? reason.message : 'Campaign results could not be loaded.'); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [api, brand.id, after, revision]);
  const page = deliveries.slice(0, pageSize);
  const delivery = page.find(item => item.id === selected) ?? page[0];
  function turn(next: (string | null)[]) {
    setLoading(true);
    setSelected('');
    setPages(next);
  }
  return <>
    <section className="card campaign-results">
      <div className="actions"><h2>{brand.name}</h2>
        <button className="btn secondary" disabled={loading} onClick={() => setRevision(value => value + 1)}>Refresh results</button>
      </div>
      {loading ? <p role="status">Loading campaign results…</p> : error ? <p role="alert">{error}</p> : <>
        {delivery ? <label>Campaign delivery
          <select value={delivery.id} onChange={event => setSelected(event.target.value)}>
            {page.map(item => <option key={item.id} value={item.id}>{item.subject} · v{item.version} · {new Date(item.dueAt).toLocaleString()}</option>)}
          </select>
        </label> : <p>No reviewed broadcasts on this page.</p>}
        {(pages.length > 1 || deliveries.length > pageSize) && <nav className="actions" aria-label="Campaign history pages">
          <button className="btn secondary" disabled={pages.length === 1} onClick={() => turn(pages.slice(0, -1))}>Newer campaigns</button>
          <button className="btn secondary" disabled={deliveries.length <= pageSize} onClick={() => turn([...pages, page[pageSize - 1]!.id])}>Older campaigns</button>
        </nav>}
      </>}
    </section>
    {!loading && !error && delivery && <section className="card campaign-results">
      <CampaignResultSummary delivery={delivery} />
      <DeliveryOutcomes api={api} brandId={brand.id} deliveryId={delivery.id} ownerReport refreshKey={String(revision)} />
    </section>}
  </>;
}
