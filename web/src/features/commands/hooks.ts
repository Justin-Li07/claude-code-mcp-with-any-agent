import { useContext, useEffect } from 'react';
import { ServicesContext, useServices, useStore } from '../../state/hooks';
import { Store } from '../../state/store';
import { commandHub, waiting, type CommandHub, type CommandsState } from './commandHub';

export function useCommands(): { hub: CommandHub; s: CommandsState } {
  const { api, app } = useServices();
  const hub = commandHub(api);
  useEffect(() => hub.attach(app), [hub, app]);
  return { hub, s: useStore(hub.store) };
}

const UNKNOWN = new Store<CommandsState>({ entries: {}, supported: null, failed: false, rules: 0 });

/** Whether this hub can ask before commands. false until it has said so. Also works outside the app's services. */
export function useCommandSupport(): boolean {
  const services = useContext(ServicesContext);
  const hub = services ? commandHub(services.api) : null;
  useEffect(() => hub?.retain(), [hub]);
  return useStore(hub?.store ?? UNKNOWN).supported === true;
}

/** The agents in this room that wait for the owner's answer, so they are not working. Not used yet: for AgentStrip.tsx. */
export function useWaitingAgents(roomId: string): Set<string> {
  const services = useContext(ServicesContext);
  const s = useStore(services ? commandHub(services.api).store : UNKNOWN);
  return new Set(waiting(s, roomId).map((e) => e.request.agentId));
}
