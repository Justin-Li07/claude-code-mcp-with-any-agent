import { useAppState, useServices } from '../../state/hooks';
import { useAgentOptionsController } from '../addAgent';
import { useGrokConnectionController } from '../grokbot';
import { AgentsScreen } from './AgentsScreen';

/** AgentsScreen wired to the app-wide controller (live via `/ws`). */
export function ConnectedAgentsScreen() {
  const { app, api } = useServices();
  const state = useAppState();
  const grokConnect = useGrokConnectionController(api, app);
  const options = useAgentOptionsController(api, app);
  const roomNames = Object.fromEntries(state.rooms.map((r) => [r.id, r.name]));
  return (
    <AgentsScreen
      agents={state.agents}
      roomNames={roomNames}
      rooms={state.rooms}
      approvals={state.approvals}
      onCreate={(b) => app.createAgent(b)}
      onQuickAdd={(b) => app.createAgent(b)}
      onUpdate={(id, p) => app.updateAgent(id, p)}
      onDelete={(id) => app.deleteAgent(id)}
      grokConnect={grokConnect}
      options={options}
    />
  );
}
