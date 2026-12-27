// Contract v1.20 "One-button agents": which CLIs the hub finds, faked. The scenario per provider
// is set with /__fake/agent-options and shows after the next check (refresh, or `recheck`).

import type { AgentOption, OptionProvider } from '../src/api/types';

export const OPTION_PROVIDERS: OptionProvider[] = ['claude', 'gpt', 'gemini'];

export const DEFAULT_NAMES: Record<OptionProvider, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini' };

/** The contract's setup table. */
export const SETUP: Record<OptionProvider, AgentOption['setup']> = {
  claude: {
    install: { text: 'Install Claude Code from https://code.claude.com/docs', command: null, url: 'https://code.claude.com/docs' },
    signIn: { text: 'Run claude once and sign in with your Claude plan', command: 'claude', url: null },
  },
  gpt: {
    install: { text: 'Install the Codex command-line app', command: 'npm install -g @openai/codex', url: null },
    signIn: { text: 'Sign in with your ChatGPT plan', command: 'codex login', url: null },
  },
  gemini: {
    install: { text: 'Install the Gemini command-line app', command: 'npm install -g @google/gemini-cli', url: null },
    signIn: {
      text: 'Run gemini once and choose Sign in with Google (a Google AI Pro or Ultra account; free accounts no longer work)',
      command: 'gemini',
      url: null,
    },
  },
};

export interface Scenario {
  state: Exclude<AgentOption['state'], 'checking'>;
  reason: string | null;
  version: string | null;
}

const DEFAULT_REASON: Record<Scenario['state'], string | null> = {
  ready: null,
  not_installed: 'not installed on this computer',
  not_signed_in: 'installed, but not signed in',
  error: 'signed in with an API key, which this app does not use',
};

export interface OptionsControl {
  provider?: OptionProvider;
  state?: Scenario['state'];
  reason?: string | null;
  version?: string | null;
  /** How long a check takes, in ms. */
  refreshMs?: number;
  /** The next refresh fails with 500. */
  failRefresh?: boolean;
  /** Run a check now, as the five-minute recheck does. */
  recheck?: boolean;
}

export class FakeAgentOptions {
  private scenario: Record<OptionProvider, Scenario> = {
    claude: { state: 'ready', reason: null, version: '2.1.0' },
    gpt: { state: 'ready', reason: null, version: '0.40.0' },
    gemini: { state: 'not_installed', reason: 'Gemini CLI is not installed', version: null },
  };
  /** What the hub last found (what GET returns), until the next check. */
  private found: Record<OptionProvider, Scenario> = structuredClone(this.scenario);
  private checking: Promise<AgentOption[]> | null = null;
  private isChecking = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  failRefreshNext = false;

  constructor(
    private refreshMs: number,
    private readonly ctx: {
      defaults: (p: OptionProvider) => AgentOption['defaults'];
      agentIds: (p: OptionProvider) => string[];
      emit: (options: AgentOption[]) => void;
    },
  ) {}

  list(): AgentOption[] {
    return OPTION_PROVIDERS.map((p) => ({
      provider: p,
      state: this.isChecking ? 'checking' : this.found[p].state,
      reason: this.isChecking ? null : this.found[p].state === 'ready' ? null : this.found[p].reason,
      version: this.found[p].version,
      defaults: this.ctx.defaults(p),
      agentIds: this.ctx.agentIds(p),
      setup: structuredClone(SETUP[p]),
    }));
  }

  /** Whether the hub currently finds this CLI ready. */
  ready(p: OptionProvider) {
    return this.found[p].state === 'ready';
  }

  refresh(): Promise<AgentOption[]> {
    if (this.checking) return this.checking;
    this.isChecking = true;
    this.checking = new Promise((resolve) => {
      this.ctx.emit(this.list());
      this.timer = setTimeout(() => {
        this.timer = null;
        this.found = structuredClone(this.scenario);
        this.checking = null;
        this.isChecking = false;
        const out = this.list();
        this.ctx.emit(out);
        resolve(out);
      }, this.refreshMs);
    });
    return this.checking;
  }

  control(b: OptionsControl): AgentOption[] {
    if (typeof b.refreshMs === 'number' && b.refreshMs >= 0) this.refreshMs = b.refreshMs;
    if (b.failRefresh !== undefined) this.failRefreshNext = b.failRefresh === true;
    if (b.provider && OPTION_PROVIDERS.includes(b.provider)) {
      const cur = this.scenario[b.provider];
      const state = b.state ?? cur.state;
      this.scenario[b.provider] = {
        state,
        reason: b.reason !== undefined ? b.reason : b.state ? DEFAULT_REASON[state] : cur.reason,
        version: b.version !== undefined ? b.version : state === 'not_installed' ? null : cur.version ?? '1.0.0',
      };
    }
    if (b.recheck) void this.refresh();
    return this.list();
  }

  shutdown() {
    if (this.timer) clearTimeout(this.timer);
    this.isChecking = false;
  }
}
