/** A command an agent wants to run, waiting for the owner (docs/contract/activity.md, events for later slices). */
export interface CommandRequest {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  /** app: a tool from one of the owner's own MCP servers. */
  kind: 'command' | 'app';
  /** Untrusted, complete, never shortened. */
  command: string;
  /** The agent's description. Untrusted. */
  why: string | null;
  cwd: string;
  warnings: ('may_publish' | 'deletes' | 'installs' | 'uses_network' | 'outside_folder')[];
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  scope: 'once' | 'room' | null;
  note: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
}

/** On the room's socket and the app-wide one. */
export type CommandsEvent = { type: 'command-request.updated'; request: CommandRequest };
