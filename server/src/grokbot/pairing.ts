/**
 * Adding a Grok Bot by one message (docs/PROTOCOL.md, "Adding a Grok Bot by one message").
 *
 * Everything here lives in memory only: the join window, its code (as a hash), and pending bots
 * with any key they have. A pending bot's webhook is never called; only Allow makes it an agent.
 */
import { cleanName } from '../names.js';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Agent, GrokBotInvite, PendingGrokBot } from '../types.js';
import { HubError } from '../types.js';

export const INVITE_MS = 10 * 60_000;
export const PENDING_MS = 24 * 60 * 60_000;
export const MAX_TRIES = 5;
export const MAX_PENDING = 3;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_KEY = 2000;

/** A tool error for join_hub: plain words for the bot. */
export class JoinError extends Error {}

interface Pending {
  id: string;
  name: string;
  url: string | null;
  key: string | null;
  createdAt: number;
  expiresAt: number;
  /** An Allow is creating its agent: until that ends, nothing else may act on this bot. */
  claimed: boolean;
}

interface Invite {
  codeHash: Buffer;
  expiresAt: number;
  triesLeft: number;
  /** A join_hub with the right code is checking its webhook URL: the code cannot be used again. */
  claimed: boolean;
}

export interface PairingOptions {
  /** Whether the Grok Bot connection works, and its server URL. */
  connection: () => { on: boolean; serverUrl: string | null };
  /** Checks a webhook URL with the rules for one typed by hand; returns the URL or throws HubError. */
  checkUrl: (url: string) => Promise<string>;
  /** Creates the grokbot agent on Allow. */
  createAgent: (body: { name: string; provider: 'grokbot'; webhookUrl: string; webhookKey: string }) => Promise<Agent>;
  onInvite: (invite: GrokBotInvite) => void;
  onPending: (p: PendingGrokBot) => void;
  onPendingDeleted: (id: string) => void;
  now?: () => number;
}

function hash(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

function normaliseCode(v: unknown): string {
  return typeof v === 'string' ? v.toUpperCase().replace(/[\s-]/g, '') : '';
}

/** What a paste holds: the routine's POST to address, its key, or both. */
export function parsePaste(text: string): { url: string | null; key: string | null; ambiguous: boolean } {
  let rest = text.replace(/\r/g, '');
  const urls = [...new Set(rest.match(/https?:\/\/[^\s"'<>]+/gi) ?? [])];
  rest = rest.replace(/https?:\/\/[^\s"'<>]+/gi, ' ');
  const keys: string[] = [];
  rest = rest.replace(/(?:authorization\s*:\s*)?bearer\s+([^\s"']+)/gi, (_m, k: string) => {
    keys.push(k);
    return ' ';
  });
  // The labels Grok shows beside the copy buttons, if they came along.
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

export class GrokBotPairing {
  private invite: Invite | null = null;
  private pending = new Map<string, Pending>();
  private timer: NodeJS.Timeout;

  constructor(private readonly o: PairingOptions) {
    this.timer = setInterval(() => this.sweep(), 30_000);
    this.timer.unref();
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private sweep(): void {
    const now = this.now();
    if (this.invite && this.invite.expiresAt <= now) this.closeInvite();
    for (const p of this.pending.values()) if (p.expiresAt <= now) this.drop(p.id);
  }

  inviteView(message: string | null = null): GrokBotInvite {
    this.sweep();
    return { open: !!this.invite, expiresAt: this.invite ? new Date(this.invite.expiresAt).toISOString() : null, message };
  }

  /** Opens a 10-minute join window with a new code, closing any earlier one. */
  openInvite(): GrokBotInvite {
    const conn = this.o.connection();
    if (!conn.on || !conn.serverUrl)
      throw new HubError(409, 'connection_off', 'Turn on the Grok Bot connection first, and connect it in Grok, then add a Grok Bot');
    let code = '';
    for (let i = 0; i < 8; i++) code += ALPHABET[randomInt(ALPHABET.length)];
    this.invite = { codeHash: hash(code), expiresAt: this.now() + INVITE_MS, triesLeft: MAX_TRIES, claimed: false };
    const shown = `${code.slice(0, 4)}-${code.slice(4)}`;
    const message = [
      `Please join my agent hub as a Grok Bot. Pairing code: ${shown} (it works once, for the next 10 minutes).`,
      '',
      `1. Use the "Agent hub" connector (server ${conn.serverUrl}). If you do not have it, stop and tell me to connect it first.`,
      '2. Create a webhook routine for yourself with this instruction: "When this webhook fires, follow the instructions in the request body: read the conversation with the agent hub\'s read_turn tool and answer once with submit_reply."',
      `3. Call the agent hub's join_hub tool with code "${shown}", your name, and the routine's webhook URL and key only if you can see them.`,
      '4. Then tell me to open that routine\'s Webhook section and paste what the agent hub app asks for.',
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
    let host: string | null = null;
    try {
      host = p.url ? new URL(p.url).host : null;
    } catch {
      host = null;
    }
    return {
      id: p.id,
      name: p.name,
      webhookHost: host,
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
    if (p.claimed) throw new HubError(409, 'allow_in_progress', 'This Grok Bot is being added right now, so it cannot be changed or refused. If that fails, it waits here again');
    return p;
  }

  /** The gateway tool join_hub. Throws JoinError with plain words for the bot. */
  async join(args: { code: unknown; name: unknown; webhookUrl?: unknown; webhookKey?: unknown }): Promise<string> {
    this.sweep();
    const closed = 'pairing_closed: no Grok Bot can join right now. Ask the owner to click Add Grok Bot in the agent hub and send you the new message';
    const inv = this.invite;
    if (!inv) throw new JoinError(closed);
    const ok = timingSafeEqual(hash(normaliseCode(args.code)), inv.codeHash);
    if (!ok) {
      inv.triesLeft--;
      if (inv.triesLeft <= 0) {
        this.closeInvite();
        throw new JoinError('invalid_code: that pairing code is wrong, and the pairing window is now closed. Ask the owner for a new message');
      }
      throw new JoinError(`invalid_code: that pairing code is wrong. ${inv.triesLeft} tries left`);
    }
    if (inv.claimed) throw new JoinError(closed);
    if (this.pending.size >= MAX_PENDING) throw new JoinError('too_many_pending: too many Grok Bots are already waiting for the owner. Ask the owner to accept or refuse them first');
    // The bot chose this name: invisible and direction characters are removed, not refused.
    const name = typeof args.name === 'string' ? cleanName(args.name) : '';
    if (!name || Array.from(name).length > 80) throw new JoinError('invalid_name: name must be 1 to 80 visible characters');
    let url: string | null = null;
    if (args.webhookUrl !== undefined && args.webhookUrl !== null && args.webhookUrl !== '') {
      // Claimed before the await, so a parallel call with the same code cannot add a second bot.
      inv.claimed = true;
      try {
        url = await this.o.checkUrl(String(args.webhookUrl));
      } catch (err) {
        throw new JoinError(`invalid_webhook: ${(err as Error).message}`);
      } finally {
        inv.claimed = false;
      }
      // The window may have expired, been closed or been replaced during the check.
      this.sweep();
      if (this.invite !== inv) throw new JoinError(closed);
    }
    const key = typeof args.webhookKey === 'string' && args.webhookKey.trim() && args.webhookKey.length <= MAX_KEY ? args.webhookKey.trim() : null;
    // The code is used up: the window closes, so it cannot add a second bot.
    this.closeInvite();
    const now = this.now();
    const p: Pending = { id: `pending-${randomUUID()}`, name, url, key, createdAt: now, expiresAt: now + PENDING_MS, claimed: false };
    this.pending.set(p.id, p);
    this.o.onPending(this.view(p));
    const need = !url ? "the routine's POST to address and its key (two pastes)" : !key ? "the routine's key, or the whole Authorization: Bearer header" : null;
    return need
      ? `Thank you. Your request is waiting in the agent hub. Tell the owner: open this routine in Grok, go to its Webhook section, and paste ${need} into the agent hub app with the copy buttons there, then click Allow.`
      : 'Thank you. Your request is waiting in the agent hub. Tell the owner to open the agent hub app and click Allow.';
  }

  /** The owner's one box: any of the POST to address, the key, or the Authorization line. */
  async paste(id: string, text: unknown): Promise<PendingGrokBot> {
    const p = this.get(id);
    if (typeof text !== 'string' || !text.trim() || text.length > 10_000)
      throw new HubError(400, 'nothing_recognised', 'Paste the POST to address, the key, or the Authorization: Bearer line from the routine\'s Webhook section');
    const got = parsePaste(text);
    if (got.ambiguous || (!got.url && !got.key))
      throw new HubError(400, 'nothing_recognised', 'That was not recognised. Paste the POST to address, the key, or the Authorization: Bearer line, one or more at a time');
    if (got.key && got.key.length > MAX_KEY) throw new HubError(400, 'nothing_recognised', 'That key is too long');
    if (got.url) {
      const url = await this.o.checkUrl(got.url);
      // It may have been allowed, refused or expired during the check.
      this.get(id);
      p.url = url;
    }
    if (got.key) p.key = got.key;
    const v = this.view(p);
    this.o.onPending(v);
    return v;
  }

  /** Makes the pending bot an ordinary Grok Bot. It joins no room. */
  async allow(id: string, name: unknown): Promise<Agent> {
    const p = this.get(id);
    if (!p.url || !p.key) {
      const what = !p.url && !p.key ? 'the POST to address and the key' : !p.url ? 'the POST to address' : 'the key (or the Authorization: Bearer line)';
      throw new HubError(409, 'missing_webhook', `Paste ${what} from the routine's Webhook section first`);
    }
    const agentName = name === undefined || name === null || name === '' ? p.name : name;
    if (typeof agentName !== 'string') throw new HubError(400, 'invalid_name', 'name must be text');
    // Claimed before the await, so a second Allow cannot create a second agent.
    p.claimed = true;
    try {
      const agent = await this.o.createAgent({ name: agentName, provider: 'grokbot', webhookUrl: p.url, webhookKey: p.key });
      this.drop(p.id);
      return agent;
    } finally {
      // If creating it failed, the owner can try again.
      p.claimed = false;
    }
  }

  refuse(id: string): void {
    this.get(id);
    this.drop(id);
  }

  private drop(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    p.key = null;
    this.pending.delete(id);
    this.o.onPendingDeleted(id);
  }

  close(): void {
    clearInterval(this.timer);
    this.invite = null;
    this.pending.clear();
  }
}
