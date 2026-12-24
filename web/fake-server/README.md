# Fake hub

An in-memory stand-in for the hub that follows `docs/PROTOCOL.md` phase 1 (everything except Teams): REST under `/api`, `/ws?roomId=<id>` for a room and `/ws` for the whole app. Nothing is saved; every start begins from the seed data in `seed.ts`.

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
| `FAKE_STATIC` | | Folder to serve at `/` (e.g. `dist`), like the real hub serving the built app. `npm run serve:fake` sets it |

## Behaviour

- Every agent understands the mock directives (`[mock:say TEXT]`, `[mock:loop]`, `[mock:slow]`, `[mock:fail]`). Without one, mocks echo and other agents give a canned Markdown reply.
- `gemini` is unavailable ("Gemini CLI is not installed"), so messages to it fail with that reason.
- `grok-bot` answers all at once, after the delay, as one delta at offset 0. Stop expires its turn token, so the late reply is rejected and logged as `grokbot reply rejected: invalid_turn`. Webhook keys and URLs are accepted but never returned, sent in events or logged. The log has only method, path and status.
- Turn-taking, `@all`, mentions in code, the 8-turn pause, stop, room deletion (with `room.deleted` then close 4404), agent ids from names and the listed error codes follow the contract. Project paths are checked by shape only (absolute, not a root or system folder); a path containing `does-not-exist` counts as missing.

## Test controls

`/__fake/*` (same Host and Origin checks as `/api`):

| Request | Effect |
| --- | --- |
| `POST /__fake/drop-sockets` `{ roomId? }` | Cut sockets abruptly (client sees 1006). No body: all; `roomId: null`: app-wide sockets only |
| `POST /__fake/fail-next` `{ path, method?, status?, code?, message?, times? }` | Next matching `/api` requests fail |
| `POST /__fake/lose-deltas` `{ count }` | Skip broadcasting the next deltas, so clients see an offset gap and refetch |
| `POST /__fake/grokbot-delay` `{ ms }` | Change the Grok Bot delay |
| `POST /__fake/credential-store` `{ down }` | Simulate the credential store failing (503 and unavailable bots) |
| `GET /__fake/state` | Open sockets, upgrades per room, whether the hub is idle |

In tests, `startFakeServer()` from `server.ts` gives the same controls as functions; see `tests-integration/helpers.ts`.
