# Adding a feature to a room

Activity, commands, files and changes each live in one folder here. The room, the message list, the composer and the sidebar know only the places below, so a feature is built by editing its own two places:

- `web/src/features/<name>/`: what the owner sees, its state, its types and its CSS.
- `web/fake-server/features/<name>.ts`: a stand-in for the server's half.

`feature.ts` has the exact types. `activity/` is a complete example.

## In the browser

`index.ts` exports `defineFeature({ name, open, … })`. Leave a place out and it takes no space.

The shapes and events are in `docs/contract/`, which wins over anything here.

| Place | Where it shows |
| --- | --- |
| `UnderMessage` | Under each message from the owner or an agent |
| `AgentNote` | In the agent's chip at the top of the room |
| `AboveComposer` | Between the chat and the composer. It scrolls by itself. Return `null` when there is nothing to show |
| `ComposerButton` | Before Send. Use `className="btn"` and a label |
| `panel` | A button in the header, and the side panel it opens. For a wider panel: `.room.with-panel[data-panel='<name>']` in your CSS |
| `SidebarMark` | Beside a room's name. That room may be closed, so use `useServices().app.subscribeEvents` |

`open({ roomId, api, controller })` runs when a room opens and returns the feature's own state, which every place gets as `part`:

- `onEvent(e)`: every event on the room's socket. Take yours, ignore the rest. Expect repeats and any order.
- `onSync()`: the room has connected again, so events may be missing. Fetch again.
- `composer`: only for something that goes with the next message. See `ComposerPart`.
- `dispose()`: stop timers. It is called once.

Keep state in a `Store` (`state/store.ts`) and read it with `useStore`. Call the hub with `api.request(method, '/rooms/…')`. A hub without your route answers 404: show nothing.

Types and the event go in `types.ts`; `api/types.ts` already includes them. `Room.commands` may be missing (off), and so may `Message.files` (none).

## In the fake server

`features/feature.ts` has the types. A feature gets the hub once and returns `routes`, `controls` (under `/__fake`), `raw` (uploads and media), `messageFiles`, `beforeReply` (runs during an agent's turn and may wait), `afterTurn` and `roomDeleted`. Send events with `hub.emitRoom(roomId, event)`. Directives such as `[mock:ask …]` are in `turn.source`.

## Rules

- Text, names, paths and commands from agents are untrusted. Show them with `<Safe>` or `isolate()` from `lib/safeText.tsx`, apart from the app's own words.
- No inline styles or scripts, and no outside addresses. For video and sound, the fake server's policy in `server.ts` needs `media-src 'self'`, as the hub's does.
- Nothing inside the message list may speak by itself on every change: use `aria-live="off"`.
