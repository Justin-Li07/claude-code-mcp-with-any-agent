# Live activity (v1.35)

What an agent is doing during its turn, step by step: "Reading a file", "Changed a file", "Ran a command". Part of the contract in [`PROTOCOL.md`](../PROTOCOL.md).

```ts
type ActivityKind =
  | 'read'      // opened a file or listed a folder
  | 'change'    // created, changed or deleted files
  | 'command'   // ran a command
  | 'search'    // searched the project's files
  | 'web'       // searched the web or opened a page
  | 'tool'      // used another tool, such as one from an MCP server
  | 'plan'      // wrote or updated its own to-do list
  | 'subagent'  // started a helper of its own inside its CLI
  | 'cloud'     // Grok Bots only: what the hub saw of a turn that runs in Grok's cloud
  | 'more';     // the last entry, when a message has more steps than the hub keeps

interface Activity {
  id: string; roomId: string;
  messageId: string;        // the agent's own message for this turn
  agentId: string;
  kind: ActivityKind;
  label: string;            // the hub's own plain words; never agent text
  detail: string | null;    // UNTRUSTED, one line: a path, command, search words, address or tool name
  files: { path: string; change: 'added' | 'changed' | 'deleted' }[]; // UNTRUSTED paths; only for 'change'
  status: 'running' | 'done' | 'failed' | 'refused' | 'stopped';
  startedAt: string; endedAt: string | null; // null only while running
}
```

- `GET /api/rooms/:id/activity?messageId=<id>` returns that message's `Activity[]`, oldest first; `[]` for a message without steps, and 404 `not_found` if the message is not in the room. Without `messageId` it returns the steps of the room's latest 50 messages, oldest first, at most the newest 2,000. Browser session only; agents and MCP clients have no tool for it.
- Event `{ type: 'activity.updated'; activity: Activity }`, on the room's socket only, when a step starts and again when it changes. Match by `id`: add it if it is new, replace it otherwise. After reconnecting, refetch.
- Order steps by when they first arrive; an update never moves a step. Several can be `running` at once.
- When the turn ends, no step stays `running`: those left become `done` if the message is `complete`, otherwise `stopped`. These events are sent before the message's final `message.updated`. After a restart of the hub, steps left `running` are `stopped`.
- `refused` means the CLI's own permission checks said no. A step is first `failed` or `running` and becomes `refused` when the CLI reports it, which can be at the end of the turn.
- At most 300 steps per message. The next one is stored as one entry of kind `more`, status `done`, and later new steps are dropped. Steps already kept still get their final status.
- Deleting a room deletes its steps.

**What is behind each provider.** Claude and Codex report steps in their event stream. A Grok Bot works in Grok's cloud, so the hub shows only what it sees itself: the turn was sent, the bot read the conversation, the bot replied. Gemini and the Grok CLI report none.

**What this is not.** Steps are what the CLI says it did, not proof. A changed file that no step mentions is possible, for example one changed by a command.

**Untrusted text.** `detail` and `files` come from agents, or from files and pages an agent read.

- `detail` is at most 500 characters and a path at most 300, cut with `…`. At most 50 files are listed per step. Control characters are removed, line breaks become spaces, and invisible or direction-changing characters are written as `[U+XXXX]`. The interface still renders both as plain text, never as Markdown or a link.
- Only a known, harmless field of each tool call is used. The hub never stores or sends a tool's output, a file's contents, the text of an edit, an MCP tool's arguments, or an agent's private thinking.
- Anything that looks like a secret is replaced with `[hidden]`: known key formats, `Bearer` values, passwords in addresses, values given to names such as `TOKEN=` or `--password`, long random strings, the turn's own token, and the values of the hub's environment variables whose names say they are secret. Web addresses lose everything after `?` or `#`. This is a filter, not a guarantee.
- Paths are relative to the turn's folder, with `/`. Anything outside it shows only as `a file outside this project`, without its path.

## Fields added for later slices

Both are in the types from v1.35, so later slices do not change them.

- `Message.files: RoomFile[]`, always `[]` until files in the chat exist (slice 3A).
- `Room.commands: 'off' | 'ask'`, always `'off'` until commands with approval exist (slice 2A). Until then, `POST` and `PATCH` rooms accept `commands: 'off'` and refuse `'ask'` with 400 `not_available`.

```ts
interface RoomFile {
  id: string; roomId: string; messageId: string | null;
  name: string; size: number; sha256: string;
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'page' | 'other';
  mime: string;
  from: { kind: 'user' | 'agent' | 'grokbot'; id: string | null; name: string };
  reviewed: boolean; grokBots: boolean; createdAt: string;
}
```

## Events fixed for later slices

Nothing sends these yet. Their names and payloads are fixed so that the server and the interface can be built at the same time.

- `{ type: 'command-request.updated'; request: CommandRequest }`, on the room's socket and the app-wide one, when a request is made, decided or expires (slice 2A). `CommandRequest` is in [`server/src/features/commands/types.ts`](../../server/src/features/commands/types.ts).
- `{ type: 'file.updated'; file: RoomFile }`, on the room's socket only, when a file changes, such as being reviewed or shared with Grok Bots (slice 3A). New files on a message also arrive in its `message.updated`.

## Mock agents

`[mock:steps]` reports a read, a search, a changed file, a command that works, one that fails and one that is refused, then replies `steps done`. `[mock:steps 400]` reports that many reads instead.
