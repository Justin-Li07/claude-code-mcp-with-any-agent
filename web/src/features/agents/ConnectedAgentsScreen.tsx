import { useAppState, useServices } from '../../state/hooks';
import { AgentsScreen } from './AgentsScreen';

/** AgentsScreen wired to the app-wide controller (live via `/ws`). */
export function ConnectedAgentsScreen() {
  const { app } = useServices();
  const state = useAppState();
  const roomNames = Object.fromEntries(state.rooms.map((r) => [r.id, r.name]));
  return (
    <AgentsScreen
      agents={state.agents}
      roomNames={roomNames}
      onCreate={(b) => app.createAgent(b)}
      onUpdate={(id, p) => app.updateAgent(id, p)}
      onDelete={(id) => app.deleteAgent(id)}
    />
  );
}
