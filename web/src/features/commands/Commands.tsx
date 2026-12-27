import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Agent, Message, Room } from '../../api/types';
import { isolateName, SafeName } from '../../lib/safeText';
import { routeHash, ServicesContext, useAppState, useStore } from '../../state/hooks';
import { useNow } from '../afk/parts';
import type { RoomPart } from '../feature';
import { CommandCard } from './CommandCard';
import { waiting, results, type CommandHub, type Entry } from './commandHub';
import { CommandText } from './CommandText';
import { useCommands } from './hooks';
import { RESULT_MS, resultText } from './words';
import './commands.css';

export interface CommandsPart extends RoomPart {
  roomId: string;
  hub: CommandHub;
}

const commands = (n: number) => (n === 1 ? '1 command' : `${n} commands`);

/** Everything about commands above the message box: results, the card on show, and a line for other rooms. */
export function CommandsAbove({ part, room, agents }: { part: CommandsPart; room: Room; agents: Record<string, Agent> }) {
  const { hub, s } = useCommands();
  const [chosen, setChosen] = useState<string | null>(null);
  const here = waiting(s, part.roomId);
  const elsewhere = waiting(s).filter((e) => e.request.roomId !== part.roomId);
  const ended = results(s, part.roomId);
  const failed = s.failed && room.commands === 'ask';
  if (here.length === 0 && elsewhere.length === 0 && ended.length === 0 && !failed) return null;

  // One card at a time, so there is never a second Allow button near the pointer.
  const at = Math.max(
    0,
    here.findIndex((e) => e.request.id === chosen),
  );
  const current = here[at];
  return (
    <div className="cmd">
      <Announcer hub={hub} here={here} elsewhere={elsewhere} agents={agents} />
      {/* The card comes first, so its buttons are in view even in a small window. */}
      {here.length > 1 && (
        <div className="cmd-line cmd-line-pager" role="group" aria-label="Waiting commands">
          <span>
            <strong>
              {here.length} commands wait here
            </strong>
            , this is {at + 1}
          </span>
          <span className="cmd-pager">
            <button type="button" className="btn btn-sm" disabled={at === 0} onClick={() => setChosen(here[at - 1].request.id)}>
              Previous
            </button>
            <button type="button" className="btn btn-sm" disabled={at === here.length - 1} onClick={() => setChosen(here[at + 1].request.id)}>
              Next
            </button>
          </span>
        </div>
      )}
      {current && <CommandCard key={current.request.id} entry={current} agent={agents[current.request.agentId]} hub={hub} />}
      {failed && (
        <div className="cmd-line" role="note">
          <span>Tessera could not check whether a command waits for you. It keeps trying.</span>
          <button type="button" className="btn btn-sm" onClick={() => void hub.refresh()}>
            Try now
          </button>
        </div>
      )}
      {elsewhere.length > 0 && <Elsewhere entries={elsewhere} />}
      {ended.slice(0, 2).map((e) => (
        <Result key={e.request.id} entry={e} hub={hub} />
      ))}
    </div>
  );
}

/** Says once that a request came. The text is set a moment after the region exists, or screen readers miss it. */
function Announcer({ hub, here, elsewhere, agents }: { hub: CommandHub; here: Entry[]; elsewhere: Entry[]; agents: Record<string, Agent> }) {
  const [said, setSaid] = useState({ n: 0, text: '' });
  const data = useRef({ here, elsewhere, agents });
  data.current = { here, elsewhere, agents };
  const ids = [...here, ...elsewhere].map((e) => e.request.id).join(' ');
  useEffect(() => {
    const t = setTimeout(() => {
      const d = data.current;
      const fresh = (list: Entry[]) => list.filter((e) => !hub.announced.has(e.request.id));
      const mine = fresh(d.here);
      const others = fresh(d.elsewhere);
      if (mine.length + others.length === 0) return;
      for (const e of [...mine, ...others]) hub.announced.add(e.request.id);
      const parts: string[] = [];
      if (mine.length === 1) {
        const id = mine[0].request.agentId;
        parts.push(`${isolateName(d.agents[id]?.name ?? id)} wants to run a command and waits for your answer.`);
      } else if (mine.length > 1) parts.push(`${mine.length} new commands wait for your answer.`);
      if (others.length > 0) parts.push(`${commands(others.length)} ${others.length === 1 ? 'waits' : 'wait'} for your answer in another room.`);
      if (d.here.length > mine.length && mine.length > 0) parts.push(`${d.here.length} wait in this room.`);
      setSaid((x) => ({ n: x.n + 1, text: parts.join(' ') }));
    }, 150);
    return () => clearTimeout(t);
  }, [ids, hub]);
  return (
    <div className="sr-only" role="status" data-testid="command-announcer">
      {said.text && <span key={said.n}>{said.text}</span>}
    </div>
  );
}

function Elsewhere({ entries }: { entries: Entry[] }) {
  const { rooms } = useAppState();
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.request.roomId, (counts.get(e.request.roomId) ?? 0) + 1);
  return (
    <div className="cmd-line" role="note">
      <span>
        {commands(entries.length)} {entries.length === 1 ? 'waits' : 'wait'} for you in{' '}
        {[...counts].map(([id, n], i) => {
          const name = rooms.find((r) => r.id === id)?.name;
          return (
            <span key={id}>
              {i > 0 && ', '}
              <a href={routeHash({ name: 'room', roomId: id })}>{name ? <SafeName text={name} /> : 'another room'}</a>
              {counts.size > 1 && ` (${n})`}
            </span>
          );
        })}
        .
      </span>
    </div>
  );
}

function Result({ entry, hub }: { entry: Entry; hub: CommandHub }) {
  const { title, detail, tone } = resultText(entry);
  const id = entry.request.id;
  const el = useRef<HTMLDivElement>(null);
  const now = useNow(5000);
  const answered = !entry.gone && entry.request.status !== 'expired' && !entry.refused;
  const old = answered && entry.settledAt !== null && now - entry.settledAt > RESULT_MS;
  useLayoutEffect(() => {
    if (hub.focusResult === id) el.current?.focus();
  }, [hub, id]);
  useEffect(() => {
    if (old && !el.current?.contains(document.activeElement)) hub.hide(id);
  }, [old, now, hub, id]);
  return (
    <div ref={el} className={`cmd-result cmd-result-${tone}`} tabIndex={-1} role="group" aria-label={`${title}. ${detail}`} data-testid="command-result">
      <p>
        <strong>{title}.</strong> {detail}
        {entry.error && ` ${entry.error}`}
      </p>
      <CommandText command={entry.request.command} label="The command" small />
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => hub.hide(id)}>
        Hide
      </button>
    </div>
  );
}

/** In the agent's chip: it waits for the owner, so it is not working. */
export function WaitingAgent({ part, agent }: { part: CommandsPart; agent: Agent }) {
  const s = useStore(part.hub.store);
  if (!waiting(s, part.roomId).some((e) => e.request.agentId === agent.id)) return null;
  return <span className="cmd-chip">waiting for you</span>;
}

/** Under the reply that cannot go on without an answer. */
export function WaitingMessage({ part, message }: { part: CommandsPart; message: Message }) {
  const s = useStore(part.hub.store);
  if (message.status !== 'streaming' || !waiting(s, part.roomId).some((e) => e.request.messageId === message.id)) return null;
  return <p className="cmd-under">Waiting for you: answer the command above the message box.</p>;
}

/**
 * For the away mode dialog: a session cannot start while a command waits in the room, and the card is
 * behind the dialog. `onShow` closes the dialog. Not used yet: AfkStartDialog.tsx has to show it.
 */
export function CommandBlocksAway({ roomId, onShow }: { roomId: string; onShow: () => void }) {
  const { s } = useCommands();
  const n = waiting(s, roomId).length;
  if (n === 0) return null;
  return (
    <p className="cmd-blocks">
      <strong>
        {commands(n)} {n === 1 ? 'waits' : 'wait'} for your answer in this room.
      </strong>{' '}
      Away mode can start after you answer, or stop the agent.{' '}
      <button type="button" className="btn btn-sm" onClick={onShow}>
        Show {n === 1 ? 'it' : 'them'}
      </button>
    </p>
  );
}

/** Beside a room's name: its own waiting commands, and those of its teams, which may be folded away. */
export function WaitingRoom({ room }: { room: Room }) {
  // The sidebar can also be shown by itself, without the app's services.
  return useContext(ServicesContext) && <RoomMark room={room} />;
}

function RoomMark({ room }: { room: Room }) {
  const { s } = useCommands();
  const { rooms } = useAppState();
  const own = waiting(s, room.id).length;
  const teams = room.team ? 0 : waiting(s).filter((e) => rooms.find((r) => r.id === e.request.roomId)?.team?.parentRoomId === room.id).length;
  if (own + teams === 0) return null;
  const words = [own > 0 && `${commands(own)} ${own === 1 ? 'waits' : 'wait'} for you`, teams > 0 && `${commands(teams)} ${teams === 1 ? 'waits' : 'wait'} for you in a team of this room`].filter(Boolean).join(', ');
  return (
    <span className={`cmd-mark ${own > 0 ? 'cmd-mark-own' : ''}`} title={words}>
      <span aria-hidden="true">{own + teams}</span>
      <span className="sr-only">, {words}</span>
    </span>
  );
}
