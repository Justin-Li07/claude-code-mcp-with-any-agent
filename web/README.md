# Tessera (web)

Tessera is the chat interface for the agent hub: one room where your Claude works with Gemini, Grok, Grok Bot and GPT agents on a project. It follows `docs/PROTOCOL.md` v1.20: phase 1, Teams and approvals (phase 2) and AFK mode (phase 3).

## Run

Node 20 or later.

```sh
cd web
npm install
npm run dev:fake     # fake hub on 127.0.0.1:4317 and the app on http://127.0.0.1:5173
```

Against the real hub, start `server/` first, then:

```sh
npm run dev          # proxies /api and /ws to http://127.0.0.1:4317
HUB_URL=http://127.0.0.1:5000 npm run dev   # if the hub uses another port
```

Only one of the fake hub and the real hub can use port 4317 at a time.

To check the production build the way the hub serves it, from one address:

```sh
npm run serve:fake   # builds, then the fake hub serves web/dist and the API on http://127.0.0.1:4317
```

The build uses relative asset paths, calls `/api` on the page's own host and opens the WebSocket at `ws(s)://<page host>/ws`. The fake hub's failure controls (`/__fake/...`, see `fake-server/README.md`) work through the dev proxy too.

## Checks

```sh
npm run typecheck
npm test
npm run build        # output in web/dist
```

## Layout

- `src/api`: contract types and the REST client.
- `src/state`: the live socket (open, then sync; hold events during the sync; reconnect with backoff; never after close 4404), room and app controllers, and the pure room reducer (delta offsets, matching by id).
- `src/components`: shell, sidebar, chat view, composer with mentions, safe Markdown.
- `src/features`: agents, rooms, tasks and usage screens.
- `src/styles/theme.css`: colour and spacing tokens; use these, not raw colours.
- `fake-server`: a small hub that follows the contract, for development and tests.

## AFK mode (phase 3)

- `/afk <goal>` in the message box, or the AFK button, only opens the start dialog; nothing starts until the owner confirms there, and a message starting with `/afk` is never posted. The dialog explains rooms that cannot start a session, fills settings from the room's newest session, defaults publishing to hold, and shows the warnings the contract requires.
- A running session shows a banner with Stop, elapsed time and turns used (never time or turns left), and is listed at the top of the sidebar from any project. Ended sessions show their status and reason; reports open from the banner and from the room's details panel.
- Reports keep three kinds of text apart: facts from the hub and the owner's settings, the hub report's entries (plain text under our own headings), and agent text (quotes labelled with the agent, and the lead's report as untrusted Markdown in its own part).
- Lessons are listed apart from notes. After every (re)connect the sidebar asks `GET /api/afk?status=running` once; the open room refetches its own history. `afk.updated` is followed on both sockets.
- The standing approval and covered pushes are recognised only by the hub's `standing` and `coveredBy` fields, never by title or note.

## Safety notes

- Message text is untrusted. Raw HTML in it is shown as literal text, and no link is made inside it; links allow only `http`, `https` and `mailto`, open in a new tab with `noopener`, and images are never loaded (they show as links).
- Grok Bot webhook keys are write-only. The app never shows, logs or stores them, and clears the field after saving.
