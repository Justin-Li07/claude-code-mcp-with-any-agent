import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppController } from '../state/appController';
import { ServicesContext, type Services } from '../state/hooks';
import { FakeWebSocket, agent, fakeApi, flush, msg, newHub, room, type FakeHub } from '../test/fakes';
import { AccessBadge, RoomView } from './RoomView';

async function mount(hub: FakeHub) {
  FakeWebSocket.reset();
  const api = fakeApi(hub);
  const WS = FakeWebSocket as unknown as typeof WebSocket;
  const services: Services = {
    api,
    app: new AppController(api, 'ws://x/ws', WS),
    roomDeps: { api, wsUrl: (id) => `ws://x/ws?roomId=${id}`, WebSocketImpl: WS },
  };
  const utils = render(
    <ServicesContext.Provider value={services}>
      <RoomView roomId="r1" />
    </ServicesContext.Provider>,
  );
  const ws = FakeWebSocket.instances.find((w) => w.url.includes('roomId=r1'))!;
  await act(async () => {
    ws.open();
    await flush();
  });
  return { ...utils, ws, hub };
}

describe('RoomView', () => {
  it('shows a loading state before the first sync', () => {
    FakeWebSocket.reset();
    const hub = newHub();
    const api = fakeApi(hub);
    render(
      <ServicesContext.Provider value={{ api, app: new AppController(api, 'ws://x'), roomDeps: { api, wsUrl: () => 'ws://x', WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket } }}>
        <RoomView roomId="r1" />
      </ServicesContext.Provider>,
    );
    expect(screen.getByText('Opening room…')).toBeInTheDocument();
  });

  it('streams a reply live and shows the agent id in the header', async () => {
    const { ws } = await mount(newHub());
    expect(screen.getByRole('heading', { name: 'r1' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Agents in this room' })).toHaveTextContent('@mock-a');
    act(() => ws.emit({ type: 'message.created', message: msg({ id: 'a', status: 'streaming', text: '' }) }));
    act(() => ws.emit({ type: 'message.delta', messageId: 'a', offset: 0, text: 'Hel' }));
    act(() => ws.emit({ type: 'message.delta', messageId: 'a', offset: 3, text: 'lo' }));
    expect(screen.getByText('Hello')).toBeInTheDocument();
  });

  it('shows the no-agents state', async () => {
    await mount(newHub({ rooms: [room({ id: 'r1', agentIds: [] })] }));
    expect(screen.getByText(/This room has no agents/)).toBeInTheDocument();
  });

  it('shows unavailable agents with their reason', async () => {
    await mount(
      newHub({
        rooms: [room({ id: 'r1', agentIds: ['gemini'] })],
        agents: [agent({ id: 'gemini', name: 'Gemini', status: 'unavailable', statusReason: 'Gemini CLI is not installed' })],
      }),
    );
    expect(screen.getByText(/is unavailable: Gemini CLI is not installed/)).toBeInTheDocument();
  });

  it('shows the paused banner from room.updated', async () => {
    const { ws } = await mount(newHub());
    act(() => ws.emit({ type: 'room.updated', room: room({ id: 'r1', paused: true }) }));
    expect(screen.getByText(/Your next message resumes the room/)).toBeInTheDocument();
  });

  it('shows the room as gone after close 4404', async () => {
    const { ws } = await mount(newHub());
    act(() => ws.serverClose(4404));
    expect(screen.getByRole('heading', { name: 'This room is gone' })).toBeInTheDocument();
  });

  it('shows a reconnecting banner when the socket drops', async () => {
    const { ws } = await mount(newHub());
    act(() => ws.serverClose(1006));
    expect(screen.getByText(/Connection lost. Reconnecting/)).toBeInTheDocument();
  });

  it('Grok Bot: waits clearly, Stop warns about cloud work and calls stop, then shows stopped', async () => {
    const hub = newHub({
      rooms: [room({ id: 'r1', agentIds: ['scout'] })],
      agents: [agent({ id: 'scout', name: 'Scout', provider: 'grokbot', status: 'busy', busyRoomIds: ['r1'] })],
    });
    const { ws } = await mount(hub);
    const pending = msg({ id: 'g1', status: 'streaming', text: '', author: { kind: 'agent', id: 'scout', name: 'Scout' }, createdAt: new Date().toISOString() });
    act(() => ws.emit({ type: 'message.created', message: pending }));
    expect(screen.getByText(/Working in Grok.s cloud/)).toBeInTheDocument();
    expect(screen.getByText(/cannot cancel work already running in Grok/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(hub.calls).toContain('stop');
    act(() => {
      ws.emit({ type: 'message.updated', message: { ...pending, status: 'stopped' } });
      ws.emit({ type: 'agent.updated', agent: agent({ id: 'scout', name: 'Scout', provider: 'grokbot' }) });
    });
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.queryByText(/Working in Grok.s cloud/)).toBeNull();
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull();
  });
});

describe('room header access label', () => {
  it('says agents can edit when the room has no project folder, whatever access says', () => {
    // The contract: agents can always edit the folder the hub made for a room without a projectPath.
    for (const access of ['read', 'edit'] as const) {
      const { container, unmount } = render(<AccessBadge room={room({ id: 'r1', projectPath: null, access })} />);
      expect(container).toHaveTextContent('Can edit its own folder');
      expect(container).not.toHaveTextContent('Read only');
      expect(container.firstElementChild?.getAttribute('title')).toMatch(/can always edit the separate empty folder made for this room/);
      unmount();
    }
  });

  it('follows access when there is a project folder', () => {
    const { container, rerender } = render(<AccessBadge room={room({ id: 'r1', projectPath: 'C:\\code\\site', access: 'read' })} />);
    expect(container).toHaveTextContent('Read only');
    rerender(<AccessBadge room={room({ id: 'r1', projectPath: 'C:\\code\\site', access: 'edit' })} />);
    expect(container).toHaveTextContent('Can edit files');
  });

  it('shows the right label in the room header', async () => {
    await mount(newHub({ rooms: [room({ id: 'r1', projectPath: null, access: 'read' })] }));
    const header = screen.getByRole('banner');
    expect(header).toHaveTextContent('Can edit its own folder');
    expect(header).not.toHaveTextContent('Read only');
  });
});
