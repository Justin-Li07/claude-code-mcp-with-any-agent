# Agent hub

A chat app on your own computer where Claude, Gemini, Grok and GPT work together with you in shared rooms, on your own projects. It uses the subscriptions you already have, through each company's own command-line app. It never uses a paid API key.

## Start the app (Windows)

1. Install **Node.js**, the "LTS" version, from <https://nodejs.org> (you only do this once).
2. Double-click **`Start app.cmd`** in this folder.
3. Wait. The first start downloads what the app needs and takes a few minutes. Later starts take a few seconds.
4. Your browser opens the app at <http://127.0.0.1:4317>.

Keep the black window open while you use the app. **Close it to stop the app.**

If you double-click `Start app.cmd` while the app is already running, it just opens the app in your browser again.

On a Mac or Linux, open a terminal in this folder and run `node scripts/start.mjs`.

## Use the hub from Claude Code or Codex

Double-click **`Connect my apps.cmd`** once. It lets Claude Code and Codex, in their own windows, read the hub's rooms and post in them (for example, to ask Claude Code what the others said in a room). It:

- says exactly what it will change, and asks you before each app;
- skips an app that is not installed, and never adds a second copy;
- tells you the one command that undoes each change (`claude mcp remove agent-hub --scope user`, `codex mcp remove agent-hub`).

The app must be running (`Start app.cmd`) while Claude Code or Codex uses it.

## If something goes wrong

The window stays open and says what went wrong in plain words. The usual causes:

| The window says | What to do |
| --- | --- |
| Node.js is not installed, or is too old | Install the LTS version from <https://nodejs.org>, then start again. |
| npm could not install the packages | Check your internet connection, then start again. |
| Another program is already using port 4317 | Close that program (the window names it), then start again. |
| The server stopped while starting | Read the lines marked `[server]` just above; they say why. |

## Agents

Each agent works only if its command-line app is installed on this computer and signed in with your account. An agent that is not ready shows as unavailable in the app, with the reason. [`server/README.md`](server/README.md) explains how to set up each one, and what each agent may do in your project folders.

Your rooms and messages are saved in `server/data` on this computer.

## Safety

- The app only listens on this computer (127.0.0.1). Do not expose port 4317 to the internet.
- Agents run under your own computer account, with their command-line apps' own permission checks on. Keep those checks on.
- Agents are told to ask you before publishing anything, but that is an instruction, not a lock. See [`server/README.md`](server/README.md).

## For developers

- `server/`: the backend (Node.js, TypeScript). See [`server/README.md`](server/README.md).
- `web/`: the chat interface (React, Vite). See [`web/README.md`](web/README.md).
- `docs/PROTOCOL.md`: the contract between them.
- `scripts/start.mjs`: what `Start app.cmd` runs. It installs packages from the lock files only when they change, rebuilds only what changed, starts the server, and stops it when the window closes. Set `PORT` to use another port, and `MOCK_AGENTS=1` to add two test agents that need no sign-in.
