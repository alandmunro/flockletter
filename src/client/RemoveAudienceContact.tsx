import { useId, useRef, useState } from 'react';
import { operationKey, type Api } from './api.js';

type Props = {
  api: Api; brandId: string; id: string; kind: 'subscriber' | 'phone'; label: string; onRemoved: () => void;
};

export function RemoveAudienceContact({ api, brandId, id, kind, label, onRemoved }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [key] = useState(operationKey);
  const inFlight = useRef(false);
  const help = useId();
  async function remove() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await api.call('audience.removeContact', { brandId, id, kind, operationKey: key });
      onRemoved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Removal failed. Please retry.');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  if (!confirming) return <button className="btn secondary" onClick={() => setConfirming(true)}>Remove from contacts</button>;
  return <div className="unsubscribe-review">
    <p id={help}>Permanently remove <strong>{label}</strong> from this brand’s contacts?
      {' '}{kind === 'subscriber'
        ? 'This stops marketing email and removes their saved dates. Suppression and campaign history are retained. Separate text subscriptions keep their current status.'
        : 'This clears their dates for this brand and stops any active text subscription for this company and phone number.'}</p>
    {error && <p role="alert">{error}</p>}
    <div className="actions">
      <button className="btn danger" disabled={busy} aria-describedby={help} onClick={() => void remove()}>Permanently remove contact</button>
      <button className="btn secondary" disabled={busy} onClick={() => { setConfirming(false); setError(''); }}>Cancel</button>
    </div>
  </div>;
}
