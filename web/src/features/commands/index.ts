import { defineFeature } from '../feature';
import { AllowedPanel } from './AllowedPanel';
import { commandHub } from './commandHub';
import { CommandsAbove, WaitingAgent, WaitingMessage, WaitingRoom, type CommandsPart } from './Commands';

/** Commands that ask the owner first (docs/ROADMAP.md, feature 2). */
export const commands = defineFeature<CommandsPart>({
  name: 'commands',
  open: ({ roomId, api }) => {
    const hub = commandHub(api);
    const release = hub.retain();
    return { roomId, hub, onEvent: (e) => hub.onEvent(e), onSync: () => void hub.refresh(), dispose: release };
  },
  AboveComposer: CommandsAbove,
  UnderMessage: WaitingMessage,
  AgentNote: WaitingAgent,
  SidebarMark: WaitingRoom,
  panel: { label: 'Commands', show: (room) => room.commands === 'ask', Component: AllowedPanel },
});
