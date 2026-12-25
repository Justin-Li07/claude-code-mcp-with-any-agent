import type { AppState } from '../state/appController';
import { go } from '../state/hooks';
import { LogoMark } from './Logo';
import { Avatar, StatusDot, statusText } from './AgentAvatar';
import { SafeName } from '../lib/safeText';

export function Home({ app, onNewRoom }: { app: AppState; onNewRoom: () => void }) {
  const agents = app.agents.filter((a) => !a.teamRoomId);
  return (
    <main className="home" aria-labelledby="home-title">
      <div className="home-hero">
        <LogoMark size={56} />
        <h1 id="home-title">Tessera</h1>
        <p className="muted">One table for all your agents. Start a room on a project and let them work it out together.</p>
        <div className="home-actions">
          <button type="button" className="btn btn-primary" onClick={onNewRoom}>
            New room
          </button>
          <button type="button" className="btn" onClick={() => go({ name: 'agents' })}>
            Manage agents
          </button>
        </div>
      </div>
      {app.loaded && agents.length > 0 && (
        <section className="home-agents" aria-labelledby="home-agents-h">
          <h2 id="home-agents-h">Your agents</h2>
          <ul>
            {agents.map((a) => (
              <li key={a.id}>
                <Avatar name={a.name} provider={a.provider} size={28} />
                <span className="home-agent-name">
                  <SafeName text={a.name} /> <code>@{a.id}</code>
                </span>
                <StatusDot agent={a} />
                <span className="muted home-agent-status">{statusText(a)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
