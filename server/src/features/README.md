# Features

Each feature lives in its own folder here and reaches the hub only through `feature.ts`. This lets several people build features at once without editing the same files.

| Folder | Slice | Contract |
| --- | --- | --- |
| `activity` | 1A, done | `docs/contract/activity.md` |
| `commands` | 2A, done | `docs/contract/commands.md` |
| `files` | 3A, 3C, 3D | `docs/contract/files.md` |
| `changes` | 4A, 4B | `docs/contract/changes.md` |
| `grokFiles` | 5A | `docs/contract/grok-files.md` |

All five are already registered in `index.ts`. The empty ones do nothing yet.

## Building a slice

1. Work in your folder, plus `server/test/<name>.test.ts` and your contract file. `activity/` is a complete example.
2. `types.ts`: your API types, and your events in place of `never`. `command-request.updated` and `file.updated` are there already: keep their shapes. All are already part of `HubEvent`.
3. `index.ts`: a function that gets the `FeatureHost`, makes its tables with `CREATE TABLE IF NOT EXISTS` (give them `room_id ... REFERENCES rooms(id) ON DELETE CASCADE`), and returns the hooks it needs.
4. Do not edit `hub.ts`, `http.ts`, `ws.ts`, `types.ts`, `db.ts`, `mcp/` or this folder's `index.ts` and `feature.ts`. If a seam is missing, ask first: another slice may be about to need it too.

| You need | Use |
| --- | --- |
| A route for the browser | `routes(add)`. Sign-in, JSON, errors and 404s are handled. Throw `HubError`. `raw: true` for streamed bodies |
| An address outside `/api`, for `<video>` or a frame | `open(req, res, url)`. **Nobody is signed in there**, so check a ticket |
| A live event | `host.emit(event, roomId, { appWide })` |
| An MCP tool for agents | `tools()`. Use `host.toolRoom(caller, args.roomId)`; an agent may use only its own room. `when` hides it from callers it is not for. `ctx.progress` keeps a waiting call alive, `rawToolResult` gives an answer of a fixed form |
| To notice changed room settings or a starting AFK session | `roomChanged`; `host.ownerAway(roomId)` tells whether nobody is there to answer |
| To add to a turn | `beforeTurn`: prompt text, and `askOwner`, `readDirs`, `images` on `TurnInput` |
| What an agent did | `onActivity`, `afterTurn` |
| Files on messages | `filesOf`, and `userMessage` for `fileIds` in the owner's message |
| The folder to itself, for example to save | `host.lockFolder(roomId, signal)`. Always call the function it returns. Check `host.isBusy` first to answer 409 instead of waiting |

## Rules

- **The review hold is the hub's.** `turn.reviewHold` can be read, never changed. Before anything runs, ask `host.reviewHold(roomId)` again, because code may have been merged since. An error counts as held.
- `beforeTurn` cannot change the folder, the access or the allowed commands, and an error in it fails the turn. Errors in other hooks are logged, and the turn goes on.
- Never store or send `turn.secrets`.
- System messages hold only the hub's own words.
- `TurnInput.readDirs` and `images` are passed on, but **no driver acts on them yet**: 3C adds that in `adapters/vendors.ts`. `askOwner` works for Claude and mock agents.
- Grok Bots never get `Message.files`: the gateway removes them (`forCloud`). 5A adds a list of the ticked files there.
