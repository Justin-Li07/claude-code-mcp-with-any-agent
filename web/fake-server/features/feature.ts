import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent, Message, RoomFile } from '../../src/api/types';
import type { FakeHub } from '../hub';

/** Answers [status, body]. Throw a HubError for an error. */
export type FakeHandler = (
  m: RegExpExecArray,
  body: Record<string, unknown>,
  q: URLSearchParams,
  res: ServerResponse,
  req: IncomingMessage,
) => [number, unknown?] | Promise<[number, unknown?]>;
export type FakeRoute = [method: string, path: RegExp, handler: FakeHandler];

/** One running agent turn. */
export interface FakeTurn {
  roomId: string;
  agent: Agent;
  /** The reply; its status changes as the turn goes on. */
  message: Message;
  /** The text the agent answers, where [mock:…] directives are. */
  source: string;
  /** Aborted by Stop, and when the room is deleted. */
  signal: AbortSignal;
  /** Waits, or returns at once when the turn is stopped. */
  wait(ms: number): Promise<void>;
}

/** The fake server's half of a feature in src/features. Everything is optional but the name. */
export interface FakeFeature {
  name: string;
  /** Under /api: browser session only, JSON in and out. */
  routes?: FakeRoute[];
  /** Under /__fake: what tests use to make things happen. */
  controls?: FakeRoute[];
  /** Requests whose body or answer is not JSON (uploads, media). Under /api the session is checked first. */
  raw?: { path: RegExp; handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> };
  /** Files the owner's new message names in its body. With some, its text may be empty. Throw to refuse. */
  messageFiles?(roomId: string, body: Record<string, unknown>): RoomFile[];
  /** Runs before the reply is written, and may take its time. A returned text replaces the reply. */
  beforeReply?(turn: FakeTurn): Promise<string | void>;
  /** The turn has ended, however it ended. Runs just before the message's final state is sent. */
  afterTurn?(turn: FakeTurn): void;
  roomDeleted?(roomId: string): void;
  shutdown?(): void;
}

/** Called once, after the hub has loaded its seed data. */
export type MakeFakeFeature = (hub: FakeHub) => FakeFeature;
