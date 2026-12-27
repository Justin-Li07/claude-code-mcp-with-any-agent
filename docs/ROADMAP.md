# Roadmap: a group chat where the owner's agents get real work done

Written 27 December 2026. Research and plan only; nothing here is built yet. `docs/PROTOCOL.md` stays the source of truth. A contract below becomes real only when its slice adds it there.

**Goal.** Like Orca or T3 Code, but as a group chat: any number of the owner's Grok Bots work with Claude and Codex, talk to each other, and finish real work, both code and other work such as video editing. Gemini is left out for now. The owner is not technical, so everything works by button: no terminal, no addresses to type, no keys.

## The short version

1. The chat, teams, approvals for pushes, away mode and Grok Bot joining are already strong. **What is missing is the work itself:** the owner cannot see what an agent is doing, hand it a file, see a result, or let Claude run a command while they are there.
2. Build in this order: **live activity, ask-me approval for commands, files and results in the chat, a changes view with save and pull request buttons, file sharing with Grok Bots.**
3. The video example needs three of these together: attach the clip, approve `ffmpeg`, watch the result in the chat.
4. **Before any slice, fix the base** (step 0). This branch lacks five commits on `origin/phase-3` (contract v1.29 to v1.33) that close security holes the features below would otherwise make worse.

## 1. What the app does today

From `docs/PROTOCOL.md`, the READMEs, and the main files of `server/` and `web/`, at commit `948336b`.

| Area | Today | Missing for the goal |
| --- | --- | --- |
| Agents | Claude, GPT (Codex) and Grok Bots added by button; several per provider; a role and a model for each; live ready/busy state | Model is a typed name, with no list; no effort setting |
| Chat | Rooms, `@mentions`, `@all`, hand-offs between agents, streaming text, stop, an 8-turn pause | Text only: no files, pictures or video |
| Teams | An agent starts helpers in their own room and Git worktree; up to 4 run at once | Only agents can start one; the owner has no "new task" button |
| Away mode | Works on a goal alone in its own worktree, with exact allowed commands and a report | Allowed commands exist only here |
| Commands | Claude runs its own read-only commands, such as `node --version`, and in `edit` rooms file commands inside the project, such as `rm`. Anything else is refused, or put to the owner in rooms with `commands: 'ask'` (built in 2A). Codex can run commands in its own sandbox in `edit` rooms, and nobody is asked | Nothing asks the owner |
| Changes | A diff exists only for a push that an agent asked for with `share_branch`, in a team or an away session | No view of an ordinary room's changes; no commit button; no pull request |
| Seeing work | Three dots, then text. `vendors.ts` reads the CLIs' event streams but keeps only the words | Tool calls and changed files are thrown away |
| Results | Agents name files in their message. Markdown pictures appear only as links | Nothing opens in the chat |
| Grok Bots | Join by one pasted message; read the room and send one text reply per turn; code through GitHub only | Cannot see or send any other file |
| Memory | Notes, search, lessons, `recall` | Good enough for now |
| Notifications | An approval count in the tab title, and notices in the app | Nothing when the tab is hidden |
| Projects | One folder per room, **typed as a full path** | No folder button; no new project |
| Skills and MCP | With the phase-3 fixes, Claude loads the owner's own user settings in `edit` rooms and nothing from the project | The owner cannot see or choose what is on |

## 2. What Orca and T3 Code offer

Public documentation only, read on 27 December 2026. No code, text or branding is to be copied. Both change often, so check a page again before relying on a detail.

| Need | Orca | T3 Code |
| --- | --- | --- |
| Many agents | Many command-line agents in [chat or terminal](https://orca.dev/docs/agents/native-chat); a lead agent [starts workers and collects results](https://orca.dev/docs/cli/orchestration) | Several agents on [your own subscriptions](https://github.com/pingdotgg/t3code); [subagents with their own timeline](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md) |
| Side by side | [A worktree per task](https://orca.dev/docs/model/worktrees) | [A thread per task](https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md), optionally in a new worktree; one prompt to several models |
| Diff | [Line notes sent to an agent in one batch](https://orca.dev/docs/review/annotate-ai-diff) | [Diff by turn, uncommitted, branch or commit](https://github.com/pingdotgg/t3code/blob/main/docs/user/diffs.md), with line comments |
| Shipping | [Commit, push and open a pull request](https://orca.dev/docs/review/commit-push) from one panel | [Source control](https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md) with pull requests and checks |
| Approvals | Each agent's own permission prompts | [Four permission modes](https://github.com/pingdotgg/t3code/blob/main/docs/user/permission-modes.md), from asking each time to full access |
| Files in | [Drag files to an agent](https://orca.dev/docs/editing/file-explorer) | [Pictures, videos and other files](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md) in a message |
| Results | [Viewers for web pages, PDF, pictures, sound, video and tables](https://orca.dev/docs/editing/viewers) | File previews, and [sandboxed visual replies](https://github.com/pingdotgg/t3code/blob/main/docs/user/html-renders.md) |
| Skills, MCP | [MCP servers](https://orca.dev/docs/agents/mcp-servers), plugins | [MCP servers and skills](https://github.com/pingdotgg/t3code/blob/main/docs/user/tools.md) managed in settings |
| Notifications | [Desktop and phone](https://orca.dev/docs/notifications) | [Phone](https://github.com/pingdotgg/t3code/blob/main/docs/user/mobile-notifications.md) |
| Also | [Mobile app](https://orca.dev/docs/mobile), [bots](https://orca.dev/docs/bots), [usage tracking](https://orca.dev/docs/agents/usage-tracking), schedules, browser, SSH | Mobile and web apps, terminal, browser, remote access |

Orca's own agent guide (`orca skills get orca-cli`) adds hand-offs between agents, mail between them, workspace status cards and schedules.

**Where this app is already different.** Both products are built around one person steering separate threads, for people who write code. Here all the agents share one conversation, Grok Bots are equal members, and the hub enforces review of their code. Keep that. Do not chase the terminal, code editor, SSH or issue trackers: this owner would not use them.

## 3. The gaps, ranked

Value is to this owner, 5 is highest. Effort is relative: S is one slice, M is two or three, L is four or more.

| # | Gap | Value | Effort | Why here |
| --- | --- | --- | --- | --- |
| 1 | See live what each agent is doing | 5 | S-M | The CLIs already send it and the hub drops it. Everything after this shows up here |
| 2 | Commands with ask-me approval | 5 | M | Turns Claude from "talks about it" into "does it": `ffmpeg`, tests, builds |
| 3 | Attach files; show pictures, video, pages and documents in the chat | 5 | L | No non-code work is possible without it |
| 4 | Changes view: save, put on GitHub, open a pull request | 5 | M | "Ship code" by button. Most of the Git safety code exists |
| 5 | Share files with a Grok Bot, both ways | 4 | M | Makes Grok Bots full members for non-code work. Needs 3 |
| 6 | Choose a folder by button; new project from a template | 4 | M | Today's typed path breaks the "button only" rule. Independent of the rest |
| 7 | Several tasks side by side in one project | 4 | L | Reuses team worktrees, but touches the core of `hub.ts`. Needs 4 to bring work back |
| 8 | Desktop notifications | 3 | S | Needed as soon as 2 exists: an agent waits for an answer |
| 9 | Model and effort lists per agent | 3 | S | Both CLIs take `--effort`; Codex lists its models |
| 10 | A panel for the owner's skills and MCP servers | 3 | M | Claude's part works by default; safe control is what is missing. Needs 2 |

Items 1 to 5 are specified in section 5. Short notes on 6 to 10 are in section 6.

## 4. Rules for every slice

1. **Unreviewed Grok Bot code never runs.** The review hold (contract v1.31 to v1.33) applies to every new way of running something: an approved command, a page preview with scripts, a file a Grok Bot sent. If the hub cannot tell, it holds.
2. **Nothing is published without the owner's click** in the signed-in browser. No MCP tool, chat message or owner key can click for them.
3. **No paid keys.** Every CLI still starts with `subscriptionEnv`.
4. **Attached and generated files are untrusted:** their names, their contents and what they claim to be.
5. **Paths are checked on the real file.** Refuse: absolute paths where a relative one is expected, `..`, symbolic links and Windows junctions anywhere below the room's folder, network paths, device names (`CON`, `NUL`), alternate streams (`name:stream`), and anything that is not an ordinary file. Open the file, then check that the opened file is the one that was checked, and read from that handle.
6. **Previews are sandboxed**, on another origin that holds no session token.
7. **The session token never goes in an address.** Where a browser element cannot send it (`<video>`, `<iframe>`), use a *ticket*: random, 256 bits, for one file or page, read only, short-lived, kept in memory only.
8. **Agent text stays marked as agent text.** Commands, paths and file names show invisible characters as `[U+XXXX]`, and never appear in system messages.
9. **Plain words.** The interface says "Save this version", not "commit". Technical names may sit behind "Details".

### Step 0: the base, before anything else

Make one integration branch from this one plus `origin/phase-3`. `git merge-tree` reported no text conflicts on 27 December 2026; run both test suites anyway, because a clean merge can still break behaviour. All slices branch from it, and the contract continues at v1.35.

Without it:

- outside away mode, Codex keeps its write sandbox in a team that has merged unreviewed Grok Bot code, so that code could run;
- a project's own Claude settings and hooks load, and could allow commands without the owner being asked.

### Seams, so slices can run in parallel

`server/src/hub.ts` has 2,914 lines and almost everything touches it. Slices 1A and 1B therefore first add small extension points, plus an empty, already registered module for each feature. After that a slice edits only its own folder.

```ts
// Sketch. Built in slice 1A: server/src/features/feature.ts, explained in the README.md beside it.
interface Feature {
  name: string;
  migrate?(db: Database): void;                      // its own tables, CREATE TABLE IF NOT EXISTS
  routes?(add: AddRoute): void;                      // browser session only, like all of /api
  rawRoutes?(req, res, url): Promise<boolean>;       // streamed bodies, behind the same checks
  tools?(caller: Caller): ToolDefinition[];          // extra MCP tools
  beforeTurn?(ctx: TurnContext): Promise<Partial<TurnInput>>;
  onActivity?(ctx: TurnContext, a: ActivityUpdate): void;
  afterTurn?(ctx: TurnContext, final: Message): Promise<void>;
  roomDeleted?(roomId: string): Promise<void>;
}
```

- Server: `server/src/features/{activity,commands,files,changes,grokFiles}/`. Each has its own `types.ts`, and 1A joins their events into `HubEvent` once.
- `ctx.reviewHold` is always given, already decided by the hub. A feature cannot turn it off.
- Web: `web/src/features/{activity,commands,files,changes}/`, with four slots: under a message, above the composer, a composer button, and a room side panel. Each feature handles its own events in its own store.
- Fake server: `web/fake-server/features/<name>.ts`, so web slices do not wait for the server.
- Contract: each feature gets `docs/contract/<name>.md`, linked from `PROTOCOL.md`.

## 5. Specifications

### Feature 1: live activity

**Story.** I ask Claude to fix a page. Under its name I see "Reading `index.html`", "Changed `style.css`", "Searching the web" as it happens. When it is done this folds into "7 steps, 2 files changed", which I can open.

**Contract**

```ts
interface Activity {
  id: string; roomId: string; messageId: string; agentId: string;
  kind: 'read' | 'change' | 'command' | 'search' | 'web' | 'tool' | 'plan' | 'subagent';
  label: string;          // hub's own plain words, from kind only
  detail: string | null;  // untrusted: path, command or search words; at most 500 characters
  files: { path: string; change: 'added' | 'changed' | 'deleted' }[]; // relative to the room's folder
  status: 'running' | 'done' | 'failed' | 'refused';
  startedAt: string; endedAt: string | null;
}
```

- `GET /api/rooms/:id/activity?messageId=<id>` returns `Activity[]`, oldest first.
- Event `{ type: 'activity.updated'; activity: Activity }` on the room's socket. Refetch after reconnecting.
- At most 300 per message; then one last entry says that more steps were not kept.
- `TurnInput` gains `onActivity(update)`.

**Where it comes from**

- Claude: `tool_use` and `tool_result` blocks in the `stream-json` output that is already read ([headless docs](https://code.claude.com/docs/en/headless)).
- Codex: `item.started` and `item.completed` for commands, file changes, MCP calls, web searches and plans ([non-interactive docs](https://developers.openai.com/codex/noninteractive)).
- Grok Bot: only "Sent to Grok", "Read the conversation" and "Replied", which the hub sees itself. Say plainly that its steps happen in Grok's cloud.

**Security.** Never store tool output, file contents or thinking. Remove credentials with the existing `redactCredentials`. Paths outside the room's folder show as "a file outside this project". Activity is a report by the CLI, not proof: the changes view (feature 4) is the hub's own check, and the interface says so.

**Server and web.** 1A: both parsers, storage, route, event, seams, and a mock directive `[mock:steps]`. 1B: the strip under a message, the folded summary, a "working on" line in the agent strip, the slots, and the fake server.

**Tests.** Recorded CLI lines from fixtures, including unknown kinds, broken JSON, very long input and hostile file names; the 300 limit; reconnecting in the middle of a turn; a deleted room; no storage of tool output; screen-reader text that does not announce every step.

**What a stand-in cannot prove.** That today's real CLIs send these exact fields. Do one short real turn with each, and save the lines as fixtures with personal details removed.

### Feature 2: commands that ask me first

> 2A is built. [`contract/commands.md`](contract/commands.md) is the contract and replaces what this section says where they differ: a request waits 24 hours, not 10 minutes; the review hold is not part of it; and Claude runs its own read-only commands, and file commands inside the project such as `rm`, without a card.

**Story.** Claude wants to run `ffmpeg -i clip.mov ... short.mp4`. A card shows the exact command, who asks and the folder. I press **Allow once**, **Allow this exact command in this room**, or **No**, with an optional note. Claude carries on in the same turn.

**Contract**

```ts
interface CommandRequest {
  id: string; roomId: string; messageId: string; agentId: string;
  kind: 'command' | 'app';      // app: a tool from one of the owner's own MCP servers
  command: string;              // untrusted, complete, never shortened
  why: string | null;           // the agent's description, untrusted
  cwd: string;
  warnings: ('may_publish' | 'deletes' | 'installs' | 'uses_network' | 'outside_folder')[];
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  scope: 'once' | 'room' | null; note: string | null;
  createdAt: string; expiresAt: string; decidedAt: string | null;
}
```

- `Room` gains `commands: 'off' | 'ask'`, default `off` for rooms that exist. New rooms with `edit` access offer it, already ticked.
- `GET /api/command-requests?status=pending`. `POST /api/command-requests/:id` with `{ decision: 'allow_once' | 'allow_room' | 'deny', note? }`; 409 `already_decided`.
- `GET /api/rooms/:id/allowed-commands`, and `DELETE /api/rooms/:id/allowed-commands/:commandId` to take one back.
- Event `{ type: 'command-request.updated'; request: CommandRequest }`, on the room's socket and the app-wide one.

**How it works**

- **Claude (2A).** Claude Code has a documented [`--permission-prompt-tool`](https://code.claude.com/docs/en/cli-reference): an MCP tool that answers permission questions in `-p` runs. The hub adds such a tool to its per-turn server. The answer is `{ behavior: 'allow', updatedInput }` or `{ behavior: 'deny', message }` ([format](https://code.claude.com/docs/en/agent-sdk/user-input)).
- **Waiting.** Claude Code limits each HTTP MCP request to 60 seconds, and stops a silent call after 5 minutes ([settings](https://code.claude.com/docs/en/env-vars)). So the hub sets that server's `timeout` above ten minutes and sends progress every 20 seconds. After 10 minutes with no answer the request expires and Claude is told so.
- **Codex (2C).** `codex exec` has no way to ask. [`codex app-server`](https://developers.openai.com/codex/app-server) does, with `item/commandExecution/requestApproval` over standard input and output. This is a second Codex driver, so it is its own slice. Until then the interface says "Codex runs commands in its own sandbox without asking", with a room switch that keeps Codex read-only.

**Security rules**

- An approval covers the exact text shown. The hub returns the input it stored, never a new one. `allow_room` matches that exact command, folder and agent only: no patterns. It ends when the hub restarts, and never applies in away mode.
- Under a review hold every command is refused without a card, and Codex stays read-only. The hold is checked **again at the click**, because code may have been merged while the card waited.
- Only `Bash`, `PowerShell` and the owner's MCP tools make a card. File writes outside the room's folder are refused outright.
- Away mode is unchanged: its exact list only, and no cards.
- The card says that an allowed command runs with the owner's own account and can reach the whole computer. Warnings come from simple pattern checks and are labelled "may"; no warning does not mean safe.
- Only the browser session can decide. An agent that calls the tool by itself gets a card like any other, and an answer that gives it nothing.
- Stop, deleting the agent and deleting the room expire its cards and stop the program and everything it started (`spawn.ts` on phase-3 does this).
- The owner's own Claude rules may already allow some commands without a card, and so may an installed skill. The interface says so; the activity strip still shows the command.

**Server and web.** 2A: tool, driver options, store, routes, expiry, mock directive `[mock:ask <command>]`. 2B: card above the composer, list of allowed commands, room switch, waiting state on the agent, fake server. 2C: Codex app-server driver.

**Tests.** Allow, deny, expire, stop, restart and a double click; the exact text with quotes, line breaks and invisible characters; the hold before the card and between card and click; an owner key or turn token refused with 401; a room rule not matching a command that differs by one space; two rooms asking at once. For 2C, a small fake app-server that speaks the documented messages.

**What a stand-in cannot prove.** That real Claude Code waits minutes for an answer over HTTP, and that the owner's skills and MCP tools reach the card. **Start 2A with one real turn that waits six minutes.** If it fails, use the hub's existing stdio server, which has no per-request limit and a longer silent limit. For 2C: how Codex's Windows sandbox and its questions behave together.

### Feature 3: files and results in the chat

**Story.** I drop a phone video into the chat and write "@claude make this a 30-second vertical clip". It attaches. Later the finished clip plays in Claude's message, with a **Save** button.

**Contract**

```ts
interface RoomFile {
  id: string; roomId: string; messageId: string | null;
  name: string;                 // cleaned for display; never used as a path
  size: number; sha256: string;
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'page' | 'other'; // from the bytes, not the name
  mime: string;                 // chosen by the hub from a fixed list
  from: { kind: 'user' | 'agent' | 'grokbot'; id: string | null; name: string };
  reviewed: boolean;            // false for a Grok Bot's file until reviewed; true for the rest
  grokBots: boolean;            // feature 5; default false
  createdAt: string;
}
```

- `Message` gains `files: RoomFile[]`.
- `POST /api/rooms/:id/files?name=<name>`: the bytes are the body, streamed to disk; returns `RoomFile`. `POST /api/rooms/:id/messages` gains `fileIds?: string[]`, at most 20; text may then be empty.
- `GET /api/files/:id/content` with the bearer token, always as a download. `DELETE /api/files/:id`.
- `POST /api/files/:id/ticket` returns `{ url: '/media/<ticket>', expiresAt }`, for pictures, video and sound only. `/media` supports `Range`, so video can be scrubbed.
- `POST /api/files/:id/preview` returns `{ url, scripts: boolean, expiresAt }`, for a page (slice 3D).
- Event `{ type: 'file.updated'; file: RoomFile }`, on the room's socket; new files also arrive in `message.updated`.
- MCP tools for a local agent during its turn: `share_file { path, caption? }` and `share_page { folder, entry }`. Both copy what is there at that moment into the hub.

**Limits.** 2 GB a file, 20 GB a room, and at least 5 GB left free on the disk; `file_too_large`, `room_full` and `disk_full` say so in plain words. A page: 300 files, 100 MB.

**How agents get the files**

- The hub keeps files in `server/data/files/<room>/`, under names it makes itself, with an extension from its fixed list. The prompt lists name, kind, size and path.
- Claude: `--add-dir` for that room's folder, with a deny rule for editing there. Codex: `--image` for pictures, and paths for the rest, since its sandbox can read but not write there. The hash is checked after each turn, and a changed original is reported.
- Agents cannot watch a video. They can cut frames from it with `ffmpeg`, which needs feature 2. The interface must not promise more.

**Security rules**

- Rule 5 covers every path given to `share_file` and `share_page`, for every file in the folder. The existing secret check (`scanFile`) refuses `.env` files, keys and the like, and names the file.
- `/media` serves only a fixed list of picture, video and sound types, with `nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. SVG appears only inside `<img>`, where scripts do not run. Everything else is a download.
- The app's own policy gains only `media-src 'self'` and `frame-src` for the preview address. `script-src` and `connect-src` do not change.
- **Pages** come from a second listener, `127.0.0.1:4319` (or the next free port), that serves nothing but ticketed pages and checks `Host`. The frame has `sandbox="allow-scripts"` and never `allow-same-origin`. Its policy blocks all network addresses, forms and pop-ups. A page therefore cannot reach the hub, the session or the internet.
- A page from a Grok Bot, or from a worktree under a review hold, is shown **with scripts off** until reviewed. The hub sets this in the page's own response, not only in the frame.
- PDFs download in the first version. Text and Markdown use the existing safe renderer, up to 1 MB.
- The hub never runs, unpacks or converts a file. No "open on this PC" button: it would start programs.

**Server and web.** 3A: store, upload, message link, tickets, `/media`. 3B: attach button, drop and paste, progress and cancel, picture view, video and sound player, file card, text view, fake server. 3C: `share_file`, giving files to Claude and Codex, prompt text. 3D: `share_page`, preview listener, page frame, scripts-off state.

**Tests.** Path tests on Windows with real junctions and links, `..`, short names, alternate streams and device names, and a file swapped between check and copy; a page file named `.png`; a cut upload leaves nothing behind; `Range` edge cases; expired and foreign tickets; the token never in an address or log; deleting a room deletes its files. In a real browser: a hostile page that tries to read the parent, local storage, `/api` and an outside address.

**What a stand-in cannot prove.** Playback of the owner's real phone videos (many phones record HEVC, which some browsers cannot play, so show a clear message and a download), and upload of a real 1 GB clip. jsdom does not enforce CSP or frame sandboxes, so 3D needs real Chrome or Edge.

### Feature 4: changes, save, and pull request

**Story.** After the agents finish I press **Changes**. I see "3 files changed" with what was added and removed. I can click a line and write "make this bigger", which goes back to the agent. Or I press **Save this version**, then **Put on GitHub**, then **Open a pull request**.

**Contract**

```ts
interface RoomChanges {
  state: 'ready' | 'no_project' | 'not_git' | 'busy' | 'unsafe';
  reason: string | null; branch: string | null; onMainBranch: boolean;
  snapshot: string | null;      // names exactly what is shown; needed to save it
  diff: { files: ApprovalDiff['files']; patch: string; truncated: boolean };
  hold: boolean;                // contains unreviewed Grok Bot code
  saved: { commit: string; message: string; createdAt: string; onGitHub: boolean }[]; // not on the main branch yet
  github: { connected: boolean; pullRequestUrl: string | null };
}
```

- `GET /api/rooms/:id/changes`; `409 room_busy` for the writes below while an agent works in that folder.
- `POST /api/rooms/:id/save` with `{ snapshot, message }` returns `{ commit, branch }`. 409 `changed` if the files are no longer what was shown.
- `POST /api/rooms/:id/publish` with `{ commit }`, and `POST /api/rooms/:id/pull-request` with `{ commit, title, body }`, which returns `{ url, created: boolean }`.
- Line comments use the ordinary message route: one message to a chosen agent with each file, line and comment.
- Event `{ type: 'changes.updated'; roomId }` after a turn that changed files, and after each step here.

**How it works**

- Reuse `worktrees.ts` and `sharing.ts`: pinned Git folders, refused settings, no hooks, no waiting for sign-in, secret scan, exact address, no force-push. Pass the project's own checkout as the target.
- `snapshot` is a Git tree made with a temporary index, so looking never touches the owner's index. Saving takes the folder lock, makes the tree again and compares.
- On the main branch, saving first makes a branch `work/<room>-<short id>`. This keeps every file as it is, and the interface says so. Never save straight onto the main branch.
- **Pull request.** If GitHub's own tool `gh` is installed and signed in, the hub uses it, outside the project folder, with the repository named. If not, the button opens GitHub's own page with the title filled in and the owner presses GitHub's button. So no new sign-in is ever required, and `created` is `false`.
- A folder without Git offers **Start keeping versions** (`git init`, then a first save after the secret scan).

**Security rules**

- The owner's click is the approval, for that one commit. An agent can suggest a message and title, shown as its words and editable, but has no tool for these routes.
- A secret found stops the save, names the file and never shows the value.
- With a review hold, saving is allowed, but putting it on GitHub needs a second confirmation that names the unreviewed code. There is no merge button.
- A cut-off diff shows today's warning, and publishing it needs a second confirmation.

**Server and web.** 4A: changes, snapshot, save, start keeping versions. 4B: publish and pull request. 4C: the panel, line comments, buttons and fake server, reusing `DiffView` with its "compared with" sentence made general.

**Tests.** Real temporary repositories with a local bare remote: new, renamed, deleted, binary and huge files; a file edited after viewing; a save while an agent works; main branch and detached commit; unsafe settings; a secret; a remote that moved; no `gh`, and a fake `gh` signed out. Check that looking leaves `git status` and the index the same.

**What a stand-in cannot prove.** A real push and pull request with the owner's GitHub sign-in. It is publishing, so it needs the owner awake, with a throwaway repository.

### Feature 5: files with Grok Bots

**Story.** I tick **Grok Bots can see this file** on a picture. My Grok Bot opens it, and sends back a new one that appears in the chat.

**Why it is special.** A Grok Bot works on [its own cloud computer](https://docs.grok.com/grok-bot/computer-and-apps), shared by all the owner's bots, and cannot see this PC. The gateway takes 256 KB per request and text only. The free ngrok plan allows [1 GB out and 20,000 requests a month](https://ngrok.com/docs/pricing-limits/free-plan-limits).

**Contract**

- `PATCH /api/files/:id` with `{ grokBots: boolean }`. Only the owner; default off.
- `read_turn` lists `files: { id, name, kind, size }[]`, only ticked files of that room.
- Gateway tools: `get_file { turnToken, fileId }` returns `{ url, expiresAt, sha256 }`. `send_file { turnToken, name, size, sha256 }` returns `{ url, expiresAt }`.
- Gateway routes: `GET /f/<ticket>` and `PUT /f/<ticket>`, and nothing else new. Here the ticket is the sign-in, because the bot's command line does not have the connection password.
- `GET /api/grokbot/transfer` returns `{ month, sentBytes, limitBytes }`. The hub stops at 800 MB a month, with plain words.

**Security rules**

- Ticking is the owner's approval to send that file to Grok's cloud, and the text says that all their bots may then see it. Unticking stops new downloads and cannot take back a copy.
- Tickets: 256 bits, one file, one direction, 10 minutes, at most 3 tries, ended with the turn. `Host` must match, any `Origin` is refused, and a wrong ticket always gives the same 404. The gateway's own request limits apply.
- 25 MB per file each way at first; size and hash are checked while streaming.
- A received file is stored under feature 3's rules with `from: 'grokbot'`. Pictures, video, sound and plain text by their bytes count as reviewed content. **Anything else** (scripts, pages, archives, unknown) is `reviewed: false`: scripts stay off in previews, and a turn that is given the file gets a review hold until `record_review` covers it. Extend that tool with `fileIds`.
- Nothing a bot sends is put in the project by the hub.

**Server and web.** 5A: gateway tools, routes, tickets, counter, hold for files. 5B: tick box with its explanation, "From Grok Bot, not reviewed" label, monthly amount, fake server.

**Tests.** A ticket used for another file, in the other direction, after the turn, after 10 minutes and a fourth time; wrong size and hash; a script named `photo.png`; an unticked file never listed; the main server's routes unreachable through the gateway; a hold that starts and clears.

**What a stand-in cannot prove.** That a real Grok Bot follows a link from a tool result and can upload with `PUT`, and whether ngrok's free plan puts its warning page in front of it. Before building more than 5A, try one real bot with one small picture. This needs the owner's connection, so do it when they are awake. If upload fails, take small files through the tool as text, up to about 150 KB.

## 6. Shorter notes on the rest

- **Folder button and templates (6).** A browser cannot give a web page a real folder path, so the hub opens Windows' own folder window: `POST /api/pick-folder` runs one fixed command and returns the path after `validateProjectPath`. **New project** creates `Documents\Agent Hub\<name>` from templates kept in this repository (web page, video edit, document, empty). Copy files only; never install or run anything.
- **Tasks side by side (7).** A **New task** button makes a room with its own worktree from the same project, reusing the away-mode worktree code. The side bar groups rooms by project. Do this after feature 4, which is how a task's work gets back out.
- **Notifications (8).** Web only: ask permission from a button; notify when a command or approval waits, a turn fails, or a team or away session ends, and only while the tab is hidden. Use hub words and agent names, never message text or commands.
- **Model and effort (9).** `Agent.effort: string | null`, passed as `--effort` to both CLIs. `GET /api/model-options` returns lists: Codex's from its own model list, Claude's as its documented short names. Keep "Default" first. Checked on this PC: Claude Code 2.1.358 and Codex 0.180.0 both accept `--effort`.
- **Skills and MCP servers (10).** Show what is installed by name, all off for new rooms, chosen per room. Pass the chosen servers with `--mcp-config` and `--strict-mcp-config`, and send their tools through feature 2's cards. Never read or show a server's keys. A project's own servers and skills stay ignored (v1.29).

## 7. Slices, order and who can work at once

Each slice is **meant** to be built and tested in under 90 minutes. That is a limit used to cut them, not a measurement: if one runs past it, stop, push what works and split the rest.

| Slice | Side | Needs | Edits outside its own folder |
| --- | --- | --- | --- |
| **1A** Activity and server seams | server | step 0 | `hub.ts`, `http.ts`, `ws.ts`, `types.ts`, `db.ts`, `mcp/tools.ts`, `adapters/*` |
| **1B** Activity strip and web slots | web | step 0 | `RoomView`, `MessageItem`, `MessageList`, `Composer`, `Sidebar`, `api/types.ts`, `fake-server/server.ts` |
| **8** Notifications | web | step 0 | `App.tsx` only |
| **2A** Ask-me for Claude | server | 1A | `adapters/vendors.ts` (Claude part), the room's `commands` field |
| **2B** Command cards | web | 1B | `RoomForm.tsx` |
| **3A** File store and media | server | 1A | `static.ts` (policy), `messages` in `db.ts` and `hub.ts` |
| **3B** Attach and players | web | 1B | none |
| **4A** Changes and save | server | 1A | `teams/worktrees.ts`, `teams/sharing.ts` |
| **4C** Changes panel | web | 1B | `approvals/DiffView.tsx` |
| **2C** Codex app-server | server | 2A | a new adapter file, one line in `app.ts` |
| **3C** Agents share and receive files | server | 2A, 3A | `adapters/vendors.ts`, `prompt.ts` |
| **4B** GitHub and pull request | server | 4A | `teams/sharing.ts` |
| **3D** Page preview | both | 3B, 3C | `app.ts`, `static.ts` |
| **5A** Grok Bot files | server | 3C | `grokbot/gateway.ts`, `grokbot/driver.ts` |
| **5B** Grok Bot file controls | web | 3B | none |

**Rounds.** Slices in one round do not edit the same files.

1. `1A`, `1B`, `8`
2. `2A`, `3A`, `4A` on the server; `2B`, `3B`, `4C` on the web against the fake server
3. `2C`, `3C`, `4B` on the server; `5B` on the web
4. `3D` and `5A`, then the acceptance test below

Watch two pairs. `2A` and `3A` both add a field to rooms or messages, so 1A must add `Room.commands` (default `off`) and `Message.files` (default `[]`) for them. `2C` and `3D` both add a line in `app.ts`, which is why they are in different rounds.

After each round, merge into the integration branch, run both test suites and `web/tests-integration` against the real hub, and have an agent that did not write the code review it.

**First two to start: 1A and 1B**, together, right after step 0. They give the owner something visible at once, and every other slice needs their seams.

### Acceptance test for the owner

1. Drop a short phone video into a room with Claude, Codex and a Grok Bot. Ask Claude for a 10-second vertical clip.
2. See the steps, allow `ffmpeg` once, and watch the clip in the chat.
3. Tick the clip's thumbnail for Grok Bots and ask the bot for a title.
4. Ask Codex for a small web page with the clip and the title, and open it in the chat.
5. Open **Changes**, comment on one line, get the fix, and save the version.
6. Do all of it without a terminal, a typed path or a key. Nothing left the computer except what was ticked and the conversation the Grok Bot's turns include.

## 8. Decisions for the owner

The plan uses the first choice unless they say otherwise.

1. **Commands in new rooms:** ask me each time (recommended), or off until I turn it on?
2. **Saving on the main branch:** always make a separate branch (recommended), or allow saving straight to it?
3. **Files for Grok Bots:** tick each file (recommended), or one switch per room?
