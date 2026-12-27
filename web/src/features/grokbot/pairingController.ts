import { ApiError, isSignedOutError } from '../../api/client';
import type { Agent, GrokBotInvite, PendingGrokBot } from '../../api/types';
import { Store } from '../../state/store';
import { actionErrorText, copyText, type ClipboardLike, type GrokConnectionController } from './connectionController';
import { isolateName } from '../../lib/reveal';

/** A live change for the pairing part. `null` means "the live feed reconnected: fetch again". */
export type PairingEvent =
  | { type: 'invite'; invite: GrokBotInvite }
  | { type: 'pending'; pending: PendingGrokBot }
  | { type: 'deleted'; id: string }
  | null;

/** What adding a Grok Bot by one message needs from the outside (contract v1.22). */
export interface GrokPairingDeps {
  getInvite(): Promise<GrokBotInvite>;
  openInvite(): Promise<GrokBotInvite>;
  closeInvite(): Promise<void>;
  listPending(): Promise<PendingGrokBot[]>;
  /** Write-only: the pasted text may hold the webhook key. Never kept. */
  paste(id: string, text: string): Promise<PendingGrokBot>;
  allow(id: string, name?: string): Promise<Agent>;
  refuse(id: string): Promise<void>;
  subscribe(cb: (e: PairingEvent) => void): () => void;
}

/** Where the ids of waiting bots are remembered (ids only). */
export interface PairingMemory {
  load(): string[];
  save(ids: string[]): void;
}

/** Remembers ids in localStorage, shared by this origin's tabs. Ids are not secret; nothing else is kept. */
export function localPairingMemory(key = 'tessera.grokbot.waiting'): PairingMemory {
  const ls = () => (typeof localStorage === 'undefined' ? null : localStorage);
  return {
    load() {
      try {
        const v = JSON.parse(ls()?.getItem(key) ?? '[]');
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^pending-[\w-]{1,80}$/.test(x)).slice(0, 10) : [];
      } catch {
        return [];
      }
    },
    save(ids) {
      try {
        if (ids.length) ls()?.setItem(key, JSON.stringify(ids.slice(0, 10)));
        else ls()?.removeItem(key);
      } catch {
        // Storage may be full or turned off: the note after a restart is then not shown.
      }
    },
  };
}

/** Why the last message stopped working. */
export type WindowEnd = 'used' | 'expired' | 'closed' | 'restart';

export type RowAction = 'paste' | 'allow' | 'refuse';

export interface PairingViewState {
  /** null until the first answer. */
  invite: GrokBotInvite | null;
  /** The message from our own Add Grok Bot, while its window is open. It holds no secret (contract). */
  message: string | null;
  /** Whether putting the message on the clipboard worked. */
  copied: 'copied' | 'failed' | null;
  /** Add Grok Bot in progress: turning the connection on, or asking for a message. */
  phase: 'idle' | 'connecting' | 'opening';
  /** Add Grok Bot did not work. Plain words. */
  openError: string | null;
  /** Why the message from this page stopped working, if it did. */
  ended: WindowEnd | null;
  pending: PendingGrokBot[];
  loadError: string | null;
  rowBusy: Record<string, RowAction>;
  rowError: Record<string, string>;
  /** What the last paste added, for each bot. Plain words, never the pasted text. */
  rowDone: Record<string, string>;
  /** Bots allowed from this page, newest last, until the owner closes the note. */
  added: { id: string; name: string }[];
  /** Waiting bots that went away by themselves (24 hours, or a restart). Plain words. */
  dropped: string | null;
}

const NOT_WAITING = 'This bot is no longer waiting: it was already allowed or turned away, its request expired after 24 hours, or the app restarted.';

/** 409 allow_in_progress (contract v1.34): an Allow of the same bot is being carried out, perhaps from another tab. */
const BEING_ADDED = 'This bot is being added right now, perhaps from another tab. Wait a moment: it then appears in your agents. If it is still here after that, try again.';

function isBeingAdded(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'allow_in_progress';
}

/** The list may be out of date: the bot is gone, or another tab is adding it. */
function listChanged(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'not_found' || err.code === 'allow_in_progress');
}

/** Plain words for the one box. Never repeats what was pasted. */
export function pasteErrorText(err: unknown): string {
  if (isBeingAdded(err)) return BEING_ADDED;
  if (err instanceof ApiError) {
    if (err.code === 'nothing_recognised')
      return 'That was not recognised. In Grok, open the routine’s Webhook section and use its copy buttons: POST to, key, or header. Paste one or more of those here.';
    if (err.code === 'invalid_webhook')
      return 'That POST to address cannot be used. It must start with https:// and lead to Grok on the internet. Copy it again with the button beside POST to.';
    if (err.code === 'not_found') return NOT_WAITING;
  }
  return actionErrorText(err);
}

function allowErrorText(err: unknown, p: PendingGrokBot | undefined): string {
  if (isBeingAdded(err)) return BEING_ADDED;
  if (err instanceof ApiError) {
    if (err.code === 'missing_webhook') return p ? `Paste ${missingText(p.missing)} first.` : 'Paste what is still missing first.';
    if (err.code === 'not_found') return NOT_WAITING;
    if (err.code === 'credential_store_unavailable')
      return 'The app could not save the key in Windows Credential Manager. Restart the app, then try again.';
    if (err.code === 'invalid_webhook')
      return 'The POST to address cannot be used. Paste it again with the button beside POST to in the routine’s Webhook section.';
  }
  return actionErrorText(err);
}

function openErrorText(err: unknown): string {
  if (err instanceof ApiError && err.code === 'connection_off')
    return 'The Grok Bot connection is not on, so no bot could join. Turn it on in the Grok Bot connection part, then press Add Grok Bot again.';
  if (err instanceof ApiError && err.code === 'not_ready') return 'The app is still starting. Wait a moment, then press Add Grok Bot again.';
  return actionErrorText(err);
}

/** "the POST to address and the key", for the parts still missing. */
export function missingText(missing: PendingGrokBot['missing']): string {
  const url = missing.includes('url');
  const key = missing.includes('key');
  if (url && key) return 'the POST to address and the key';
  if (url) return 'the POST to address';
  if (key) return 'the key (or the whole header)';
  return 'nothing more';
}

function gotText(before: PendingGrokBot | undefined, after: PendingGrokBot): string {
  const url = after.has.url && !before?.has.url;
  const key = after.has.key && !before?.has.key;
  const got = url && key ? 'Got the POST to address and the key.' : url ? 'Got the POST to address.' : key ? 'Got the key.' : 'Got it.';
  return after.missing.length ? `${got} Still needed: ${missingText(after.missing)}.` : `${got} Everything needed is here: press Allow.`;
}

export class GrokPairingController {
  readonly store = new Store<PairingViewState>({
    invite: null,
    message: null,
    copied: null,
    phase: 'idle',
    openError: null,
    ended: null,
    pending: [],
    loadError: null,
    rowBusy: {},
    rowError: {},
    rowDone: {},
    added: [],
    dropped: null,
  });
  private unsub: (() => void) | null = null;
  private users = 0;
  /** When this page last opened a window, to tell "used by a bot" from "closed". */
  private openedAt: number | null = null;
  /** Bots this page is allowing or refusing, so their deleted event is not taken as an expiry. */
  private acting = new Set<string>();
  private reconnecting = false;
  /** Bots the hub said are gone (ids are never reused), so a list fetched earlier cannot bring one back. */
  private gone = new Set<string>();

  constructor(
    private readonly deps: GrokPairingDeps,
    private readonly connection: GrokConnectionController | null,
    private readonly now: () => number = Date.now,
    /**
     * Which bots this app last saw waiting: ids only, never names, keys or pasted text. A restart of
     * the app also ends the browser session (and signing in again loads the page), so this is how the
     * page can say afterwards that waiting bots were dropped.
     */
    private readonly memory: PairingMemory | null = null,
  ) {
    if (memory) {
      let last: string | null = null;
      this.store.subscribe(() => {
        const ids = this.store.get().pending.map((p) => p.id);
        const key = ids.join(',');
        if (key !== last) {
          last = key;
          memory.save(ids);
        }
      });
    }
  }

  /** Ids remembered from before this page part started, to compare with on the first fetch. */
  private remembered: string[] = [];

  start() {
    this.users++;
    if (this.users > 1) return;
    const before = this.memory?.load() ?? [];
    if (before.length && !this.store.get().pending.length) {
      // Signed in again (perhaps after a restart): compare with what was waiting before.
      this.remembered = before;
      this.reconnecting = true;
    }
    this.unsub = this.deps.subscribe((e) => this.onEvent(e));
    void this.refresh();
  }

  stop() {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    this.unsub?.();
    this.unsub = null;
  }

  async refresh() {
    try {
      const [invite, listed] = await Promise.all([this.deps.getInvite(), this.deps.listPending()]);
      const pending = listed.filter((p) => !this.gone.has(p.id));
      const restart = this.reconnecting;
      this.reconnecting = false;
      this.store.update((s) => {
        const ids = new Set(pending.map((p) => p.id));
        const lost: { id: string; name: string | null }[] = [
          ...s.pending.map((p) => ({ id: p.id, name: p.name as string | null })),
          ...this.remembered.filter((id) => !s.pending.some((p) => p.id === id)).map((id) => ({ id, name: null })),
        ].filter((p) => !ids.has(p.id) && !this.acting.has(p.id));
        this.remembered = [];
        const windowLost = s.invite?.open && !invite.open && !this.expired(s.invite);
        const next: PairingViewState = { ...s, invite, pending, loadError: null };
        if (restart && lost.length) {
          next.dropped =
            lost.length === 1 && lost[0]!.name !== null
              ? `“${shortName(lost[0]!.name)}”, which was waiting to join, is no longer waiting. A restart of the app drops waiting bots. Press Add Grok Bot and send the new message to it again.`
              : lost.length === 1
                ? 'A Grok Bot that was waiting to join is no longer waiting. A restart of the app drops waiting bots. Press Add Grok Bot and send the new message to it again.'
                : 'The bots that were waiting to join are no longer waiting. A restart of the app drops waiting bots. Press Add Grok Bot and send the new message to each of them again.';
        }
        if (s.message && !invite.open) {
          next.message = null;
          next.copied = null;
          next.ended = restart && windowLost ? 'restart' : this.expired(s.invite) ? 'expired' : 'closed';
        }
        return next;
      });
    } catch (err) {
      if (isSignedOutError(err)) return;
      this.store.update((s) => ({ ...s, loadError: actionErrorText(err) }));
    }
  }

  private expired(inv: GrokBotInvite | null): boolean {
    if (!inv?.expiresAt) return false;
    return new Date(inv.expiresAt).getTime() <= this.now() + 1500;
  }

  private onEvent(e: PairingEvent) {
    if (e === null) {
      this.reconnecting = true;
      void this.refresh();
      return;
    }
    if (e.type === 'invite') {
      this.store.update((s) => {
        const next = { ...s, invite: { ...e.invite, message: null } };
        if (!e.invite.open && s.message) {
          next.message = null;
          next.copied = null;
          next.ended = this.expired(s.invite) ? 'expired' : 'closed';
        }
        return next;
      });
    } else if (e.type === 'pending') {
      this.store.update((s) => {
        const i = s.pending.findIndex((p) => p.id === e.pending.id);
        const pending = i >= 0 ? s.pending.map((p, j) => (j === i ? e.pending : p)) : [...s.pending, e.pending];
        // A bot that joined after this page opened a window used its message.
        const used =
          i < 0 && s.ended === 'closed' && this.openedAt !== null && new Date(e.pending.createdAt).getTime() >= this.openedAt - 1000;
        return { ...s, pending, ended: used ? 'used' : s.ended, dropped: i < 0 ? null : s.dropped };
      });
    } else {
      this.gone.add(e.id);
      if (this.acting.has(e.id)) return;
      this.store.update((s) => {
        const gone = s.pending.find((p) => p.id === e.id);
        if (!gone) return s;
        const expired = new Date(gone.expiresAt).getTime() <= this.now() + 1500;
        return {
          ...s,
          pending: s.pending.filter((p) => p.id !== e.id),
          dropped: expired
            ? `“${shortName(gone.name)}” waited 24 hours without an answer, so its request to join was dropped. Press Add Grok Bot to ask it again.`
            : s.dropped,
        };
      });
    }
  }

  /**
   * Add Grok Bot: make sure the connection is on, open a join window, and copy the message. If the
   * browser refuses to copy, the message stays on the page to copy by hand.
   */
  async addGrokBot(clipboard?: ClipboardLike | null): Promise<void> {
    if (this.store.get().phase !== 'idle') return;
    this.store.update((s) => ({ ...s, openError: null, ended: null, dropped: null }));
    const c = this.connection;
    if (c) {
      const conn = c.store.get().conn;
      const on = conn?.state === 'waiting' || conn?.state === 'connected';
      if (!on) {
        if (!conn || conn.setBy === 'environment') {
          this.store.update((s) => ({
            ...s,
            openError: 'The Grok Bot connection is not working, so no bot can join yet. See the Grok Bot connection part.',
          }));
          return;
        }
        this.store.update((s) => ({ ...s, phase: 'connecting' }));
        await c.turnOn();
        const after = c.store.get().conn;
        if (!(after?.state === 'waiting' || after?.state === 'connected')) {
          this.store.update((s) => ({
            ...s,
            phase: 'idle',
            openError: 'The Grok Bot connection could not be turned on, so no bot can join yet. The Grok Bot connection part says why and what to do.',
          }));
          return;
        }
      }
    }
    this.store.update((s) => ({ ...s, phase: 'opening' }));
    let inv: GrokBotInvite;
    try {
      inv = await this.deps.openInvite();
    } catch (err) {
      this.store.update((s) => ({ ...s, phase: 'idle', openError: openErrorText(err) }));
      return;
    }
    this.openedAt = this.now();
    const message = typeof inv.message === 'string' ? inv.message : null;
    this.store.update((s) => ({ ...s, phase: 'idle', invite: { ...inv, message: null }, message, copied: null, ended: null }));
    if (message) {
      const ok = await copyText(message, clipboard === undefined ? undefined : clipboard);
      this.store.update((s) => (s.message === message ? { ...s, copied: ok ? 'copied' : 'failed' } : s));
    }
  }

  /** Copy the message again (for example after the browser refused). */
  async copyAgain(clipboard?: ClipboardLike | null): Promise<void> {
    const m = this.store.get().message;
    if (!m) return;
    const ok = await copyText(m, clipboard === undefined ? undefined : clipboard);
    this.store.update((s) => (s.message === m ? { ...s, copied: ok ? 'copied' : 'failed' } : s));
  }

  /** Stop waiting: close the window, so the message stops working. */
  async closeWindow(): Promise<void> {
    try {
      await this.deps.closeInvite();
      this.store.update((s) => ({ ...s, message: null, copied: null, ended: null, invite: { open: false, expiresAt: null, message: null } }));
    } catch (err) {
      this.store.update((s) => ({ ...s, openError: actionErrorText(err) }));
    }
  }

  private setRow(id: string, busy: RowAction | null, error?: string | null, done?: string | null) {
    this.store.update((s) => {
      const rowBusy = { ...s.rowBusy };
      if (busy) rowBusy[id] = busy;
      else delete rowBusy[id];
      const rowError = { ...s.rowError };
      if (error !== undefined) {
        if (error) rowError[id] = error;
        else delete rowError[id];
      }
      const rowDone = { ...s.rowDone };
      if (done !== undefined) {
        if (done) rowDone[id] = done;
        else delete rowDone[id];
      }
      return { ...s, rowBusy, rowError, rowDone };
    });
  }

  private removeRow(id: string, s: PairingViewState): PairingViewState {
    const rowBusy = { ...s.rowBusy };
    const rowError = { ...s.rowError };
    const rowDone = { ...s.rowDone };
    delete rowBusy[id];
    delete rowError[id];
    delete rowDone[id];
    return { ...s, pending: s.pending.filter((p) => p.id !== id), rowBusy, rowError, rowDone };
  }

  /**
   * Send what the owner pasted in the one box. The text goes straight to the hub and is never kept:
   * not in state, storage, the page, a log or an error.
   */
  async paste(id: string, text: string): Promise<boolean> {
    if (this.store.get().rowBusy[id]) return false;
    const before = this.store.get().pending.find((p) => p.id === id);
    this.setRow(id, 'paste', null, null);
    try {
      const after = await this.deps.paste(id, text);
      this.store.update((s) => ({ ...s, pending: s.pending.map((p) => (p.id === id ? after : p)) }));
      this.setRow(id, null, null, gotText(before, after));
      return true;
    } catch (err) {
      this.setRow(id, null, pasteErrorText(err), null);
      if (listChanged(err)) void this.refresh();
      return false;
    }
  }

  async allow(id: string, name?: string): Promise<Agent | null> {
    if (this.store.get().rowBusy[id]) return null;
    const p = this.store.get().pending.find((x) => x.id === id);
    this.acting.add(id);
    this.setRow(id, 'allow', null);
    try {
      // Without a name from the owner, the hub uses the bot's own name, which it already cleaned
      // when the bot asked to join (contract v1.24). Nothing is changed here without the owner seeing it.
      const agent = await this.deps.allow(id, name);
      this.store.update((s) => ({ ...this.removeRow(id, s), added: [...s.added, { id: agent.id, name: agent.name }] }));
      return agent;
    } catch (err) {
      this.setRow(id, null, allowErrorText(err, p));
      if (listChanged(err)) void this.refresh();
      return null;
    } finally {
      this.acting.delete(id);
    }
  }

  async refuse(id: string): Promise<boolean> {
    if (this.store.get().rowBusy[id]) return false;
    this.acting.add(id);
    this.setRow(id, 'refuse', null);
    try {
      await this.deps.refuse(id);
      this.store.update((s) => this.removeRow(id, s));
      return true;
    } catch (err) {
      if (isBeingAdded(err)) return await this.afterRefuseBeingAdded(id);
      // 404 also answers while an Allow in another tab holds the bot, and that Allow may still fail.
      if (err instanceof ApiError && err.code === 'not_found') return await this.afterRefuseNotFound(id);
      this.setRow(id, null, actionErrorText(err));
      return false;
    } finally {
      this.acting.delete(id);
    }
  }

  /** Show what the hub lists now. True if the bot really is no longer waiting. */
  private async afterRefuseNotFound(id: string): Promise<boolean> {
    await this.refresh();
    const s = this.store.get();
    if (!s.pending.some((p) => p.id === id)) {
      this.store.update((st) => this.removeRow(id, st));
      return true;
    }
    // If the list was not fetched, refresh() already says why, and the row stays as it was.
    this.setRow(
      id,
      null,
      s.loadError
        ? 'Could not check whether this bot is still waiting. Try again.'
        : 'This bot was not turned away: it is still waiting, perhaps because it is being allowed in another tab. If it stays here, press No thanks again.',
    );
    return false;
  }

  /** No thanks came too late: another Allow of this bot is running, and may still fail. */
  private async afterRefuseBeingAdded(id: string): Promise<boolean> {
    this.setRow(id, 'refuse', BEING_ADDED);
    const name = this.store.get().pending.find((p) => p.id === id)?.name;
    await this.refresh();
    if (this.store.get().pending.some((p) => p.id === id)) this.setRow(id, null, BEING_ADDED);
    else
      this.store.update((s) => ({
        ...this.removeRow(id, s),
        dropped: `“${shortName(name ?? '')}” was not turned away: it was already being added. Look for it in your agents, where you can remove it.`,
      }));
    return false;
  }

  dismissAdded(id: string) {
    this.store.update((s) => ({ ...s, added: s.added.filter((a) => a.id !== id) }));
  }

  dismissDropped() {
    this.store.update((s) => ({ ...s, dropped: null }));
  }
}

/** A bot's name, short, for sentences. Still shown only as plain text. */
function shortName(name: string): string {
  const short = Array.from(name.trim());
  return short.length ? isolateName(short.length > 40 ? short.slice(0, 39).join('') + '…' : short.join('')) : 'A Grok Bot';
}
