import { randomBytes } from 'node:crypto';

export interface TurnEntry {
  roomId: string;
  agentId: string;
  /** The bot's own streaming message for this turn. */
  messageId: string;
}

interface Slot extends TurnEntry {
  used: boolean;
  resolve: (text: string) => void;
  onRead?: () => void;
}

/**
 * Turn tokens for Grok Bots. Kept in memory only: a restart, stop or the end of the turn expires
 * them. Each token is 256 random bits and accepts exactly one reply.
 */
export class TurnTokens {
  private slots = new Map<string, Slot>();

  issue(entry: TurnEntry, onRead?: () => void): { token: string; reply: Promise<string> } {
    const token = randomBytes(32).toString('base64url');
    let resolve!: (t: string) => void;
    const reply = new Promise<string>((r) => (resolve = r));
    this.slots.set(token, { ...entry, used: false, resolve, onRead });
    return { token, reply };
  }

  /** The turn for a live, unused token, or null. */
  peek(token: unknown): TurnEntry | null {
    if (typeof token !== 'string') return null;
    const s = this.slots.get(token);
    if (!s || s.used) return null;
    return { roomId: s.roomId, agentId: s.agentId, messageId: s.messageId };
  }

  /** The bot read the conversation with this token. */
  noteRead(token: string): void {
    this.slots.get(token)?.onRead?.();
  }

  /** Accepts the reply if the token is live and unused. Synchronous, so exactly one caller wins. */
  submit(token: unknown, text: string): boolean {
    if (typeof token !== 'string') return false;
    const s = this.slots.get(token);
    if (!s || s.used) return false;
    s.used = true;
    s.resolve(text);
    return true;
  }

  expire(token: string): void {
    this.slots.delete(token);
  }

  /** Expires every token of one agent. */
  expireAgent(agentId: string): void {
    for (const [t, s] of this.slots) if (s.agentId === agentId) this.slots.delete(t);
  }

  get size(): number {
    return this.slots.size;
  }

  clear(): void {
    this.slots.clear();
  }
}
