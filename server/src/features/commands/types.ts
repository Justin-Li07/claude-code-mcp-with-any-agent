// The contract is in docs/contract/commands.md.

export type CommandWarning =
  /** Runs code from files the agent can change. */
  'runs_project_file' | 'may_publish' | 'deletes' | 'installs' | 'uses_network' | 'outside_folder';

export interface CommandRequest {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  /** app: a tool from one of the owner's own MCP servers. */
  kind: 'command' | 'app';
  /** Untrusted, complete, never shortened. */
  command: string;
  /** The agent's own description. Untrusted. */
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

/** A call the owner allowed in one room, until the hub restarts. Never a pattern. */
export interface AllowedCommand {
  id: string;
  roomId: string;
  agentId: string;
  kind: 'command' | 'app';
  command: string;
  cwd: string;
  createdAt: string;
}

/** On the room's socket and the app-wide one: emit with `appWide: true`. */
export type CommandsEvent = { type: 'command-request.updated'; request: CommandRequest };
