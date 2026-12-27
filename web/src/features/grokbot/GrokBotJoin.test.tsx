import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import type { Agent, GrokBotConnection, GrokBotInvite, PendingGrokBot, Room } from '../../api/types';
import { GrokBotJoin, timeLeft } from './GrokBotJoin';
import { GrokConnectionController, type ClipboardLike, type GrokConnectionDeps } from './connectionController';
import { GrokPairingController, localPairingMemory, pasteErrorText, type GrokPairingDeps, type PairingEvent } from './pairingController';

const KEY = 'whk_SECRETkey0123456789abcdefXYZ';
const URL_ = 'https://hooks.grok.example/routines/abc123';
const T0 = Date.parse('2026-12-24T10:00:00Z');

function conn(p: Partial<GrokBotConnection> = {}): GrokBotConnection {
  return {
    state: 'connected',
    error: null,
    serverUrl: 'https://fake-tunnel-1.example.invalid/mcp',
    headerName: 'Authorization',
    hasPassword: true,
    hasNgrokToken: false,
    autoStart: true,
    setBy: 'app',
    tunnel: 'hub',
    serverUrlChanged: false,
    previousServerUrl: null,
    lastConnectedAt: null,
    notice: null,
    ...p,
  };
}

function pend(p: Partial<PendingGrokBot> = {}): PendingGrokBot {
  return {
    id: 'pending-1',
    name: 'Research bot',
    webhookHost: null,
    has: { url: false, key: false },
    missing: ['url', 'key'],
    createdAt: new Date(T0 + 1000).toISOString(),
    // In the future whenever the tests run: a bot past it counts as expired.
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...p,
  };
}

function room(id: string, name: string, team: Room['team'] = null): Room {
  return { id, name, projectPath: null, agentIds: [], paused: false, createdAt: '', access: 'read', recall: true, shareToGitHub: false, team };
}

function connectionController(initial: GrokBotConnection, turnOnResult?: GrokBotConnection) {
  let current = initial;
  const calls: string[] = [];
  const deps: GrokConnectionDeps = {
    get: async () => current,
    turnOn: async () => {
      calls.push('on');
      current = turnOnResult ?? conn({ state: 'waiting' });
      return current;
    },
    turnOff: async () => current,
    newPassword: async () => current,
    setAutoStart: async () => current,
    authorization: async () => ({ headerName: 'Authorization', value: 'x' }),
    setNgrokToken: async () => current,
    deleteNgrokToken: async () => current,
    subscribe: () => () => {},
  };
  const c = new GrokConnectionController(deps);
  return { c, calls };
}

function fakePairing() {
  let listener: ((e: PairingEvent) => void) | null = null;
  let invite: GrokBotInvite = { open: false, expiresAt: null, message: null };
  let pending: PendingGrokBot[] = [];
  const calls: string[] = [];
  const pasted: string[] = [];
  const f = {
    calls,
    pasted,
    openError: null as unknown,
    pasteResult: null as null | ((id: string, text: string) => PendingGrokBot),
    pasteError: null as unknown,
    allowError: null as unknown,
    setPending(p: PendingGrokBot[]) {
      pending = p;
    },
    setInvite(i: GrokBotInvite) {
      invite = i;
    },
    push(e: PairingEvent) {
      if (e?.type === 'invite') invite = e.invite;
      if (e?.type === 'pending') pending = [...pending.filter((p) => p.id !== e.pending.id), e.pending];
      if (e?.type === 'deleted') pending = pending.filter((p) => p.id !== e.id);
      act(() => listener?.(e));
    },
    deps: {
      getInvite: vi.fn(async () => invite),
      openInvite: vi.fn(async () => {
        calls.push('open');
        if (f.openError) throw f.openError;
        invite = { open: true, expiresAt: new Date(Date.now() + 600_000).toISOString(), message: null };
        return { ...invite, message: 'Please join my agent hub as a Grok Bot. Pairing code: ABCD-2345' };
      }),
      closeInvite: vi.fn(async () => {
        calls.push('close');
        invite = { open: false, expiresAt: null, message: null };
      }),
      listPending: vi.fn(async () => pending),
      paste: vi.fn(async (id: string, text: string): Promise<PendingGrokBot> => {
        calls.push(`paste:${id}`);
        pasted.push(text);
        if (f.pasteError) throw f.pasteError;
        return f.pasteResult!(id, text);
      }),
      allow: vi.fn(async (id: string) => {
        calls.push(`allow:${id}`);
        if (f.allowError) throw f.allowError;
        const p = pending.find((x) => x.id === id)!;
        pending = pending.filter((x) => x.id !== id);
        return { id: 'research-bot', name: p.name, provider: 'grokbot' } as Agent;
      }),
      refuse: vi.fn(async (id: string) => {
        calls.push(`refuse:${id}`);
        pending = pending.filter((x) => x.id !== id);
      }),
      subscribe: (cb: (e: PairingEvent) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    } satisfies GrokPairingDeps,
  };
  return f;
}

function clip(fail = false) {
  const c = {
    text: '',
    fail,
    writeText: vi.fn(async (t: string) => {
      if (c.fail) throw new Error('NotAllowedError');
      c.text = t;
    }),
  };
  return c as ClipboardLike & { text: string; fail: boolean };
}

function setup(opts: { conn?: GrokBotConnection; turnOn?: GrokBotConnection; clipFail?: boolean; rooms?: Room[]; pendingOnly?: boolean } = {}) {
  const f = fakePairing();
  const cc = connectionController(opts.conn ?? conn(), opts.turnOn);
  const pairing = new GrokPairingController(f.deps, cc.c);
  const clipboard = clip(opts.clipFail);
  const onAddToRoom = vi.fn(async () => {});
  const user = userEvent.setup();
  cc.c.start();
  render(<GrokBotJoin pairing={pairing} clipboard={clipboard} rooms={opts.rooms} onAddToRoom={onAddToRoom} pendingOnly={opts.pendingOnly} />);
  return { f, cc, pairing, clipboard, onAddToRoom, user };
}

function expectNoKeyAnywhere(pairing: GrokPairingController) {
  expect(document.documentElement.outerHTML).not.toContain(KEY);
  for (const el of Array.from(document.querySelectorAll('input, textarea'))) expect((el as HTMLInputElement).value).not.toContain(KEY);
  for (const store of [localStorage, sessionStorage])
    for (let i = 0; i < store.length; i++) expect(store.getItem(store.key(i)!) ?? '').not.toContain(KEY);
  expect(JSON.stringify(pairing.store.get())).not.toContain(KEY);
}

describe('Add Grok Bot by one message (contract v1.22)', () => {
  it('copies the message, shows the time left, and offers a new message', async () => {
    const { f, clipboard, user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    expect(await screen.findByText(/Message copied. Paste it to your bot/)).toBeInTheDocument();
    expect(clipboard.text).toMatch(/Pairing code: ABCD-2345/);
    expect(screen.getByText(/^(10:00|9:5\d)$/)).toBeInTheDocument();
    expect(screen.getByText(/It works once, for one bot/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Get a new message' }));
    await waitFor(() => expect(f.calls).toEqual(['open', 'open']));
  });

  it('turns the connection on first when it is off', async () => {
    const { f, cc, user } = setup({ conn: conn({ state: 'off', serverUrl: null }) });
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    await screen.findByText(/Message copied/);
    expect(cc.calls).toEqual(['on']);
    expect(f.calls).toEqual(['open']);
  });

  it('does not ask for a message when the connection could not be turned on', async () => {
    const { f, user } = setup({ conn: conn({ state: 'off', serverUrl: null }), turnOn: conn({ state: 'failed', serverUrl: null, error: { code: 'ngrok_missing', message: '' } }) });
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    expect(await screen.findByText(/could not be turned on, so no bot can join yet/)).toBeInTheDocument();
    expect(f.calls).toEqual([]);
  });

  it('when the browser refuses to copy, shows the message to copy by hand', async () => {
    const { user } = setup({ clipFail: true });
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    expect(await screen.findByText(/did not allow copying/)).toBeInTheDocument();
    const box = screen.getByLabelText('Message for your bot') as HTMLTextAreaElement;
    expect(box.value).toMatch(/Pairing code: ABCD-2345/);
    expect(box).toHaveAttribute('readonly');
  });

  it('connection_off from the hub gets plain help', async () => {
    const { f, user } = setup();
    f.openError = new ApiError(409, 'connection_off', 'x');
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/connection is not on, so no bot could join/);
  });

  it('an expired window says so and offers a new message', async () => {
    const { f, user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    await screen.findByText(/Message copied/);
    // The window's time ran out.
    f.setInvite({ open: true, expiresAt: new Date(Date.now() - 1000).toISOString(), message: null });
    f.push({ type: 'invite', invite: { open: true, expiresAt: new Date(Date.now() - 1000).toISOString(), message: null } });
    f.push({ type: 'invite', invite: { open: false, expiresAt: null, message: null } });
    expect(await screen.findByText(/That message has run out/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Get a new message' })).toBeEnabled();
  });

  it('a message used by a bot says so', async () => {
    const { f, user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Add Grok Bot' }));
    await screen.findByText(/Message copied/);
    f.push({ type: 'invite', invite: { open: false, expiresAt: null, message: null } });
    f.push({ type: 'pending', pending: pend({ createdAt: new Date().toISOString() }) });
    expect(await screen.findByText(/A bot used that message/)).toBeInTheDocument();
  });

  it('shows each bot asking to join, live, with a hostile name as plain text', async () => {
    const { f } = setup();
    const evil = '<img src=x onerror=alert(1)>\u202eevil\u0007 Bot';
    f.push({ type: 'pending', pending: pend({ name: evil }) });
    const list = await screen.findByRole('list', { name: 'Grok Bots asking to join' });
    // v1.25: the hidden characters are shown as marks, not silently removed.
    expect(list).toHaveTextContent('<img src=x onerror=alert(1)>[U+202E]evil[U+0007] Bot asks to join');
    expect(list.querySelector('img')).toBeNull();
    expect(list.textContent).not.toContain('\u202e');
    expect(list).toHaveTextContent('The name was written by the bot.');
  });

  it('names exactly what is missing and where to find it in Grok', async () => {
    const { f } = setup();
    f.push({ type: 'pending', pending: pend() });
    const row = await screen.findByRole('listitem');
    expect(row).toHaveTextContent(/Still needed: the POST to address and the key/);
    expect(row).toHaveTextContent(/Webhook section/);
    expect(row).toHaveTextContent(/two pastes/);
    expect(within(row).getByRole('button', { name: 'Allow' })).toBeDisabled();
    f.push({ type: 'pending', pending: pend({ has: { url: true, key: false }, missing: ['key'], webhookHost: 'hooks.grok.example' }) });
    await waitFor(() => expect(screen.getByRole('listitem')).toHaveTextContent(/Still needed: the key \(or the whole header\)/));
    expect(screen.getByRole('listitem')).toHaveTextContent(/hooks.grok.example/);
  });

  it('sends a paste at once, empties the box, never keeps the key, and says what it got', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    f.pasteResult = (id: string) => pend({ id, has: { url: true, key: true }, missing: [], webhookHost: 'hooks.grok.example' });
    await act(async () => pairing.refresh());
    const box = (await screen.findByLabelText('Paste here')) as HTMLInputElement;
    expect(box).toHaveAttribute('type', 'password');
    await user.click(box);
    await user.paste(`${URL_}\nAuthorization: Bearer ${KEY}`);
    expect(box.value).toBe('');
    expect(f.pasted).toEqual([`${URL_}\nAuthorization: Bearer ${KEY}`]);
    expect(await screen.findByText(/Got the POST to address and the key. Everything needed is here/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled();
    expectNoKeyAnywhere(pairing);
  });

  it('nothing recognised: plain help, the box empty, the text not repeated', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    f.pasteError = new ApiError(400, 'nothing_recognised', `x ${KEY}`);
    await act(async () => pairing.refresh());
    const box = (await screen.findByLabelText('Paste here')) as HTMLInputElement;
    await user.click(box);
    await user.paste(KEY);
    expect(box.value).toBe('');
    expect(await screen.findByRole('alert')).toHaveTextContent(/That was not recognised/);
    expectNoKeyAnywhere(pairing);
  });

  it('typing and Send works for keyboard users', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    f.pasteResult = (id: string) => pend({ id, has: { url: true, key: false }, missing: ['key'] });
    await act(async () => pairing.refresh());
    const box = (await screen.findByLabelText('Paste here')) as HTMLInputElement;
    await user.type(box, URL_);
    await user.keyboard('{Enter}');
    expect(f.pasted).toEqual([URL_]);
    expect(box.value).toBe('');
    expect(await screen.findByText(/Got the POST to address. Still needed: the key/)).toBeInTheDocument();
  });

  it('Allow adds it, says it is in no room yet, and offers to add it to one', async () => {
    const rooms = [room('r1', 'Website'), room('t1', 'Team room', { status: 'working' } as Room['team'])];
    const { f, pairing, onAddToRoom, user } = setup({ rooms });
    f.setPending([pend({ has: { url: true, key: true }, missing: [] })]);
    await act(async () => pairing.refresh());
    await user.click(await screen.findByRole('button', { name: 'Allow' }));
    expect(await screen.findByRole('status')).toHaveTextContent('“Research bot” was added as a Grok Bot (@research-bot). It is in no room yet.');
    const select = screen.getByLabelText('Add it to a room:');
    expect(within(select).queryByText('Team room')).toBeNull();
    await user.selectOptions(select, 'r1');
    await user.click(screen.getByRole('button', { name: 'Add to room' }));
    expect(onAddToRoom).toHaveBeenCalledWith('r1', 'research-bot');
    expect(await screen.findByText(/Added to “\u2068Website\u2069”/)).toBeInTheDocument();
  });

  it('Allow sends no name of its own: the hub uses the bot’s name as it cleaned it (contract v1.24)', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend({ name: '\u202eEvil\u0007  Bot', has: { url: true, key: true }, missing: [] })]);
    await act(async () => pairing.refresh());
    await user.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(f.deps.allow).toHaveBeenCalledWith('pending-1', undefined));
  });

  it('No thanks turns it away', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    await act(async () => pairing.refresh());
    await user.click(await screen.findByRole('button', { name: 'No thanks' }));
    await waitFor(() => expect(screen.queryByRole('listitem')).toBeNull());
    expect(f.calls).toEqual(['refuse:pending-1']);
  });

  // The hub answers 404 to No thanks while an Allow in another tab holds the bot, and still lists it.
  async function refuseWhileAllowedElsewhere() {
    const s = setup();
    s.f.setPending([pend({ has: { url: true, key: true }, missing: [] })]);
    await act(async () => s.pairing.refresh());
    s.f.deps.refuse.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such Grok Bot is waiting'));
    await s.user.click(await screen.findByRole('button', { name: 'No thanks' }));
    expect(await screen.findByText(/it is still waiting/)).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent('Research bot');
    return s;
  }

  it('No thanks during an Allow in another tab that succeeds: the row goes when the bot is added', async () => {
    const { f } = await refuseWhileAllowedElsewhere();
    f.setPending([]);
    f.push({ type: 'deleted', id: 'pending-1' });
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.queryByText(/waited 24 hours|no longer waiting/)).toBeNull();
  });

  it('No thanks during an Allow in another tab that fails: the bot stays and can still be turned away', async () => {
    const { f, user } = await refuseWhileAllowedElsewhere();
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'No thanks' }));
    await waitFor(() => expect(screen.queryByRole('listitem')).toBeNull());
    expect(f.deps.refuse).toHaveBeenCalledTimes(2);
  });

  // Contract v1.34: 409 allow_in_progress while an Allow of the same bot is being carried out.
  const beingAdded = () => new ApiError(409, 'allow_in_progress', 'x');

  it.each(['No thanks', 'Allow'])('%s while the bot is being added: says so, fetches again and keeps the row', async (button) => {
    const { f, pairing, user } = setup();
    f.setPending([pend({ has: { url: true, key: true }, missing: [] })]);
    await act(async () => pairing.refresh());
    f.deps.refuse.mockRejectedValueOnce(beingAdded());
    f.allowError = beingAdded();
    const before = f.deps.listPending.mock.calls.length;
    await user.click(await screen.findByRole('button', { name: button }));
    expect(await screen.findByText(/This bot is being added right now/)).toBeInTheDocument();
    await waitFor(() => expect(f.deps.listPending.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'No thanks' })).toBeEnabled());
  });

  it('pasting while the bot is being added says so', async () => {
    expect(pasteErrorText(beingAdded())).toMatch(/being added right now/);
  });

  it('No thanks too late, with the bot already added: the row goes and the page says it was not turned away', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    await act(async () => pairing.refresh());
    await screen.findByRole('listitem');
    f.setPending([]);
    f.deps.refuse.mockRejectedValueOnce(beingAdded());
    await user.click(screen.getByRole('button', { name: 'No thanks' }));
    expect(await screen.findByText(/was not turned away: it was already being added/)).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).toBeNull();
  });

  it('No thanks on a bot that is really gone removes the row', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend()]);
    await act(async () => pairing.refresh());
    await screen.findByRole('listitem');
    f.setPending([]);
    f.deps.refuse.mockRejectedValueOnce(new ApiError(404, 'not_found', 'No such Grok Bot is waiting'));
    await user.click(screen.getByRole('button', { name: 'No thanks' }));
    await waitFor(() => expect(screen.queryByRole('listitem')).toBeNull());
    expect(screen.queryByText(/it is still waiting/)).toBeNull();
  });

  it('a restart that dropped waiting bots is explained', async () => {
    const { f, pairing } = setup();
    f.setPending([pend()]);
    await act(async () => pairing.refresh());
    await screen.findByRole('listitem');
    f.setPending([]);
    f.push(null);
    expect(await screen.findByText(/“\u2068Research bot\u2069”, which was waiting to join, is no longer waiting. A restart of the app drops waiting bots/)).toBeInTheDocument();
  });

  it('after signing in again on a new page (a restart ends the session), says a waiting bot was dropped', async () => {
    const f = fakePairing();
    const memory = localPairingMemory('test.waiting');
    const first = new GrokPairingController(f.deps, null, Date.now, memory);
    f.setPending([pend({ name: 'Secretive bot' })]);
    first.start();
    await waitFor(() => expect(memory.load()).toEqual(['pending-1']));
    // Only the id is stored: no name.
    expect(localStorage.getItem('test.waiting')).not.toContain('Secretive');
    first.stop();
    f.setPending([]);
    const second = new GrokPairingController(f.deps, null, Date.now, memory);
    render(<GrokBotJoin pairing={second} pendingOnly />);
    expect(await screen.findByText(/A Grok Bot that was waiting to join is no longer waiting. A restart of the app drops waiting bots/)).toBeInTheDocument();
    await waitFor(() => expect(localStorage.getItem('test.waiting')).toBeNull());
  });

  it('a bot that waited 24 hours is explained', async () => {
    const { f, pairing } = setup();
    f.setPending([pend({ expiresAt: new Date(Date.now() - 1).toISOString() })]);
    await act(async () => pairing.refresh());
    await screen.findByRole('listitem');
    f.push({ type: 'deleted', id: 'pending-1' });
    expect(await screen.findByText(/waited 24 hours without an answer/)).toBeInTheDocument();
  });

  it('Allow on a bot that is gone says so plainly', async () => {
    const { f, pairing, user } = setup();
    f.setPending([pend({ has: { url: true, key: true }, missing: [] })]);
    f.allowError = new ApiError(404, 'not_found', 'x');
    await act(async () => pairing.refresh());
    await user.click(await screen.findByRole('button', { name: 'Allow' }));
    expect(await screen.findByText(/no longer waiting/)).toBeInTheDocument();
  });

  it('pendingOnly shows nothing until a bot asks to join', async () => {
    const { f } = setup({ pendingOnly: true });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Add Grok Bot' })).toBeNull();
    f.push({ type: 'pending', pending: pend() });
    expect(await screen.findByRole('list', { name: 'Grok Bots asking to join' })).toBeInTheDocument();
  });

  it('timeLeft formats minutes and seconds', () => {
    expect(timeLeft(600_000)).toBe('10:00');
    expect(timeLeft(61_000)).toBe('1:01');
    expect(timeLeft(-5)).toBe('0:00');
  });
});
