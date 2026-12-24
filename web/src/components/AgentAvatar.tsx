import type { Agent, Provider } from '../api/types';

export const PROVIDER_LABEL: Record<Provider, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  grok: 'Grok CLI',
  grokbot: 'Grok Bot',
  gpt: 'GPT',
  mock: 'Mock',
};

function initials(name: string) {
  const parts = name.replace(/[^\p{L}\p{N}\s_-]+/gu, ' ').trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function Avatar({
  name,
  provider,
  kind = 'agent',
  size = 32,
}: {
  name: string;
  provider?: Provider | null;
  kind?: 'agent' | 'user' | 'system';
  size?: number;
}) {
  const color = kind === 'user' ? 'var(--t-provider-user)' : provider ? `var(--t-provider-${provider})` : 'var(--t-provider-mock)';
  return (
    <span className="avatar" aria-hidden="true" style={{ width: size, height: size, background: color, fontSize: size * 0.38 }}>
      {kind === 'system' ? '·' : initials(name)}
    </span>
  );
}

export function StatusDot({ agent }: { agent: Pick<Agent, 'status'> }) {
  return <span className={`status-dot status-${agent.status}`} aria-hidden="true" />;
}

export function statusText(a: Agent, roomId?: string): string {
  if (a.status === 'unavailable') return `Unavailable${a.statusReason ? `: ${a.statusReason}` : ''}`;
  if (a.status === 'busy') {
    if (roomId && a.busyRoomIds?.includes(roomId)) return 'Working here';
    return 'Busy in another room';
  }
  return 'Ready';
}
