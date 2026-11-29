import { useId } from 'react';
import type { DeliveryView } from '../shared/customer-delivery.js';

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export function CampaignResultSummary({ delivery }: { delivery: DeliveryView }) {
  const headingId = useId();
  const captured = delivery.mode === 'capture';
  const counts: [string, number][] = [
    ['Selected at review', delivery.selected],
    ['Excluded at review', delivery.excluded],
    [captured ? 'Captured submissions' : 'Accepted by provider', delivery.accepted],
    [captured ? 'Simulated deliveries' : 'Reported delivered', delivery.delivered],
    ['Hard bounces', delivery.hardBounced],
    ['Spam complaints', delivery.complained],
    ['In progress', delivery.pending + delivery.preparing + delivery.submitting],
    ['Outcome unknown', delivery.uncertain],
    ['Rejected', delivery.rejected],
    ['Skipped or cancelled', delivery.skipped],
  ];
  return <section aria-labelledby={headingId}>
    <h2 id={headingId}>{delivery.subject}</h2>
    <p>Version {delivery.version} · {delivery.state.replaceAll('_', ' ')} · Scheduled for{' '}
      <time dateTime={delivery.dueAt}>{dateFormatter.format(new Date(delivery.dueAt))}</time>
    </p>
    {captured && <p className="notice">Capture exercise. These results come from simulated delivery.</p>}
    <dl className="audience-counts" aria-label="Campaign recipient counts">
      {counts.map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}
    </dl>
  </section>;
}
