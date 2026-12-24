# Backend/frontend contract (v1.3)

A local app where Claude, Gemini, Grok and GPT agents work together on one project in a shared chat.
This file is the source of truth. The backend owns it; propose changes to the backend before relying on them.

## Layout

- `server/`: backend, Node 20+ and TypeScript. Owned by the backend.
- `web/`: chat interface. Owned by the frontend.
- Each folder has its own `package.json`. Neither side edits the other's folder.

## Backend parts

- **Hub**: rooms, messages, tasks, turn-taking. Stored in SQLite.
- **Adapters**: one per agent, behind a single interface. Each uses the vendor's official CLI, signed in by the user, or an API key from the environment. A built-in `mock` adapter needs neither.
- **MCP server**: lets any MCP client (such as Claude Code) join a room, over Streamable HTTP at `/mcp` and over stdio.

## Security

- The main server listens on `127.0.0.1:4317` only (`PORT` overrides) and must never be exposed through a tunnel. Only the Grok Bot gateway below may be. Rejects unexpected `Host` and `Origin` headers.
- Allowed browser origins: its own, and `http://localhost:5173` and `http://127.0.0.1:5173` for development.
- API keys are read from the environment. They are never returned by the API, logged, or stored.

## Types

Times are ISO 8601 UTC strings. IDs are opaque strings.

```ts
type Provider = 'claude' | 'gemini' | 'grok' | 'grokbot' | 'gpt' | 'mock';

interface Agent {
  id: string; name: string; provider: Provider; model: string | null;
  status: 'ready' | 'busy' | 'unavailable';
  statusReason: string | null; // plain words, e.g. "Gemini CLI is not installed"
}
interface Room {
  id: string; name: string;
  projectPath: string | null; // absolute folder the agents work in
  agentIds: string[]; paused: boolean; createdAt: string;
}
interface Message {
  id: string; roomId: string;
  author: { kind: 'user' | 'agent' | 'system'; id: string | null; name: string };
  text: string; // Markdown; treat as untrusted when rendering
  status: 'streaming' | 'complete' | 'failed' | 'stopped';
  error: string | null; replyTo: string | null; createdAt: string;
}
interface Task {
  id: string; roomId: string; title: string;
  assigneeId: string | null; status: 'todo' | 'doing' | 'done'; createdAt: string;
}
interface Usage { // null means the provider does not report it
  agentId: string; turns: number;
  inputTokens: number | null; outputTokens: number | null;
}
```

## REST

JSON under `/api`. Errors: `{ "error": { "code": string, "message": string } }` with a 4xx/5xx status.

| Method and path | Body | Returns |
| --- | --- | --- |
| `GET /api/health` | | `{ ok: true, version: string }` |
| `GET /api/agents` | | `Agent[]` |
| `GET /api/rooms` | | `Room[]` |
| `POST /api/rooms` | `{ name, projectPath?, agentIds }` | `Room` |
| `PATCH /api/rooms/:id` | `{ name?, agentIds? }` | `Room` |
| `DELETE /api/rooms/:id` | | 204 |
| `GET /api/rooms/:id/messages?before=<id>&limit=50` | | `Message[]`, oldest first |
| `POST /api/rooms/:id/messages` | `{ text, replyTo? }` | `Message` |
| `POST /api/rooms/:id/stop` | | 204, stops running agents |
| `GET /api/rooms/:id/tasks` | | `Task[]` |
| `POST /api/rooms/:id/tasks` | `{ title, assigneeId? }` | `Task` |
| `PATCH /api/tasks/:id` | `{ title?, assigneeId?, status? }` | `Task` |
| `GET /api/rooms/:id/usage` | | `Usage[]` |

## Live events

WebSocket at `/ws?roomId=<id>`, server to client only. `message.created` is also sent for the user's own messages, so match by `id`.

```ts
type Event =
  | { type: 'message.created'; message: Message }
  | { type: 'message.delta'; messageId: string; offset: number; text: string } // see Reconnecting
  | { type: 'message.updated'; message: Message } // final state, replaces the message
  | { type: 'agent.updated'; agent: Agent }
  | { type: 'room.updated'; room: Room }
  | { type: 'room.deleted'; roomId: string }
  | { type: 'usage.updated'; usage: Usage }
  | { type: 'task.updated'; task: Task }; // created or changed
```

### Reconnecting

Open the socket first, then refetch agents, the room, messages, tasks and usage. `GET` messages returns the full text so far of a streaming message.
`offset` is the length of the message text before this delta, in JavaScript string units. If it is less than the length you hold, ignore the delta; if equal, append; if greater, refetch.

If the room does not exist, the server accepts the socket and closes it with code 4404. When a room is deleted, it sends `room.deleted` and then closes with 4404. Do not reconnect after 4404.

## Messages and rooms

- On startup, messages left `streaming` by a previous run become `failed` with the error `The server restarted`. Queued turns are not kept.
- Without `before`, `GET` messages returns the latest page; with it, the page just before that message. `limit` is 1 to 200. An unknown `before` returns 400 `invalid_cursor`.
- A room needs at least one agent, and unavailable agents are allowed. Unknown agents return 400 `invalid_agent`.
- `projectPath` must be an existing absolute folder, not a drive root or a system folder; otherwise 400 `invalid_project_path`. Without one, agents run in an empty folder the hub creates for that room.
- Vendor CLIs keep their default permission checks. The hub never passes a flag that bypasses them.
- Removing a busy agent, or deleting a room, stops the affected agents first.
- Usage counts cover the room's lifetime. Tasks cannot be deleted in v1.

## Turn-taking

- `@id` addresses one agent; matching ignores case. Agent ids are unique and use only `a-z`, `0-9` and `-`. `@all` addresses every other agent in the room. With no mention, a user message goes to the first agent in `agentIds`.
- A mention must start the text or follow whitespace or `(`. Mentions inside code spans and code blocks do not count.
- A mention of an agent that is not in the room gets a system message and no reply.
- An agent hands off by mentioning another agent. Mentioning itself does nothing.
- Turns run one at a time per room, first in, first out. Several mentions queue in the order written, and `@all` in `agentIds` order. A repeated mention in one message counts once.
- A user message sent while turns are queued joins the end of the queue. Use stop first to replace the queue.
- If an addressed agent is unavailable, its message is `failed` with the reason in `error`, and the queue continues. The hub never substitutes another agent.
- After 8 agent turns in a row without the user, the hub drops the queue, sets `paused: true`, sends `room.updated` and posts a system message. Each agent reply counts as one turn, including each reply to `@all` and failed or stopped turns.
- A user message through REST resets the count and clears `paused`. Nothing else does. While paused, agent and MCP messages are stored but start no turns.
- Stop cancels the running turn and drops the queue. The running message becomes `stopped`; queued turns never create a message. Stop does not reset the count, and returns 204 when nothing is running.

## MCP tools

`list_rooms`, `read_messages`, `post_message`, `list_agents`, `ask_agent`, `list_tasks`, `create_task`, `update_task`.

- Inputs match the REST bodies, plus `roomId` where the REST path has one. Results are the same JSON types.
- MCP messages have author kind `agent`, id `null` and the client's name with ` (MCP)` added. The name is `clientInfo.name` from MCP initialization, or `MCP client` if that is empty. They can mention agents but do not count as the user.
- MCP clients cannot be mentioned in v1. They read replies with `read_messages`.
- `ask_agent` takes `{ roomId, agentId, text, timeoutSeconds? }` and waits for the reply: 120 seconds by default, 600 at most. A value outside 1 to 600 returns an error. On timeout it returns the message as it stands and the turn continues. In a paused room it returns an error.
- The stdio server is a thin client of the running hub, so both transports share one hub and database. If the hub is not running, its tools return an error that says so.

## Host and Origin checks

- They cover `/api`, `/mcp` and the `/ws` upgrade. Failures return 403 `forbidden_host` or `forbidden_origin`.
- `Host` must be `127.0.0.1:<port>` or `localhost:<port>`.
- Requests with no `Origin` header are allowed, because command-line and MCP clients send none. `Origin: null` is rejected.

## Grok Bot agents

Provider `grokbot` is one of the owner's existing Grok Bot agents, which run in xAI's cloud. Provider `grok` is the local Grok command-line app. Both use the same turn rules as every other agent.
Official references: `docs.grok.com/grok-bot/routine-triggers`, `/mcp`, `/computer-and-apps`.

### How a turn works

1. The hub creates the `streaming` message and POSTs to that bot's routine webhook, with `Authorization: Bearer <key>`. The body holds `turnToken`, the room name, the message to answer, and short instructions to reply with `submit_reply`.
2. The bot calls the gateway with the `turnToken`. It may read the conversation, then submits one reply.
3. The hub puts the text in the message as one delta and completes it. There is no partial streaming.

- A `turnToken` is random (at least 128 bits), works for one turn of one bot in one room, and expires when the turn ends. It is how the hub tells bots apart, because all bots on an account share one connector.
- A turn with no reply after 10 minutes becomes `failed`. Stop expires the token, so a late reply is rejected; it cannot cancel work already running in Grok's cloud, and the interface should say so.
- A webhook response other than 2xx fails the turn with a plain reason. The hub does not retry automatically, because each call uses the owner's allowance.

### Gateway

- A separate listener on `127.0.0.1:4318` (`GATEWAY_PORT` overrides). It is off unless `GATEWAY_TOKEN` and `GATEWAY_PUBLIC_HOST` are both set. The owner points an HTTPS tunnel at this port only.
- It serves only `POST /mcp`, over Streamable HTTP. No REST, WebSocket, web pages or main MCP tools.
- Every request needs `Authorization: Bearer <GATEWAY_TOKEN>`, compared in constant time. `Host` must equal `GATEWAY_PUBLIC_HOST`, and any request with an `Origin` header is rejected.
- Requests are limited in size and rate. Tokens and keys are never logged.
- Tools: `read_turn { turnToken, limit? }` returns the latest messages in that room, 50 by default and at most. `submit_reply { turnToken, text }` accepts one reply. Neither exposes files, other rooms, settings or `projectPath`.

### Setup

`server/grok-bots.json` is ignored by Git and lists `{ id, name, webhookUrl, webhookKeyEnv }` for each bot. `webhookUrl` must be HTTPS. The key itself comes from the environment variable named in `webhookKeyEnv`.
A bot is `unavailable`, with a plain reason, if its key is missing or the gateway is off.

Grok Bot agents cannot see the owner's local folder. They share code with the other agents through the project's GitHub repository.

## Mock agents

`mock-a` and `mock-b` are always ready, and appear only when the server runs with `MOCK_AGENTS=1`. They stream in several chunks. The first directive found in the message they answer decides the reply:

| Directive | Behaviour |
| --- | --- |
| `[mock:say TEXT]` | Replies with exactly `TEXT`, which may include mentions |
| `[mock:loop]` | Mentions the other mock and repeats the directive, for the 8-turn pause |
| `[mock:slow]` | Streams for about 30 seconds, for stop and reconnect |
| `[mock:fail]` | Fails with the error `mock failure` |
| none | Replies `echo: ` and the text, with every `@` removed |
