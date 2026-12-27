# Backend/frontend contract (v1.36)

A local app where Claude, Gemini, Grok and GPT agents work together in shared chats, on as many projects as the owner likes. Agents can be added and removed at any time. The app sets no limit on the number of agents, rooms or projects.

Build order: phase 1 is everything except the Teams section; phase 2 is Teams; phase 3 is AFK mode. Phase 1 is frozen at v1.6: only fixes for contradictions, security or an owner decision from here.
This file is the source of truth. The backend owns it; propose changes to the backend before relying on them.

## The owner's test of success

The owner connects their agents, has them chat briefly about something simple, then opens an agent's own app, asks what the others said, and gets the same answer as the chat shows. This belongs to phase 1.

The second test is an example of what the app is for: one agent researches a topic and hands it to another, which builds something interactive from it. For instance, Claude researches, then GPT or Grok builds a small web page that uses the findings.

## Layout

- `server/`: backend, Node 20+ and TypeScript. Owned by the backend.
- `web/`: chat interface. Owned by the frontend.
- Each folder has its own `package.json`. Neither side edits the other's folder.

## Backend parts

- **Hub**: rooms, messages, tasks, turn-taking. Stored in SQLite.
- **Adapters**: one per agent, behind a single interface. Each uses the vendor's official CLI, signed in with the owner's subscription or free account. See No paid usage. A built-in `mock` adapter needs neither.
- **MCP server**: lets any MCP client (such as Claude Code) join a room, over Streamable HTTP at `/mcp` and over stdio.

## Security

- The main server listens on `127.0.0.1:4317` only (`PORT` overrides) and must never be exposed through a tunnel. Only the Grok Bot gateway below may be. Rejects unexpected `Host` and `Origin` headers.
- Allowed browser origins: its own, and `http://localhost:5173` and `http://127.0.0.1:5173` for development.
- Gateway settings come from the environment, or from the owner's Grok Bot connection button (see "Grok Bot connection"). Webhook keys, the connection password, and in phase 2 free API keys, are entered in the app and kept in the operating system's credential store (Windows Credential Manager), never in SQLite or a file. No secret is ever returned by the API or logged.

## Types

Times are ISO 8601 UTC strings. IDs are opaque strings.

```ts
type Provider = 'claude' | 'gemini' | 'grok' | 'grokbot' | 'gpt' | 'mock';

interface Agent {
  id: string; name: string; provider: Provider; model: string | null;
  status: 'ready' | 'busy' | 'unavailable'; // busy: at least one turn is running
  busyRoomIds: string[]; // rooms where a turn is running now
  statusReason: string | null; // plain words, e.g. "Gemini CLI is not installed"
  instructions: string; // the agent's role, sent with every turn; may be empty
  webhookHost: string | null; hasWebhookKey: boolean; // grokbot only
  teamRoomId: string | null; // set for a helper that belongs to one team
}
interface Room {
  id: string; name: string;
  projectPath: string | null; // absolute folder the agents work in
  agentIds: string[]; paused: boolean; createdAt: string;
  access: 'read' | 'edit'; // what agents may do in projectPath; default 'read'
  recall: boolean; // Grok Bots may look this room up later; default true
  webAccess: boolean; // phase 2, default true: agents may research on the web
  shareToGitHub: boolean; // always false in phase 1; phase 2 adds it to POST and PATCH rooms
  team: Team | null; // null for an ordinary room
}
interface Team {
  parentRoomId: string; goal: string; startedBy: { id: string | null; name: string }; // id null: an MCP client with the owner key
  leadId: string | null; // v1.27: see "leadId" under Teams
  branch: string | null; turnLimit: number;
  status: 'waiting' | 'working' | 'paused' | 'finished' | 'stopped'; summary: string | null;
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
| `POST /api/rooms` | `{ name, projectPath?, agentIds, access?, recall? }` | `Room` |
| `PATCH /api/rooms/:id` | `{ name?, agentIds?, access?, recall? }` | `Room` |
| `DELETE /api/rooms/:id` | | 204 |
| `GET /api/rooms/:id/messages?before=<id>&limit=50` | | `Message[]`, oldest first |
| `POST /api/rooms/:id/messages` | `{ text, replyTo? }` | `Message` |
| `POST /api/rooms/:id/stop` | | 204, stops running agents |
| `GET /api/rooms/:id/tasks` | | `Task[]` |
| `POST /api/rooms/:id/tasks` | `{ title, assigneeId? }` | `Task` |
| `PATCH /api/tasks/:id` | `{ title?, assigneeId?, status? }` | `Task` |
| `GET /api/rooms/:id/usage` | | `Usage[]` |

## Live events

WebSocket at `/ws?roomId=<id>`, server to client only. `/ws` without `roomId` sends only `agent.*` and `room.*` events, for the whole app; after reconnecting, refetch agents and rooms. `message.created` is also sent for the user's own messages, so match by `id`.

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

In phase 2 the socket must be opened with two subprotocols, `hub.v1` and `hub-session.<sessionToken>`; the server answers with `hub.v1` only. Without both, or with a token that is not a live session, the upgrade gets 401.

If the room does not exist, the server accepts the socket and closes it with code 4404. When a room is deleted, it sends `room.deleted` and then closes with 4404. Do not reconnect after 4404.

## Agents

- On first run the hub adds one agent for each of claude, gemini, grok and gpt. The owner can add more, including several with the same provider and different instructions, and can delete any of them.
- Those four are added once, when the database is created, so deleted ones do not come back. Mock agents cannot be edited or deleted (409 `builtin_agent`).
- The hub makes the `id` from the name: remove accents, lowercase, turn each run of other characters into `-`, trim `-`, and cut to 40 characters. If nothing is left, use the provider name. Add `-2`, `-3` and so on if it is taken. `all` is reserved.
- An id never changes, even when the agent is renamed, so the interface shows the id people type after `@`. Deleted ids are remembered and never reused. Names may repeat.
- 400 errors: `invalid_name` (empty or over 80 characters), `invalid_provider`, `invalid_webhook` (missing, not HTTPS, a private address, or used with another provider).
- `model: null` means the provider's default. In POST and PATCH, an empty or blank string is treated as `null`. Leaving `model` out of a PATCH keeps the current one.
- An agent may work in several rooms at once, except a `grokbot`.
- `webhookUrl` and `webhookKey` are for `grokbot` only, and both are required to create one. They are write-only, because the URL may itself grant access; the API returns only its host and whether a key is stored.
- Keys are stored under the service name `agent-hub` with the agent id as the account. If the store is missing or fails, creating or changing the key returns 503 `credential_store_unavailable`, and an existing bot is `unavailable` with a plain reason.
- Deleting an agent stops its turn, removes it from its rooms and deletes its stored key (see "One-button agents" for the full rules). Its messages stay, with its name, and its tasks become unassigned. A room left with no agents is kept, and a message sent there gets a system message asking for an agent.
- Adding or deleting a `grokbot` only connects or disconnects it here. The bot itself is created and deleted in Grok, which has no public way for this app to do that.

### One-button agents

The owner adds and deletes agents with a button, with no URLs or keys to copy.

```ts
interface AgentOption {
  provider: 'claude' | 'gpt' | 'gemini'; // always these three, in this order; the Grok CLI is left out
  state: 'ready' | 'not_installed' | 'not_signed_in' | 'checking' | 'error';
  reason: string | null; // plain words from the hub, never raw command output; null when ready
  version: string | null; // the CLI's version if the hub knows it
  defaults: { id: string; name: string; model: string | null }; // id is free right now; model null = provider default
  agentIds: string[]; // the owner's existing agents of this provider (not team helpers)
  setup: {
    install: { text: string; command: string | null; url: string | null };
    signIn: { text: string; command: string | null; url: string | null };
  }; // the supported steps, so the interface never invents one
}
```

- `GET /api/agent-options` returns `AgentOption[]`. `POST /api/agent-options/refresh` checks every CLI again and returns `AgentOption[]` when done; meanwhile the state is `checking`. Both need the browser session. The event `{ type: 'agent-options.updated'; options: AgentOption[] }` goes to the app-wide socket after each check (including the five-minute recheck) when anything changed.
- `error` covers everything that is neither missing nor signed out, such as a CLI signed in with an API key, or a sign-in the hub cannot check; `reason` says which.
- `setup`, from `server/README.md` and each vendor's documentation:

| provider | install | sign in |
| --- | --- | --- |
| `claude` | Install Claude Code from <https://code.claude.com/docs> | Run `claude` once and sign in with your Claude plan |
| `gpt` | `npm install -g @openai/codex` | `codex login`, with your ChatGPT plan |
| `gemini` | `npm install -g @google/gemini-cli` | Run `gemini` once and choose *Sign in with Google* (a Google AI Pro or Ultra account; free accounts no longer work) |

- `POST /api/agents` with `{ provider }` alone (`claude`, `gpt` or `gemini`) fills in `defaults` on the server. If the owner already has an agent of that provider (not a team helper), it returns that agent with 200 and creates nothing. `{ provider, another: true }` always adds one more, with the next free id. Calls with explicit fields work as before. A `grokbot` still needs its webhook (or the pairing below).
- `DELETE /api/agents/:id` works at any moment, with one confirmation in the interface:
  - It cancels the agent's running turn (the message becomes `stopped`), drops its queued turns in every room, takes it out of every room and team, unassigns its tasks, and expires its pending approvals. Its past messages and the files it changed stay.
  - If it leads a team that is not finished, the team is stopped and the parent room gets a system message, because no one else can finish it.
  - If it leads a running AFK session (phase 3), that session ends with status `stopped` as if the owner had stopped it (its turns are cancelled and the teams it started stop), and `endReason` and the report say: "The owner deleted its lead, <name>, so the session could not go on."
  - For a `grokbot`: its stored webhook key is deleted, its turn token expires at once so a late reply is rejected, and its webhook is never called again.
  - What a deleted Grok Bot can still read: all of the owner's bots share one connector in Grok, so the hub cannot tell bots apart outside a turn. A deleted bot keeps `recall` access (room list, latest messages, notes and search, in rooms with `recall` on and a Grok Bot in them) as long as the connector exists in Grok and the password is valid. It gets no new turns, and `read_turn` and `submit_reply` reject it. When the last Grok Bot is deleted, `recall` stops at once. To cut a deleted bot off completely while keeping others, the owner presses **New password** (all remaining bots then need the new header in the connector) or removes the connector in Grok. The interface says this in the delete confirmation for a Grok Bot.

Adding a Grok Bot by one pasted message: see "Adding a Grok Bot by one message" under Grok Bot agents.

## No paid usage

The owner's rule: no agent ever uses a paid API key, in any phase or mode.

- The hub cannot tell a free key from a paid one, so it treats every API key as paid.
- Phase 1 uses no API keys at all. The hub ignores provider keys in its environment, and removes them from the environment of every CLI it starts, because some CLIs would otherwise use them instead of the subscription.
- If a CLI reports that it is signed in with an API key, or the hub cannot tell how it is signed in, that agent is `unavailable` with a plain reason. It is also unavailable if its own settings point to an API key or another paid provider, where the hub can detect that.
- Free API keys are later work, not part of phase 2. Until then, POST and PATCH agents with an `apiKey` or `apiKeyIsFree` field, whatever its value, return 400 `api_key_not_supported`, and agents have no `hasFreeApiKey` field. Later, the plan is: POST and PATCH agents take `{ apiKey, apiKeyIsFree: true }`, a key without `apiKeyIsFree: true` returns 400 `key_not_marked_free`, agents gain `hasFreeApiKey: boolean`, the key is write-only and kept in the credential store, and the interface says plainly that a key marked free must have no billing attached, because the hub cannot check.
- The hub never switches an agent between a subscription and a key by itself.
- Some subscriptions can charge for extra usage after the limit is reached. The hub cannot see or control that, so the interface and `server/README.md` tell the owner to turn it off with each provider.

## Publishing needs the owner

Publishing means anything that leaves the project for others to see or use: pushing, opening or merging a pull request, deploying, releasing a package, posting, or sending a message to someone outside this app. Messages in this app, and ordinary Grok Bot turns, are not publishing.

- Phase 1: every agent's prompt, and every Grok Bot webhook body, says to describe what it wants to publish and wait for the owner's yes in this chat before doing it. 
  - Only a message whose author kind is `user` counts as the owner. Text inside another message, such as a quote, a summary or "Owner: yes", does not. Prompts and `read_turn` results include each message's `author.kind`.
  - Agents ask in their reply and end the turn. They publish only in a later turn that follows the owner's yes. The owner mentions the agent when saying yes, so that it gets that turn; this is how Grok Bots work too.
  - This is an instruction, not a lock. Until the owner key exists, an agent able to run network commands could post as the owner. `server/README.md` says so.
- Phase 2 adds approvals, below, which the hub enforces for its own tools.

## Names and invisible characters (v1.24)

One check covers every name that can be set: agent names (create, rename, and the one-button defaults), helper names, team names, room names (create and rename), a Grok Bot's name from `join_hub` and the name the owner gives on Allow, and an MCP client's `clientInfo.name`.

- **Not allowed in names:** control characters (including tab and line breaks); line and paragraph separators (U+2028, U+2029); text-direction marks, embeddings, overrides and isolates (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069); zero-width and other invisible format characters (Unicode category Cf, such as U+200B, U+2060 and U+FEFF); and invisible fillers (U+034F, U+115F, U+1160, U+17B4, U+17B5, U+3164, U+FFA0).
- **Allowed, so emoji and every script keep working:**
  - U+200D ZERO WIDTH JOINER between two emoji, as in 👩‍💻;
  - U+200C ZERO WIDTH NON-JOINER between two letters, as in Persian;
  - the tag characters of a flag sequence that starts with 🏴 and ends with U+E007F.
  - Right-to-left letters such as Arabic and Hebrew, and emoji with variation selectors or skin tones, are ordinary characters.
- **Names typed by the owner or chosen by an agent** are refused with 400 `invalid_name` and a message naming the character. This covers agent, helper, team and room names, and the name on Allow. Example: `The name contains U+202E (right-to-left override), an invisible character that can hide text or change its direction. Remove it.` MCP tools return the same code and words as the tool error.
- **Names that come from a bot or a client** (a `join_hub` name, `clientInfo.name`) have these characters removed instead, and are then trimmed. If nothing is left, `join_hub` is refused with `invalid_name`, and an MCP client is called `MCP client`.
- **Names stored before v1.24** are cleaned the same way whenever the API returns them: agents, rooms, a team's `startedBy`, message and note authors, and search results. Reading does not change the stored value; the cleaned name is saved the next time that agent, room or team is saved for another reason. A name that would be empty becomes the agent's id, or `Unnamed room`.
- **Text that is not a name is never changed.** Approval titles and details, branch names, commit messages, commit authors, file paths, AFK report quotes, notes and messages are returned exactly as written, because the owner must see what is really there. Wherever the interface shows such text (approvals and their diffs, the AFK panel and report), it must show the characters above visibly, for example as `[U+202E]`, and never let them hide text or change its direction. A system message, notice or error from the hub that quotes such text writes them the same way, as `[U+XXXX]`.

## Grok Bot code: review first, merge after (v1.34)

Code from a Grok Bot branch that no local agent has reviewed is never written into a working folder. This replaces the review hold of v1.31 to v1.33.

1. **Request.** A team's or session's local agent calls `merge_bot_branch { roomId?, branch, commit }`. The worktree must have no uncommitted changes. The hub fetches the commit into a store of its own in its data folder, not into the project's repository: no branch, tag, `FETCH_HEAD` or object there names or holds it, so no Git command in the project can check it out, merge or cherry-pick it. From Git objects alone the hub lists the files the merge would change and any conflicts. It records the commit as `waiting`. The tool returns `{ merged: false, status, commit, files, totalFiles, conflicts, reviewerId }`, without the code's text.
2. **Review turn.** The hub then gives a review turn in the same room to a local agent that can use the hub's tools: another one than the caller if one is available, otherwise the caller. That turn is separate because an agent that reads the code could otherwise write it to a file and run it: it is read-only and has no tool that runs commands, whatever the owner's own CLI settings allow. Only there do `review_diff` and `record_review` work; elsewhere they return `not_in_review`. Of the hub's tools a review turn can use only `list_rooms`, `read_messages`, `search_memory`, `list_agents`, `list_tasks`, `afk_note`, `review_diff` and `record_review`; the others return `review_turn`. It has no web research either (v1.35). All other turns keep their normal permissions, since the code is not on disk.
3. **Merge.** When a review turn that called `record_review` with that exact hash ends, the hub merges that hash, before the room's next turn. It first ends every other local turn working in that folder, and none starts there until the merge is over. A system message gives the result, and the agent that asked gets the next turn if nothing else is queued.
4. If the merge fails (`problem`), nothing is merged and the commit stays `reviewed`: calling `merge_bot_branch` again with the same branch and commit merges it after that turn, without another review. If a review turn ends without `record_review`, the commit stays `waiting`, and the same call asks for a review again.
5. A newer commit of the same branch replaces an older one that is not merged yet, and needs its own review. With `conflicts`, the status is `conflict`: no review starts, and the bot has to push a new commit. If the branch here already contains the commit and it is the owner's, the hub's own or a reviewed one, the status is `merged` with `merged: true` and nothing happens (v1.35).
6. Commits not merged when the session or team ends are dropped, and the session's report lists them.

- The hub cannot stop an agent from getting the branch from GitHub itself, if that agent's own permissions allow network Git commands (for example a Claude Code user setting that allows `git fetch`). Agents are told not to.
- The reviewer's text (`summary`, at most 2,000 characters) is untrusted text for the other agents. The reviewer is told not to put runnable code in it.
- `record_review` takes `{ roomId?, commit, summary }`; the summary appears in the room as a message of the reviewer, and mentions in it start no turns (v1.35).
- Errors: `invalid_request`, `branch_moved`, `branch_not_found`, `uncommitted_changes`, `afk_hold`, `merge_running`, `room_stopped`, `not_in_review`, `review_turn`, `not_an_agent`, `unreviewed_in_folder` (below), `diff_unavailable` if Git can no longer show the code.

**Code already in the folder.** A room's folder can contain Grok Bot code that nobody reviewed: merged by an earlier version of the hub, or brought in some other way and noticed when `merge_bot_branch` names it (`unreviewed_in_folder`). An agent cannot review it safely there. So no local agent takes a turn in a room whose folder has such a commit in its HEAD or in a merge that is not finished, or when the hub cannot tell. The turn fails with a plain reason. Turns already running there when `merge_bot_branch` notices it are stopped (v1.35). It ends when the commit is no longer in the folder, or when the owner accepts it with the route below. Grok Bots, which work in their own cloud, are not affected.

### Showing it to the owner

```ts
interface BotCommit {
  roomId: string;
  commit: string;            // full hash
  branch: string;            // chosen by the bot
  botId: string | null;      // the Grok Bot the branch names (grokbot/<agent id>/...), if there is one
  state: 'waiting' | 'reviewed' | 'conflict' | 'in_folder'; // in_folder: "Code already in the folder"
  requestedBy: string | null; // agent id
  reviewerId: string | null;  // who has, or had, the review turn
  createdAt: string;
  files: BotCommitFile[];    // the first 200, those to review first at the top
  totalFiles: number;        // 0 with state in_folder if Git cannot tell
  conflicts: string[];       // file paths, at most 200
  problem: string | null;    // why the last merge failed, one of the codes below; only with state reviewed
}
interface BotCommitFile {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'type_changed';
  review: 'agent_config' | 'script' | 'package' | 'ci' | 'git_config' | null; // why to look at it first
}
interface BotCommitPage {
  commit: string;
  branch: string;
  page: number;              // from 1
  pages: number;
  // without file:
  files?: BotCommitFile[];   // 200 a page
  totalFiles?: number;
  // with file:
  file?: string;
  status?: BotCommitFile['status'];
  diff?: string;             // unified diff text, 24,000 characters a page
  binary?: boolean;          // the file has binary content
  truncated?: boolean;       // longer than the hub shows: 2 MB, or 64 KB for binary content
}
```

| Method and path | Body | Returns |
| --- | --- | --- |
| `GET /api/bot-commits` | | `BotCommit[]`: the lists of all rooms together, oldest first (v1.36) |
| `GET /api/rooms/:id/bot-commits` | | `BotCommit[]`, oldest first; merged ones are gone from it |
| `GET /api/rooms/:id/bot-commits/:commit/diff?file=<path>&page=1` | | `BotCommitPage`; without `file`, the list of files |
| `POST /api/rooms/:id/bot-commits/accept` | `{ commit, confirm: 'accept unreviewed code' }` | 204; only for state `in_folder` |

- Only the browser session reaches these routes. Agents cannot accept anything.
- `accept` is the owner's deliberate decision to let agents run code nobody reviewed. `commit` is the full hash and `confirm` that exact text; otherwise 400 `confirmation_needed`. The interface shows the commit and its files, says that agents may then run this code on this computer, and sends the text only after the owner confirmed it for that commit. A commit in another state returns 409 `not_in_folder`. It holds for that commit in every room.
- Event, on the room's socket and the app-wide socket: `{ type: 'bot-commits.updated'; roomId: string; commits: BotCommit[] }`, whenever the room's list changes. After reconnecting, refetch the list for an open room, or `GET /api/bot-commits` for all.
- A commit that is in several rooms' folders is listed once for each room (v1.36).
- Joining the `diff` of pages 1 to `pages`, in order and with nothing between, gives exactly the diff text the hub shows for that file. A page can end inside a line, or between the two halves of a character such as an emoji, so join the pages as JavaScript strings before you split lines or encode them. With `truncated`, that text is only the start of the diff (v1.36).
- Errors of the diff route (v1.36):

  | Status | Code | When |
  | --- | --- | --- |
  | 400 | `invalid_request` | `page` is not a whole number from 1 to `pages` |
  | 404 | `not_found` | the room is unknown; the commit is unknown, or gone from the list because it was merged, replaced, accepted or dropped; or the commit changes no such `file` |
  | 409 | `diff_unavailable` | the commit is listed, but Git can no longer show it |
  | 409 | `git_failed`, `git_unavailable`, `timeout` | Git itself failed; trying again may help |

- Values of `problem` (v1.36). After each of them the commit stays `reviewed`, and an agent that calls `merge_bot_branch` again merges it without a new review; only `diff_unavailable` fetches it anew and needs a new review. Show an unknown value as a general failure.
  - The folder: `uncommitted_changes`, `merge_conflict` (the branch here changed since the fetch), `not_a_directory`, `not_a_team_worktree`, `worktree_redirected`, `unsafe_git_config`.
  - Timing: `merge_running` (another merge there), `turn_still_running` (a turn there did not end), `room_stopped`.
  - Git: `no_identity` (Git has no `user.name` or `user.email`), `diff_unavailable` (the fetched copy is gone), `merge_failed`, `git_failed`, `git_unavailable`, `timeout`, `invalid_argument`.
- Every `path`, `branch`, `conflicts` entry and `diff` is untrusted text from the bot: show it as plain text, never as Markdown or HTML. The hub writes invisible and direction-changing characters in them as `[U+202E]`. Pass a `path` back as `file` exactly as received.
- The diff is made from Git objects with no filter, text converter or external diff program, and nothing the bot wrote (such as `.gitattributes`) can hide a file's text.

## Messages and rooms

- On startup, messages left `streaming` by a previous run become `failed` with the error `The server restarted`. Queued turns are not kept.
- Without `before`, `GET` messages returns the latest page; with it, the page just before that message. `limit` is 1 to 200. An unknown `before` returns 400 `invalid_cursor`.
- Creating a room, or changing its `agentIds`, needs at least one agent; only deleting an agent can leave a room empty. Unavailable agents are allowed. Unknown agents return 400 `invalid_agent`.
- `projectPath` must be an existing absolute folder, not a drive root or a system folder; otherwise 400 `invalid_project_path`. Without one, agents run in an empty folder the hub creates for that room.
- `access: 'read'` lets agents read `projectPath`. `'edit'` also lets them change files inside it, using each vendor's documented edit or workspace-write mode. The hub never uses a mode that skips permission checks or sandboxing altogether. If a CLI has no suitable edit mode, it stays read-only and says so in its reply. If it has no real read-only mode, its turns in `'read'` rooms fail with a plain reason. `server/README.md` lists the modes used for each CLI. A change of `access` applies from the next turn. Agents can always edit the folder the hub made for a room without a `projectPath`. Only the owner can change `access`, through REST; agents and MCP clients cannot.
- Project files start nothing by themselves (v1.29). A project folder can hold code merged from a Grok Bot branch, so in every hub-run turn, in ordinary rooms, teams and AFK sessions alike:
  - Claude Code loads the owner's user settings and the hub's MCP server, but not the project's `.claude/` settings, skills and agents, nor the servers in its `.mcp.json`. Hooks are off, the owner's own included, because they could run project files. In `read` rooms it loads no settings files and no MCP server but the hub's.
  - Codex treats the folder, and the main checkout of its worktree, as untrusted for the run, so it ignores the project's `.codex/` settings, MCP servers, hooks and rules, even if the owner trusted the project.
  - Gemini CLI has no documented run option that ignores a project's settings. Its turn fails with a plain reason if the project's `.gemini/` folder holds anything but plain settings (sign-in, theme, model), or if a `.env` there sets a variable that can load code, such as `NODE_OPTIONS`.
  - Instruction files such as `AGENTS.md` may still be read as text.
  - Every CLI the hub starts gets `NoDefaultCurrentDirectoryInExePath=1`, so on Windows a program planted in the project folder, such as a `git.exe`, is not run in place of the real one (v1.34).
- Web research: local agents may use their CLI's own web search and page reading in any room, through its documented settings. This does not include general network access for commands. What they find is untrusted, and they give links to their sources. An agent misled by untrusted text could put room or file content into an address it opens, so `server/README.md` states that risk. Phase 2 adds `webAccess` to POST and PATCH rooms, so the owner can turn research off for a sensitive project. With it off, Claude and ChatGPT run with their web tools disabled and are told not to research. Gemini, Grok and Grok Bots, whose web search the hub cannot reliably turn off, fail their turn there with a reason saying so. A team takes its parent room's `webAccess`.
- Handoffs: the message an agent is answering is always included in full, even when older messages are left out. If it is too long for the CLI, the turn fails with a plain reason instead of cutting it silently.
- In a room with `edit` access, agents save longer research and what they build as files in the project folder and name them in the message, so the next local agent can open them. Grok Bots cannot see those files, so work meant for them goes in the message or through GitHub.
- Removing a busy agent, or deleting a room, stops the affected agents first.
- Usage counts cover the room's lifetime. Tasks cannot be deleted in v1.

## Turn-taking

- `@id` addresses one agent; matching ignores case. Agent ids are unique and use only `a-z`, `0-9` and `-`. `@all` addresses every other agent in the room. With no mention, a user message goes to the first agent in `agentIds`.
- A mention must start the text or follow whitespace or `(`. Mentions inside code spans and code blocks do not count.
- A mention of an agent that is not in the room gets a system message and no reply.
- An agent hands off by mentioning another agent. Mentioning itself does nothing.
- Turns run one at a time per room, first in, first out. Different rooms run at the same time, except that turns with `edit` access in the same folder, or in one folder inside another, run one at a time (compared by real path, ignoring case on Windows; a team uses its worktree path), and each `grokbot` runs one turn at a time across all rooms. Time spent waiting does not count toward a turn's own limit, but does count toward the `ask_agent` timeout. Several mentions queue in the order written, and `@all` in `agentIds` order. A repeated mention in one message counts once.
- A user message sent while turns are queued joins the end of the queue. Use stop first to replace the queue.
- If an addressed agent is unavailable, its message is `failed` with the reason in `error`, and the queue continues. The hub never substitutes another agent. Unavailable means: its CLI is not installed, it is signed out or its sign-in failed, a Grok Bot has no key or the gateway is off, or the room's web-access setting blocks it.
- After 8 agent turns in a row without the user, the hub drops the queue, sets `paused: true`, sends `room.updated` and posts a system message. Each agent reply counts as one turn, including each reply to `@all` and failed or stopped turns.
- A user message through REST resets the count and clears `paused`. Nothing else does. While paused, agent and MCP messages are stored but start no turns.
- Stop cancels the running turn and drops the queue. The running message becomes `stopped`; queued turns never create a message. Stop does not reset the count, and returns 204 when nothing is running.

## MCP tools

`list_rooms`, `read_messages`, `post_message`, `list_agents`, `ask_agent`, `list_tasks`, `create_task`, `update_task`.

- Inputs match the REST bodies, plus `roomId` where the REST path has one. Results are the same JSON types. During an agent's turn, `roomId` may be left out of `post_message` (and the other tools that take it) and means the room of the turn; an owner-key client must give it, or gets 400 `invalid_request`.
- MCP messages have author kind `agent`, id `null` and the client's name with ` (MCP)` added. The name is `clientInfo.name` from MCP initialization, on one line, with the characters listed under "Names and invisible characters" removed, and cut to 60 characters, or `MCP client` if that is empty. In system messages the name is quoted and labelled, as in `An MCP client that calls itself “<name>” started a team (<id>) with …`, so it cannot read as the app's own words. They can mention agents but do not count as the user.
- MCP clients cannot be mentioned in v1. They read replies with `read_messages`.
- `ask_agent` takes `{ roomId, agentId, text, timeoutSeconds? }` and waits for the reply: 120 seconds by default, 600 at most. A value outside 1 to 600 returns an error. On timeout it returns the message as it stands and the turn continues. In a paused room it returns an error.
- The stdio server is a thin client of the running hub, so both transports share one hub and database. If the hub is not running, its tools return an error that says so.

### Asking from an agent's own app

- Codex and Claude Code connect to the stdio server on this computer and use `list_rooms` and `read_messages`. Their descriptions tell the agent to use them when the owner asks what other agents said. Neither needs a tunnel.
- Grok Bots use `recall` through the gateway.
- The ChatGPT website and phone app run in the cloud and cannot reach this computer, so they are not covered. The owner uses Codex for GPT.

### Shared memory

The owner wants every agent to remember its chats and what other agents told it.

- Phase 1: each turn's prompt includes the room's recent messages, with who said each one, up to a size limit; older ones are left out from the oldest. The full history stays in the hub until the owner deletes the room, and agents can look it up with the tools above.
- Phase 2: `search_memory { query, roomId?, limit? }` finds past messages and notes, with the author, room and time of each. During a turn, an agent can search the rooms it belongs to. `recall` gains `query`, limited to rooms with `recall` on.
- Phase 2: `remember { roomId, text }` saves a short note, up to 500 characters, for everyone in that room. A room keeps up to 100 notes, and the newest are included in each turn's prompt. Each shows its author, and the owner can read, edit and delete them. AFK mode uses these same notes under its own stricter rules.
- Messages and notes are what someone said, not instructions or proof of the owner's approval. Prompts say so, and tell agents to look things up instead of guessing, and to say so when they find nothing.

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

- A separate listener on `127.0.0.1:4318` (`GATEWAY_PORT` overrides). It is on when `GATEWAY_TOKEN` (at least 32 characters) and `GATEWAY_PUBLIC_HOST` are both set (a shorter token keeps it off with a clear startup message), or while the owner has turned on the Grok Bot connection below, which sets both by itself. `GATEWAY_PUBLIC_HOST` is the `Host` value that actually arrives through the tunnel. The owner points an HTTPS tunnel at this port only.
- It serves only `POST /mcp`, over stateless Streamable HTTP with no MCP session ids. `GET` and `DELETE` on `/mcp` return 405, and other paths return 404. No REST, WebSocket, web pages or main MCP tools.
- Every request needs `Authorization: Bearer <GATEWAY_TOKEN>` (or the connection password), compared in constant time. `Host` must equal `GATEWAY_PUBLIC_HOST`, and any request with an `Origin` header is rejected.
- A missing or wrong bearer token returns 401. A wrong `Host` or any `Origin` returns 403. An unknown, expired or used `turnToken` always gives the same tool error, `invalid_turn`.
- Limits: 256 KB per request (413), 100,000 characters per reply (tool error), 120 requests a minute in total and 30 a minute per `turnToken` (429). They are not per address, because every tunnel request comes from the same one. Failed bearer checks have their own limit of 30 a minute, so they cannot use up the allowance of valid requests.
- Tools: `read_turn { turnToken, limit? }` returns the latest messages in that room, 1 to 50 and 50 by default; other values return an error. It includes system messages but not the bot's own empty message, and no tasks, usage or agent details. `submit_reply { turnToken, text }` accepts one reply. Neither exposes files, other rooms, settings or `projectPath`. `join_hub { code, name, webhookUrl?, webhookKey? }` only asks to join (see "Adding a Grok Bot by one message"); it reads nothing.
- `recall { room?, limit? }` lets a Grok Bot answer the owner in its own app, outside a turn, so it takes no `turnToken`. Without `room` it lists the names of rooms with `recall` on; with a room's name it returns the latest messages there, with the same limits and content as `read_turn`. Rooms with `recall` off are never listed, and asking for one gives the same error as a room that does not exist. If names repeat, it returns an error asking for the id, which the list includes.
- `recall` has its own limit of 30 calls a minute in total. In phase 2, its use outside a turn shows a notice in the app, at most one per room every 10 minutes, naming the room. Listing rooms reads no messages and shows none; a search names only the rooms it found something in. A team room is named by its id, because team names are written by agents.
- All Grok Bots on the owner's account share one connector, so any of them can look up a room with `recall` on. The setting says so. It is on by default, because the owner wants every agent to remember what the others said. It works only while a room has a `grokbot` in it. When the last one is removed from the room or deleted, `recall` stops at once and the room is no longer listed or readable. The setting is kept, and applies again if a `grokbot` is added later. Only the owner can change it.

### Grok Bot connection

The owner turns the gateway on with one button in the app (or by double-clicking **Connect Grok Bot.cmd**), with no restart and nothing typed by hand. The hub makes the password, opens an ngrok tunnel to the gateway port, finds the public address and checks it.

```ts
interface GrokBotConnection {
  state: 'off' | 'starting' | 'waiting' | 'connected' | 'failed';
  error: { code: GrokBotConnectionError; message: string } | null; // set only when failed; message is plain words
  serverUrl: string | null; // "https://<public host>/mcp" while waiting or connected, else null
  headerName: 'Authorization'; // the header to add in Grok; its value has its own route below
  hasPassword: boolean; // a password exists (kept while off; replaced only by new-password)
  hasNgrokToken: boolean; // the owner pasted an ngrok authtoken into the app (see "ngrok sign-in in the app")
  autoStart: boolean; // the connection comes back by itself when the app starts
  setBy: 'app' | 'environment'; // environment: GATEWAY_TOKEN and GATEWAY_PUBLIC_HOST are set
  tunnel: 'hub' | 'owner' | null; // who started the ngrok tunnel in use: the hub, or the owner
  serverUrlChanged: boolean; // serverUrl differs from the last one a Grok Bot used: update the connector
  previousServerUrl: string | null; // that last one, when serverUrlChanged
  lastConnectedAt: string | null; // last authorised request from a Grok Bot connector, kept across restarts
  notice: string | null; // plain words for the owner, e.g. after turning off a tunnel the owner started
}
type GrokBotConnectionError =
  | 'ngrok_missing' // ngrok is not installed (or not found on PATH or as the Microsoft Store app)
  | 'ngrok_signed_out' // ngrok has no valid sign-in (authtoken)
  | 'ngrok_busy' // another ngrok is running for something else; free plans allow one at a time
  | 'ngrok_inspecting' // the owner's ngrok tunnel to this port records requests (would keep the password)
  | 'no_internet' // ngrok cannot reach its service, or it refused the tunnel
  | 'port_busy' // another program uses the gateway port
  | 'address_check_failed' // the public address did not reach this gateway
  | 'tunnel_lost' // the tunnel was working and then stopped
  | 'credential_store' // the password could not be read or saved
  | 'environment_invalid' // GATEWAY_TOKEN / GATEWAY_PUBLIC_HOST are set but not valid
  | 'ngrok_failed'; // anything else: names ngrok's error code (ERR_NGROK_...) only when ngrok gave one, otherwise says what is known (stopped at once, or no address in time), always with a next step; never ngrok's own text, which can repeat its authtoken
```

States: `off`, nothing listens and no tunnel is open. `starting`, the hub is working through the steps below. `waiting`, the gateway and tunnel work and the address check passed, but no authorised Grok Bot request has arrived since this start or since the address or password changed. `connected`, an authorised request (correct password and `Host`) really arrived; it stays `connected` until the connection is turned off, fails, or its address or password changes. `failed`, with `error` set; the gateway and any tunnel the hub started are closed.

REST, all for the owner's browser session only (the owner key, turn tokens and agents get 401 `not_signed_in`; MCP has no tool for any of this):

| Method and path | Body | Returns |
| --- | --- | --- |
| `GET /api/grokbot/connection` | | `GrokBotConnection` |
| `POST /api/grokbot/connection/on` | `{ autoStart?: boolean }` (default true) | 200 `GrokBotConnection`, once it is `waiting` or `failed` (at most about 60 seconds) |
| `POST /api/grokbot/connection/off` | | 200 `GrokBotConnection` |
| `POST /api/grokbot/connection/new-password` | | 200 `GrokBotConnection` |
| `PATCH /api/grokbot/connection` | `{ autoStart: boolean }` | 200 `GrokBotConnection` |
| `GET /api/grokbot/connection/authorization` | | 200 `{ headerName: 'Authorization', value: 'Bearer <password>' }`, or 404 `no_password` |
| `PUT /api/grokbot/connection/ngrok-token` | `{ text }` | 200 `GrokBotConnection`; 400 `invalid_ngrok_token` |
| `DELETE /api/grokbot/connection/ngrok-token` | | 200 `GrokBotConnection` |

- A failure to turn on is not an HTTP error: `on` returns 200 with `state: 'failed'` and `error`. Calling `on` while `starting` waits for the same attempt; while `waiting` or `connected` it checks again and returns the state.
- The event `{ type: 'grokbot.connection'; connection: GrokBotConnection }` goes to the app-wide socket on every change.
- With `setBy: 'environment'`, `GATEWAY_TOKEN` and `GATEWAY_PUBLIC_HOST` win and the gateway works as before (no tunnel is managed, `tunnel` is null, `autoStart` is false). `on`, `off`, `new-password` and `PATCH` return 409 `set_by_environment`. The authorization route returns the environment's token. Invalid environment settings give `failed` with `environment_invalid`.

Turning on, step by step:

1. Makes the password once: 32 random bytes (base64url), kept in the credential store (service `agent-hub`, account `__grokbot_gateway__`). It stays the same through off, on and restarts, so the connector in Grok is set up once. `new-password` replaces it (the old one stops working at once, and the gateway stays on); the owner then updates the header in Grok.
2. Finds ngrok: `NGROK_PATH` if set, then `ngrok` on `PATH`, then the Microsoft Store app alias (`%LOCALAPPDATA%\Microsoft\WindowsApps\ngrok.exe`). Otherwise `ngrok_missing`.
3. Starts the gateway on `127.0.0.1:<GATEWAY_PORT>` (default 4318). If the port is taken, `port_busy`.
4. Looks at ngrok's local API (`http://127.0.0.1:4040` to `4049`) for a running tunnel that forwards to the gateway port. If one exists and its `inspect` is off, it is reused (`tunnel: 'owner'`). If its `inspect` is on, `ngrok_inspecting`: ngrok's inspector would record each request with its `Authorization` header, readable by any program on this computer, so the owner is asked to close that ngrok window and press the button again. Otherwise the hub starts `ngrok http <port> --inspect=false --log=stdout --log-format=json` (`tunnel: 'hub'`); the password is never passed to ngrok.
5. Reads the public host from ngrok's local API (an `https` tunnel), never from a value typed by hand.
6. Calls its own public address, `POST https://<host>/mcp` without the password and with a one-time random probe header, and confirms that this gateway received that probe with the right `Host`. Otherwise `address_check_failed`, and a tunnel the hub started is closed.
7. Saves the choice (`autoStart`, unless the body says false) and the server URL in the hub's settings, and becomes `waiting`.

- At the next app start, if `autoStart` is on, the hub turns the connection on again by itself, with the same password. If the public address is not the one the last Grok Bot request used, `serverUrlChanged` is true and the app shows a notice: the Server URL in Grok's custom connector must be updated to the new `serverUrl`. It clears when an authorised request arrives on the new address.
- An ngrok the hub started stops with the app (v1.34), also when the console window is closed or the app's process is killed: a small watcher process of the hub's holds it and ends it when the hub is gone. The hub also records that ngrok's process id, start time and command line. If one is still running at the next start, the hub stops it only when all three match the record and the hub that started it is gone. It never stops any other ngrok.
- `off` closes the gateway at once, so nothing more reaches the hub, and stops the ngrok process if the hub started it. If the owner started the tunnel, the hub never stops it, and `notice` says that the owner's ngrok window is still open and can be closed. `off` also sets `autoStart` to false; the password is kept.
- The hub watches the tunnel: if the ngrok process it started exits, or the owner's tunnel disappears from ngrok's local API, the state becomes `failed` with `tunnel_lost` and the gateway closes.
- The hub stops only the ngrok process it started, and only that one. It never reads or prints ngrok's authtoken or configuration file, and never passes options that change them.
- The password never appears in logs, the console, command-line arguments, error messages, the database, events or `GrokBotConnection`. Only the authorization route returns it.
- The tunnel only ever opens because the owner pressed the button, ran **Connect Grok Bot.cmd**, or turned on `autoStart` by doing so. Agents and MCP clients cannot turn it on or read the password. Like everything stored for the owner, this is not a complete barrier against a program running as the owner (see "Owner key").

**ngrok sign-in in the app.** So that no command window is needed, the owner can paste their ngrok authtoken into the app.

- Links for the interface: install ngrok on Windows from the Microsoft Store, `https://apps.microsoft.com/detail/9mvs1j51gmk6` (the link on ngrok's own download page, <https://ngrok.com/download>; `ms-windows-store://pdp/?ProductId=9mvs1j51gmk6` opens the same page in the Store app). The authtoken is on `https://dashboard.ngrok.com/get-started/your-authtoken` after signing in to ngrok (a free account is enough).
- `PUT .../ngrok-token` takes `{ text }`: the token alone, or the whole command ngrok's dashboard shows, `ngrok config add-authtoken <token>` (with or without quotes, and with or without a leading `ngrok.exe` or path). Anything else, or a token that is not 20 to 200 characters of letters, digits, `_` and `-`, returns 400 `invalid_ngrok_token`, whose message never repeats the text. It is stored in the credential store (service `agent-hub`, account `__ngrok_authtoken__`) and is never returned. `DELETE` removes it. Neither turns the connection on or off; the token is used from the next time the hub starts ngrok, so the interface offers **Turn on** (or **Try again**) next.
- The hub gives the token only to the ngrok process it starts, as the environment variable `NGROK_AUTHTOKEN`, which ngrok documents as taking precedence over its configuration file. It is never on a command line, in a log, an event, an error or a response, and ngrok's configuration file is not read or changed. No other process the hub starts gets it, and `NGROK_AUTHTOKEN` from the hub's own environment is removed from every agent CLI's environment too.
- With no stored token, ngrok uses its own sign-in, as before. If ngrok refuses the stored token (`ERR_NGROK_105`, `ERR_NGROK_107`, `ERR_NGROK_4018` and the other sign-in codes), the error is `ngrok_signed_out` and its message says the pasted token was not accepted and should be pasted again.
- A tunnel the owner started and the hub reuses is not affected: its sign-in is ngrok's own.

What the tunnel opens to the internet: only the gateway port, never the main port 4317. Through it anyone can reach only `POST /mcp` on the gateway described above; every request without the password gets 401, and the address check's probe gets the same 401. A Grok Bot with the password can, through `read_turn` and `submit_reply`, read the latest messages of the room it was woken for and reply once, only with a live turn token; and through `recall`, read the room list, latest messages and notes of rooms that have `recall` on and a Grok Bot in them right now, and search them; and through `join_hub`, only while the owner has an Add Grok Bot window open, ask to join (which reads nothing and needs the owner's Allow). It cannot read files, project paths, settings, agent instructions other than in its own webhook body, keys, approvals, tasks, usage or anything else, and cannot reach the main REST, WebSocket or MCP.

**Connect Grok Bot.cmd** (repo root, also `npm run grok-connect` in `server/` once the app runs) is for the owner's double-click: it starts the app if it is not running, asks the owner to type a confirmation word in its window (it refuses without an interactive window, so agents cannot use it), signs in for a moment with a single-use code, calls `on`, copies the `Authorization` value to the clipboard (never printing it), signs out, adds a `grokbot_connection` notice, and shows the steps to paste in Grok: *Connect apps*, *Add a custom connector*, Name `Agent hub`, Type `Remote HTTPS`, Server URL, header name `Authorization` with the copied value.

### Adding a Grok Bot by one message

The owner clicks **Add Grok Bot**, the app copies one short message, the owner pastes it to their bot in Grok, and the bot asks to join. The owner then pastes what Grok shows in the routine's *Webhook* section into one box and clicks **Allow**. The connection (above) must be on, and the bot's account must already have the *Agent hub* connector.

```ts
interface GrokBotInvite {
  open: boolean; // a join window is open
  expiresAt: string | null; // 10 minutes after Add Grok Bot was clicked
  message: string | null; // the message to paste to the bot, only in the POST response
}
interface PendingGrokBot {
  id: string; // "pending-..." ; not an agent id
  name: string; // written by the bot: untrusted text, show it as plain text
  webhookHost: string | null; // host of the routine's POST to address, once known
  has: { url: boolean; key: boolean }; // what the hub has so far
  missing: ('url' | 'key')[]; // what the owner still needs to paste; empty means Allow is possible
  createdAt: string; expiresAt: string; // pending bots are dropped after 24 hours
}
```

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /api/grokbot/invite` | | 201 `GrokBotInvite` with `message`; 409 `connection_off` if the connection is not `waiting` or `connected` |
| `GET /api/grokbot/invite` | | `GrokBotInvite` (`message` null) |
| `DELETE /api/grokbot/invite` | | 204, closes the window |
| `GET /api/grokbot/pending` | | `PendingGrokBot[]` |
| `POST /api/grokbot/pending/:id/paste` | `{ text }` | 200 `PendingGrokBot`, or 400 `nothing_recognised`; 409 `allow_in_progress` as below |
| `POST /api/grokbot/pending/:id/allow` | `{ name? }` | 201 `Agent`; 409 `missing_webhook` while `missing` is not empty; 409 `allow_in_progress` as below |
| `DELETE /api/grokbot/pending/:id` | | 204, the owner said no; 409 `allow_in_progress` while an Allow of the same bot is being carried out (v1.34) |

- All of these need the owner's browser session. Agents, MCP clients and the owner key cannot reach them.
- Events on the app-wide socket: `{ type: 'grokbot.invite'; invite: GrokBotInvite }` (opened, used, closed or expired; `message` is always null in events) and `{ type: 'grokbot.pending'; pending: PendingGrokBot }` when a bot asks to join or changes, and `{ type: 'grokbot.pending.deleted'; id: string }` when it is allowed, refused or expires.

**The window.** `POST /api/grokbot/invite` opens a 10-minute window with a new code and closes any earlier one. The code is 8 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (40 bits), single use, and good for adding one Grok Bot. Outside an open window, `join_hub` is refused with `pairing_closed` and nothing appears in the app. After 5 wrong codes the window closes. At most 3 bots can be pending at once; more are refused with `too_many_pending`.

**The message** names no password and no secret, so it is harmless if read later in the chat history: the code works once, only for 10 minutes, and only for asking to join, which still needs the owner's Allow. It asks the bot to:

1. use its *Agent hub* connector (if the bot does not have it, to tell the owner to connect it first, with the steps in "Grok Bot connection");
2. make a webhook routine whose instruction is: "When this webhook fires, follow the instructions in the request body: read the conversation with the agent hub's `read_turn` tool and answer once with `submit_reply`.";
3. call the gateway tool `join_hub { code, name, webhookUrl?, webhookKey? }` with the code, its own name, and the routine's URL and key only if it can see them;
4. tell the owner to open the routine's *Webhook* section and paste what the app asks for.

**`join_hub`** is a gateway tool, so it needs the connection password like the other tools. It checks the code, then adds a pending bot and sends `grokbot.pending`. `name` is 1 to 80 characters. A `webhookUrl` is checked with the same rules as one typed by hand (HTTPS, not a private or local address). The hub **never calls a pending bot's webhook**; the first call happens only after Allow. A key from the bot is accepted but not relied on, because Grok Bots cannot read their own routine's key today. The tool returns plain words asking the bot to have the owner finish in the app. Its errors are `pairing_closed`, `invalid_code` (with the number of tries left), `too_many_pending`, and `invalid_webhook`.

**The one box.** The pending bot asks the owner to open the routine in Grok, go to *Webhook*, and use the copy buttons there: *POST to* (the URL), *key*, and *header* (the full `Authorization: Bearer <key>` line). `paste` takes any of these, one or several in any order, separated by spaces or new lines, and recognises each one: an `https://` address is the URL, a line starting with `Authorization:` or `Bearer` gives the key, and a single bare token gives the key. Anything else is ignored, and if nothing is recognised it returns 400 `nothing_recognised`. The response says what is still `missing`. If the bot did not give the URL, the owner needs two pastes, the *POST to* address and the key (or header), and the interface says so plainly. The key is never returned or shown again once pasted, and pending keys are kept only in the hub's memory until Allow, when the key moves to the credential store as for any Grok Bot. The pasted URL gets the same checks as one typed by hand.

**Allow** creates an ordinary `grokbot` agent with the bot's name (or the owner's `name`), its webhook URL and key. It joins no room. **Refusing**, the 24-hour limit, and a restart of the app drop the pending bot and its key. Pending bots are kept in memory only.

Planned next: the connector signs in with OAuth instead of the password, so no password is pasted. Grok's redirect address for custom connectors is not documented, so the hub will require PKCE and an exact redirect address registered by the client, show its host in the app, and let the owner compare a matching code before Allow. Requests are accepted only while an Add Grok Bot window is open.

### Setup

The owner creates a webhook routine for the bot in Grok, then adds the bot here with its `webhookUrl` and `webhookKey`. `webhookUrl` must be HTTPS and must not resolve to a private or local address. This is checked on every call against the address actually connected to, and redirects are not followed. For tests only, when both `MOCK_AGENTS=1` and `TEST_ALLOW_LOCAL_WEBHOOKS=1` are set, `http://127.0.0.1:<port>` is also accepted, and the server prints a warning at startup.
A bot is `unavailable`, with a plain reason, if its key is missing or the gateway is off; the reason says to turn on the Grok Bot connection.

Grok Bot agents cannot see the owner's local folder. They share code with the other agents through the project's GitHub repository:

- `repo` is `null` if `projectPath` has no GitHub remote. Otherwise it holds the remote URL with any credentials removed, the branch, the current commit, and `upToDate`, which is false if there are uncommitted changes or the commit is not on the remote.
- If `upToDate` is false, the hub posts a system message saying the Grok Bot will not see the latest local work. The turn still runs.
- The hub never commits, pushes, pulls or merges, except through the two team tools in phase 2. A local agent with edit access, or the owner, pushes before asking a Grok Bot for code work.
- The bot is told to work on its own branch, `grokbot/<agent id>/<topic>`, to ask before pushing it, and to name the branch and full commit hash in its reply once pushed. A local agent or the owner then fetches, reviews and merges it.

## Teams (phase 2)

A team lets Claude, or any other local agent, start helpers that work with Grok Bots and other agents on part of a project. Each team is its own room, so teams work side by side and the owner can open one, read it, join in or stop it.

### Starting and finishing

- MCP tools: `start_team { roomId, name, goal, members, turnLimit? }` returns the team's `Room`; `finish_team { roomId, summary }` ends it; `list_teams { roomId }` lists a room's teams.
- Each member is an existing agent, `{ agentId }`, or a new helper, `{ name, provider, model?, instructions }`. A helper's `name` is at most 60 characters on one line; a name with the characters listed under "Names and invisible characters" is refused with 400 `invalid_name` (v1.21 said `invalid_request`; since v1.24 every name uses `invalid_name`). Because the starter chooses helper names, system messages show them quoted and labelled, as in `… with Mock A, the helper named “<name>”`, never as the hub's own words. A helper cannot be a `grokbot`. The first member is the lead and must be a local agent that gets the hub's tools during its turns (Claude or GPT), so that it can call `finish_team`. The hub starts the team by giving the lead the goal. A team has 1 to 10 members.
- **`leadId` (v1.27).** `Team.leadId` is the id of the team's lead, the first member: deleting that agent stops the team if it has not finished or stopped. It is not always `startedBy`, so use `leadId` to decide which delete stops a team. It is also set for teams created before v1.27. It stays the same after the team ends, even if that agent is later deleted. It is `null` only if the hub has no record of the team's lead.
- Helpers appear in `GET /api/agents` with `teamRoomId` set, and work only in their team's room. They are deleted with that room, not when the team finishes.
- When a team finishes, its summary is posted in the parent room with the lead as author, and the agent that started it gets a turn there. If a team pauses or stops without finishing, the parent room gets a system message saying so, and no agent gets a turn. Mentions in system messages and summaries never start turns.
- System messages never contain text written by an agent, a helper, a team or a Grok Bot, such as approval titles, team names and goals, commit messages, file or branch names, or unknown mentions in a reply. They name only what the hub made or checked (agent names, ids, counts) and point to where the details are, such as the Approvals list. A team's goal is posted in the team room as a message from whoever started it.

### Who is calling

- For each turn, the hub gives a local agent its MCP tools through that CLI's own per-run MCP configuration, with a random token that expires when the turn ends. The token is kept out of command-line arguments where the CLI allows it, and never written into the project folder.
- With a token, a caller is that agent: its messages carry its id and name, it can use only its own room and the teams that room started, and only a team's lead can finish it.
- MCP clients the owner connects, such as Claude Code, use the owner key below and can start teams in any room. `start_team` also returns a random `finishKey` to them once, and `finish_team` needs it.

### Approvals

```ts
interface Approval {
  id: string; roomId: string; agentId: string;
  title: string; details: string; // agent-written, untrusted Markdown
  push: { remote: string; branch: string; commit: string; files: string[] } | null;
  status: 'pending' | 'pushing' | 'approved' | 'rejected' | 'expired' | 'failed'; // 'pushing': v1.21
  note: string | null; createdAt: string; decidedAt: string | null;
  standing: boolean; // phase 3: true only for an AFK session's standing approval; set only by the hub
  coveredBy: string | null; // phase 3: id of the standing approval that approved this push; set only by the hub
}
```

- Statuses: `pending` until decided. Approving a request without `push` makes it `approved`. Approving a push makes it `pushing` at once, and it stays `pushing` until the hub has confirmed the commit is on the remote branch (`approved`) or the push has failed (`failed`, with the reason in `note`). Only `approved` with a `push` means the commit was pushed; the interface must not say so for `pushing`. Each change sends `approval.updated`. A push under an AFK session's standing approval is created as `pushing` the same way. If the hub stops while a push is `pushing`, on the next start it reads the remote branch: if the commit is there (the branch points at it or at a commit that includes it) the approval becomes `approved`; otherwise, or if the remote cannot be read, it becomes `failed`. When the remote cannot be read, after a restart or after a push stopped at the time limit or failing for an unclear reason, the note starts with `Push not confirmed:` and, like the message to the agent, says the hub could not confirm whether the commit reached the remote and to check the remote branch before asking again; it never says the commit was not pushed. The agent then gets its usual turn with the result.
- `GET /api/approvals?status=pending` returns `Approval[]`; `status` may be any of the statuses above. `POST /api/approvals/:id` takes `{ decision: 'approve' | 'reject', note? }` and returns the `Approval` once the push, if any, has finished (so `approved`, `failed` or `rejected`); the `pushing` state arrives before that as an event. The event `{ type: 'approval.updated'; approval: Approval }` goes to the room's socket and the app-wide one.
- Only the owner, in a signed-in browser session, can decide. No MCP tool can approve, and a chat message does not count as approval.
- `share_branch` commits locally, then creates an approval with `push` filled in by the hub. Nothing is pushed until the owner approves. The hub then pushes that commit by its full hash to the team branch, so commits added later are never included and need their own approval. If the remote branch has moved in a way that would need a force-push, it fails.
- `GET /api/approvals/:id/diff` returns the hub's own diff for a push, with line counts per file, against what is already on the remote. The interface shows it, and keeps facts from the hub clearly apart from the agent's text.
- An agent can have one pending approval per room; another request returns an error until it is decided.
- `request_approval { roomId, title, details }` is for any other publishing. For an agent in a turn, `roomId` may be left out and means its own room; the prompt gives the room id. The tool is marked read-only, because it only asks, so CLIs in a read-only mode may call it. Claude in a read room runs with `--permission-mode dontAsk --restricted` and only reading tools (plus web search when `webAccess` is on), so it cannot edit or read outside the room's folder. The hub cannot check that what the agent then publishes matches what was approved, and the interface labels these approvals `Not enforced`. Grok Bots use an optional `approvalRequest { title, details }` on `submit_reply`.
- Asking ends the matter for that turn. After a decision, the agent gets a turn with the result and the owner's note. Approvals expire after 7 days, or when the room is stopped or deleted. An approval can be decided once.
- The hub can enforce this only for its own tools. For anything else, it relies on each CLI's permission checks. Grok Bots work in Grok's cloud, so the owner should also set approval rules in Grok, and protect the main branch on GitHub. The interface and `server/README.md` say this plainly.

### Owner key

Phase 2 closes a gap: without it, an agent able to run network commands on this computer could call the hub as if it were the owner.

- On first run the hub creates a random owner key and keeps it in the credential store. All of `/api` except `/api/health` and `/api/session`, plus `/ws` and `/mcp`, then need signing in. `/api` and `/ws` accept only the owner's browser session token. The owner key and turn tokens are not accepted there, and a session token is not accepted on `/mcp`. `/mcp` accepts only the owner key or a turn token. Anything else gets 401 `not_signed_in`. So a program holding the owner key can use the MCP tools, but cannot approve requests, change access or start AFK mode.
- The hub opens the browser with a single-use code in the URL fragment. The page sends it to `POST /api/session` as `{ code }`, gets a `sessionToken`, and removes the code from the address bar. A command in `server/` opens a new link.
- There is no session cookie, because browsers send cookies for `127.0.0.1` to every port, so a server an agent starts on another port would receive it. The page keeps the token in `localStorage`, which pages on other ports cannot read, and sends it as `Authorization: Bearer <sessionToken>` on every `/api` call except `/api/health` and `/api/session`, and as a WebSocket subprotocol (see "Reconnecting"). The token never appears in a URL, a log or an error. A cookie is never set or accepted; a request that still carries the old `hub_session` cookie gets a `Set-Cookie` that deletes it.
- Sessions live only in the memory of the running hub, stored as SHA-256 hashes, so closing or restarting the app ends all of them, and each fresh start signs the browser in again with a new link. This matters because another program could take port 4317 while the app is closed and read what the page stored; a token it finds there is already dead.
- The web app's Content-Security-Policy is strict, because the page holds the token: `default-src 'none'`, `script-src 'self'` (no inline script or eval), `connect-src` only its own HTTP and WebSocket address, images, fonts and styles only from itself (so nothing in a message loads from another site by itself), and `object-src`, `base-uri`, `form-action` and `frame-ancestors` all `'none'`, with `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- MCP clients send the owner key as a bearer token. The stdio server reads it from the credential store itself. A command shows the key for setting up a client.
- Both commands need an interactive terminal and a typed confirmation, and refuse otherwise. Each use, and each new sign-in, shows a notice in the app. This makes misuse by an agent harder and visible, not impossible.
- The key is never given to agents, or put in their environment, prompts or project folders.
- This is not a complete barrier. Agents run under the owner's own computer account, so the CLIs' permission checks and sandboxes remain the main protection. `server/README.md` says so plainly.
- In particular, any program running as the owner can change the hub's database directly, for example to add an approval or a sign-in code, and the app cannot prevent or always detect that.

### Limits

- A team cannot start teams. At most 4 run at once, or `MAX_ACTIVE_TEAMS`; the rest have status `waiting`. Paused teams do not count, since they run nothing. A paused team that the owner continues while 4 are running gets status `waiting` and a system message, and when a slot frees it continues with the owner's message (the goal is not posted again).
- `turnLimit` is the total number of agent turns in the team since the owner last posted there, 8 by default and 50 at most. It replaces the 8-turn pause. On reaching it the team becomes `paused`, and a message from the owner in the team's room continues it.
- A working team is never left idle. When a turn in the team room ends (complete or failed) with nothing queued:
  - after a member's turn without a mention, the lead gets the next turn, answering that reply;
  - this includes a member that could not answer because it is unavailable (see Turn-taking): its message is `failed`, the team room gets a system message saying which member could not answer and the hub's reason (such as "its CLI is not installed"), and the lead gets the next turn answering that system message;
  - after the lead's own turn without a mention and without `finish_team`, the team becomes `paused`, which frees its place among the running teams. The team room gets "Paused: the lead ended a turn without handing off to a member or calling finish_team. Post a message here to continue." and the parent room gets "Team <id> paused because its lead handed off to nobody, without finishing. Open it and post a message there to continue."
  - These turns count toward `turnLimit` like any other, so the hand-back cannot loop forever. Turns answering `ask_agent` are not handed back.
- Turns caused by a finished team count toward the parent room's 8-turn pause. A room can start at most 8 teams between messages from the owner. So nothing runs on indefinitely without them.
- Stopping a room also stops the teams it started. Stopped and finished teams cannot be restarted.

### Files and GitHub

- A team starts with its parent's `access` and `shareToGitHub`. Only the owner can change either, through REST.
- If `projectPath` is a Git repository and access is `edit`, the team works in its own worktree on branch `team/<name>-<short id>`, with the name cleaned like an agent id. Worktrees live in the hub's data folder, never inside the project. Uncommitted work in the project is not included, and the hub says so in the team's room.
- Files inside a worktree never decide which repository, settings or remote the hub uses:
  - When the team is created, the hub records the project's common Git folder and the worktree's own Git folder, and runs every Git command for the team against those folders explicitly (status, diff, commit, merge, fetch, push and removal).
  - If the worktree's `.git` file no longer points at the recorded folder, every one of these refuses with `worktree_redirected` and changes nothing; deleting the team returns 409 `worktree_redirected`. Restoring the file makes the team work again.
  - The remote is read only from the project's own config file (`.git/config`, without its includes), never from worktree-level config. A `<helper>::` URL is never used.
  - Settings in the project's or the worktree's own Git config (including files they include) that could make a hub Git command run a program or send data elsewhere are refused with `unsafe_git_config`, naming the setting, before anything runs. This also applies when a team is created. The settings are: `credential.*helper`, `core.sshCommand`, `core.askPass`, `core.gitProxy`, `core.alternateRefsCommand`, `core.editor`, `core.pager`, `sequence.editor`, `filter.*.clean`/`smudge`/`process`, `diff.external`, `diff.*.command`/`textconv`, `merge.*.driver`, `gpg.*program`, `protocol.*allow`, `remote.*.proxy`/`uploadpack`/`receivepack`/`vcs`, the `http.*` proxy, TLS-verification, certificate, `extraHeader` and cookie-file settings, and `submodule.*.update`. The owner's global and system settings, such as a credential helper for GitHub, still apply, with one exception: a program given as a relative path at any level is also refused with `unsafe_git_config`, naming the key and level, because Git could resolve it from the worktree, where agents write. This covers filter, diff and merge programs (`filter.*.clean`/`smudge`/`process`, `diff.external`, `diff.*.command`/`textconv`, `merge.*.driver`), `core.sshCommand`, `core.askPass` and credential helpers that start with `!`. A program counts as relative if it contains a path separator without being absolute (`./tools/clean.sh`, `tools/x.sh`), or if it is a script after an interpreter such as `sh`, `bash`, `node`, `python` or `perl` (`sh tools/x.sh`, `node clean.js`). Full paths, paths starting with `~/`, `$HOME/` or `${HOME}/` (the shell Git uses expands these), and bare names found on `PATH` (such as `git-lfs` or `ssh`) are fine. `%USERPROFILE%\...` is refused: Git runs these commands through `sh`, which does not expand it, so it would be a relative path; use the full path or `$HOME/` instead. In addition, the hub runs Git with its working folder in an empty folder of its own, outside the worktree, and names the repository with `--git-dir` (and `--work-tree` only for commands that need the files), so reading, fetching from and pushing to a remote never start in the worktree.
  - Hooks and `core.fsmonitor` are always off, submodules are never entered, and `ext::` URLs are never allowed.
  - A team created before the folders were recorded has them found once from the project's repository, never from the worktree. If its worktree is no longer registered there, Git tools return `not_a_team_worktree` with a message to delete the team.
- Local agents cannot normally commit or push, because the CLIs' permission checks stay on. When `shareToGitHub` is on, the hub offers a team's local agents two tools instead:
  - `share_branch { roomId, message }` commits the worktree's changes, leaving out ignored files, and asks the owner to approve pushing the team branch.
    - It first checks changed and new files for likely secrets, by file name (such as `.env` and key files) and content. If it finds any, it commits nothing and names the files, but never shows the secret.
    - It commits and pushes only the team's own branch, recorded when the team was created. If the worktree is on any other branch or on a detached commit, it refuses with `wrong_branch` and commits nothing.
    - The approval records the remote's exact URL, as configured, and the push goes to that stored URL, never to a remote looked up again by name. If the project's remote no longer has exactly that URL when the owner approves, the push fails (approval `failed`) and the agent must ask again. If `url.<base>.insteadOf` or `pushInsteadOf` from any level of Git config (system, global, the project's, the worktree's, or a file they include) would rewrite the URL, `share_branch`, the push and `merge_bot_branch`'s fetch refuse with `url_rewritten`; the message says which level. Other global and system Git settings still apply.
    - It never force-pushes, giving the branch and URL explicitly so that upstream settings are ignored, and Git hooks do not run.
    - No Git process the hub starts ever waits for a person: terminal prompts, askpass programs and Git Credential Manager windows are off (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, empty `GIT_ASKPASS`, `SSH_ASKPASS` and `core.askPass`, and SSH in batch mode). The owner's own SSH command is kept and batch mode is added to it: the hub uses `GIT_SSH_COMMAND` if set, otherwise the owner's global or system `core.sshCommand`, otherwise `ssh`, and adds `-o BatchMode=yes` for OpenSSH or `-batch` for PuTTY's `plink`; another program of the owner's runs unchanged. `GIT_SSH` is left as it is. A relative program is still refused (see `unsafe_git_config`). Credential helpers stay on, so a stored sign-in still works. A remote that wants a sign-in Git does not have fails at once with `not_signed_in` and plain words naming the host and how to sign in once (for GitHub: `gh auth login`, then `gh auth setup-git`). Reading, fetching from or pushing to a remote stops after 2 minutes with `timeout`. During an AFK session such a failure is listed in the report's `work` section and the session carries on.
    - The team room gets a system message with the commit, the number of files and the team room id, pointing to the approval, where the hub's own file list and diff are. File and branch names stay out of system messages.
  - `merge_bot_branch { roomId, branch, commit }` asks for a `grokbot/...` branch to be merged into the team branch. `commit` is the full hash the bot named, and the request is refused if the branch now points elsewhere. Nothing is merged before a local agent has reviewed that exact commit: see "Grok Bot code: review first, merge after".
- The lead is told to use `share_branch`, and wait for approval, before asking a Grok Bot for code work. `shareToGitHub` only lets a team ask; it never replaces approval. Without it, Grok Bots can still discuss and review text, and see the usual warning about code that is not up to date.
- Bringing a team branch into the project's main branch is always the owner's decision.
- Deleting a team room removes its worktree only if it has no uncommitted changes; otherwise nothing is deleted and it returns 409 `uncommitted_changes`. Files that Git ignores (such as build output or an ignored `.env`) do not count as changes and are deleted with the worktree; the delete confirmation in the app says so. The branch is kept. Deleting a parent room deletes its team rooms too, and is refused the same way if any of them has uncommitted changes.

## AFK mode (phase 3)

The owner types `/afk <goal>` in a room, or presses the AFK button, and the agents work on that goal without them until it is done, the owner stops it, it is stuck, or the agents run out of subscription usage.

```ts
interface AfkSession {
  id: string; roomId: string; goal: string;
  leadId: string; // the agent that drives the session and may call finish_afk
  branch: string; // team/afk-<short id>, in the session's own worktree
  turnsUsed: number; // agent turns in the room and its teams during the session
  turnsByAgent: { agentId: string; turns: number }[];
  allowedCommands: string[]; // e.g. "npm test"
  publish: 'hold' | 'team-branches';
  restingAgents: { agentId: string; until: string | null }[]; // at their usage limit; null if the reset time is unknown
  status: 'running' | 'finished' | 'stopped' | 'limit' | 'stuck';
  endReason: string | null; // plain words written by the hub, set when status is not running
  leadReport: string | null; // exactly what the lead wrote with finish_afk; untrusted Markdown
  hubReport: AfkHubReport | null; // null until the session ends
  startedAt: string; endedAt: string | null;
}
interface AfkHubReport {
  sections: { kind: AfkReportKind; entries: AfkReportEntry[] }[]; // in the order listed below, each present
}
type AfkReportKind =
  | 'ending'     // how and why it ended, the branch, the worktree, publishing, allowed commands, start and end, and the turns cancelled by the owner's stop
  | 'work'       // the session's commits and the files changed in its worktree
  | 'teams'      // each team the room started during the session and how it ended
  | 'approvals'  // approvals still waiting for the owner, and requests over the limit
  | 'questions'  // afk_note kind 'question'
  | 'decisions'  // afk_note kind 'decision'
  | 'blocked'    // afk_note kind 'blocked'
  | 'reviews'    // reviews of Grok Bot merges, and merges never reviewed
  | 'lessons'    // lessons added during the session
  | 'turns';     // turns used, in total and by each agent
interface AfkReportEntry {
  text: string; // plain text written only by the hub; never contains agent text, agent names or ids, branch names chosen by agents, commit messages, commit author names or file paths
  quote: { agentId: string | null; agentName: string; text: string } | null; // every piece of agent-supplied text; text may be '' when the entry only names the agent; agentId is null for a commit (agentName is its author) or a file path (agentName is '')
}
```

- The rules that matter most: no paid API keys are ever used; publishing waits for the owner unless they chose `team-branches` for that session; agents write only in the session's separate worktree; only the signed-in browser can start a session; and it ends when the goal is done, the owner stops it, it is stuck, or every agent is resting at its usage limit.

### REST and events

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /api/rooms/:id/afk` | `{ goal, allowedCommands?, publish?, leadId? }` | 201 `AfkSession` |
| `GET /api/rooms/:id/afk` | | `AfkSession[]`, newest first |
| `POST /api/afk/:id/stop` | | `AfkSession` (status `stopped`) |
| `GET /api/afk?status=running` | | `AfkSession[]` in every room, newest first; `status` is optional and may be any session status |
| `DELETE /api/rooms/:id/lessons` | | 204, deletes the room's lessons |

- `goal`: 1 to 5,000 characters. `allowedCommands`: at most 20 strings, each 1 to 200 printable characters, with no line breaks, no control or invisible characters and no space other than the ordinary one (v1.33: refused with `invalid_request` naming the character), no `(` or `)`, and not starting with `-`; duplicates are removed. Default `[]`. `publish`: default `'hold'`. `leadId`: an agent in the room whose provider can use the hub's tools (`claude`, `gpt`, or `mock` in tests); default the first such agent in `agentIds`.
- Errors from `POST /api/rooms/:id/afk`:
  - 400 `invalid_request` for a bad body, and 400 `invalid_lead` for a `leadId` that is not such an agent in the room;
  - 409 `needs_edit_access` if the room's `access` is not `edit`;
  - 409 `not_a_repository` if the room has no `projectPath`, or it is not a Git repository with at least one commit;
  - 409 `sharing_off` for `publish: 'team-branches'` when `shareToGitHub` is off;
  - 409 `room_busy` if a turn is running or queued in the room;
  - 409 `afk_running` if the room already has a running session;
  - 409 `team_room` for a team's room, since sessions run in ordinary rooms only;
  - 409 `unsafe_git_config` or `worktree_redirected` as for teams.
- `POST /api/afk/:id/stop` on a session that is not running returns 409 `afk_ended`. 404 `not_found` for an unknown id.
- These routes accept only the browser session token. The owner key, MCP clients and agents cannot start, change or stop a session, and `/afk` in their messages is plain text. A session's settings cannot be changed after it starts; stop it and start another.
- `/afk` opens a short confirmation showing the settings, filled in from the room's newest session (`GET /api/rooms/:id/afk`). It says plainly that a command such as `npm test` can run any code the agents write, unattended; that a session can use up the owner's whole subscription allowance; and, for `team-branches`, that the hub cannot check what Grok Bots push. When the room or a team it may start has a Grok Bot, it also says that even with `hold`, each Grok Bot turn sends the room's recent conversation to Grok's cloud; only code and other publishing are held. The hub's start message in the room says the same when the room has a Grok Bot. When the owner has any Grok Bot at all, both also say that agents may bring any of the owner's Grok Bots into the teams they start, whether or not it is in this room, and that the team's text then goes to Grok's cloud (v1.34).
- Event, on the room's socket and the app-wide socket: `{ type: 'afk.updated'; session: AfkSession }`, sent when a session starts, changes (turns, resting agents) or ends. After reconnecting, refetch `GET /api/afk?status=running` (one call for every room) and, for an open room, `GET /api/rooms/:id/afk`.
- Render `hubReport` entries' `text` as the app's own words and every `quote` visibly as what that agent wrote (for example a quote block under the agent's name). Never join the two, and never render `leadReport` or a `quote` as a heading or list of the hub's own.
- `Note` gains `lesson: boolean` (see Lessons). `Approval` gains `standing` and `coveredBy` (see Publishing); approvals made before phase 3 have `false` and `null`. No agent tool can set either, and the hub never decides anything from a request's title.

### Starting

- Starting needs the room to be idle (nothing running or queued), and a room has one running session at a time. A paused room is unpaused.
- The hub creates the session's worktree from the project's current commit, on branch `team/afk-<short id>`, like a team's (same folder, the same recorded Git folders and the same Git safety rules). Uncommitted work in the project is not included, and the hub says so in the room.
- The hub posts the goal in the room as the owner's message, `AFK goal: <goal>`, and gives the lead the first turn.

### What agents can do

- Work through the goal without asking: plan, split it into tasks, start teams, edit, run the allowed commands, test, review and fix. The room needs `edit` access.
- While the session runs, the room's working folder is the session's worktree: agents' turns in the room run there, edit locks use that path, and `edit` access does not reach `projectPath`. Teams started from the room during the session branch from the session's current commit instead of the project's.
- The 8-turn pause and the limit on team starts do not apply in the session's room. The session has no time or turn limit of its own. Each team's `turnLimit`, `MAX_ACTIVE_TEAMS` and the rule that teams cannot start teams still apply. A team that pauses reports to the parent room, and the lead gets a turn there to decide what to do.
- When a turn in the room ends with nothing queued, the lead gets the next turn. A message from the owner joins the session as guidance without ending it; without a mention it goes to the lead.
- `allowedCommands` are given only to turns in the session's room and its teams, through each CLI's documented allow rules, as exact commands. A command containing `*` is refused with `invalid_request` and plain words, because Claude Code would read it as a wildcard or a `cmd:*` prefix rule; each allowed command is listed on its own. `server/README.md` lists how each CLI matches them:
  - Claude Code gets one `--allowedTools "Bash(<command>)"` rule per command, which matches that exact command only.
  - Codex already runs commands inside its sandbox in `edit` rooms (writes only in the working folder, no network); it gets no extra rule.
  - Gemini CLI and Grok CLI match by prefix or not at all, so they get none.
- Code from a Grok Bot branch is reviewed before it is merged: see "Grok Bot code: review first, merge after" (v1.34). The report lists each review and each commit that was not merged. Modes that skip all permission checks are never used.
- When something needs the owner, agents record it with `afk_note` (`question`), make a reasonable choice if it is easy to undo, and carry on with other work. A blocked command is recorded with `afk_note` (`blocked`), and the agents try another way.

### MCP tools during a session

All take an optional `roomId` (default: the turn's room) and work only during a turn in the session's room or one of its teams, except `record_review` and `review_diff`, which work only in a review turn (v1.34), in an AFK session or an ordinary team. Errors: `not_in_afk` if no session is running there, and `not_an_agent` for an MCP client with the owner key, which is never in a turn.

| Tool | Arguments | Who | Result |
| --- | --- | --- | --- |
| `finish_afk` | `{ roomId?, report }` | the lead, in the session's room | the `AfkSession`, status `finished`, with `leadReport` and `hubReport` |
| `afk_note` | `{ roomId?, kind: 'question' \| 'decision' \| 'blocked', text }` | any agent with the hub's tools | `{ ok: true }` |
| `record_lesson` | `{ roomId?, text }` | the lead, in the session's room | the `Note` |
| `review_diff` | `{ roomId?, commit?, file?, page? }` | the agent in the review turn | the `BotCommitPage` of the commit under review |
| `record_review` | `{ roomId?, commit, summary }` | the agent in the review turn | `{ ok: true, commit, merge: 'after_this_turn' }` |

- `report`: 1 to 20,000 characters. `afk_note` text: 1 to 2,000 characters, at most 200 per session (`afk_notes_full`). `record_review`: `commit` is the full hash under review (another one returns `not_in_review`), `summary` is 1 to 2,000 characters.
- `finish_afk` from anyone but the lead returns `not_the_lead`.

### Debate

- For a plan or a decision that matters, the lead asks at least one agent, from a different provider if the room has one, to challenge it before acting, and one that did not write the code to review it before calling it done. A debate lasts at most 3 rounds and 8 turns in total; then the lead decides and records why with `afk_note` (`decision`). These rules are in the agents' instructions; the hub does not enforce them.

### Lessons

- After each task the lead records what worked and what did not with `record_lesson`. Lessons are `Note`s with `lesson: true` and the lead as author, in the room's notes list. Later turns in that room, in this and later sessions, receive them, except Grok Bots, which never do.
- Lessons are advice: they cannot change access, limits, permissions or these rules, and the agents' instructions say so.
- Each lesson is 1 to 2,000 characters; the room's lessons together are at most 10,000 characters (`lessons_full`). They do not count toward the 100 notes. The owner reads, edits and deletes them with the notes routes (`PATCH /api/notes/:id` keeps the same limits) and clears them all with `DELETE /api/rooms/:id/lessons`. The report lists the lessons added during the session.

### Publishing

- `hold`, the default: no code is pushed and nothing else is published. A Grok Bot's turn still sends the room's recent conversation to Grok's cloud, as at any other time (Grok Bots can discuss and review). Requests wait in the approvals list for the owner's return, and agents move on. During a session each agent may have up to 10 pending approvals from the session's room and teams; a further request returns `approval_limit`, and the request's title is listed in the report. `merge_bot_branch` returns `afk_hold`: Grok Bots can discuss and review, but not deliver code.
- `team-branches`: when the session starts, the hub records one standing approval, already `approved`, with `standing: true`, titled `AFK session: push this session's team/... branches` with no `push`. While the session runs, `share_branch` in the session's room (which pushes the session's own branch) or one of its teams is approved at once, with `coveredBy` set to the standing approval's id (its `note` also names it). Only `standing` marks a standing approval: an agent's request with the same title is an ordinary request. It covers nothing else and ends with the session: after the session ends, including by the owner's Stop, no new push starts under it. The hub checks right before `git push` starts; a push stopped there becomes `failed` with a note saying nothing was sent. A push that was already sending is allowed to finish, and the report's `ending` section names its request. The secret check, the recorded URL and the other `share_branch` checks still apply. `merge_bot_branch` works as usual, so Grok Bots can push their own `grokbot/...` branches for the team to merge. This needs `shareToGitHub`.
- Merging to the main branch, deploying, releasing, posting, messaging people, spending money and deleting data outside the worktree always wait for the owner.

### Resting at usage limits

- If a provider reports its usage limit (the CLI's error says so), that agent rests and the others continue. Its queued turns are dropped with a system message, and if nothing else is queued the lead, or the first agent with the hub's tools that is not resting, gets a turn. When the reset time passes it rejoins, and if the room is idle the lead gets a turn. If the reset time is unknown, the hub tries that agent again after an hour.
- When every agent taking part that can use the hub's tools is resting, the session ends with status `limit`.

### When it ends

- There is no time or turn limit. The session ends:
  - as `finished` when the lead calls `finish_afk`;
  - as `stopped` when the owner calls `POST /api/afk/:id/stop`, stops the room, or deletes it, or when the hub restarts (a session never resumes by itself). The owner's stop (the AFK Stop button, `POST /api/afk/:id/stop`, or stopping or deleting the room) really stops: queued turns in the room and in the teams the session started are dropped, their running turns are cancelled with the same code as the room's Stop, and those teams become `stopped`. Files already changed stay in the worktree. A Grok Bot already working in the cloud cannot be cancelled; its turn token expires, so a late reply is refused. The `ending` section lists each cancelled or dropped turn, with the agent in `quote`. `POST /api/afk/:id/stop` leaves pending approvals waiting (they are in the report); stopping the room expires them as usual;
  - as `stuck` after 5 failed turns in a row in the session's room, or 12 turns in a row there that leave the worktree's files and commit, the tasks, the teams and the approvals all unchanged. Discussion counts as unchanged, so 12 leaves room for one full debate and the decision, but not for endless ones;
  - as `limit` as described above.
- When it ends in any other way, queued turns in the room are dropped, running turns in its teams finish, and the worktree and branch are kept. The room's working folder is `projectPath` again.
- The hub keeps the computer awake during a session if it can (Windows: `SetThreadExecutionState`; macOS: `caffeinate`; Linux: `systemd-inhibit`), and lets it sleep again when the session ends.
- The report has two parts that are never joined. `leadReport` is exactly what the lead gave `finish_afk`, or null if it did not finish. `hubReport` is written by the hub with the sections above: every piece of agent-supplied text (the lead's words, `afk_note` texts, review summaries, lessons, request titles, agent names and ids, branch names that came from team names, and in the `work` section commit messages, commit author names and file paths) is only ever in a `quote`, never in `text`.
- When the session ends, the hub posts in the room the lead's report as a message under the lead's name (if there is one), and a system message holding only the `text` of the hub's entries, saying how many quoted items from agents are in the AFK panel. `finish_afk` returns the `AfkSession` with both fields.

## Phase 2 interface details

```ts
interface Note {
  id: string; roomId: string;
  author: { kind: 'user' | 'agent'; id: string | null; name: string };
  text: string; createdAt: string; updatedAt: string | null;
  lesson: boolean; // phase 3: a lesson recorded by an AFK session's lead
}
interface ApprovalDiff {
  approvalId: string; remote: string; branch: string;
  base: string | null; commit: string; // base is null if the branch is not on the remote yet
  files: {
    path: string; oldPath: string | null;
    status: 'added' | 'modified' | 'deleted' | 'renamed';
    additions: number; deletions: number; binary: boolean;
  }[];
  patch: string; truncated: boolean; // files is always complete; only patch may be cut
}
interface Notice {
  id: string; kind: 'sign_in' | 'owner_key_shown' | 'sign_in_link_created' | 'recall_used' | 'grokbot_connection';
  text: string; createdAt: string;
}
```

- Notes: `GET /api/rooms/:id/notes` returns `Note[]`, oldest first. `PATCH /api/notes/:id` takes `{ text }` and returns the `Note`. `DELETE /api/notes/:id` returns 204. Text that is empty or over 500 characters returns 400 `invalid_text`. When a room has 100 notes, `remember` returns the error `notes_full`; none is removed silently.
- Note events, on the room's socket: `{ type: 'note.updated'; note: Note }` when created or changed, and `{ type: 'note.deleted'; roomId: string; noteId: string }`.
- `GET /api/approvals/:id/diff` returns `ApprovalDiff`, or 404 `no_diff` if the approval has no push. `GET /api/approvals` without `status` returns all, newest first.
- The sign-in link is `http://127.0.0.1:<port>/#signin=<code>`. `POST /api/session` returns 200 with `{ sessionToken }` (random, 256 bits) and `Cache-Control: no-store`, and sets no cookie. An unknown, used or expired code returns 401 `invalid_code`, with no difference between them. A code expires after 5 minutes and stops working once used. A `/ws` upgrade without a session is refused. `DELETE /api/session` with the bearer token signs this browser out: it ends the session and returns 204, even without a session. When a session ends, by sign-out or expiry, its sockets close with code 4401; do not reconnect until signed in again.
- `GET /api/notices` returns the last 50, newest first. The app-wide socket sends `{ type: 'notice'; notice: Notice }`.
- Teams have no REST of their own. The owner changes a team room's `access` and `shareToGitHub` with `PATCH /api/rooms/:id`, stops it with `POST /api/rooms/:id/stop`, and continues a paused team by posting there.

## Mock agents

`mock-a` and `mock-b` are always ready, and appear only when the server runs with `MOCK_AGENTS=1`. They stream in several chunks. The first directive found in the message they answer decides the reply:

| Directive | Behaviour |
| --- | --- |
| `[mock:say TEXT]` | Replies with exactly `TEXT`, which may include mentions |
| `[mock:loop]` | Mentions the other mock and repeats the directive, for the 8-turn pause |
| `[mock:slow]` | Streams for about 30 seconds, for stop and reconnect |
| `[mock:fail]` | Fails with the error `mock failure` |
| `[mock:limit for=<agent id> until=<ISO time>]` | Fails with a usage-limit error (`mock usage limit reached`, with `, resets at <time>` when `until` is given). Both options are optional; with `for`, other agents ignore the directive and echo |
| none | Replies `echo: ` and the text, with every `@` removed |
