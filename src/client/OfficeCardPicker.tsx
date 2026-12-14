import { useState } from 'react';
import { officeCollections, officeCardIds } from '../shared/office-catalog.js';
import type { OfficeProduct } from '../shared/office-gift-draft.js';

type Props = {
  catalog: OfficeProduct[];
  selected: string[];
  onChange: (ids: string[]) => void;
};

export function OfficeCardPicker({ catalog, selected, onChange }: Props) {
  const [query, setQuery] = useState('');
  const [collection, setCollection] = useState('All cards');
  const byId = new Map(catalog.map(p => [p.id, p]));
  const groups = {
    'All cards': catalog.map(p => p.id),
    ...officeCollections,
    Selected: selected,
  } as Record<string, string[]>;
  const matches = (groups[collection] ?? []).flatMap(id => {
    const p = byId.get(id);
    return p && p.name.toLowerCase().includes(query.trim().toLowerCase()) ? [p] : [];
  });

  return (
    <div className="office-picker">
      <div className="wg-actions">
        <label>Search gift cards
          <input type="search" value={query} placeholder="Retailer name"
            onChange={e => { setQuery(e.target.value); setCollection('All cards'); }} />
        </label>
        <label>Collection
          <select value={collection} onChange={e => { setCollection(e.target.value); setQuery(''); }}>
            {Object.entries(groups).map(([name, ids]) => (
              <option key={name} value={name}>{name} ({ids.filter(id => byId.has(id)).length})</option>
            ))}
          </select>
        </label>
      </div>
      <p role="status">{matches.length ? matches.length + ' eligible cards shown' : 'No matching cards.'}
        {selected.length >= 10 && ' Remove a card to select another.'}</p>
      <div className="office-card-grid">
        {matches.map(({ id, name }) => {
          const checked = selected.includes(id);
          return (
            <label key={id} className="office-product">
              {officeCardIds.has(id) && (
                <img src={'https://api.tremendous.com/product_images/' + id + '/card'}
                  alt="" loading="lazy" referrerPolicy="no-referrer"
                  onError={e => { e.currentTarget.hidden = true; }} />
              )}
              <span>
                <input type="checkbox" checked={checked} disabled={!checked && selected.length >= 10}
                  onChange={() => onChange(checked ? selected.filter(x => x !== id) : [...selected, id])} />
                {name}
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
