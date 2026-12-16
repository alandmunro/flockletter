import { useState } from 'react';

export type AudienceImportRow = { row: number; outcome: string; subscriberId?: string; updatedFields?: string[] };

export function AudienceImportResults({
  rows,
  disabled,
  onRequestConfirmation,
}: {
  rows: AudienceImportRow[];
  disabled: boolean;
  onRequestConfirmation: (id: string) => void;
}) {
  const [page, setPage] = useState(0);
  const pageSize = 50;
  const start = page * pageSize;
  const updatedCount=rows.filter(row=>row.updatedFields?.length).length;
  const counts = rows.reduce<Record<string, number>>((acc, row) => {
    acc[row.outcome] = (acc[row.outcome] ?? 0) + 1;
    return acc;
  }, {});

  if (!rows.length) {
    return (
      <div role="region" aria-label="Import results" tabIndex={0} style={{ overflowX: 'auto' }}>
        <p>No data rows to import.</p>
      </div>
    );
  }

  return (
    <div role="region" aria-label="Import results" tabIndex={0} style={{ overflowX: 'auto' }}>
      <p role="status">
        {Object.entries(counts)
          .map(([outcome, count]) => `${count} ${outcome.replaceAll('_', ' ')}`)
          .join(' · ')}
      </p>
      {updatedCount>0&&<p>{updatedCount} {updatedCount===1?'profile':'profiles'} updated</p>}
      <table>
        <thead>
          <tr>
            <th scope="col">CSV row</th>
            <th scope="col">Result</th>
            <th scope="col">Next step</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(start, start + pageSize).map((row) => (
            <tr key={row.row}>
              <td>{row.row}</td>
              <td>{row.outcome.replaceAll('_', ' ')}{row.updatedFields?.length ? ' · Profile updated' : ''}</td>
              <td>
                {row.subscriberId && ['pending_added', 'kept_pending'].includes(row.outcome) ? (
                  <button
                    className="btn secondary"
                    type="button"
                    disabled={disabled}
                    onClick={() => onRequestConfirmation(row.subscriberId!)}
                  >
                    Request confirmation
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > pageSize && (
        <nav aria-label="Import result pages" className="actions">
          <button type="button" className="btn secondary" disabled={!page} onClick={() => setPage(page - 1)}>Previous rows</button>
          <span role="status">Rows {start + 1}–{Math.min(rows.length, start + pageSize)} of {rows.length}</span>
          <button type="button" className="btn secondary" disabled={start + pageSize >= rows.length} onClick={() => setPage(page + 1)}>Next rows</button>
        </nav>
      )}
    </div>
  );
}
