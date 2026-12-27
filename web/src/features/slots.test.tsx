import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RoomView } from '../components/RoomView';
import { Sidebar } from '../components/Sidebar';
import { AppController } from '../state/appController';
import { ServicesContext, useStore } from '../state/hooks';
import { Store } from '../state/store';
import { FakeWebSocket, agent, fakeApi, flush, msg, newHub, room } from '../test/fakes';
import { defineFeature, type Feature, type RoomPart } from './feature';

const list = vi.hoisted(() => ({ FEATURES: [] as Feature[] }));
vi.mock('./registry', () => list);

const setFeatures = (...f: Feature[]) => list.FEATURES.splice(0, 99, ...f);

async function mount(hub = newHub({ messages: [msg({ id: 'm1', text: 'hi' }), msg({ id: 's1', text: 'note', author: { kind: 'system', id: null, name: 'Hub' } })] })) {
  FakeWebSocket.reset();
  const api = fakeApi(hub);
  const sendMessage = vi.fn(async (_r: string, b: { text: string; fileIds?: string[] }) => msg({ id: 'sent', text: b.text, author: { kind: 'user', id: null, name: 'You' } }));
  api.sendMessage = sendMessage;
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const roomDeps = { api, wsUrl: () => 'ws://x/ws?roomId=r1', WebSocketImpl: WS, delays: [0] };
  const view = render(
    <ServicesContext.Provider value={{ api, app: new AppController(api, 'ws://x/ws', WS), roomDeps }}>
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const ws = FakeWebSocket.last();
  await act(async () => {
    ws.open();
    await flush();
  });
  return { ...view, ws, sendMessage };
}

afterEach(() => setFeatures());

describe('feature slots', () => {
  it('leaves no space, button or panel for features that show nothing', async () => {
    setFeatures(...(['activity', 'commands', 'files', 'changes'] as const).map((name) => defineFeature({ name, open: () => ({}) })));
    const { container } = await mount();
    const withEmpty = container.innerHTML;
    expect(container.querySelector('.slot-above')).toBeNull();
    expect([...container.querySelectorAll('.room-header-actions button')].map((b) => b.textContent)).toEqual(['AFK: start away mode', 'Details']);
    expect(container.querySelectorAll('.composer-actions button')).toHaveLength(1);
    setFeatures();
    const ids = (html: string) => html.replace(/:r[0-9a-z]+:/g, '');
    expect(ids((await mount()).container.innerHTML)).toBe(ids(withEmpty));
  });

  it('puts each place where it belongs, with the feature’s own state', async () => {
    interface P extends RoomPart {
      word: string;
    }
    setFeatures(
      defineFeature<P>({
        name: 'changes',
        open: ({ roomId }) => ({ word: `part of ${roomId}` }),
        UnderMessage: ({ part, message }) => <p>under {message.id}, {part.word}</p>,
        AgentNote: ({ agent: a, message }) => <i>{a.id} writes {message?.id ?? 'nothing'}</i>,
        AboveComposer: () => <p>a card</p>,
        ComposerButton: () => <button type="button">Attach</button>,
        panel: { label: 'Changes', Component: ({ part }) => <p>panel, {part.word}</p> },
      }),
    );
    const { ws, container } = await mount();
    expect(screen.getByText('under m1, part of r1').closest('li')).toHaveClass('msg-agent');
    expect(screen.queryByText(/under s1/)).toBeNull(); // not under system messages
    expect(screen.getByText('mock-a writes nothing')).toBeInTheDocument();
    act(() => ws.emit({ type: 'message.created', message: msg({ id: 'm2', status: 'streaming' }) }));
    expect(screen.getByText('mock-a writes m2').closest('.agent-chip')).not.toBeNull();
    expect(screen.getByText('a card').parentElement).toHaveClass('slot-above');
    expect(screen.getByRole('button', { name: 'Attach' }).closest('form')).not.toBeNull();

    const button = screen.getByRole('button', { name: 'Changes' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(button);
    expect(screen.getByRole('complementary', { name: 'Changes' })).toHaveTextContent('panel, part of r1');
    expect(container.querySelector('.room')).toHaveAttribute('data-panel', 'changes');
    await userEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByRole('complementary', { name: 'Room details' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close room details' }));
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('gives a feature every event and every reconnect, and closes it once', async () => {
    const seen: string[] = [];
    setFeatures(
      defineFeature({
        name: 'activity',
        open: () => ({ onEvent: (e) => void seen.push(e.type), onSync: () => void seen.push('sync'), dispose: () => void seen.push('dispose') }),
      }),
    );
    const { ws, unmount } = await mount();
    expect(seen).toEqual(['sync']);
    act(() => ws.emit({ type: 'changes.updated', roomId: 'r1' }));
    await act(async () => {
      ws.serverClose(1006);
      await new Promise((r) => setTimeout(r, 5));
      FakeWebSocket.last().open();
      await flush();
    });
    expect(seen).toEqual(['sync', 'changes.updated', 'sync']);
    unmount();
    expect(seen).toEqual(['sync', 'changes.updated', 'sync', 'dispose']);
  });

  it('sends what a feature attached, also with no text, and again on retry', async () => {
    const state = new Store<{ count: number; wait: string | null }>({ count: 0, wait: null });
    const addFiles = vi.fn();
    setFeatures(
      defineFeature({
        name: 'files',
        open: () => ({
          composer: {
            state,
            addFiles,
            take: () => {
              state.set({ count: 0, wait: null });
              return { fileIds: ['f1'] };
            },
          },
        }),
      }),
    );
    const { sendMessage } = await mount();
    const send = screen.getByRole('button', { name: 'Send message' });
    expect(send).toBeDisabled();
    act(() => state.set({ count: 1, wait: 'Still uploading clip.mov' }));
    expect(send).toBeDisabled();
    expect(screen.getByText('Still uploading clip.mov')).toBeInTheDocument();
    act(() => state.set({ count: 1, wait: null }));
    sendMessage.mockRejectedValueOnce(new Error('hub down'));
    await userEvent.click(send);
    expect(sendMessage).toHaveBeenLastCalledWith('r1', { text: '', fileIds: ['f1'] });
    expect(send).toBeDisabled();
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenLastCalledWith('r1', { text: '', fileIds: ['f1'] });

    const file = new File(['x'], 'a.png');
    const box = screen.getByRole('combobox', { name: 'Message' });
    fireEvent.paste(box, { clipboardData: { files: [file] } });
    fireEvent.drop(box, { dataTransfer: { files: [file], types: ['Files'] } });
    expect(addFiles.mock.calls).toEqual([[[file]], [[file]]]);
  });

  it('marks a room in the sidebar', () => {
    setFeatures(defineFeature({ name: 'commands', open: () => ({}), SidebarMark: ({ room: r }) => <b>mark {r.id}</b> }));
    const api = fakeApi(newHub());
    const app = new AppController(api, 'ws://x/ws', FakeWebSocket as unknown as typeof WebSocket);
    app.store.update((s) => ({ ...s, rooms: [room({ id: 'r1' }), room({ id: 'r2' })], agents: [agent({ id: 'mock-a' })], loaded: true }));
    function Side() {
      return <Sidebar app={useStore(app.store)} route={{ name: 'home' }} onNewRoom={() => {}} onNavigate={() => {}} onSignOut={async () => {}} />;
    }
    render(
      <ServicesContext.Provider value={{ api, app, roomDeps: { api, wsUrl: () => 'ws://x' } }}>
        <Side />
      </ServicesContext.Provider>,
    );
    expect(screen.getByText('mark r2').closest('a')).toHaveAttribute('href', '#/room/r2');
  });
});
