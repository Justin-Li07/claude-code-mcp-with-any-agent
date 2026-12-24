# Backend/frontend contract (v1)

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

- Listens on `127.0.0.1:4317` only (`PORT` overrides). Rejects unexpected `Host` and `Origin` headers.
- Allowed browser origins: its own, and `http://localhost:5173` and `http://127.0.0.1:5173` for development.
- API keys are read from the environment. They are never returned by the API, logged, or stored.

## Types

Times are ISO 8601 UTC strings. IDs are opaque strings.

```ts
type Provider = 'claude' | 'gemini' | 'grok' | 'gpt' | 'mock';

interface Agent {
  id: string; name: string; provider: Provider; model: string | null;
  status: 'ready' | 'busy' | 'unavailable';
  statusReason: string | null; // plain words, e.g. "Gemini CLI is not installed"
}
interface Room {
  id: string; name: string;
  projectPath: string | null; // absolute folder the agents work in
  agentIds: string[]; createdAt: string;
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

WebSocket at `/ws?roomId=<id>`, server to client only. After a reconnect, refetch messages and tasks.

```ts
type Event =
  | { type: 'message.created'; message: Message }
  | { type: 'message.delta'; messageId: string; text: string } // append
  | { type: 'message.updated'; message: Message } // final state, replaces the message
  | { type: 'agent.updated'; agent: Agent }
  | { type: 'room.updated'; room: Room }
  | { type: 'task.updated'; task: Task }; // created or changed
```

## Turn-taking

- `@name` addresses one agent and `@all` addresses every agent in the room. With no mention, the first agent in `agentIds` replies.
- An agent can hand off by mentioning another agent.
- After 8 agent turns in a row without the user, the hub pauses and posts a system message. This prevents runaway usage.

## MCP tools

`list_rooms`, `read_messages`, `post_message`, `list_agents`, `ask_agent`, `list_tasks`, `create_task`, `update_task`.
