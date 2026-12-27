// Adding a Grok Bot by one message (contract v1.22), faked. Same rules as server/src/grokbot/pairing.ts:
// a 10-minute join window with a single-use code, at most 3 pending bots, 5 wrong codes close the
// window, and pending bots (and any key) live in memory only. The fake keeps the plain code so the
// /__fake/grokbot-join control can act as a bot; it is never logged or put in an event.

import { randomInt, randomUUID } from 'node:crypto';
import type { Agent, GrokBotInvite, PendingGrokBot } from '../src/api/types';
import { HubError } from './hub';
import { webhookHostOf } from './util';

export const INVITE_MS = 10 * 60_000;
export const PENDING_MS = 24 * 60 * 60_000;
const MAX_TRIES = 5;
const MAX_PENDING = 3;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_KEY = 2000;

interface Pending {
  id: string;
  name: string;
  url: string | null;
  key: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface PairingOptions {
  connection: () => { on: boolean; serverUrl: string | null };
  createAgent: (body: { name: string; provider: 'grokbot'; webhookUrl: string; webhookKey: string }) => Agent;
  onInvite: (invite: GrokBotInvite) => void;
  onPending: (p: PendingGrokBot) => void;
  onPendingDeleted: (id: string) => void;
  /** Length of the join window; the contract's is 10 minutes. */
  inviteMs?: number;
}

/** What the /__fake/grokbot-join control accepts: a bot calling join_hub. */
export interface JoinControl {
  /** The pairing code. "current" uses the code of the open window. */
  code?: string;
  name?: unknown;
  webhookUrl?: unknown;
  webhookKey?: unknown;
}

/** What the /__fake/grokbot-pairing control accepts. */
export interface PairingControl {
  /** The join window expires now. */
  expireInvite?: boolean;
  /** This pending bot (or every one, with true) reaches its 24-hour limit now. */
  expirePending?: string | true;
  /** Act as if the app restarted: waiting bots and the window are dropped (sockets are dropped by the caller). */
  restart?: boolean;
  /** Act as if another tab's Allow is being carried out (contract v1.34): paste, Allow and No thanks get 409 allow_in_progress until false. */
  allowing?: boolean;
  /** Length of the next join windows, in ms. */
  inviteMs?: number;
}

function normaliseCode(v: unknown): string {
  return typeof v === 'string' ? v.toUpperCase().replace(/[\s-]/g, '') : '';
}

/** Same as the hub's parsePaste. */
export function parsePaste(text: string): { url: string | null; key: string | null; ambiguous: boolean } {
  let rest = text.replace(/\r/g, '');
  const urls = [...new Set(rest.match(/https?:\/\/[^\s"'<>]+/gi) ?? [])];
  rest = rest.replace(/https?:\/\/[^\s"'<>]+/gi, ' ');
  const keys: string[] = [];
  rest = rest.replace(/(?:authorization\s*:\s*)?bearer\s+([^\s"']+)/gi, (_m, k: string) => {
    keys.push(k);
    return ' ';
  });
  const words = rest
    .split(/\s+/)
    .map((w) => w.replace(/^["'`]+|["'`:]+$/g, ''))
    .filter((w) => w && !/^(post|to|key|header|url|authorization|webhook)$/i.test(w));
  if (keys.length === 0 && words.length === 1 && /^[A-Za-z0-9._~+/=-]{8,}$/.test(words[0]!)) keys.push(words[0]!);
  const distinctKeys = [...new Set(keys)];
  return {
    url: urls.length === 1 ? urls[0]! : null,
    key: distinctKeys.length === 1 ? distinctKeys[0]! : null,
    ambiguous: urls.length > 1 || distinctKeys.length > 1 || (keys.length === 0 && words.length > 1),
  };
}

function checkUrl(url: string): string {
  if (!webhookHostOf(url)) throw new HubError(400, 'invalid_webhook', 'The webhook URL must be HTTPS and not a private address');
  return url;
}

export class FakeGrokPairing {
  private invite: { code: string; expiresAt: number; triesLeft: number } | null = null;
  private pending = new Map<string, Pending>();
  private timer: ReturnType<typeof setInterval>;
  private inviteMs: number;
  private allowing = false;

  constructor(private readonly o: PairingOptions) {
    this.inviteMs = o.inviteMs ?? INVITE_MS;
    this.timer = setInterval(() => this.sweep(), 1000);
    this.timer.unref?.();
  }

  private sweep(): void {
    const now = Date.now();
    if (this.invite && this.invite.expiresAt <= now) this.closeInvite();
    for (const p of this.pending.values()) if (p.expiresAt <= now) this.drop(p.id);
  }

  inviteView(message: string | null = null): GrokBotInvite {
    this.sweep();
    return { open: !!this.invite, expiresAt: this.invite ? new Date(this.invite.expiresAt).toISOString() : null, message };
  }

  openInvite(): GrokBotInvite {
    const conn = this.o.connection();
    if (!conn.on || !conn.serverUrl)
      throw new HubError(409, 'connection_off', 'Turn on the Grok Bot connection first, and connect it in Grok, then add a Grok Bot');
    let code = '';
    for (let i = 0; i < 8; i++) code += ALPHABET[randomInt(ALPHABET.length)];
    this.invite = { code, expiresAt: Date.now() + this.inviteMs, triesLeft: MAX_TRIES };
    const shown = `${code.slice(0, 4)}-${code.slice(4)}`;
    const message = [
      `Please join my agent hub as a Grok Bot. Pairing code: ${shown} (it works once, for the next 10 minutes).`,
      '',
      `1. Use the "Agent hub" connector (server ${conn.serverUrl}). If you do not have it, stop and tell me to connect it first.`,
      '2. Create a webhook routine for yourself with this instruction: "When this webhook fires, follow the instructions in the request body: read the conversation with the agent hub\'s read_turn tool and answer once with submit_reply."',
      `3. Call the agent hub's join_hub tool with code "${shown}", your name, and the routine's webhook URL and key only if you can see them.`,
      "4. Then tell me to open that routine's Webhook section and paste what the agent hub app asks for.",
    ].join('\n');
    this.o.onInvite(this.inviteView());
    return this.inviteView(message);
  }

  closeInvite(): void {
    if (!this.invite) return;
    this.invite = null;
    this.o.onInvite({ open: false, expiresAt: null, message: null });
  }

  private view(p: Pending): PendingGrokBot {
    const missing: PendingGrokBot['missing'] = [];
    if (!p.url) missing.push('url');
    if (!p.key) missing.push('key');
    return {
      id: p.id,
      name: p.name,
      webhookHost: p.url ? webhookHostOf(p.url) : null,
      has: { url: !!p.url, key: !!p.key },
      missing,
      createdAt: new Date(p.createdAt).toISOString(),
      expiresAt: new Date(p.expiresAt).toISOString(),
    };
  }

  listPending(): PendingGrokBot[] {
    this.sweep();
    return [...this.pending.values()].map((p) => this.view(p));
  }

  private get(id: string): Pending {
    this.sweep();
    const p = this.pending.get(id);
    if (!p) throw new HubError(404, 'not_found', 'No such Grok Bot is waiting');
    return p;
  }

  private notWhileAllowing(p: Pending): void {
    if (this.allowing) throw new HubError(409, 'allow_in_progress', `The Grok Bot ${p.id} is being added right now`);
  }

  /** A bot calling join_hub. Returns the tool's text, or { error } as the tool error. */
  join(args: JoinControl): { text: string } | { error: string } {
    this.sweep();
    const inv = this.invite;
    if (!inv) return { error: 'pairing_closed: no Grok Bot can join right now.' };
    const code = args.code === 'current' ? inv.code : normaliseCode(args.code);
    if (code !== inv.code) {
      inv.triesLeft--;
      if (inv.triesLeft <= 0) {
        this.closeInvite();
        return { error: 'invalid_code: that pairing code is wrong, and the pairing window is now closed.' };
      }
      return { error: `invalid_code: that pairing code is wrong. ${inv.triesLeft} tries left` };
    }
    if (this.pending.size >= MAX_PENDING) return { error: 'too_many_pending: too many Grok Bots are already waiting for the owner.' };
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name || name.length > 80) return { error: 'invalid_name: name must be 1 to 80 characters' };
    let url: string | null = null;
    if (args.webhookUrl !== undefined && args.webhookUrl !== null && args.webhookUrl !== '') {
      try {
        url = checkUrl(String(args.webhookUrl));
      } catch (err) {
        return { error: `invalid_webhook: ${(err as Error).message}` };
      }
    }
    const key = typeof args.webhookKey === 'string' && args.webhookKey.trim() && args.webhookKey.length <= MAX_KEY ? args.webhookKey.trim() : null;
    this.closeInvite();
    const now = Date.now();
    const p: Pending = { id: `pending-${randomUUID()}`, name, url, key, createdAt: now, expiresAt: now + PENDING_MS };
    this.pending.set(p.id, p);
    this.o.onPending(this.view(p));
    return { text: 'Thank you. Your request is waiting in the agent hub.' };
  }

  paste(id: string, text: unknown): PendingGrokBot {
    const p = this.get(id);
    this.notWhileAllowing(p);
    if (typeof text !== 'string' || !text.trim() || text.length > 10_000)
      throw new HubError(400, 'nothing_recognised', "Paste the POST to address, the key, or the Authorization: Bearer line from the routine's Webhook section");
    const got = parsePaste(text);
    if (got.ambiguous || (!got.url && !got.key))
      throw new HubError(400, 'nothing_recognised', 'That was not recognised. Paste the POST to address, the key, or the Authorization: Bearer line, one or more at a time');
    if (got.key && got.key.length > MAX_KEY) throw new HubError(400, 'nothing_recognised', 'That key is too long');
    if (got.url) p.url = checkUrl(got.url);
    if (got.key) p.key = got.key;
    const v = this.view(p);
    this.o.onPending(v);
    return v;
  }

  allow(id: string, name: unknown): Agent {
    const p = this.get(id);
    this.notWhileAllowing(p);
    if (!p.url || !p.key) {
      const what = !p.url && !p.key ? 'the POST to address and the key' : !p.url ? 'the POST to address' : 'the key (or the Authorization: Bearer line)';
      throw new HubError(409, 'missing_webhook', `Paste ${what} from the routine's Webhook section first`);
    }
    const agentName = name === undefined || name === null || name === '' ? p.name : name;
    if (typeof agentName !== 'string') throw new HubError(400, 'invalid_name', 'name must be text');
    const agent = this.o.createAgent({ name: agentName, provider: 'grokbot', webhookUrl: p.url, webhookKey: p.key });
    this.drop(p.id);
    return agent;
  }

  refuse(id: string): void {
    this.notWhileAllowing(this.get(id));
    this.drop(id);
  }

  private drop(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    p.key = null;
    this.pending.delete(id);
    this.o.onPendingDeleted(id);
  }

  control(b: PairingControl): { invite: GrokBotInvite; pending: PendingGrokBot[] } {
    if (typeof b.inviteMs === 'number' && b.inviteMs > 0) this.inviteMs = b.inviteMs;
    if (typeof b.allowing === 'boolean') this.allowing = b.allowing;
    if (b.expireInvite && this.invite) this.invite.expiresAt = Date.now() - 1;
    if (b.expirePending) for (const p of this.pending.values()) if (b.expirePending === true || p.id === b.expirePending) p.expiresAt = Date.now() - 1;
    if (b.restart) {
      // A restart sends no events: the waiting bots are simply gone.
      this.invite = null;
      for (const p of this.pending.values()) p.key = null;
      this.pending.clear();
    }
    this.sweep();
    return { invite: this.inviteView(), pending: this.listPending() };
  }

  shutdown(): void {
    clearInterval(this.timer);
    this.invite = null;
    this.pending.clear();
  }
}
