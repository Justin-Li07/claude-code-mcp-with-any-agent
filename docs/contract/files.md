# Files in the chat (slice 3A)

Photos, videos and documents on messages. Part of the contract in [`PROTOCOL.md`](../PROTOCOL.md). Everything under `/api` needs the browser session, as always; agents and MCP clients cannot reach it.

```ts
interface RoomFile { // unchanged since v1.35
  id: string; roomId: string;
  messageId: string | null;  // null: uploaded, not sent yet
  name: string;              // UNTRUSTED, cleaned for display and downloads; never a path
  size: number; sha256: string;
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'page' | 'other'; // from the bytes, not the name
  mime: string;              // from the hub's own list below
  from: { kind: 'user' | 'agent' | 'grokbot'; id: string | null; name: string };
  reviewed: boolean;         // true for the owner's files
  grokBots: boolean;         // always false until slice 5A
  createdAt: string;
}
interface FileTicket { url: string; expiresAt: string }
```

| Method and path | Body | Returns |
| --- | --- | --- |
| `POST /api/rooms/:id/files?name=<name>` | the file's bytes | 201 `RoomFile`, `messageId: null` |
| `POST /api/rooms/:id/messages` | also `fileIds?: string[]`, 1 to 20, shown in this order | 201 `Message` with `files`; `text` may then be `''` |
| `POST /api/files/:id/ticket` | `{ use?: 'view' \| 'download' }`, default `view` | 201 `FileTicket`, `url` is `/media/<ticket>` |
| `GET /api/files/:id/content` | | the bytes, always as a download |
| `DELETE /api/files/:id` | | 204 |

## Uploading

- Send the `File` itself as the body, not a form: `xhr.send(file)` or `fetch(url, { body: file })`. Use `XMLHttpRequest` to show progress; `xhr.abort()` cancels, and the hub keeps nothing of a cut upload. Encode the name with `encodeURIComponent`. `Content-Type` is ignored. `Content-Length` is required, and browsers send it for a `File`.
- Check the size before sending: a refusal in the middle of a large upload can look like a lost connection.
- Upload at most 3 at once. A browser opens only about 6 connections to the hub, and the rest of the app needs some.
- A file that is uploaded and never sent is deleted after 24 hours. When the owner removes one from the composer, call `DELETE`.
- `fileIds` must be files the owner uploaded in this room that are on no message yet. An error leaves the message unsent and the files as they were.

Limits: 2 GB (2 × 1024³ bytes) a file, 20 GB a room including unsent files, and 5 GB must stay free on the disk.

| Status, code | When |
| --- | --- |
| 400 `invalid_request` | no name; `fileIds` is not a list of 1 to 20 different ids; an unknown `use` |
| 400 `empty_file` | 0 bytes |
| 400 `unknown_file` | a `fileIds` entry that is not an unsent upload in this room |
| 400 `not_viewable` | a `view` ticket for something other than a picture, video or sound |
| 404 `not_found` | no such room or file; any wrong, expired or ended `/media` address |
| 408 `upload_stalled` | nothing arrived for 2 minutes |
| 409 `room_busy` | deleting a file that is on a message while an agent works in the room |
| 409 `file_already_sent` | a `fileIds` entry that is on a message |
| 410 `file_changed` | the stored copy is missing or is no longer what was sent |
| 411 `length_required` | no `Content-Length` |
| 413 `file_too_large`, `room_full` | over a limit |
| 416 | a `Range` outside the file |
| 429 `too_many_uploads` | more than 10 uploads at once in the hub |
| 507 `disk_full` | less than 5 GB would stay free |

## Showing files

- **Pictures, video, sound:** ask for a ticket and use its `url` as `src`. The address needs no sign-in: it is the permission, for one file, read only. Do not store it or put it in a message. It ends at `expiresAt` (one hour), when the file or room is deleted, and when the hub restarts. On an `error` event ask once for a new ticket, and set `currentTime` again for a video. If that fails too, this browser cannot play the file (many phones record HEVC; `image/heic` shows in few browsers): say so and offer the download.
- `/media` supports `Range`, so seeking works, and `HEAD`.
- **Downloads:** ask for a `download` ticket, for any kind, and open it with `<a href={url} download>`. The browser then saves it straight to disk, also a 2 GB one. `GET /content` with the token is for reading small files in the app.
- **Text:** `GET /api/files/:id/content`, up to 1 MB; it takes `Range: bytes=0-1048575` for the start of a longer one. The bytes are UTF-8. Show it with the existing safe renderer, as Markdown only if the name ends in `.md`.
- **PDF, page and other:** a card with a download. Pages get a preview in slice 3D.
- Never put a downloaded file into a `blob:` address that opens as a page, and never into `innerHTML`: a `blob:` page belongs to the app's own address.

`mime` is one of: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/heic`, `image/bmp`, `image/svg+xml`, `video/mp4`, `video/quicktime`, `video/3gpp`, `video/webm`, `video/x-matroska`, `video/x-msvideo`, `video/ogg`, `audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/wav`, `audio/ogg`, `audio/flac`, `application/pdf`, `text/plain`, `text/html` (kind `page`), `application/octet-stream` (kind `other`). An HTML file named `photo.png` is a `page`; a program named `clip.mp4` is `other`.

## Events, on the room's socket only

- A new message with files: `message.created` already has them.
- `{ type: 'file.updated'; file: RoomFile }`: replace the file with this `id` in the message `messageId`, or add it at the end if the message does not have it. Agents' files will arrive this way during a turn (slice 3C). Nothing sends it in 3A.
- `{ type: 'file.deleted'; fileId: string; roomId: string; messageId: string | null }`: remove it, also from other open windows. The message stays, even with no text and no files left: show "File deleted".

After reconnecting, refetch the messages.

## Fake server and development

Vite must also send `/media` to the hub (`server.proxy` in `web/vite.config.ts`). The app's Content-Security-Policy gains `media-src 'self'`; pictures were already allowed from the hub itself.

## What the hub does

- **Storage.** `<data>/files/<room id>/`, under names the hub makes, with an ending from its own list. Uploads stream to disk, with the hash and the type worked out on the way. The owner's original is never opened or changed: the browser sends a copy. Nothing is ever overwritten. Deleting a room deletes its files.
- **Names.** Only the last part of a path is kept. Characters Windows forbids become `_`, a device name such as `CON.txt` gets a `_` in front, invisible characters are written as `[U+XXXX]`, and a name is at most 200 characters.
- **Serving.** `/media` answers with the type from the hub's list, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cross-Origin-Resource-Policy: same-origin`. So a picture that contains a script (SVG) cannot run it with the app's sign-in, even opened by itself. `download` tickets and `/content` always send `application/octet-stream` as an attachment.
- **Reading.** Before each read the hub checks that the stored file is an ordinary file, not a link or junction, with the recorded size, and that the file it opened is the one it checked.
- The hub never runs, unpacks or converts a file.

## What agents get

- A local agent's prompt lists up to 20 of the room's files that are on messages, newest first and marking those on the message it answers: name, kind, size and the path of the hub's copy. The names are quoted as untrusted text. `TurnInput.readDirs` holds the room's folder and `images` the pictures on that message.
- **The drivers use `readDirs` and `images` from slice 3C on.** Until then an agent knows where the files are, but its CLI may refuse to open them; the prompt asks it to say so.
- Agents are told not to change the copies, which are also marked read-only. After each turn the hub checks the listed ones; one that was changed or removed is reported in the room and answers 410 from then on.
- Grok Bots get no names, paths or files, only the sentence that files are attached that they cannot see.
- Agents cannot watch a video. Do not promise it in the interface.
