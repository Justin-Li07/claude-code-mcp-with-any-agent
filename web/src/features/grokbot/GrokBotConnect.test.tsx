import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import { GROKBOT_CONNECTION_ERRORS, type GrokBotConnection } from '../../api/types';
import { AgentsScreen } from '../agents';
import { GrokBotConnect } from './GrokBotConnect';
import { GrokConnectionController, type ClipboardLike, type GrokConnectionDeps } from './connectionController';
import { ERROR_HELP } from './help';

const PASSWORD = 'Bearer pw-SECRET-0123456789abcdefghijklmnopqrstuvwxyz';
const URL1 = 'https://fake-tunnel-1.example.invalid/mcp';
const URL0 = 'https://fake-tunnel-0.example.invalid/mcp';

function conn(p: Partial<GrokBotConnection> = {}): GrokBotConnection {
  return {
    state: 'off',
    error: null,
    serverUrl: null,
    headerName: 'Authorization',
    hasPassword: false,
    hasNgrokToken: false,
    autoStart: false,
    setBy: 'app',
    tunnel: null,
    serverUrlChanged: false,
    previousServerUrl: null,
    lastConnectedAt: null,
    notice: null,
    ...p,
  };
}

/** In-memory deps that tests drive by hand. */
function fakeDeps(initial: GrokBotConnection) {
  let current = initial;
  let listener: ((c: GrokBotConnection | null) => void) | null = null;
  const calls: string[] = [];
  let pendingOn: ((c: GrokBotConnection) => void) | null = null;
  const d = {
    calls,
    get current() {
      return current;
    },
    /** Push a live event. */
    push(c: GrokBotConnection) {
      current = c;
      act(() => listener?.(c));
    },
    /** Make `on` wait until resolveOn is called. */
    holdOn: false,
    resolveOn(c: GrokBotConnection) {
      current = c;
      const r = pendingOn;
      pendingOn = null;
      r?.(c);
    },
    onError: null as unknown,
    authError: null as unknown,
    tokenError: null as unknown,
    /** Every text sent as an ngrok token, to check it went to the hub and nowhere else. */
    tokensSent: [] as string[],
    deps: {
      get: vi.fn(async () => current),
      turnOn: vi.fn(async (b: { autoStart: boolean }) => {
        calls.push(`on:${b.autoStart}`);
        if (d.onError) throw d.onError;
        current = conn({ ...current, state: 'starting' });
        listener?.(current);
        if (d.holdOn) return new Promise<GrokBotConnection>((r) => (pendingOn = r));
        current = conn({ ...current, state: 'waiting', serverUrl: URL1, hasPassword: true, autoStart: b.autoStart, tunnel: 'hub' });
        return current;
      }),
      turnOff: vi.fn(async () => {
        calls.push('off');
        current = conn({ ...current, state: 'off', serverUrl: null, autoStart: false, tunnel: null });
        return current;
      }),
      newPassword: vi.fn(async () => {
        calls.push('new-password');
        current = conn({ ...current, state: current.state === 'connected' ? 'waiting' : current.state });
        return current;
      }),
      setAutoStart: vi.fn(async (v: boolean) => {
        calls.push(`auto:${v}`);
        current = conn({ ...current, autoStart: v });
        return current;
      }),
      authorization: vi.fn(async () => {
        if (d.authError) throw d.authError;
        return { headerName: 'Authorization', value: PASSWORD };
      }),
      setNgrokToken: vi.fn(async (text: string) => {
        calls.push('set-token');
        d.tokensSent.push(text);
        if (d.tokenError) throw d.tokenError;
        current = conn({ ...current, hasNgrokToken: true });
        return current;
      }),
      deleteNgrokToken: vi.fn(async () => {
        calls.push('delete-token');
        if (d.tokenError) throw d.tokenError;
        current = conn({ ...current, hasNgrokToken: false });
        return current;
      }),
      subscribe: (cb: (c: GrokBotConnection | null) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    } satisfies GrokConnectionDeps,
  };
  return d;
}

function fakeClipboard() {
  const cb = { text: '', fail: false, writeText: vi.fn(async (t: string) => {
    if (cb.fail) throw new Error('NotAllowedError');
    cb.text = t;
  }) };
  return cb as ClipboardLike & { text: string; fail: boolean; writeText: ReturnType<typeof vi.fn> };
}

function setup(initial: GrokBotConnection) {
  const d = fakeDeps(initial);
  const controller = new GrokConnectionController(d.deps);
  const clipboard = fakeClipboard();
  const user = userEvent.setup();
  const utils = render(<GrokBotConnect controller={controller} clipboard={clipboard} />);
  return { d, controller, clipboard, user, ...utils };
}

/** Nothing of the password may stay in the page, storage or the part's state. */
function expectNoPasswordAnywhere(controller: GrokConnectionController) {
  const secretPart = PASSWORD.slice('Bearer '.length);
  expect(document.documentElement.outerHTML).not.toContain(secretPart);
  for (const store of [localStorage, sessionStorage]) {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i)!;
      expect(k + (store.getItem(k) ?? '')).not.toContain(secretPart);
    }
  }
  expect(JSON.stringify(controller.store.get())).not.toContain(secretPart);
}

describe('Connect Grok Bot: off', () => {
  it('says what it opens, what a Grok Bot can read, and that it comes back by itself, before the first click', async () => {
    setup(conn());
    const part = await screen.findByRole('region', { name: 'Grok Bot connection' });
    expect(within(part).getByText('Off')).toBeInTheDocument();
    expect(part).toHaveTextContent(/one web address, made with a free program called ngrok/i);
    expect(part).toHaveTextContent(/never to the rest of this app/i);
    expect(part).toHaveTextContent(/without the password is turned away/i);
    expect(part).toHaveTextContent(/read the latest messages of the room it was asked to answer, and send one reply/i);
    expect(part).toHaveTextContent(/Recall on and a Grok Bot in them/i);
    expect(part).toHaveTextContent(/cannot see your files, project folders, settings, keys/i);
    expect(part).toHaveTextContent(/comes back by itself each time the app starts/i);
    const auto = within(part).getByRole('checkbox', { name: /turn on by itself when the app starts/i });
    expect(auto).toBeChecked();
    expect(within(part).getByRole('button', { name: 'Connect Grok Bot' })).toBeEnabled();
    // No setting names anywhere.
    expect(part.textContent).not.toMatch(/[A-Z]+_[A-Z_]+/);
  });

  it('one click turns it on, sending the auto-start choice', async () => {
    const { d, user } = setup(conn());
    await user.click(await screen.findByRole('checkbox', { name: /turn on by itself/i }));
    await user.click(screen.getByRole('button', { name: 'Connect Grok Bot' }));
    expect(d.calls).toEqual(['on:false']);
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
  });
});

describe('Connect Grok Bot: starting', () => {
  afterEach(() => vi.useRealTimers());

  it('shows progress and does not time out early', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const d = fakeDeps(conn());
    d.holdOn = true;
    const controller = new GrokConnectionController(d.deps);
    render(<GrokBotConnect controller={controller} clipboard={fakeClipboard()} />);
    const btn = await screen.findByRole('button', { name: 'Connect Grok Bot' });
    act(() => btn.click());
    expect(await screen.findByText(/Turning on the Grok Bot connection/)).toBeInTheDocument();
    expect(screen.getByText(/can take about a minute/i)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Turning on' })).toBeInTheDocument();
    // Two minutes later it is still waiting for the hub, with no error.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(screen.getByText(/Turning on the Grok Bot connection/)).toBeInTheDocument();
    expect(screen.getByText(/taking longer than usual/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => d.resolveOn(conn({ state: 'waiting', serverUrl: URL1, hasPassword: true, autoStart: true })));
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
  });

  it('shows starting from a live event too (turned on from outside the page)', async () => {
    const { d } = setup(conn());
    await screen.findByRole('button', { name: 'Connect Grok Bot' });
    d.push(conn({ state: 'starting' }));
    expect(await screen.findByText(/Turning on the Grok Bot connection/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Grok Bot' })).toBeNull();
  });
});

describe('Connect Grok Bot: steps for Grok', () => {
  const waiting = conn({ state: 'waiting', serverUrl: URL1, hasPassword: true, autoStart: true, tunnel: 'hub' });

  it('shows numbered steps with the exact Grok menu names and values', async () => {
    setup(waiting);
    await screen.findByText('Waiting for Grok', { selector: '.gc-pill' });
    const part = screen.getByRole('region', { name: 'Grok Bot connection' });
    const items = within(part.querySelector('ol.gc-steps') as HTMLElement).getAllByRole('listitem');
    expect(items).toHaveLength(7);
    expect(items[0]).toHaveTextContent('In Grok, open Connect apps.');
    expect(items[1]).toHaveTextContent('Choose Add a custom connector.');
    expect(items[2]).toHaveTextContent('Name:Agent hub');
    expect(items[3]).toHaveTextContent('For Type, choose Remote HTTPS.');
    expect(items[4]).toHaveTextContent(`Server URL:${URL1}`);
    expect(items[5]).toHaveTextContent('Header name:Authorization');
    expect(items[5]).toHaveTextContent('Header value:');
    expect(items[6]).toHaveTextContent('Press Add plugin.');
    expect(part).toHaveTextContent(/Waiting for Grok/);
    expect(part).toHaveTextContent('No Grok Bot has connected yet.');
  });

  it('copies the name, Server URL and header name', async () => {
    const { user, clipboard } = setup(waiting);
    await user.click(await screen.findByRole('button', { name: 'Copy Name' }));
    expect(clipboard.text).toBe('Agent hub');
    await user.click(screen.getByRole('button', { name: 'Copy Server URL' }));
    expect(clipboard.text).toBe(URL1);
    await user.click(screen.getByRole('button', { name: 'Copy Header name' }));
    expect(clipboard.text).toBe('Authorization');
    expect(screen.getAllByText('Copied.').length).toBeGreaterThan(0);
  });

  it('fetches the Authorization value only on Copy, puts it on the clipboard and keeps it nowhere', async () => {
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    const err = vi.spyOn(console, 'error');
    const { user, clipboard, d, controller } = setup(waiting);
    const btn = await screen.findByRole('button', { name: 'Copy header value' });
    expect(d.deps.authorization).not.toHaveBeenCalled();
    expect(screen.getByText('••••••••••••')).toBeInTheDocument();
    await user.click(btn);
    await waitFor(() => expect(clipboard.text).toBe(PASSWORD));
    expect(d.deps.authorization).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Copied\. Paste it as the header value in Grok/)).toBeInTheDocument();
    expectNoPasswordAnywhere(controller);
    for (const spy of [log, warn, err]) for (const c of spy.mock.calls) expect(JSON.stringify(c)).not.toContain('SECRET');
    // No input or attribute holds it either.
    for (const el of document.querySelectorAll('input, textarea')) expect((el as HTMLInputElement).value).not.toContain('SECRET');
  });

  it('says when copying failed and lets the owner try again safely', async () => {
    const { user, clipboard, controller } = setup(waiting);
    clipboard.fail = true;
    await user.click(await screen.findByRole('button', { name: 'Copy header value' }));
    expect(await screen.findByText(/Copying did not work: the browser did not allow it/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy header value' })).toHaveTextContent('Copy again');
    expectNoPasswordAnywhere(controller);
    clipboard.fail = false;
    await user.click(screen.getByRole('button', { name: 'Copy header value' }));
    await waitFor(() => expect(clipboard.text).toBe(PASSWORD));
    expectNoPasswordAnywhere(controller);
  });

  it('says when the value could not be fetched, without any of it in the message', async () => {
    const { user, d, controller } = setup(waiting);
    d.authError = new ApiError(500, 'credential_store_unavailable', 'nope');
    await user.click(await screen.findByRole('button', { name: 'Copy header value' }));
    expect(await screen.findByText(/could not be fetched\. Press Copy again/)).toBeInTheDocument();
    d.authError = new ApiError(404, 'no_password', 'none');
    await user.click(screen.getByRole('button', { name: 'Copy header value' }));
    expect(await screen.findByText(/There is no password yet/)).toBeInTheDocument();
    expectNoPasswordAnywhere(controller);
  });

  it('copy fails cleanly when the browser has no clipboard', async () => {
    const d = fakeDeps(waiting);
    const controller = new GrokConnectionController(d.deps);
    const user = userEvent.setup();
    render(<GrokBotConnect controller={controller} clipboard={null} />);
    await user.click(await screen.findByRole('button', { name: 'Copy header value' }));
    expect(await screen.findByText(/Copying did not work/)).toBeInTheDocument();
    // Without a clipboard the value is not even fetched.
    expect(d.deps.authorization).not.toHaveBeenCalled();
  });

  it('shows connected only when the hub says so, and when a Grok Bot last connected', async () => {
    const { d } = setup(waiting);
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
    d.push(conn({ ...waiting, state: 'connected', lastConnectedAt: new Date(Date.now() - 5.5 * 60_000).toISOString() }));
    expect(await screen.findByText('Connected', { selector: '.gc-pill' })).toBeInTheDocument();
    expect(screen.getByText(/A Grok Bot last connected 5 minutes ago/)).toBeInTheDocument();
    expect(screen.getByText('Grok Bot connection: Connected')).toBeInTheDocument();
    // Steps stay available, folded away.
    expect(screen.getByText('Show the steps for Grok again')).toBeInTheDocument();
  });

  it('says when the tunnel is the owner’s own ngrok window', async () => {
    setup(conn({ ...waiting, tunnel: 'owner' }));
    expect(await screen.findByText(/uses an ngrok window you started yourself/)).toBeInTheDocument();
  });

  it('does not offer a Server URL that does not look right', async () => {
    setup(conn({ ...waiting, serverUrl: 'javascript:alert(1)' }));
    expect(await screen.findByText(/did not report a usable Server URL/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy Server URL' })).toBeNull();
  });
});

describe('Connect Grok Bot: errors', () => {
  it.each(GROKBOT_CONNECTION_ERRORS.filter((c) => c !== 'environment_invalid'))('%s: plain help, one next step, and a retry button', async (code) => {
    const { user, d } = setup(conn({ state: 'failed', error: { code, message: 'ngrok said <b>no</b>' }, hasPassword: true }));
    const alert = (await screen.findAllByRole('alert'))[0]!;
    const help = ERROR_HELP[code];
    expect(alert).toHaveTextContent(help.title);
    expect(alert).toHaveTextContent(`What to do: ${help.next}`);
    if (help.hubWords) expect(alert).toHaveTextContent('ngrok said <b>no</b>');
    expect(alert.textContent).not.toMatch(/[A-Z]+_[A-Z_]+/);
    // No invented commands or links: only the contract's links, for ngrok missing or signed out.
    const allowed = ['https://apps.microsoft.com/detail/9mvs1j51gmk6', 'https://ngrok.com/download', 'https://dashboard.ngrok.com/get-started/your-authtoken'];
    for (const a of Array.from(alert.querySelectorAll('a'))) expect(allowed).toContain(a.getAttribute('href'));
    if (code !== 'ngrok_missing' && code !== 'ngrok_signed_out') expect(alert.querySelector('a')).toBeNull();
    if (code !== 'ngrok_failed') expect(alert).not.toHaveTextContent('ngrok said');
    await user.click(within(alert).getByRole('button', { name: help.retry }));
    expect(d.calls[0]).toMatch(/^on:/);
  });

  it('an unknown code still gets help and the hub’s words, made safe', async () => {
    setup(conn({ state: 'failed', error: { code: 'brand_new', message: 'bad\u202eevil\u0007 thing' } }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('It could not be turned on');
    expect(alert).toHaveTextContent('badevil thing');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a request that fails (not a failed state) says so and offers Try again', async () => {
    const { user, d } = setup(conn());
    d.onError = new ApiError(0, 'network', 'down');
    await user.click(await screen.findByRole('button', { name: 'Connect Grok Bot' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not be reached/);
    d.onError = null;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
  });

  it('shows tunnel_lost from a live event while connected', async () => {
    const { d } = setup(conn({ state: 'connected', serverUrl: URL1, hasPassword: true }));
    await screen.findByText('Connected', { selector: '.gc-pill' });
    d.push(conn({ state: 'failed', error: { code: 'tunnel_lost', message: 'x' }, hasPassword: true }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The connection stopped');
    expect(screen.getByRole('button', { name: 'Turn on again' })).toBeInTheDocument();
  });
});

describe('Connect Grok Bot: Server URL changed', () => {
  it('is hard to miss, shows old and new, and says where to update it', async () => {
    const { user, clipboard } = setup(
      conn({ state: 'waiting', serverUrl: URL1, previousServerUrl: URL0, serverUrlChanged: true, hasPassword: true, autoStart: true }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The Server URL changed. Update it in Grok.');
    expect(alert).toHaveTextContent(URL0);
    expect(alert).toHaveTextContent(URL1);
    expect(alert).toHaveTextContent(/open Connect apps, open your Agent hub connector, and replace its Server URL/);
    await user.click(within(alert).getByRole('button', { name: 'Copy New Server URL' }));
    expect(clipboard.text).toBe(URL1);
  });
});

describe('Connect Grok Bot: turn off and replace password', () => {
  const waiting = conn({ state: 'connected', serverUrl: URL1, hasPassword: true, autoStart: true, tunnel: 'hub' });

  it('turn off says what it means for all Grok Bots, and Escape cancels', async () => {
    const { user, d } = setup(waiting);
    await user.click(await screen.findByRole('button', { name: 'Turn off' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Turn off the Grok Bot connection?' });
    expect(dialog).toHaveTextContent(/All your Grok Bots stop being able to reach this app/);
    expect(dialog).toHaveTextContent(/not come back by itself when the app starts/);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Turn off' })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Turn off' }));
    expect(d.calls).toEqual(['off']);
    expect(await screen.findByRole('button', { name: 'Connect Grok Bot' })).toBeInTheDocument();
  });

  it('new password has one confirmation saying every connector in Grok must be updated', async () => {
    const { user, d } = setup(waiting);
    await user.click(await screen.findByRole('button', { name: 'New password' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Make a new password?' });
    expect(dialog).toHaveTextContent(/Every connector in Grok that uses it must then be updated/);
    await user.click(within(dialog).getByRole('button', { name: 'New password' }));
    expect(d.calls).toEqual(['new-password']);
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
  });

  it('shows the notice field', async () => {
    setup(conn({ notice: 'Your own ngrok window is still open. You can close it now.' }));
    expect(await screen.findByText('Your own ngrok window is still open. You can close it now.')).toBeInTheDocument();
  });

  it('auto-start can be changed while on', async () => {
    const { user, d } = setup(waiting);
    const box = await screen.findByRole('checkbox', { name: /turn on by itself/i });
    expect(box).toBeChecked();
    await user.click(box);
    expect(d.calls).toEqual(['auto:false']);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /turn on by itself/i })).not.toBeChecked());
  });
});

describe('Connect Grok Bot: set by environment', () => {
  it('says the settings are managed outside the app and disables what would fail', async () => {
    const { user, clipboard } = setup(conn({ state: 'waiting', serverUrl: URL1, hasPassword: true, setBy: 'environment' }));
    expect(await screen.findByText('Managed outside the app')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /turn on by itself/i })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New password' })).toBeNull();
    // Copy still works: the hub returns the environment's password.
    await user.click(screen.getByRole('button', { name: 'Copy header value' }));
    await waitFor(() => expect(clipboard.text).toBe(PASSWORD));
  });

  it('environment_invalid: plain help and Check again', async () => {
    const { user, d } = setup(conn({ state: 'failed', setBy: 'environment', error: { code: 'environment_invalid', message: 'GATEWAY_TOKEN too short' } }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ERROR_HELP.environment_invalid.title);
    expect(alert.textContent).not.toContain('GATEWAY_TOKEN');
    const before = d.deps.get.mock.calls.length;
    await user.click(within(alert).getByRole('button', { name: 'Check again' }));
    expect(d.deps.get.mock.calls.length).toBe(before + 1);
    expect(d.deps.turnOn).not.toHaveBeenCalled();
  });
});

describe('Connect Grok Bot on the Agents screen', () => {
  function bot(p: object = {}) {
    return {
      id: 'helper',
      name: 'Helper',
      provider: 'grokbot' as const,
      model: null,
      status: 'unavailable' as const,
      busyRoomIds: [],
      statusReason: 'The Grok Bot gateway is off. Set GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST',
      instructions: '',
      webhookHost: 'hooks.example.com',
      hasWebhookKey: true,
      teamRoomId: null,
      ...p,
    };
  }

  it('shows the button on a Grok Bot card whose connection is off, in plain words', async () => {
    const d = fakeDeps(conn());
    const controller = new GrokConnectionController(d.deps);
    const user = userEvent.setup();
    render(
      <AgentsScreen agents={[bot()]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} grokConnect={controller} />,
    );
    const card = await screen.findByRole('listitem', { name: 'Helper' });
    await waitFor(() => expect(within(card).getByRole('button', { name: 'Connect Grok Bot' })).toBeInTheDocument());
    expect(within(card).getAllByText(/The Grok Bot connection is off/)).toHaveLength(1);
    expect(card).toHaveTextContent('The Grok Bot connection is off, so Grok Bots cannot read or answer chats.');
    expect(card).toHaveTextContent(/password-locked door for Grok Bots/);
    expect(card).toHaveTextContent(/comes back by itself when the app starts/);
    expect(document.body.textContent).not.toMatch(/GATEWAY|[A-Z]+_[A-Z_]+/);
    await user.click(within(card).getByRole('button', { name: 'Connect Grok Bot' }));
    expect(d.calls).toEqual(['on:true']);
    await waitFor(() => expect(within(card).queryByRole('button', { name: 'Connect Grok Bot' })).toBeNull());
  });

  it('shows no card button once connected', async () => {
    const d = fakeDeps(conn({ state: 'connected', serverUrl: URL1, hasPassword: true }));
    const controller = new GrokConnectionController(d.deps);
    render(
      <AgentsScreen agents={[bot({ status: 'ready', statusReason: null })]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} grokConnect={controller} />,
    );
    await screen.findByText('Connected', { selector: '.gc-pill' });
    const card = screen.getByRole('listitem', { name: 'Helper' });
    expect(within(card).queryByRole('button', { name: 'Connect Grok Bot' })).toBeNull();
  });

  it('keeps the webhook fields under Set up by hand', async () => {
    const user = userEvent.setup();
    render(<AgentsScreen agents={[]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Add agent' }));
    await user.selectOptions(screen.getByLabelText(/provider/i), 'grokbot');
    const toggle = screen.getByRole('button', { name: 'Set up by hand' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText(/webhook address/i)).not.toBeVisible();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText(/webhook address/i)).toBeVisible();
  });

  it('opens Set up by hand when the webhook fields need fixing', async () => {
    const user = userEvent.setup();
    render(<AgentsScreen agents={[]} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Add agent' }));
    await user.type(screen.getByLabelText(/^name/i), 'Bot');
    await user.selectOptions(screen.getByLabelText(/provider/i), 'grokbot');
    await user.click(screen.getAllByRole('button', { name: 'Add agent' }).at(-1)!);
    expect(screen.getByLabelText(/webhook address/i)).toBeVisible();
    expect(screen.getByLabelText(/webhook address/i)).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('ngrok sign-in in the app (contract v1.21)', () => {
  const TOKEN = '2abcDEFghiJKLmnoPQRstu_vwxyz-0123456789';

  function expectNoTokenAnywhere(controller: GrokConnectionController) {
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    for (const el of Array.from(document.querySelectorAll('input'))) expect(el.value).not.toContain(TOKEN);
    for (const store of [localStorage, sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i)!;
        expect(k + (store.getItem(k) ?? '')).not.toContain(TOKEN);
      }
    }
    expect(JSON.stringify(controller.store.get())).not.toContain(TOKEN);
  }

  it('ngrok missing: the Microsoft Store link from the contract, as a button, in a new tab without referrer', async () => {
    setup(conn({ state: 'failed', error: { code: 'ngrok_missing', message: 'x' } }));
    const link = await screen.findByRole('link', { name: /Get ngrok from the Microsoft Store/ });
    expect(link).toHaveAttribute('href', 'https://apps.microsoft.com/detail/9mvs1j51gmk6');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toMatch(/noopener/);
    expect(link.getAttribute('rel')).toMatch(/noreferrer/);
    const dl = screen.getByRole('link', { name: /ngrok’s own download page/ });
    expect(dl).toHaveAttribute('href', 'https://ngrok.com/download');
    expect(dl.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByLabelText(/paste it here/)).toBeNull();
  });

  it('signed out: a link to the token page that may ask to sign in, and one hidden box', async () => {
    setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'x' } }));
    const link = await screen.findByRole('link', { name: /Open the ngrok token page/ });
    expect(link).toHaveAttribute('href', 'https://dashboard.ngrok.com/get-started/your-authtoken');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText(/may ask you to sign in to ngrok first/)).toBeInTheDocument();
    const box = screen.getByLabelText(/paste it here/);
    expect(box).toHaveAttribute('type', 'password');
    expect(box).toHaveAttribute('autocomplete', 'off');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
  });

  it('saves the token, empties the box at once, and carries on connecting with the same click', async () => {
    const { d, controller, user } = setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'x' } }));
    const box = (await screen.findByLabelText(/paste it here/)) as HTMLInputElement;
    await user.click(box);
    await user.paste(TOKEN);
    await user.click(screen.getByRole('button', { name: 'Save and try again' }));
    expect(box.value).toBe('');
    expect(d.tokensSent).toEqual([TOKEN]);
    await waitFor(() => expect(d.calls).toEqual(['set-token', 'on:true']));
    expect(await screen.findByText('Waiting for Grok', { selector: '.gc-pill' })).toBeInTheDocument();
    expect(screen.getByText(/An ngrok token is saved in this app/)).toBeInTheDocument();
    expectNoTokenAnywhere(controller);
  });

  it('takes the whole command too, and Enter sends it', async () => {
    const { d, user } = setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'x' } }));
    const box = await screen.findByLabelText(/paste it here/);
    await user.click(box);
    await user.paste(`ngrok config add-authtoken ${TOKEN}`);
    await user.keyboard('{Enter}');
    expect(d.tokensSent).toEqual([`ngrok config add-authtoken ${TOKEN}`]);
  });

  it('a refused token: plain words that never repeat it, the box empty, and no turn-on', async () => {
    const { d, controller, user } = setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'x' } }));
    d.tokenError = new ApiError(400, 'invalid_ngrok_token', `bad token ${TOKEN}`);
    const box = (await screen.findByLabelText(/paste it here/)) as HTMLInputElement;
    await user.click(box);
    await user.paste(TOKEN);
    await user.click(screen.getByRole('button', { name: 'Save and try again' }));
    expect(box.value).toBe('');
    expect(await screen.findByText(/does not look like an ngrok token/)).toBeInTheDocument();
    expect(d.calls).toEqual(['set-token']);
    expectNoTokenAnywhere(controller);
  });

  it('an empty box asks for the token and sends nothing', async () => {
    const { d, user } = setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'x' } }));
    await user.click(await screen.findByRole('button', { name: 'Save and try again' }));
    expect(screen.getByText('Paste your token into the box first.')).toBeInTheDocument();
    expect(d.tokensSent).toEqual([]);
  });

  it('a stored token that ngrok refused: asks to paste it again', async () => {
    setup(conn({ state: 'failed', hasNgrokToken: true, error: { code: 'ngrok_signed_out', message: 'ngrok did not accept the token you pasted in the app.' } }));
    expect(await screen.findByText('Paste your ngrok token again')).toBeInTheDocument();
    expect(screen.getByText('ngrok did not accept the saved token')).toBeInTheDocument();
    expect(screen.getByText('ngrok did not accept the token you pasted in the app.')).toBeInTheDocument();
  });

  it('saving a token while signed out does not claim it was refused before ngrok has tried it', async () => {
    const { d, user } = setup(conn({ state: 'failed', error: { code: 'ngrok_signed_out', message: 'ngrok is not signed in yet.' } }));
    d.holdOn = true;
    const box = await screen.findByLabelText(/paste it here/);
    await user.click(box);
    await user.paste(TOKEN);
    await user.click(screen.getByRole('button', { name: 'Save and try again' }));
    expect(screen.queryByText('Paste your ngrok token again')).toBeNull();
    expect(screen.queryByText('ngrok did not accept the saved token')).toBeNull();
  });

  it('shows that a token is saved, and removes it only after a confirmation', async () => {
    const { d, user } = setup(conn({ state: 'connected', serverUrl: URL1, hasPassword: true, hasNgrokToken: true, autoStart: true, tunnel: 'hub' }));
    expect(await screen.findByText(/An ngrok token is saved in this app/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove token' }));
    const dlg = screen.getByRole('alertdialog', { name: 'Remove the saved ngrok token?' });
    expect(dlg).toHaveTextContent(/keeps working/);
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    expect(d.calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Remove token' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove token' }));
    await waitFor(() => expect(d.calls).toEqual(['delete-token']));
    await waitFor(() => expect(screen.queryByText(/An ngrok token is saved/)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Remove token' })).toBeNull();
  });

  it('a failed removal says so in plain words', async () => {
    const { d, user } = setup(conn({ state: 'off', hasNgrokToken: true }));
    d.tokenError = new ApiError(503, 'credential_store_unavailable', 'x');
    await user.click(await screen.findByRole('button', { name: 'Remove token' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove token' }));
    expect(await screen.findByText(/could not use Windows Credential Manager/)).toBeInTheDocument();
  });
});

describe('hub ngrok messages (server 29518c2), shown as they are', () => {
  const MESSAGES = [
    'ngrok stopped with its error ERR_NGROK_108. Look it up at https://ngrok.com/docs/errors/err_ngrok_108 , fix what it says, then try again.',
    "ngrok started, but no public address appeared within 30 seconds, and ngrok reported no error. Close any other ngrok window, then try again. If it keeps happening, paste your ngrok authtoken again under Grok Bot connection, or restart your computer and try once more.",
    "ngrok stopped as soon as it started, without saying why. Close any other ngrok window, then try again. If it keeps happening, paste your ngrok authtoken again under Grok Bot connection, or restart your computer and try once more.",
    "ngrok started, but its local status page did not list a public address for the Grok Bot port. Close any other ngrok window, then try again. If it keeps happening, paste your ngrok authtoken again under Grok Bot connection, or restart your computer and try once more.",
  ];
  it.each(MESSAGES)('ngrok_failed shows the whole message, with no advice that contradicts it: %s', async (message) => {
    setup(conn({ state: 'failed', error: { code: 'ngrok_failed', message } }));
    const alert = (await screen.findAllByRole('alert'))[0]!;
    expect(alert.textContent!.replace(/\s+/g, ' ')).toContain(message.replace(/\s+/g, ' '));
    expect(alert).toHaveTextContent('Do what the message above says, then press Try again.');
    expect(alert).not.toHaveTextContent(/restart the computer/i);
    // The only words that send the owner back to the token are followed by the box for it.
    const asks = message.includes('paste your ngrok authtoken again');
    expect(screen.queryByLabelText(/paste it here/) !== null).toBe(asks);
    expect(alert.querySelector('a') !== null).toBe(asks);
  });

  it('the box offered by those words is the hidden one, headed as pasting again', async () => {
    setup(conn({ state: 'failed', hasNgrokToken: true, error: { code: 'ngrok_failed', message: MESSAGES[1]! } }));
    expect(await screen.findByText('Paste your ngrok token again')).toBeInTheDocument();
    expect(screen.getByLabelText(/paste it here/)).toHaveAttribute('type', 'password');
  });

  it('no token box when the connection is set up outside the app', async () => {
    setup(conn({ state: 'failed', setBy: 'environment', error: { code: 'ngrok_failed', message: MESSAGES[1]! } }));
    await screen.findAllByRole('alert');
    expect(screen.queryByLabelText(/paste it here/)).toBeNull();
  });

  it('ngrok_missing because of NGROK_PATH shows the hub words and no Microsoft Store button', async () => {
    const message =
      'NGROK_PATH is set to C:\\Tools\\ngrok.exe, but there is no ngrok program there. Correct NGROK_PATH or remove it (the app then finds ngrok by itself), restart the app, then try again.';
    setup(conn({ state: 'failed', error: { code: 'ngrok_missing', message } }));
    const alert = (await screen.findAllByRole('alert'))[0]!;
    expect(alert).toHaveTextContent('there is no ngrok program there');
    expect(screen.queryByRole('link', { name: /Microsoft Store/ })).toBeNull();
  });
});
