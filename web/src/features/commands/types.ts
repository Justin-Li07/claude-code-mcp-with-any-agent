// docs/contract/commands.md (v1.36).

export type CommandWarning = 'runs_project_file' | 'may_publish' | 'deletes' | 'installs' | 'uses_network' | 'outside_folder';

/** A command an agent wants to run, waiting for the owner. */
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
  warnings: CommandWarning[];
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  scope: 'once' | 'room' | null;
  note: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
}

/** On the room's socket and the app-wide one. */
export type CommandsEvent = { type: 'command-request.updated'; request: CommandRequest };

export type Decision = 'allow_once' | 'allow_room' | 'deny';

/** One exact command allowed in a room without asking. */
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
