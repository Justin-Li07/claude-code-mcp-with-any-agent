import type { Agent, Message } from '../api/types';
import { Avatar, PROVIDER_LABEL, StatusDot, statusText } from './AgentAvatar';
import { AgentNotes } from '../features/slots';
import { SafeName, isolateName, reveal } from '../lib/safeText';

/** The room's agents with their live status. `writing`: each agent's reply in progress here. Unavailable agents show the reason in words. */
export function AgentStrip({ agents, roomId, writing = {} }: { agents: Agent[]; roomId: string; writing?: Record<string, Message> }) {
  if (agents.length === 0) return null;
  return (
    <ul className="agent-strip" aria-label="Agents in this room">
      {agents.map((a) => {
        const st = statusText(a, roomId);
        return (
          <li key={a.id} className={`agent-chip agent-${a.status}`} title={`${isolateName(a.name)} (@${a.id}) · ${PROVIDER_LABEL[a.provider]}${a.model ? ' · ' + a.model : ''} · ${st}`}>
            <Avatar name={a.name} provider={a.provider} size={20} />
            <span className="agent-chip-name">
              <SafeName text={a.name} />
            </span>
            <code className="agent-chip-id">@{a.id}</code>
            <StatusDot agent={a} />
            <span className="sr-only">{st}</span>
            <AgentNotes agent={a} message={writing[a.id] ?? null} />
          </li>
        );
      })}
    </ul>
  );
}

/** Plain list of unavailable agents with reasons, shown under the header. */
export function UnavailableNotice({ agents }: { agents: Agent[] }) {
  const down = agents.filter((a) => a.status === 'unavailable');
  if (down.length === 0) return null;
  return (
    <div className="banner banner-muted" role="note">
      <ul className="unavailable-list">
        {down.map((a) => (
          <li key={a.id}>
            <strong>
              <SafeName text={a.name} />
            </strong>{' '}
            <code>@{a.id}</code> is unavailable{a.statusReason ? `: ${reveal(a.statusReason)}` : '.'}
          </li>
        ))}
      </ul>
    </div>
  );
}
