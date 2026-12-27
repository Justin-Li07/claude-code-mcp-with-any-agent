// The places in a room where features show something. How to use them: README.md in this folder.
import { createContext, memo, useContext, useEffect, useState } from 'react';
import type { Agent, Message, Room } from '../api/types';
import { useServices, useStore } from '../state/hooks';
import type { RoomController } from '../state/roomController';
import { Store } from '../state/store';
import type { ComposerPart, Feature, RoomPart } from './feature';
import { FEATURES } from './registry';

export interface OpenFeature {
  feature: Feature;
  part: RoomPart;
}

const NONE: OpenFeature[] = [];
/** The features of the room on screen. Empty outside a room, so every slot is then empty too. */
export const OpenFeatures = createContext<OpenFeature[]>(NONE);

/** Opens every feature for this room, and feeds them its events until the room closes. */
export function useOpenFeatures(controller: RoomController, features: Feature[] = FEATURES): OpenFeature[] {
  const { api } = useServices();
  const [open, setOpen] = useState<{ controller: RoomController; list: OpenFeature[] } | null>(null);
  useEffect(() => {
    const list = features.map((feature) => ({ feature, part: feature.open({ roomId: controller.roomId, api, controller }) }));
    const stop = controller.listen({
      onEvent: (e) => list.forEach((o) => o.part.onEvent?.(e)),
      onSync: () => list.forEach((o) => o.part.onSync?.()),
    });
    setOpen({ controller, list });
    return () => {
      stop();
      list.forEach((o) => o.part.dispose?.());
    };
  }, [controller, api, features]);
  return open?.controller === controller ? open.list : NONE;
}

export const UnderMessage = memo(function UnderMessage({ message, agent }: { message: Message; agent?: Agent }) {
  return (
    <>
      {useContext(OpenFeatures).map(({ feature: f, part }) => f.UnderMessage && <f.UnderMessage key={f.name} part={part} message={message} agent={agent} />)}
    </>
  );
});

export function AgentNotes({ agent, message }: { agent: Agent; message: Message | null }) {
  return <>{useContext(OpenFeatures).map(({ feature: f, part }) => f.AgentNote && <f.AgentNote key={f.name} part={part} agent={agent} message={message} />)}</>;
}

/** Hidden by CSS while nothing is in it. */
export function AboveComposer({ room, agents }: { room: Room; agents: Record<string, Agent> }) {
  const open = useContext(OpenFeatures).filter((o) => o.feature.AboveComposer);
  if (open.length === 0) return null;
  return (
    <div className="slot-above">
      {open.map(({ feature: f, part }) => f.AboveComposer && <f.AboveComposer key={f.name} part={part} room={room} agents={agents} />)}
    </div>
  );
}

export function ComposerButtons({ room, disabled }: { room: Room; disabled: boolean }) {
  return <>{useContext(OpenFeatures).map(({ feature: f, part }) => f.ComposerButton && <f.ComposerButton key={f.name} part={part} room={room} disabled={disabled} />)}</>;
}

export function SidebarMarks({ room }: { room: Room }) {
  return <>{FEATURES.map((f) => f.SidebarMark && <f.SidebarMark key={f.name} room={room} />)}</>;
}

const NOTHING = new Store<{ count: number; wait: string | null }>({ count: 0, wait: null });

/** What features add to the owner's next message. One feature at most does this. */
export function useComposerExtras(): { count: number; wait: string | null; part: ComposerPart | null } {
  const part = useContext(OpenFeatures).find((o) => o.part.composer)?.part.composer ?? null;
  const state = useStore(part?.state ?? NOTHING);
  return { ...state, part };
}
