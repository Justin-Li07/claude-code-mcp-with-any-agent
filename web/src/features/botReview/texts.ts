import { ApiError } from '../../api/client';
import { reveal } from '../../lib/reveal';
import type { BotCommit } from './types';

/** Everything the app itself says about Grok Bot code. Nothing here contains text from a bot. */

export interface StateText {
  label: string;
  tone: 'info' | 'ok' | 'warn' | 'danger';
  /** What it means now. */
  what: string;
  /** What happens next. */
  next: string;
}

const own = <T,>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

const STATES: Record<string, StateText> = {
  waiting: {
    label: 'Waiting for review',
    tone: 'info',
    what: 'This code is not in the project folder yet. Another agent has to read it first.',
    next: 'The app gives an agent a turn that can only read this code, not run it. If that turn ends without a review, the code keeps waiting until an agent asks again.',
  },
  reviewed: {
    label: 'Reviewed, about to be merged',
    tone: 'ok',
    what: 'An agent has reviewed exactly this commit. It is not in the project folder yet.',
    next: 'The app merges it into the folder when the review turn ends, before the next turn in this room.',
  },
  conflict: {
    label: 'Conflict, not merged',
    tone: 'warn',
    what: 'This code changes the same places as code that is already in the folder, so the app did not merge it and no review starts.',
    next: 'The Grok Bot has to send a new version of its code. That version then gets its own review.',
  },
  in_folder: {
    label: 'In the folder without review',
    tone: 'danger',
    what: 'This code is already in this room’s folder, and no agent has reviewed it.',
    next: 'The agents on this computer take no turns in this room until this is solved.',
  },
};

const REVIEWED_NOT_MERGED: StateText = {
  label: 'Reviewed, but not merged',
  tone: 'warn',
  what: 'An agent has reviewed exactly this commit, but the app could not merge it. Nothing was merged.',
  next: 'The review still counts. When the cause is gone, ask the agents in this room to merge it again.',
};

const UNKNOWN_STATE: StateText = {
  label: 'State not known',
  tone: 'warn',
  what: 'The app reports a state this page does not know, so it cannot say whether this code was reviewed.',
  next: 'Reload the page. If this stays, restart the app.',
};

export function stateText(c: Pick<BotCommit, 'state' | 'problem'>): StateText {
  if (c.state === 'reviewed' && c.problem) return REVIEWED_NOT_MERGED;
  return own(STATES, c.state) ?? UNKNOWN_STATE;
}

const PROBLEMS: Record<string, string> = {
  uncommitted_changes: 'The folder has changes that are not committed yet, and a merge could have mixed them up. The agents have to commit or undo them first.',
  branch_moved: 'The Grok Bot’s branch now points to other code. The newer code needs its own review.',
  branch_not_found: 'The Grok Bot’s branch can no longer be found on GitHub.',
  afk_hold: 'Away mode is running with everything held for you, so no Grok Bot code is merged until it ends.',
  unreviewed_in_folder: 'The folder already has other Grok Bot code that nobody reviewed. That has to be solved first.',
  diff_unavailable: 'Git can no longer show this code, so it could not be checked.',
  turn_still_running: 'A program was still running in the folder. Close anything open there, such as a terminal, an editor or a development server.',
  merge_running: 'Another merge into the same folder was still running.',
  room_stopped: 'The room was stopped before the merge.',
  timeout: 'Git took too long to answer.',
  not_signed_in: 'Git is not signed in to GitHub on this computer.',
};

/** Why the last merge failed, as a sentence; null for a code this page does not know (show the code itself). */
export function problemText(code: string): string | null {
  return own(PROBLEMS, code) ?? null;
}

export interface ReviewKind {
  label: string;
  why: string;
}

const KINDS: Record<string, ReviewKind> = {
  agent_config: {
    label: 'Instructions and settings for agents',
    why: 'Agents read these files by themselves. They can change what agents do, or which programs start with them.',
  },
  script: { label: 'Scripts', why: 'A script can run any command on this computer once someone or something starts it.' },
  package: {
    label: 'Package lists',
    why: 'They decide which outside code is downloaded, and installing it can run that code at once.',
  },
  ci: { label: 'Automatic jobs', why: 'GitHub or a similar service can run these by itself, often with access to the project’s secrets.' },
  git_config: { label: 'Git settings', why: 'They change how Git treats files. They can hide changes or start other programs.' },
};

const OTHER_KIND: ReviewKind = { label: 'Other files', why: 'Nothing marks these as special, but they can still hold code that runs.' };
const UNKNOWN_KIND: ReviewKind = { label: 'Also look at these first', why: 'The app marked these files for a closer look, for a reason this page does not know:' };

/** For any value of `review`. `known` is false for one from a newer hub: show the value itself too. */
export function reviewKind(review: string | null): ReviewKind & { known: boolean } {
  if (review === null) return { ...OTHER_KIND, known: true };
  const k = own(KINDS, review);
  return k ? { ...k, known: true } : { ...UNKNOWN_KIND, known: false };
}

const FILE_STATUS: Record<string, string> = {
  added: 'new',
  modified: 'changed',
  deleted: 'deleted',
  type_changed: 'became another kind of file',
};

export function fileStatusText(status: string): string {
  return own(FILE_STATUS, status) ?? 'changed in a way this page does not know';
}

/** Why a page of files or changes could not be shown. */
export function pageErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'diff_unavailable') return 'Git can no longer show this code, so its changes cannot be shown here.';
    if (err.status === 404) return 'The app no longer has this. The commit was merged, replaced by a newer one or removed.';
    if (err.status === 0) return 'The app could not be reached. Check that it is running, then try again.';
    return `This could not be loaded: ${reveal(err.message)}`;
  }
  return 'This could not be loaded.';
}

export const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** A full Git hash, SHA-1 or SHA-256. Accept is offered for nothing else. */
export const isFullHash = (h: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(h);
export const shortHash = (h: string) => h.slice(0, 12);
