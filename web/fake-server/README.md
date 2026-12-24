# Fake hub

An in-memory stand-in for the hub that follows `docs/PROTOCOL.md` phases 1, 2 and 3 (AFK mode): REST under `/api`, `/ws?roomId=<id>` for a room and `/ws` for the whole app. Nothing is saved; every start begins from the seed data in `seed.ts`.

```sh
npm run fake-server   # fake hub alone on 127.0.0.1:4317
npm run dev:fake      # fake hub + Vite on http://127.0.0.1:5173
```

## Settings (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4317` | Port; `dev:fake` points Vite's proxy at it |
| `FAKE_CHUNK_MS` | `60` | Delay between streamed chunks |
| `FAKE_SLOW_MS` | `30000` | How long `[mock:slow]` streams |
| `FAKE_GROKBOT_DELAY_MS` | `4000` | How long a Grok Bot takes to reply |
| `FAKE_GROKBOT_TIMEOUT_MS` | `600000` | Grok Bot turn timeout |
| `FAKE_MOCK_AGENTS` | `1` | `0` hides `mock-a` and `mock-b` |
| `FAKE_GATEWAY` | `1` | `0` makes Grok Bots unavailable ("gateway is off") |
| `FAKE_QUIET` | | `1` turns off the request log |
| `FAKE_SIGN_IN` | | `1` requires the owner's browser session (phase 2) and prints sign-in links at startup |
| `FAKE_AFK_GAP_MS` | `2000` | Pause before the scripted AFK lead's next turn |
| `FAKE_AFK_FINISH_AFTER` | `6` | The scripted lead calls `finish_afk` after this many turns |
| `FAKE_STATIC` | | Folder to serve at `/` (e.g. `dist`), like the real hub serving the built app. `npm run serve:fake` sets it |

## Behaviour

- Every agent understands the mock directives (`[mock:say TEXT]`, `[mock:loop]`, `[mock:slow]`, `[mock:fail]`). Without one, mocks echo and other agents give a canned Markdown reply.
- `gemini` is unavailable ("Gemini CLI is not installed"), so messages to it fail with that reason.
- `grok-bot` answers all at once, after the delay, as one delta at offset 0. Stop expires its turn token, so the late reply is rejected and logged as `grokbot reply rejected: invalid_turn`. Webhook keys and URLs are accepted but never returned, sent in events or logged. The log has only method, path and status.
- Turn-taking, `@all`, mentions in code, the 8-turn pause, stop, room deletion (with `room.deleted` then close 4404), agent ids from names and the listed error codes follow the contract. Project paths are checked by shape only (absolute, not a root or system folder); a path containing `does-not-exist` counts as missing.

## Phase 2 (contract v1.18)

- **Sign-in** (only with `FAKE_SIGN_IN=1` or `requireSignIn: true`): `/api` except `/api/health` and `/api/session`, and `/ws`, return 401 `not_signed_in` (a refused upgrade for `/ws`) without a session. `POST /api/session { code }` returns 200 `{ sessionToken }`; requests send `Authorization: Bearer <token>`, and sockets offer the subprotocols `hub.v1` and `hub-session.<token>` (the server answers `hub.v1`; a socket without `hub.v1` gets 400). There are no cookies. Sessions are kept in memory, so restarting the fake ends them. Codes are single use and last 5 minutes; unknown, used and expired codes all give 401 `invalid_code`. `#code=expired-sign-in-link` is a seeded expired link. Codes and session ids are never logged.
- **Teams**: `tessera-chat-ui` has a team in each status (`working`, `paused`, `finished`, `stopped`, `waiting`), each with one helper (`teamRoomId` set). `team-message-search` has uncommitted changes, so deleting it or its parent returns 409 `uncommitted_changes`. A team's `turnLimit` replaces the 8-turn pause; the owner's message continues a paused team; stopping a room stops its teams; at most 4 work at once.
- **Approvals**: pending ones of both kinds (two pushes with diffs, one `request_approval`, one Grok Bot request) and a history in every status. Approving `appr-theme-push` fails (the remote moved). Its diff has a cut `patch` (`truncated: true`) with the full file list. Deciding posts the result in the room and gives the agent a turn. Stopping or deleting a room expires its pending approvals.
- **Notes**: seeded in `tessera-chat-ui` (including hostile text) and 100 in `notes-full`, where `remember` gets `notes_full`.
- **Notices**: one of each kind; new ones on each sign-in, link creation, owner key use and `recall` (at most one per room every 10 minutes). Sent only to app-wide sockets.
- **Directives** (any local agent): `[mock:remember TEXT]` saves a note, `[mock:approval TITLE]` asks for approval, `[mock:share MESSAGE]` runs `share_branch` (team room with edit access and `shareToGitHub`).

## Phase 3 (contract v1.20)

- **Sessions**: `afk-night-shift` has a running `team-branches` session with resting agents, its standing approval and two covered pushes. `tessera-chat-ui` has a finished session (hostile lead report and quotes, a section kind from a "newer hub") and a stopped one, plus two lessons. `photo-sorter` has stuck (newest, team-branches) and limit sessions. `scratch-not-repo` (or any path containing `not-a-repo`) gives `not_a_repository`; paths with `unsafe-git` or `redirected` give those errors.
- **Running**: starting posts the worktree notice and `AFK goal: <goal>` as the owner, then the lead takes turns: a decision note, a question, a commit (pushed at once under the standing approval for `team-branches`), a lesson, then `finish_afk`. `[mock:idle]` in the goal keeps the session running without turns. Five failed turns in a row end it as `stuck`; stopping or deleting the room stops it. `afk.updated` goes to the room's and the app-wide sockets.
- **v1.20**: approvals carry `standing` and `coveredBy`. The owner's stop cancels the room's running turn and every turn in the session's teams (those teams become `stopped`), leaves pending approvals waiting, and lists each cancelled or dropped turn in the report's `ending` section. `GET /api/afk?status=` lists sessions in every room.
- **Directives**: `[mock:afk-note KIND TEXT]`, `[mock:lesson TEXT]`, `[mock:finish REPORT]`.

## Test controls

`/__fake/*` (same Host and Origin checks as `/api`):

| Request | Effect |
| --- | --- |
| `POST /__fake/drop-sockets` `{ roomId? }` | Cut sockets abruptly (client sees 1006). No body: all; `roomId: null`: app-wide sockets only |
| `POST /__fake/fail-next` `{ path, method?, status?, code?, message?, times? }` | Next matching `/api` requests fail |
| `POST /__fake/lose-deltas` `{ count }` | Skip broadcasting the next deltas, so clients see an offset gap and refetch |
| `POST /__fake/grokbot-delay` `{ ms }` | Change the Grok Bot delay |
| `POST /__fake/credential-store` `{ down }` | Simulate the credential store failing (503 and unavailable bots) |
| `POST /__fake/sign-in-link` | New sign-in link `{ url }` (and a `sign_in_link_created` notice) |
| `POST /__fake/sign-out` | End every session and drop sockets |
| `POST /__fake/owner-key-shown` | `owner_key_shown` notice |
| `POST /__fake/recall` `{ roomId }` | A Grok Bot used `recall` on that room |
| `POST /__fake/start-team` `{ roomId, name, goal, members, turnLimit?, startedBy? }` | `start_team` |
| `POST /__fake/finish-team` `{ roomId, summary }` | `finish_team` |
| `POST /__fake/uncommitted` `{ roomId, dirty }` | Mark a team worktree dirty or clean |
| `POST /__fake/request-approval` `{ roomId, agentId, title, details }` | `request_approval` |
| `POST /__fake/share-branch` `{ roomId, agentId, message }` | `share_branch` |
| `POST /__fake/remember` `{ roomId, agentId, text }` | `remember` |
| `POST /__fake/afk-note` `{ roomId, agentId, kind, text }` | `afk_note` |
| `POST /__fake/record-lesson` `{ roomId, agentId?, text }` | `record_lesson` (default: the lead) |
| `POST /__fake/record-review` `{ roomId, agentId, summary }` | `record_review` |
| `POST /__fake/finish-afk` `{ roomId, agentId?, report }` | `finish_afk` |
| `POST /__fake/afk-rest` `{ roomId, agentId, until? }` | An agent reached its usage limit; all leaders resting ends the session as `limit` |
| `POST /__fake/afk-end` `{ roomId, status, reason? }` | End the running session as `stuck`, `limit` or `stopped` |
| `GET /__fake/state` | Open sockets, upgrades per room, whether the hub is idle |

In tests, `startFakeServer()` from `server.ts` gives the same controls as functions; see `tests-integration/helpers.ts`.
