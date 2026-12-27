# Commands that ask the owner (v1.36)

In a room with `commands: 'ask'`, a Claude agent that wants to run a command waits while the owner sees the exact command and answers. Part of the contract in [`PROTOCOL.md`](../PROTOCOL.md).

```ts
interface CommandRequest {
  id: string; roomId: string;
  messageId: string;            // the agent's message for this turn
  agentId: string;
  kind: 'command' | 'app';      // app: a tool of one of the owner's own MCP servers or connectors
  command: string;              // UNTRUSTED, exact and complete, never shortened; for an app: its name, a space and its input as JSON
  why: string | null;           // UNTRUSTED: the agent's own description, cleaned, at most 500 characters
  cwd: string;                  // the folder the turn runs in
  warnings: CommandWarning[];
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  scope: 'once' | 'room' | null; // only when allowed
  note: string | null;          // the owner's; given to the agent only with a no, since Claude Code takes no text with a yes
  createdAt: string; expiresAt: string; decidedAt: string | null; // decidedAt also when it expired
}
type CommandWarning =
  | 'runs_project_file'         // new in v1.36: runs code from files the agent can change
  | 'may_publish' | 'deletes' | 'installs' | 'uses_network' | 'outside_folder';

interface AllowedCommand {
  id: string; roomId: string; agentId: string;
  kind: 'command' | 'app'; command: string; cwd: string; createdAt: string;
}
```

| Route | Body | Returns |
| --- | --- | --- |
| `GET /api/command-requests?status=<status>&roomId=<id>` | | `CommandRequest[]`, oldest first; both filters are optional; at most the newest 200 |
| `POST /api/command-requests/:id` | `{ decision: 'allow_once' \| 'allow_room' \| 'deny', note? }` | 200 `CommandRequest`. 404 `not_found`; 409 `already_decided` if it was answered or expired; `note` is at most 1,000 characters |
| `GET /api/rooms/:id/allowed-commands` | | `AllowedCommand[]`, oldest first |
| `DELETE /api/rooms/:id/allowed-commands/:commandId` | | 204; 404 `not_found` |

- Browser session only. An owner key or a turn token gets 401, so no agent or MCP client can answer.
- Event `{ type: 'command-request.updated'; request: CommandRequest }`, on the room's socket and the app-wide one, when a request is made, answered or expires. After reconnecting, refetch the pending ones.
- `Room.commands` is `'off'` by default and can be set to `'ask'` when creating or changing a room. It has an effect only in a room with `edit` access. Teams inherit it, and their requests carry the team's `roomId`.

## What never reaches the card

The hub is asked only when Claude Code's own permission rules would stop and ask a person. **The interface must not say that every command asks.** These run without a card, in every room with `edit` access, whether `commands` is `'ask'` or `'off'`:

- **Claude's built-in read-only commands**, such as `ls`, `cat`, `grep`, `find`, `git status`, `git log` and `node --version`, on paths in the project ([list](https://code.claude.com/docs/en/permissions#read-only-commands)). Claude Code decides what is on it.
- **File commands inside the project folder**: `mkdir`, `touch`, `cp`, `mv`, `sed`, and also **`rm` and `rmdir`**, with their PowerShell equivalents. `edit` access lets Claude change files in the project, and this is part of it ([list](https://code.claude.com/docs/en/permission-modes#auto-approve-file-edits-with-acceptedits-mode)). So Claude can delete a project file without asking.
- **Anything the owner's own Claude settings or an installed skill allow.**
- **Commands of other agents.** Codex runs commands in its own sandbox and cannot ask (slice 2C). Gemini and the Grok CLI keep their own rules. Grok Bots work in their own cloud.
- **What an allowed command starts.** `npm test` can run anything.

Checked on 27 December 2026 with Claude Code 2.1.358, on a computer whose Claude settings contain no permission rules: `node --version`, `rm junk.txt` and `git status` ran without a question, and `node hello.js` asked, in Bash and in PowerShell. The activity steps show commands that did not ask too.

Some calls are refused without a card, and Claude is told why: writing files outside the project; any tool other than a shell command or an app; a command over 10,000 characters, or an app input over 20,000, because nobody can check it; a shell command that asks to leave the owner's sandbox; the same call again in a turn after the owner said no; and more than 20 open requests in a room.

## Answers

- **Allow once** runs the call exactly as shown.
- **Allow in this room** (`allow_room`) also answers later calls of the same agent, in the same room and folder, with the same tool and exactly the same text, without a card. One different character makes a new card. It is never a pattern, and nothing an agent suggests is used. It ends when the owner takes it back, sets `commands` to `'off'`, deletes the room or the agent, or when the hub restarts.
- **`runs_project_file`** means the command runs files the agent can edit, such as `npm test`, `node x.js` or a script. The text stays the same while the files change, so allowing it, above all in the room, allows whatever the agent writes there later. The card must say so.
- Warnings come from simple checks of the text. Say "may". No warning does not mean that the command is safe.
- An allowed command runs with the owner's own account and can reach the whole computer. The card says this.
- `command` can contain line breaks and invisible or direction-changing characters. Show them visibly, as `[U+202E]`, never as Markdown, and show the whole text.

## Waiting

- The agent waits inside its turn, for up to 24 hours. Then the request expires, Claude is told that nobody answered, and the turn goes on. Claude Code's own limit for a tool call is about 28 hours unless a server sets one ([`MCP_TOOL_TIMEOUT`](https://code.claude.com/docs/en/env-vars)); the hub sets its own slightly above 24, and reports progress every 20 seconds so that the connection stays open. Measured with Claude Code 2.1.358 on 27 December 2026: an answer after 6.5 minutes arrived and the turn went on. A longer wait was not tried.
- The hub's 30-minute limit for a turn does not count the time a request is open.
- Meanwhile the turn is running: the room is busy, and other rooms cannot start an `edit` turn in the same folder.
- A request expires at once when the turn is stopped or ends, the room or the agent is deleted, `commands` is set to `'off'`, or access changes to `read`. An expired request can never be allowed, and the command does not run.
- When the hub closes or restarts, open requests expire, and the turn ends with it.

## Away (AFK) mode

- Turns of a session never make a card, and allowed-in-this-room commands do not apply. Only the session's own list counts, as before.
- A session cannot start in a room while a turn runs there, so also not while one waits for an answer: 409 `room_busy`. Answer or stop first.
- When a session starts, open requests in the teams of that room expire, and those turns get no more cards: nobody is there to answer.

## Mock agents

`[mock:ask <command>]` asks for that command through the same tool as Claude and replies `allowed: <command>`, or `denied: ` and the reason. Nothing is run. In a room without `commands: 'ask'` it replies `denied: not available`.
