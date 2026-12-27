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

## Connect your Grok Bots

Grok Bots live in Grok's cloud, so they reach the app through a secure public address made by **ngrok** (free). You set this up once.

1. **Once:** install ngrok from the Microsoft Store (search for "ngrok"), make a free account at <https://ngrok.com>, open **Your Authtoken** there, copy the line that starts with `ngrok config add-authtoken`, paste it into a Command Prompt and press Enter.
2. Double-click **`Connect Grok Bot.cmd`**. It starts the app if needed, asks you to type `connect`, turns the connection on and copies the password to your clipboard (it never shows it).
3. In Grok, open **Connect apps**, then **Add a custom connector**, and fill in what the window shows: Name `Agent hub`, Type `Remote HTTPS`, the **Server URL**, and a header named `Authorization` whose value you paste with **Ctrl+V**. Click **Add plugin**.

You can also do this in the app, under **Grok Bot connection**, with the **Turn on** and **Copy** buttons. The connection comes back by itself each time you start the app, with the same password, so you do this once. If the window or the app ever says the address changed, edit the connector in Grok and paste the new Server URL. Turn it off in the app when you do not want Grok Bots to reach your computer.

The tunnel opens only the small Grok Bot gateway (port 4318), never the app itself, and only with the password. Then add each bot in the app; [`server/README.md`](server/README.md#grok-bots) explains it.

## If something goes wrong

The window stays open and says what went wrong in plain words. The usual causes:

| The window says | What to do |
| --- | --- |
| Node.js is not installed, or is too old | Install the LTS version from <https://nodejs.org>, then start again. |
| npm could not install the packages | Check your internet connection, then start again. |
| Another program is already using port 4317 | Close that program (the window names it), then start again. |
| The server stopped while starting | Read the lines marked `[server]` just above; they say why. |
| ngrok is not installed / not signed in | Do step 1 of [Connect your Grok Bots](#connect-your-grok-bots), then double-click `Connect Grok Bot.cmd` again. |
| ngrok is already running for something else | Close the other ngrok window; a free ngrok account allows one at a time. |
| An older copy of the app is running | Close the window it runs in, then double-click the file again. |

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
