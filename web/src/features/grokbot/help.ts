import type { GrokBotConnectionError } from '../../api/types';

/** Plain help for one failure: what happened, and the one thing to do next. */
export interface ErrorHelp {
  title: string;
  what: string;
  next: string;
  /** Label of the button that tries again. */
  retry: string;
  /** Show the hub's own message as details (unknown codes). */
  showDetails?: boolean;
  /**
   * The hub's message is the explanation and holds the next step (ngrok_failed since server
   * 4fe0e5f): it is shown as it is, in place of `what`.
   */
  hubWords?: boolean;
}

/** Links from the contract, section "ngrok sign-in in the app". Opened in a new tab with noopener noreferrer. */
export const NGROK_LINKS = {
  /** Microsoft Store page for ngrok (the link on ngrok's own download page). */
  store: 'https://apps.microsoft.com/detail/9mvs1j51gmk6',
  download: 'https://ngrok.com/download',
  /** Where the owner's authtoken is, after signing in to ngrok. */
  token: 'https://dashboard.ngrok.com/get-started/your-authtoken',
} as const;

/** No setting names, commands or links that the contract and server README do not give. */
export const ERROR_HELP: Record<GrokBotConnectionError, ErrorHelp> = {
  ngrok_missing: {
    title: 'ngrok is not installed',
    what: 'The app uses a free program called ngrok to make the web address Grok uses. It could not find ngrok on this computer.',
    next: 'Get ngrok from the Microsoft Store with the button below, then press Try again. If ngrok then needs signing in, this page will show you how.',
    retry: 'Try again',
  },
  ngrok_signed_out: {
    title: 'ngrok is not signed in',
    what: 'ngrok is installed, but it is not signed in to an ngrok account, so it cannot make a web address.',
    next: 'Paste your ngrok token below, once. The app keeps it safe and uses it each time it starts ngrok.',
    retry: 'Try again',
  },
  ngrok_busy: {
    title: 'Another ngrok is already running',
    what: 'ngrok is already running for something else. The free ngrok plan allows only one at a time.',
    next: 'Close the other ngrok window, then press Try again.',
    retry: 'Try again',
  },
  ngrok_inspecting: {
    title: 'Your own ngrok window would keep a copy of the password',
    what: 'You already have an ngrok window open for this app, and it records every request. That record would include the password, where other programs on this computer could read it.',
    next: 'Close that ngrok window, then press Try again. The app will start its own, which records nothing.',
    retry: 'Try again',
  },
  no_internet: {
    title: 'ngrok could not get online',
    what: 'ngrok could not reach its service, or its service said no.',
    next: 'Check that this computer is connected to the internet, then press Try again.',
    retry: 'Try again',
  },
  port_busy: {
    title: 'Another program is in the way',
    what: 'Another program on this computer is using the spot the Grok Bot connection needs.',
    next: 'Close programs you do not need, then press Try again. If it still fails, restart the computer and try again.',
    retry: 'Try again',
  },
  address_check_failed: {
    title: 'The new web address did not work',
    what: 'The app made a web address, but a test visit to it did not come back to this app.',
    next: 'Press Try again. If it fails again, wait a minute first.',
    retry: 'Try again',
  },
  tunnel_lost: {
    title: 'The connection stopped',
    what: 'It was working, and then the web address stopped. ngrok may have closed, or the internet may have dropped. Grok Bots cannot reach the app right now.',
    next: 'Press Turn on again. If the web address changes, this page will tell you what to update in Grok.',
    retry: 'Turn on again',
  },
  credential_store: {
    title: 'The password could not be read or saved',
    what: 'The app keeps the password in Windows Credential Manager, and that did not work.',
    next: 'Restart the app, then press Try again.',
    retry: 'Try again',
  },
  environment_invalid: {
    title: 'The settings made outside the app are not valid',
    what: 'This connection is set up outside the app, and those settings are not valid, so it stays off.',
    next: 'Ask the person who set up this app to fix those settings and restart it. Then press Check again.',
    retry: 'Check again',
  },
  ngrok_failed: {
    title: 'ngrok could not make the web address',
    what: 'ngrok stopped before the web address was ready.',
    next: 'Do what the message above says, then press Try again.',
    retry: 'Try again',
    hubWords: true,
  },
};

export const UNKNOWN_ERROR_HELP: ErrorHelp = {
  title: 'It could not be turned on',
  what: 'Something went wrong while turning it on. The app’s own words are below.',
  next: 'Press Try again.',
  retry: 'Try again',
  showDetails: true,
};

export function errorHelp(code: string, hubMessage?: string | null, opts: { hasNgrokToken?: boolean } = {}): ErrorHelp {
  const h = (ERROR_HELP as Record<string, ErrorHelp | undefined>)[code] ?? UNKNOWN_ERROR_HELP;
  // ngrok refused the token saved in the app: the hub's words say so and what to do.
  if (code === 'ngrok_signed_out' && opts.hasNgrokToken && hubMessage)
    return { ...h, title: 'ngrok did not accept the saved token', next: 'Paste your token again below.', hubWords: true };
  // ngrok_missing because NGROK_PATH names no program (server 4fe0e5f): the hub's words say what to
  // fix; the Microsoft Store advice would contradict them.
  if (code === 'ngrok_missing' && hubMessage && /\bNGROK_PATH\b/.test(hubMessage))
    return { ...h, title: 'ngrok was not found where the app was told to look', next: 'Do what the message above says, then press Try again.', hubWords: true };
  return h;
}

/**
 * ngrok_failed with no reason from ngrok: since contract v1.27 the hub's words say to paste the
 * authtoken again, so the page has to offer the box.
 */
export function asksForTokenAgain(code: string, hubMessage?: string | null): boolean {
  return code === 'ngrok_failed' && /paste your ngrok authtoken again/i.test(hubMessage ?? '');
}

/** Whether ngrok_missing should offer the Microsoft Store (not when NGROK_PATH is the problem). */
export function offerNgrokInstall(code: string, hubMessage?: string | null): boolean {
  return code === 'ngrok_missing' && !errorHelp(code, hubMessage).hubWords;
}

// Control characters and bidirectional overrides, which could disguise untrusted text.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** Untrusted text from ngrok, Grok or the hub, made safe to show as plain text and kept short. */
export function plainText(s: string | null | undefined, max = 300): string {
  if (!s) return '';
  const t = s.replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** A server URL as the hub should report it: https, a host, and the /mcp path. */
export function looksLikeServerUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !!u.hostname && u.pathname === '/mcp' && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/** Setting names such as GATEWAY_TOKEN, which mean nothing to the owner. */
const SETTING_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

/**
 * Why a Grok Bot is unavailable, in plain words. When the connection is off, say so in the app's
 * words; never show setting names from the hub.
 */
export function plainAgentReason(reason: string | null, opts: { grokbot: boolean; connectionOff: boolean }): string {
  if (opts.grokbot && opts.connectionOff) return 'The Grok Bot connection is off, so Grok Bots cannot read or answer chats.';
  const r = plainText(reason, 300);
  if (!r) return 'No reason was given.';
  if (SETTING_NAME.test(r)) {
    return opts.grokbot
      ? 'The Grok Bot connection is not working, so Grok Bots cannot read or answer chats.'
      : 'This agent is not set up yet. Something in the app’s settings is missing.';
  }
  return r;
}
