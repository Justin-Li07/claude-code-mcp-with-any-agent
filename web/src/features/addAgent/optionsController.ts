import { isSignedOutError } from '../../api/client';
import type { AgentOption } from '../../api/types';
import { Store } from '../../state/store';
import { toFieldError } from '../agents/errors';

export interface AgentOptionsDeps {
  get(): Promise<AgentOption[]>;
  refresh(): Promise<AgentOption[]>;
  /** Live updates. `null` means "the live feed reconnected: fetch again". Returns the unsubscribe function. */
  subscribe(cb: (options: AgentOption[] | null) => void): () => void;
}

export interface AgentOptionsState {
  /** null until the first answer. */
  options: AgentOption[] | null;
  loadError: string | null;
  /** A Check again request is in flight. */
  refreshing: boolean;
  refreshError: string | null;
}

/** Plain words for a failed request about agents or options. */
export function requestErrorText(err: unknown): string {
  return toFieldError(err).message;
}

/** Which CLIs the hub finds, kept live. Self-contained, so the Add agent screen can sit anywhere. */
export class AgentOptionsController {
  readonly store = new Store<AgentOptionsState>({ options: null, loadError: null, refreshing: false, refreshError: null });
  private unsub: (() => void) | null = null;
  private users = 0;

  constructor(private readonly deps: AgentOptionsDeps) {}

  start() {
    if (++this.users > 1) return;
    this.unsub = this.deps.subscribe((o) => {
      if (o) this.store.update((s) => ({ ...s, options: o, loadError: null }));
      else void this.load();
    });
    void this.load();
  }

  stop() {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    this.unsub?.();
    this.unsub = null;
  }

  async load() {
    try {
      const options = await this.deps.get();
      this.store.update((s) => ({ ...s, options, loadError: null }));
    } catch (err) {
      if (isSignedOutError(err)) return;
      this.store.update((s) => ({ ...s, loadError: s.options ? null : requestErrorText(err) }));
    }
  }

  /** Check again. A second press while checking does nothing. */
  async refresh() {
    if (this.store.get().refreshing) return;
    this.store.update((s) => ({
      ...s,
      refreshing: true,
      refreshError: null,
      options: s.options ? s.options.map((o) => ({ ...o, state: 'checking' as const, reason: null })) : s.options,
    }));
    try {
      const options = await this.deps.refresh();
      this.store.update((s) => ({ ...s, options, loadError: null }));
    } catch (err) {
      this.store.update((s) => ({ ...s, refreshError: requestErrorText(err) }));
      void this.load();
    } finally {
      this.store.update((s) => ({ ...s, refreshing: false }));
    }
  }
}
