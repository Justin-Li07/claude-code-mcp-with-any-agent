/**
 * The seams that let each feature live in its own folder, src/features/<name>/, without editing
 * the hub, the HTTP or WebSocket server, the MCP tools or the store. See README.md here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type Database from 'better-sqlite3';
import type { ZodRawShape } from 'zod';
import type { ActivityUpdate, TurnInput } from '../adapters/types.js';
import type { Caller } from '../hub.js';
import type { FeatureEvent, Message, Provider, Room } from '../types.js';
import type { RoomFile } from './files/types.js';

/** What the hub offers a feature. Features use this instead of the Hub itself. */
export interface FeatureHost {
  /** The hub's SQLite database, for the feature's own tables. */
  readonly db: Database.Database;
  /** The hub's data folder. A feature keeps files in its own subfolder. */
  readonly dataDir: string;
  /** Sends an event to the room's socket, and also to the app-wide socket with `appWide`. */
  emit(event: FeatureEvent, roomId: string, opts?: { appWide?: boolean }): void;
  /** The room, or HubError 404 not_found. */
  room(roomId: string): Room;
  message(messageId: string): Message | null;
  /** Provider and display name of an agent, or null. */
  agent(agentId: string): { id: string; name: string; provider: Provider } | null;
  /** The folder turns in this room run in now: its worktree, project folder or the hub's own. */
  roomFolder(roomId: string): string;
  /** True while a turn runs or is queued in the room. */
  isBusy(roomId: string): boolean;
  /** The room of a tool call: an agent may use only its own room; the owner key must name one. */
  toolRoom(caller: Caller, roomId: unknown): string;
  /**
   * Whether the room's folder contains Grok Bot code no local agent has reviewed, checked now.
   * True also when the hub cannot tell. Check it again right before anything runs.
   */
  reviewHold(roomId: string): Promise<boolean>;
  /**
   * Waits until no turn may change the room's folder, and keeps others out until the returned
   * function is called. Rejects when the signal fires.
   */
  lockFolder(roomId: string, signal: AbortSignal): Promise<() => void>;
  /** True while an AFK session runs in the room or, for a team, in its parent: nobody is there to answer. */
  ownerAway(roomId: string): boolean;
  /** A system message. Only the hub's own words: never agent text, names of files, or commands. */
  postSystem(roomId: string, text: string): void;
}

/** One agent turn, from just before the agent starts until its message is final. */
export interface TurnContext {
  readonly roomId: string;
  readonly messageId: string;
  readonly agentId: string;
  readonly provider: Provider;
  /** The folder the agent works in. */
  readonly cwd: string;
  readonly access: 'read' | 'edit';
  /** Decided by the hub for this turn. A feature can read it, never change it. */
  readonly reviewHold: boolean;
  /** True during an AFK session, when no person is there to answer. */
  readonly afk: boolean;
  /** The message being answered. */
  readonly trigger: Message;
  /** Fires when the turn is stopped. */
  readonly signal: AbortSignal;
  /** Tokens of this turn, so that no feature stores or shows them. */
  readonly secrets: readonly string[];
}

/** What a feature may add to a turn. It cannot change access, folder, commands or the hold. */
export interface TurnAdditions {
  /** Extra paragraphs for the prompt, before the conversation. The hub's own words. */
  prompt?: string[];
  input?: Partial<Pick<TurnInput, 'askOwner' | 'readDirs' | 'images'>>;
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: string[];
  url: URL;
  /** The JSON body; `{}` for GET and DELETE, and for a raw route. */
  body: Record<string, unknown>;
}

/**
 * Adds a route under /api, for the signed-in browser only. The result is sent as JSON; null sends
 * 204. POST answers 201 unless `status` says otherwise. With `raw`, the body is not read and the
 * handler answers by itself, for streamed uploads and downloads.
 */
export type AddRoute = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  handler: (ctx: RouteContext) => unknown,
  opts?: { status?: number; raw?: boolean },
) => void;

export interface ToolCallContext {
  caller: Caller;
  clientName: string;
  /** Fires when the client cancels the call. */
  signal: AbortSignal;
  /** Tells a waiting client that the call is still alive. Does nothing if it did not ask. */
  progress(message: string): void;
}

/** An extra MCP tool at /mcp. The stdio server does not have it. */
export interface FeatureTool {
  name: string;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations?: ToolAnnotations;
  /** Who sees the tool. Default: agents in a turn only. */
  for?: 'agents' | 'everyone';
  /** Hides the tool from a caller when it returns false. Asked when the client connects. */
  when?: (caller: Caller) => boolean;
  /** Returns a value sent as JSON, or a complete CallToolResult made with rawToolResult. */
  call(args: Record<string, unknown>, ctx: ToolCallContext): unknown;
}

const RAW = Symbol('raw tool result');
/** For a tool whose answer has a fixed form, such as a permission answer. */
export function rawToolResult(result: CallToolResult): { [RAW]: CallToolResult } {
  return { [RAW]: result };
}
export function asRawToolResult(v: unknown): CallToolResult | null {
  return v && typeof v === 'object' && RAW in v ? (v as { [RAW]: CallToolResult })[RAW] : null;
}

export interface Feature {
  readonly name: string;
  /** Adds /api routes. */
  routes?(add: AddRoute): void;
  /**
   * Answers a request outside /api and /mcp, such as /media/<ticket>, and returns true, or returns
   * false. Host and proxy checks are done, but NOBODY is signed in here: check a ticket.
   */
  open?(req: IncomingMessage, res: ServerResponse, url: URL): boolean | Promise<boolean>;
  tools?(): FeatureTool[];
  /** True when rooms may have `commands: 'ask'`. */
  readonly offersCommands?: boolean;
  /** The files of a message. One feature has this. */
  filesOf?(messageId: string): RoomFile[];
  /**
   * Checks the owner's new message before it is stored, and throws HubError to refuse it.
   * `attach` runs once it is stored, before anyone is told about it.
   */
  userMessage?(roomId: string, body: Record<string, unknown>): { allowEmptyText?: boolean; attach?(messageId: string): void } | void;
  /** Just before the agent starts. An error fails the turn with its message. */
  beforeTurn?(turn: TurnContext): TurnAdditions | void | Promise<TurnAdditions | void>;
  /** A step the agent's CLI reported. */
  onActivity?(turn: TurnContext, update: ActivityUpdate): void;
  /** The agent is done, or was stopped or failed; `final` is not sent to anyone yet. */
  afterTurn?(turn: TurnContext, final: Message): void | Promise<void>;
  /** A room's settings changed, or an AFK session started in it or in a team's parent room. */
  roomChanged?(roomId: string): void;
  /** A room is gone. Rows with ON DELETE CASCADE are already deleted; files are the feature's job. */
  roomDeleted?(roomId: string): void;
  /** The hub is closing. */
  close?(): void | Promise<void>;
}

/** Makes a feature when the hub starts. Create tables here with CREATE TABLE IF NOT EXISTS. */
export type FeatureFactory = (host: FeatureHost) => Feature;
