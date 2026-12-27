import type { ComponentType } from 'react';
import type { Api } from '../api/client';
import type { Agent, HubEvent, Message, Room } from '../api/types';
import type { RoomController } from '../state/roomController';
import type { Store } from '../state/store';

/** What a feature gets when a room opens. */
export interface RoomContext {
  roomId: string;
  api: Api;
  controller: RoomController;
}

/** A feature's own state for one open room. Made when the room opens, disposed once when it closes. */
export interface RoomPart {
  /** Every event on the room's socket, after the room itself has applied it. */
  onEvent?(e: HubEvent): void;
  /** The socket has (re)connected: events may have been missed, so fetch again. */
  onSync?(): void;
  dispose?(): void;
  /** For a feature that adds something to the owner's next message, such as files. */
  composer?: ComposerPart;
}

/** Sent along with the text of a message. */
export interface MessageExtras {
  fileIds?: string[];
}

export interface ComposerPart {
  /** count: things attached (the text may then be empty). wait: why sending must wait, in plain words. */
  state: Store<{ count: number; wait: string | null }>;
  /** Called when the message is sent. Returns what goes with it and starts empty again. */
  take(): MessageExtras;
  /** Files dropped on the composer or pasted into it. */
  addFiles?(files: File[]): void;
}

/** One feature. Every place is optional; one that is left out leaves no space, button or panel. */
export interface Feature<P extends RoomPart = RoomPart> {
  name: 'activity' | 'commands' | 'files' | 'changes';
  open(ctx: RoomContext): P;
  /** Under each message from the owner or an agent (not system messages). */
  UnderMessage?: ComponentType<{ part: P; message: Message; agent?: Agent }>;
  /** Inside the agent's chip at the top. `message` is the reply it is writing here now, if any. */
  AgentNote?: ComponentType<{ part: P; agent: Agent; message: Message | null }>;
  AboveComposer?: ComponentType<{ part: P; room: Room; agents: Record<string, Agent> }>;
  ComposerButton?: ComponentType<{ part: P; room: Room; disabled: boolean }>;
  /** A button in the room's header that opens a side panel in the place of "Details". */
  panel?: { label: string; show?(room: Room): boolean; Component: ComponentType<{ part: P; room: Room; agents: Record<string, Agent> }> };
  /** Beside a room's name in the sidebar. The room may not be open, so there is no part: use useServices().app.subscribeEvents. */
  SidebarMark?: ComponentType<{ room: Room }>;
}

/** Checks a feature's components against its own part, then forgets the part's type. */
export function defineFeature<P extends RoomPart>(f: Feature<P>): Feature {
  return f as unknown as Feature;
}
