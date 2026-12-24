# Backend/frontend contract (v1.5)

A local app where Claude, Gemini, Grok and GPT agents work together in shared chats, on as many projects as the owner likes. Agents can be added and removed at any time. The app sets no limit on the number of agents, rooms or projects.

Build order: phase 1 is everything except the Teams section; phase 2 is Teams.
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
- Provider API keys and gateway settings are read from the environment. Webhook keys entered in the app are kept in the operating system's credential store (Windows Credential Manager), never in SQLite or a file. No secret is ever returned by the API or logged.

## Types

Times are ISO 8601 UTC strings. IDs are opaque strings.

```ts
type Provider = 'claude' | 'gemini' | 'grok' | 'grokbot' | 'gpt' | 'mock';

interface Agent {
  id: string; name: string; provider: Provider; model: string | null;
  status: 'ready' | 'busy' | 'unavailable';
  statusReason: string | null; // plain words, e.g. "Gemini CLI is not installed"
  instructions: string; // the agent's role, sent with every turn; may be empty
  teamRoomId: string | null; // set for a helper that belongs to one team
}
interface Room {
  id: string; name: string;
  projectPath: string | null; // absolute folder the agents work in
  agentIds: string[]; paused: boolean; createdAt: string;
  access: 'read' | 'edit'; // what agents may do in projectPath; default 'read'
  team: Team | null; // null for an ordinary room
}
interface Team {
  parentRoomId: string; goal: string; startedBy: string; // author name
  branch: string | null; turnLimit: number;
  status: 'working' | 'finished' | 'stopped'; summary: string | null;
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
| `POST /api/agents` | `{ name, provider, model?, instructions?, webhookUrl?, webhookKey? }` | `Agent` |
| `PATCH /api/agents/:id` | `{ name?, model?, instructions?, webhookUrl?, webhookKey? }` | `Agent` |
| `DELETE /api/agents/:id` | | 204 |
| `GET /api/rooms` | | `Room[]` |
| `POST /api/rooms` | `{ name, projectPath?, agentIds, access? }` | `Room` |
| `PATCH /api/rooms/:id` | `{ name?, agentIds?, access? }` | `Room` |
| `DELETE /api/rooms/:id` | | 204 |
| `GET /api/rooms/:id/messages?before=<id>&limit=50` | | `Message[]`, oldest first |
| `POST /api/rooms/:id/messages` | `{ text, replyTo? }` | `Message` |
| `POST /api/rooms/:id/stop` | | 204, stops running agents |
| `GET /api/rooms/:id/tasks` | | `Task[]` |
| `POST /api/rooms/:id/tasks` | `{ title, assigneeId? }` | `Task` |
| `PATCH /api/tasks/:id` | `{ title?, assigneeId?, status? }` | `Task` |
| `GET /api/rooms/:id/usage` | | `Usage[]` |

## Live events

WebSocket at `/ws?roomId=<id>`, server to client only. `/ws` without `roomId` sends agent and room events for the whole app, for the sidebar. `message.created` is also sent for the user's own messages, so match by `id`.

```ts
type Event =
  | { type: 'message.created'; message: Message }
  | { type: 'message.delta'; messageId: string; offset: number; text: string } // see Reconnecting
  | { type: 'message.updated'; message: Message } // final state, replaces the message
  | { type: 'agent.updated'; agent: Agent } // created or changed
  | { type: 'agent.deleted'; agentId: string }
  | { type: 'room.updated'; room: Room } // created or changed
  | { type: 'room.deleted'; roomId: string }
  | { type: 'usage.updated'; usage: Usage }
  | { type: 'task.updated'; task: Task }; // created or changed
```

### Reconnecting

Open the socket first, then refetch agents, the room, messages, tasks and usage. `GET` messages returns the full text so far of a streaming message.
`offset` is the length of the message text before this delta, in JavaScript string units. If it is less than the length you hold, ignore the delta; if equal, append; if greater, refetch.

If the room does not exist, the server accepts the socket and closes it with code 4404. When a room is deleted, it sends `room.deleted` and then closes with 4404. Do not reconnect after 4404.

## Agents

- On first run the hub adds one agent for each of claude, gemini, grok and gpt. The owner can add more, including several with the same provider and different instructions, and can delete any of them.
- The hub makes the `id` from the name, adding a number if it is taken. An id never changes and is never reused. `all` is reserved.
- `webhookUrl` and `webhookKey` are for `grokbot` only, and both are required to create one. They are write-only.
- Deleting an agent stops its turn, removes it from its rooms and deletes its stored key. Its messages stay, with its name. A room left with no agents is kept, and a message sent there gets a system message asking for an agent.
- Adding or deleting a `grokbot` only connects or disconnects it here. The bot itself is created and deleted in Grok, which has no public way for this app to do that.

## Messages and rooms

- On startup, messages left `streaming` by a previous run become `failed` with the error `The server restarted`. Queued turns are not kept.
- Without `before`, `GET` messages returns the latest page; with it, the page just before that message. `limit` is 1 to 200. An unknown `before` returns 400 `invalid_cursor`.
- Creating a room needs at least one agent, and unavailable agents are allowed. Unknown agents return 400 `invalid_agent`.
- `projectPath` must be an existing absolute folder, not a drive root or a system folder; otherwise 400 `invalid_project_path`. Without one, agents run in an empty folder the hub creates for that room.
- `access: 'read'` lets agents read `projectPath`. `'edit'` also lets them change files inside it, using each vendor's documented edit or workspace-write mode. The hub never uses a mode that skips permission checks or sandboxing altogether. If a CLI has no suitable mode, it stays read-only and says so in its reply. Only the owner can change `access`, through REST; agents and MCP clients cannot.
- Removing a busy agent, or deleting a room, stops the affected agents first.
- Usage counts cover the room's lifetime. Tasks cannot be deleted in v1.

## Turn-taking

- `@id` addresses one agent; matching ignores case. Agent ids are unique and use only `a-z`, `0-9` and `-`. `@all` addresses every other agent in the room. With no mention, a user message goes to the first agent in `agentIds`.
- A mention must start the text or follow whitespace or `(`. Mentions inside code spans and code blocks do not count.
- A mention of an agent that is not in the room gets a system message and no reply.
- An agent hands off by mentioning another agent. Mentioning itself does nothing.
- Turns run one at a time per room, first in, first out. Different rooms run at the same time, except that turns sharing a `projectPath` with `edit` access run one at a time, and each `grokbot` runs one turn at a time across all rooms. Several mentions queue in the order written, and `@all` in `agentIds` order. A repeated mention in one message counts once.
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
- The main server also rejects any request carrying `Forwarded`, `X-Forwarded-*`, `X-Real-IP` or `CF-Connecting-IP` with 403 `forbidden_proxy`, because that means it is behind a tunnel or proxy.
- Requests with no `Origin` header are allowed, because command-line and MCP clients send none. `Origin: null` is rejected.

## Grok Bot agents

Provider `grokbot` is one of the owner's existing Grok Bot agents, which run in xAI's cloud. Provider `grok` is the local Grok command-line app. Both use the same turn rules as every other agent.
Official references: `docs.grok.com/grok-bot/routine-triggers`, `/mcp`, `/computer-and-apps`.

### How a turn works

1. The hub creates the `streaming` message and POSTs to that bot's routine webhook, with `Authorization: Bearer <key>`. The body holds `turnToken`, the room name, the agent's instructions, the message to answer, the `repo` details below, and short instructions to reply with `submit_reply`. It never holds `projectPath` or any other secret. The hub waits 15 seconds for the webhook to accept, then fails the turn.
2. The bot calls the gateway with the `turnToken`. It may read the conversation, then submits one reply.
3. The hub puts the text in the message as one delta and completes it. There is no partial streaming.

- A `turnToken` is random (at least 128 bits), works for one turn of one bot in one room, and expires when the turn ends. It is how the hub tells bots apart, because all bots on an account share one connector.
- A turn with no reply after 10 minutes becomes `failed`. Stop expires the token, so a late reply is rejected; it cannot cancel work already running in Grok's cloud, and the interface should say so.
- Tokens are kept in memory only, and never appear in messages, events, the interface or logs. A restart, stop, room deletion, or removing the bot expires them.
- `read_turn` may be called repeatedly until a reply is accepted. If several `submit_reply` calls arrive together, exactly one is accepted. After that, both tools reject the token.
- Replies are untrusted Markdown and follow the normal rules for mentions and the turn count.
- A webhook response other than 2xx fails the turn with a plain reason. The hub does not retry automatically, because each call uses the owner's allowance.

### Gateway

- A separate listener on `127.0.0.1:4318` (`GATEWAY_PORT` overrides). It is off unless `GATEWAY_TOKEN` (at least 32 characters) and `GATEWAY_PUBLIC_HOST` are both set; a shorter token keeps it off with a clear startup message. `GATEWAY_PUBLIC_HOST` is the `Host` value that actually arrives through the tunnel. The owner points an HTTPS tunnel at this port only.
- It serves only `POST /mcp`, over stateless Streamable HTTP with no MCP session ids. `GET` and `DELETE` on `/mcp` return 405, and other paths return 404. No REST, WebSocket, web pages or main MCP tools.
- Every request needs `Authorization: Bearer <GATEWAY_TOKEN>`, compared in constant time. `Host` must equal `GATEWAY_PUBLIC_HOST`, and any request with an `Origin` header is rejected.
- A missing or wrong bearer token returns 401. A wrong `Host` or any `Origin` returns 403. An unknown, expired or used `turnToken` always gives the same tool error, `invalid_turn`.
- Limits: 256 KB per request (413), 100,000 characters per reply (tool error), 120 requests a minute in total and 30 a minute per `turnToken` (429). They are not per address, because every tunnel request comes from the same one. Failed bearer checks have their own limit of 30 a minute, so they cannot use up the allowance of valid requests.
- Tools: `read_turn { turnToken, limit? }` returns the latest messages in that room, 1 to 50 and 50 by default; other values return an error. It includes system messages but not the bot's own empty message, and no tasks, usage or agent details. `submit_reply { turnToken, text }` accepts one reply. Neither exposes files, other rooms, settings or `projectPath`.

### Setup

The owner creates a webhook routine for the bot in Grok, then adds the bot here with its `webhookUrl` and `webhookKey`. `webhookUrl` must be HTTPS and must not resolve to a private or local address.
A bot is `unavailable`, with a plain reason, if its key is missing or the gateway is off.

Grok Bot agents cannot see the owner's local folder. They share code with the other agents through the project's GitHub repository:

- `repo` is `null` if `projectPath` has no GitHub remote. Otherwise it holds the remote URL with any credentials removed, the branch, the current commit, and `upToDate`, which is false if there are uncommitted changes or the commit is not on the remote.
- If `upToDate` is false, the hub posts a system message saying the Grok Bot will not see the latest local work. The turn still runs.
- The hub never commits, pushes, pulls or merges. A local agent with edit access, or the owner, pushes before asking a Grok Bot for code work.
- The bot is told to work on its own branch, `grokbot/<agent id>/<topic>`, push it, and name it in its reply. A local agent or the owner then fetches, reviews and merges it.

## Teams (phase 2)

A team lets Claude, or any other local agent, start helpers that work with Grok Bots and other agents on part of a project. Each team is its own room, so teams work side by side and the owner can open one, read it, join in or stop it.

- MCP tools: `start_team { roomId, name, goal, members, turnLimit? }` returns the team's `Room`; `finish_team { roomId, summary }` ends it; `list_teams { roomId }` lists them.
- Each member is an existing agent, `{ agentId }`, or a new helper, `{ name, provider, model?, instructions }`. A helper cannot be a `grokbot`. The first member is the lead and must be a local agent. The hub starts the team by giving the lead the goal.
- The hub gives each local agent its MCP tools with a token for that turn, so it knows which agent and room is calling. An agent can start teams only from its own room, and only a team's lead can finish it. MCP clients such as Claude Code can also start teams and finish the ones they started.
- When a team finishes, its summary is posted in the parent room as a system message, and the agent that started it gets a turn there. If a team pauses or stops without finishing, the parent room gets a system message saying so.
- A team inherits `access` and cannot raise it. If `projectPath` is a Git repository and access is `edit`, the team works in its own worktree on branch `team/<name>-<short id>`. The hub never merges, pushes or force-deletes that branch; the starting agent or the owner decides.
- Limits that protect the owner's usage: a team cannot start teams; `turnLimit` is 8 by default and 50 at most, and replaces the 8-turn pause for that room; at most 4 teams run at once, and the rest wait. `MAX_ACTIVE_TEAMS` changes the last one.
- Stopping a room also stops the teams it started. Deleting a team room deletes its helpers, and removes its worktree only if it has no uncommitted changes; otherwise it returns 409 `uncommitted_changes`.

## Mock agents

`mock-a` and `mock-b` are always ready, and appear only when the server runs with `MOCK_AGENTS=1`. They stream in several chunks. The first directive found in the message they answer decides the reply:

| Directive | Behaviour |
| --- | --- |
| `[mock:say TEXT]` | Replies with exactly `TEXT`, which may include mentions |
| `[mock:loop]` | Mentions the other mock and repeats the directive, for the 8-turn pause |
| `[mock:slow]` | Streams for about 30 seconds, for stop and reconnect |
| `[mock:fail]` | Fails with the error `mock failure` |
| none | Replies `echo: ` and the text, with every `@` removed |
