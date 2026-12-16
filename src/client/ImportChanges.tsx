import { useState } from 'react';
import type { ImportReview, ProfileChange } from '../shared/import-preview.js';

const labels = {
  new: 'New',
  update: 'Proposed update',
  unchanged: 'Unchanged',
  protected: 'Protected',
  conflict: 'Phone conflict',
  invalid: 'Invalid',
  duplicate: 'Duplicate',
};
const fields = {
  firstName: 'First name',
  lastName: 'Last name',
  phone: 'Phone',
  birthday: 'Birthday',
  anniversary: 'Anniversary',
};
function detail(item: ProfileChange) {
  if (item.action === 'conflict')
    return 'Check the number and identity separately. This row will be skipped.';
  if (item.action === 'protected') return 'Skipped to preserve existing contact choices.';
  if (item.reason) return item.reason.replaceAll('_', ' ');
  return (
    item.fields.map((field) => fields[field]).join(', ') ||
    (item.action === 'new' ? 'Email' : 'No profile changes')
  );
}
export function ImportChanges({
  review,
  selected,
  onChange,
}: {
  review: ImportReview;
  selected: number[];
  onChange: (rows: number[]) => void;
}) {
  const [filter, setFilter] = useState('all'),
    [page, setPage] = useState(0);
  const all = review.changes,
    updates = all.filter((x) => x.action === 'update');
  const visible = all.filter((x) => filter === 'all' || x.action === filter);
  const size = 25,
    first = page * size;
  const counts = new Map<string, number>();
  for (const c of all) counts.set(c.action, (counts.get(c.action) ?? 0) + 1);
  return (
    <section className="import-changes" aria-label="Profile changes">
      <h4>Review contact changes</h4>
      <p>
        New contacts are added up to your plan limit. Existing profiles change only on selected rows. Blank
        fields keep their saved values.
      </p>
      <p>
        {updates.length} proposed {updates.length === 1 ? 'update' : 'updates'} ·{' '}
        {counts.get('conflict') ?? 0} phone {counts.get('conflict') === 1 ? 'conflict' : 'conflicts'} ·{' '}
        {counts.get('protected') ?? 0} protected
      </p>
      {updates.length > 0 && (
        <div className="actions">
          {updates.length > 1 && (
            <>
              <button
                type="button"
                className="btn secondary"
                onClick={() => onChange(updates.map((x) => x.row))}
              >
                Select all {updates.length} updates
              </button>
              <button
                type="button"
                className="btn secondary"
                disabled={!selected.length}
                onClick={() => onChange([])}
              >
                Clear updates
              </button>
            </>
          )}
          <strong aria-live="polite">{selected.length} selected</strong>
        </div>
      )}
      <label>
        Show import rows
        <select
          value={filter}
          onChange={(e) => {
            setFilter(e.target.value);
            setPage(0);
          }}
        >
          <option value="all">All rows ({all.length})</option>
          {Object.entries(labels).map(
            ([key, label]) =>
              counts.has(key) && (
                <option key={key} value={key}>
                  {label} ({counts.get(key)})
                </option>
              ),
          )}
        </select>
      </label>
      <div className="import-changes-table" tabIndex={0} role="region" aria-label="Rows by CSV number">
        <table>
          <thead>
            <tr>
              <th scope="col">Row</th>
              <th scope="col">Action</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {visible.slice(first, first + size).map((x) => (
              <tr key={x.row}>
                <th scope="row">{x.row}</th>
                <td>
                  {x.action === 'update' ? (
                    <label>
                      <input
                        type="checkbox"
                        aria-label={'Update profile on row ' + x.row}
                        checked={selected.includes(x.row)}
                        onChange={(e) =>
                          onChange(
                            e.target.checked ? [...selected, x.row] : selected.filter((row) => row !== x.row),
                          )
                        }
                      />{' '}
                      Update
                    </label>
                  ) : (
                    labels[x.action]
                  )}
                </td>
                <td>{detail(x)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {visible.length > size && (
        <div className="actions">
          <button className="btn secondary" type="button" disabled={!page} onClick={() => setPage(page - 1)}>
            Previous rows
          </button>
          <span>
            {first + 1}–{Math.min(first + size, visible.length)} of {visible.length}
          </span>
          <button
            className="btn secondary"
            type="button"
            disabled={first + size >= visible.length}
            onClick={() => setPage(page + 1)}
          >
            Next rows
          </button>
        </div>
      )}
    </section>
  );
}
