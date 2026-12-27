/** A command an agent wants to run, waiting for the owner (docs/ROADMAP.md, feature 2). */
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

/** On the room's socket and the app-wide one. (contract, slice 1A). */
export type CommandsEvent = { type: 'command-request.updated'; request: CommandRequest };

export type Decision = 'allow_once' | 'allow_room' | 'deny';

/** One exact command allowed in a room. The roadmap names the route but not this shape: a guess until the contract says. */
export interface AllowedCommand {
  id: string;
  roomId: string;
  agentId: string;
  kind: 'command' | 'app';
  /** Untrusted, complete. */
  command: string;
  cwd: string;
  createdAt: string;
}
