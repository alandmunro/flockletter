import type { ReviewInsights as Insights } from '../shared/customer-delivery.js';

const numFmt = new Intl.NumberFormat();
const fmt = (n: number) => numFmt.format(n === 0 ? 0 : n);
const fmtDelta = (n: number) => (n > 0 ? `+${fmt(n)}` : fmt(n));

const Stats = ({ items }: { items: ReadonlyArray<readonly [string, string]> }) => (
  <dl className="review-insights__stats">
    {items.map(([label, value]) => (
      <div key={label} className="review-insights__stat">
        <dt className="review-insights__label">{label}</dt>
        <dd className="review-insights__value">{value}</dd>
      </div>
    ))}
  </dl>
);

export function ReviewInsights({ insights }: { insights: Insights }) {
  const { comparison, changes, overlap } = insights;
  const changedFields = changes?.map((field) => field.trim()).filter(Boolean);
  const delta = comparison ? comparison.current - comparison.previous : 0;
  const unchanged = !!comparison && comparison.added === 0 && comparison.removed === 0 && delta === 0;
  const comparisonSummary = unchanged
    ? 'The eligible audience is unchanged.'
    : `The eligible audience changed by ${fmtDelta(delta)} since the last comparable approval.`;
  return (
    <aside className="review-insights" aria-label="Newsletter review">
      <section className="review-insights__section" aria-label="Audience changes">
        <h3 className="review-insights__section-title">Audience changes</h3>
        {comparison ? (
          <>
            <p className="review-insights__summary">{comparisonSummary}</p>
            <Stats
              items={[
                ['Last approved send', fmt(comparison.previous)],
                ['Current eligible', fmt(comparison.current)],
                ['Added', fmt(comparison.added)],
                ['Removed', fmt(comparison.removed)],
              ]}
            />
          </>
        ) : (
          <p className="review-insights__fallback">No prior approval for this audience yet.</p>
        )}
      </section>
      <section className="review-insights__section" aria-label="Changed fields">
        <h3 className="review-insights__section-title">Changes since the previous review</h3>
        {changedFields === undefined ? (
          <p className="review-insights__fallback">This is the first comparable review of this campaign.</p>
        ) : changedFields.length === 0 ? (
          <p className="review-insights__summary">No fields changed.</p>
        ) : (
          <ul className="review-insights__list">
            {changedFields.map((field, i) => (
              <li key={`${field}-${i}`} className="review-insights__list-item">
                {field}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section
        className="review-insights__section"
        data-overlap={Boolean(overlap?.unique)}
        aria-label="Same-day schedule overlap"
      >
        <h3 className="review-insights__section-title">Same-day schedule overlap</h3>
        {overlap === undefined ? (
          <p className="review-insights__fallback">
            Same-day campaign and greeting overlap data is unavailable.
          </p>
        ) : overlap.unique === 0 ? (
          <p className="review-insights__summary">
            No other campaigns or greetings scheduled for these contacts that day.
          </p>
        ) : (
          <>
            <p className="review-insights__summary">
              {fmt(overlap.unique)} eligible {overlap.unique === 1 ? 'person is' : 'people are'} also
              scheduled for a campaign or greeting on the same local day. Each person is counted once.
            </p>
            <Stats
              items={[
                ['Other campaigns', fmt(overlap.campaigns)],
                ['Greetings', fmt(overlap.greetings)],
              ]}
            />
          </>
        )}
      </section>
    </aside>
  );
}
