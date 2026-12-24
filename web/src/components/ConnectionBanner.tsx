import type { ConnStatus } from '../state/roomState';

export function ConnectionBanner({ conn, loaded, error }: { conn: ConnStatus; loaded: boolean; error: string | null }) {
  if (conn === 'live' || conn === 'gone' || conn === 'closed') return null;
  if (!loaded && (conn === 'connecting' || conn === 'syncing')) return null; // the loading state covers it
  const text =
    conn === 'reconnecting'
      ? `Connection lost. Reconnecting…${error ? ` (${error})` : ''}`
      : conn === 'syncing'
        ? 'Catching up…'
        : 'Connecting…';
  return (
    <div className={`banner ${conn === 'reconnecting' ? 'banner-warn' : 'banner-info'}`} role="status">
      <span className="spinner" aria-hidden="true" />
      {text}
    </div>
  );
}
