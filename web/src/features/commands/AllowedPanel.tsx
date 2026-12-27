import { useCallback, useEffect, useRef, useState } from 'react';
import type { Agent, Room } from '../../api/types';
import { Safe, SafeName } from '../../lib/safeText';
import { formatTime } from '../../lib/time';
import { useStore } from '../../state/hooks';
import type { CommandsPart } from './Commands';
import { CommandText } from './CommandText';
import { NoCardNotes } from './NoCardNotes';
import type { AllowedCommand } from './types';

/** The side panel: what may run here without asking, and a button to take each one back. */
export function AllowedPanel({ part, agents }: { part: CommandsPart; room: Room; agents: Record<string, Agent> }) {
  const { hub, roomId } = part;
  const { rules } = useStore(hub.store);
  const [list, setList] = useState<AllowedCommand[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const head = useRef<HTMLHeadingElement>(null);
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = await hub.allowed(roomId);
      if (mine !== turn.current) return;
      setList(next ?? []);
      setError(null);
    } catch {
      if (mine === turn.current) setError('The list could not be loaded.');
    }
  }, [hub, roomId]);

  useEffect(() => {
    void load();
    return () => void turn.current++;
  }, [load, rules]);

  const takeBack = async (c: AllowedCommand) => {
    setBusy(c.id);
    setSaid('');
    try {
      await hub.takeBack(roomId, c.id);
      setList((l) => l?.filter((x) => x.id !== c.id) ?? null);
      setError(null);
      setSaid('Taken back. The agent has to ask again.');
      head.current?.focus();
      await load();
    } catch {
      setError('It could not be taken back, so it is still allowed. Try again.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="room-panel-body cmd-panel">
      <section>
        <h3 ref={head} tabIndex={-1} className="cmd-title">
          Allowed in this room without asking
        </h3>
        <p className="muted cmd-note">
          Each one covers only this exact text, in this folder, from this agent. All of them end when Tessera restarts, and none applies in away mode.
        </p>
        <p className="cmd-note cmd-note-warn">
          A command such as npm test runs files in the project. The agent can change those files, so it may do something else each time.
        </p>
        {error && (
          <p className="error-text" role="alert">
            {error}{' '}
            <button type="button" className="btn btn-sm" onClick={() => void load()}>
              Load again
            </button>
          </p>
        )}
        <p className="cmd-status" role="status">
          {said}
        </p>
        {list === null && !error && <p className="muted">Loading…</p>}
        {list?.length === 0 && <p>None.</p>}
        <ul className="cmd-allowed">
          {list?.map((c, i) => (
            <li key={c.id}>
              <CommandText command={c.command} label={`Allowed command ${i + 1}`} small />
              <p className="cmd-note">
                <SafeName text={agents[c.agentId]?.name ?? c.agentId} /> in{' '}
                <code>
                  <Safe text={c.cwd} />
                </code>
                {formatTime(c.createdAt) && `, since ${formatTime(c.createdAt)}`}
              </p>
              <button type="button" className="btn btn-sm" disabled={busy !== null} aria-label={`Take back allowed command ${i + 1}`} onClick={() => void takeBack(c)}>
                {busy === c.id ? 'Taking back…' : 'Take back'}
              </button>
            </li>
          ))}
        </ul>
        <p className="muted cmd-note">Taking one back does not stop a command that already runs. To stop the agent, press Stop.</p>
      </section>
      <section>
        <h3 className="cmd-title">What runs without a card</h3>
        <NoCardNotes />
      </section>
    </div>
  );
}
