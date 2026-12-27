import type { ReactNode } from 'react';
import { Safe } from '../../lib/safeText';
import { formatElapsed } from '../../lib/time';
import type { Entry } from './commandHub';

const WARNING: Record<string, string> = {
  runs_project_file: 'It may run files that the agent can change. What it does can then change after you allowed it, while the text here stays the same.',
  may_publish: 'It may publish something, or send it to other people or services.',
  deletes: 'It may delete files.',
  installs: 'It may install software.',
  uses_network: 'It may use the internet.',
  outside_folder: 'It may reach files outside this folder.',
};

export function warningText(w: string): ReactNode {
  if (Object.prototype.hasOwnProperty.call(WARNING, w)) return WARNING[w];
  return (
    <>
      It may do something else that this page has no words for (<Safe text={w} />).
    </>
  );
}

/** What became of a request. `Allowed` appears here only for what the hub itself reported as allowed. */
export function resultText(e: Entry): { title: string; detail: string; tone: 'ok' | 'no' | 'unsure' } {
  const r = e.request;
  const here = e.sent !== null;
  if (r.status === 'allowed') {
    const other = here && e.sent !== 'deny' ? '' : ' It was answered in another tab or window.';
    return r.scope === 'room'
      ? { title: 'Allowed in this room', detail: `This exact command may run here without asking until Tessera restarts. You can take it back under Commands.${other}`, tone: 'ok' }
      : { title: 'Allowed once', detail: `The next time, you are asked again.${other}`, tone: 'ok' };
  }
  if (e.refused) return { title: 'Not allowed', detail: `Tessera says: ${e.refused}`, tone: 'no' };
  if (r.status === 'denied') {
    if (e.sent === 'deny') return { title: 'You said no', detail: 'The command was not allowed.', tone: 'no' };
    if (here) return { title: 'Not allowed', detail: 'Tessera refused it, or it was answered No in another tab.', tone: 'no' };
    return { title: 'Not allowed', detail: 'It was answered No in another tab, or Tessera refused it.', tone: 'no' };
  }
  if (r.status === 'expired') return { title: 'No longer waiting', detail: 'The time ran out, the agent was stopped, or this room’s settings changed. The command was not allowed.', tone: 'no' };
  // Not settled as far as this page knows, only gone from the hub's list.
  const maybe = e.uncertain && e.sent !== null && e.sent !== 'deny';
  return {
    title: 'No longer waiting',
    detail: maybe
      ? 'Tessera did not say how it ended. Your answer may have arrived, so the command may have run.'
      : 'It was answered in another tab, or it ended while this page was not connected.',
    tone: 'unsure',
  };
}

/** Hours and minutes while there are hours: a request can wait for a day. */
export function timeLeft(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? formatElapsed(ms) : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** How long the result of an answered request stays before it goes by itself. Others stay until hidden. */
export const RESULT_MS = 60_000;
