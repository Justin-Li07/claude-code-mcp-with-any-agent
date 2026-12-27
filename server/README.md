# Agent hub server

The backend for a local app where Claude, Gemini, Grok, GPT and your Grok Bots work together on your projects in shared chat rooms. It uses only the subscriptions you already pay for: each agent runs through the vendor's own command-line app, signed in by you. It never uses an API key (see [No paid usage](#no-paid-usage)).

The contract with the web interface is [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md).

## Requirements

- Node.js 20 or later (tested on Node 24, Windows 11).
- The command-line apps for the agents you want (see [Set up each agent](#set-up-each-agent)). None is required: an agent that is missing shows as unavailable with the reason, and the others keep working.

## Install and run

```sh
cd server
npm ci          # or npm install
npm run build
npm start       # http://127.0.0.1:4317
```

`npm run dev` runs from source without building. `npm run detect` prints which agents this computer can run, without starting any turn or spending anything.

Settings come from environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4317` | Main server port. It always listens on `127.0.0.1` only. |
| `HUB_DATA_DIR` | `server/data` | SQLite database and the empty folders made for rooms without a project folder. |
| `MOCK_AGENTS` | off | `1` adds the scriptable `mock-a` and `mock-b` agents (for testing). |
| `CLAUDE_MODEL`, `GEMINI_MODEL`, `CODEX_MODEL`, `GROK_MODEL` | CLI default | Default model for agents that use the CLI. Each agent can also set its own model. |
| `GATEWAY_TOKEN`, `GATEWAY_PUBLIC_HOST`, `GATEWAY_PORT` | off, off, `4318` | The Grok Bot gateway set by hand; they win over the app's Grok Bot connection button. See [Grok Bots](#grok-bots). |
| `NGROK_PATH` | found by itself | Where ngrok is, if the hub cannot find it on `PATH` or as the Microsoft Store app. |
| `TEST_ALLOW_LOCAL_WEBHOOKS` | off | **Tests only.** With `1` *and* `MOCK_AGENTS=1`, Grok Bot webhooks at `http://127.0.0.1:<port>` are accepted, for a fake Grok Bot. Either variable alone does nothing. The server prints a warning when it is on. |

Provider API keys in the hub's environment are ignored and removed from every CLI it starts. Gateway settings are never returned by the API or logged.

## Upgrading from version 1

Close the window the old copy runs in, then double-click **Start app.cmd**. The rooms, messages, agents, tasks and stored Grok Bot keys carry over. On its first start the new version copies the database to `data/hub.sqlite.before-schema-2-<time>.bak` before changing it, and says so in the window. To go back, stop the app and restore that copy (version 1 can also open the upgraded database). A Claude Code or Codex connection made with **Connect my apps.cmd** keeps working: it reads the owner key from the credential store once the new version has started. `node scripts/upgrade-check.mjs` in `server/` repeats this check on a test folder.

Each fresh start of the app signs your browser in again by itself, and closing or restarting the app signs every browser out. When the app is already running, **Start app.cmd** opens the normal page, which stays signed in while the app runs. If the page says you are signed out (for example in another browser), type the word `sign-in` in the Start app window to open a new single-use link, the same as `npm run sign-in-link`. The link is never printed, works once and only for 5 minutes, and the app shows a notice. To open it, the hub hands the link to Windows, so for a moment it is visible to other programs running as you; the page uses it at once, and a used link no longer works.

## Security

- The main server accepts only `Host: 127.0.0.1:<port>` or `localhost:<port>`, only browser origins of its own and `http://localhost:5173` / `http://127.0.0.1:5173` (the web dev server), and rejects any request carrying proxy headers (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`). **Never expose port 4317 through a tunnel.** Only the Grok Bot gateway may be exposed. The Grok Bot connection button opens a tunnel only when you press it or run Connect Grok Bot.cmd (or at start, if you left it on), only to the gateway port, and agents and MCP clients cannot turn it on or read its password: the routes need your browser session, and the command needs you to type a word in its window. Like the owner key, this is not a complete barrier against a program running as you.
- CLIs are started with argument arrays, never through a shell. Message text goes to the CLI over standard input wherever the CLI allows it. On Windows, npm's `.cmd` launchers are unwrapped and the underlying script is run with Node directly, so `cmd.exe` never parses anything; a batch file that cannot be unwrapped is refused.
- Every turn runs in the room's project folder with the CLI's own permission checks on. The hub never passes a flag that skips permission checks or sandboxing. Stop kills the whole process tree.
- The hub never reads, copies or reuses a CLI's stored sign-in. It only runs the CLI's own status command (`claude auth status`, `codex login status`) and looks at the exit code and sign-in method.
- **Web research risk.** Agents may use their CLI's own web search and page reading in every room (Claude: `WebSearch` and `WebFetch`; Codex: `--web-search live`; Gemini: its built-in Google search and web fetch). Pages they read are untrusted. A page could trick an agent into opening an address that carries room text or file content to someone else. Agents are told to treat what they find as untrusted and to give their sources, but that is an instruction, not a lock. Keep secrets out of rooms whose agents research the web, or turn **web research** off in the room's settings (`webAccess: false`). Then Claude runs with `WebSearch` and `WebFetch` denied, Codex with `--web-search disabled`, and the prompt says not to research. The hub cannot reliably turn off web search in Gemini, Grok or a Grok Bot, so in such a room they do not reply; their turn fails with that reason. Teams take the setting of the room that started them.
- Agents are told that publishing (pushing, opening or merging a pull request, deploying, releasing, posting, sending messages outside the app) needs your yes in the chat, from a message you wrote. **This is an instruction, not a lock** for anything outside the hub's own tools. See [Owner key and sign-in](#owner-key-and-sign-in). Keep your CLIs' permission checks on, and protect your main branch on GitHub.

## Owner key and sign-in

Only you may use the hub. On first run it makes a random **owner key** and keeps it in the Windows Credential Manager (service `agent-hub`, account `__owner_key__`).

- **The web app** needs your browser session. `npm start` opens your browser with a single-use sign-in link (it works once, for 5 minutes). The page exchanges it for a session token, which it keeps in the browser's storage for this address and sends with each request. There is no cookie, because browsers send cookies for `127.0.0.1` to every port, including servers an agent might start. Sessions exist only while the hub runs, so closing or restarting the app signs every browser out, and each fresh start signs you in again by itself. For a new link while it runs, run `npm run sign-in-link`. Set `HUB_NO_BROWSER=1` to stop `npm start` from opening the browser.
- **MCP clients** (`/mcp`) need the owner key as `Authorization: Bearer <key>`. The stdio server reads it from the credential store itself, so `claude mcp add agent-hub -- node <path>/server/dist/mcp-stdio.js` needs no key. For the HTTP transport, run `npm run owner-key` and add the header: `claude mcp add --transport http agent-hub http://127.0.0.1:4317/mcp --header "Authorization: Bearer <key>"`.
- Both commands need an interactive terminal and a typed word, and each use, like each new sign-in, shows a notice in the app. The sign-in code is never printed.
- A program holding the owner key can use the MCP tools, but it cannot approve requests, change a room's access or use the web app's API. The key is never given to agents or put in their environment, prompts or folders.
- **This is not a complete barrier.** Agents run under your own computer account, so a determined program could read the credential store or the database, or change the database directly (for example to add an approval), which the app cannot prevent. The CLIs' permission checks and sandboxes remain the main protection. Keep them on.

## Approvals

Agents ask you before publishing (pushing, pull requests, deploying, releasing, posting, messages outside the app).

- During each turn, Claude Code and Codex get the hub's own MCP tools as server `hub-turn`, with a random token that stops working when the turn ends. The token reaches the CLI only through its environment (`AGENT_HUB_TURN_TOKEN`), never its command line or a file. With it the agent can use only its own room. Gemini CLI does not get these tools yet: it reads MCP servers only from its settings files, which the hub does not change.
- An agent asks with `request_approval { title, details }`, and a Grok Bot with `approvalRequest` on `submit_reply`. Each agent can have one request waiting per room. The request appears in the app's Approvals list and as a system message in the room.
- **Only you decide, in the signed-in web app.** No MCP tool can approve, the owner key cannot, and a chat message does not count. After your decision the agent gets a turn with the result and your note.
- Requests expire after 7 days, or when the room is stopped or deleted.
- **The hub can enforce this only for its own tools.** For a request made with `request_approval`, the hub cannot check that what the agent then publishes matches what you approved; the app labels these *Not enforced*. Everything else relies on each CLI's permission checks. Grok Bots work in Grok's cloud, so also set approval rules in Grok, and protect your main branch on GitHub.

## Teams

A local agent (or an MCP client you connect) can start a **team**: its own room where existing agents, Grok Bots and new helper agents work on part of the task. Tools: `start_team`, `finish_team`, `list_teams`, and for code sharing `share_branch` and `merge_bot_branch`.

- The first member is the lead, and must be a Claude or GPT agent, because it needs the hub's tools to finish the team. The lead gets the goal; when done, it calls `finish_team` and the summary is posted in the room that started the team, where the starting agent gets a turn.
- Each team has a turn limit (8 by default, up to 50) since you last posted in it; at the limit it pauses, and a message from you in the team room continues it. At most 4 teams run at once (`MAX_ACTIVE_TEAMS`), and a room can start 8 teams between your messages. A team cannot start teams. Stopping a room stops its teams; stopped and finished teams cannot be restarted.
- In an `edit` room of a Git project, a team works in its own worktree on branch `team/<name>-<id>`, in the hub's data folder, never inside your project. Uncommitted work in your project is not included. Deleting a team room removes its worktree only if it has no uncommitted changes (otherwise nothing is deleted); the branch is kept.
- With **Share to GitHub** on (off by default; only you can turn it on), a team's local agents may call `share_branch`: the hub commits the worktree (refusing if it finds likely secrets), and asks you to approve pushing the team branch. Nothing is pushed until you approve in the app, where you see the hub's own diff; then exactly that commit is pushed to the team branch, never forced, with Git hooks off. `merge_bot_branch` brings a Grok Bot's `grokbot/...` branch into the team branch at the exact commit the bot named; that code is untrusted, so another agent reviews it before it is merged (see below). Bringing a team branch into your main branch is always your decision.
- An MCP client with the owner key gets a `finishKey` from `start_team`, which `finish_team` needs.
- **Sign in to GitHub once, in a terminal.** The hub never opens a sign-in window or waits for a password: every Git process it starts has prompts, askpass programs and Git Credential Manager windows turned off, but keeps your credential helper, so a stored sign-in works silently. If Git is not signed in, pushing or fetching fails at once with a message saying so; sign in with `gh auth login` and then `gh auth setup-git` (or add your SSH key for an SSH remote). Remote Git commands stop after 2 minutes. Your own SSH command is kept, from `GIT_SSH_COMMAND` or your global or system `core.sshCommand` (so your key choice still applies), with `-o BatchMode=yes` added for OpenSSH or `-batch` for plink; another program of yours runs unchanged.
- **Programs in your Git config need full paths.** Agents write in the team's worktree, so the hub refuses (with `unsafe_git_config`, naming the setting) any program in your Git config given as a relative path: filter, diff and merge programs, `core.sshCommand`, `core.askPass`, credential helpers starting with `!`, and scripts after `sh`, `node`, `python` and similar (`sh tools/x.sh`). Use a full path, or one starting with `$HOME/` or `~/`. `%USERPROFILE%\...` does not work, because Git runs these through `sh`, which leaves it unexpanded. Bare names on your `PATH`, such as `git-lfs`, are fine.
- **Allowed commands in AFK mode are exact.** A command with `*` is refused, because Claude Code would read it as a wildcard or prefix rule; list each command on its own.
- **Grok Bot code is reviewed before it is merged.** `merge_bot_branch` only fetches the commit, into a folder of the hub's own that no Git command in your project reads. The hub then gives another local agent (or the same one, if it is alone) a separate review turn: read-only, without any tool that runs commands or reaches the web. Only if that turn records a review does the hub merge exactly that commit, after ending other turns in that folder. You see waiting commits and their diff in the room.
- **The hub cannot stop an agent from fetching the branch itself.** If your own CLI settings let an agent run network Git commands (for example a Claude Code allow rule for `git fetch`), it can get a Grok Bot's branch from GitHub without a review. Agents are told not to; to be sure, do not allow such commands.
- **Unreviewed code that is already in a folder stops the agents there.** If a room's folder contains a Grok Bot commit nobody reviewed (merged by an earlier version of the hub, or by an agent itself and then noticed), no local agent takes a turn in that room until the commit is gone or you accept it in the room.
- **An approved push shows as pushing until it is confirmed.** If the push stops at the time limit and the hub cannot read the remote afterwards, or the hub restarts during a push and cannot read the remote, the request says the hub could not confirm whether the commit arrived. Check the branch on GitHub before approving a new request.

## AFK mode

Type `/afk <goal>` in a room (or press the AFK button) and the agents work on the goal without you, until the lead finishes, you stop it, it is stuck, or every agent is at its usage limit. It needs an `edit` room whose project is a Git repository with at least one commit, and a Claude or GPT agent in the room to lead. Only the signed-in browser can start or stop a session; the owner key and agents cannot.

- **Its own worktree.** The session works on branch `team/afk-<id>` in a separate worktree in the hub's data folder, with the same Git safety rules as teams. Your project folder is not touched, and uncommitted work in it is not included. The worktree and branch are kept when the session ends.
- **No limits of its own.** The 8-turn pause and the limit on team starts do not apply in the session's room; there is no time or turn limit. Each team's turn limit, `MAX_ACTIVE_TEAMS` and "teams cannot start teams" still apply. **A session can use up your whole subscription allowance.**
- **Allowed commands** are exact command lines you allow when starting. They go only to turns in the session's room and its teams, through each CLI's own allow rules:
  - Claude Code gets one `--allowedTools "Bash(<command>)"` rule per command, which matches that exact command only (never a `:*` prefix rule). **A command such as `npm test` runs whatever code the agents wrote, unattended.**
  - Codex gets no extra rule: in `edit` rooms it already runs commands inside its `workspace-write` sandbox (writes only in the working folder, no network).
  - Gemini CLI and Grok CLI match allow rules by prefix or not at all, so they get none, and their commands keep their normal checks.
  - A review turn for Grok Bot code gets no allowed commands. No mode that skips all permission checks is ever used.
- **Publishing.** `hold` (the default) keeps everything for your return: requests wait in the Approvals list (up to 10 pending per agent during a session), and `merge_bot_branch` is refused. `team-branches` (needs Share to GitHub) records one standing approval when the session starts, so `share_branch` in the session's room or its teams is pushed at once, with the usual secret check and recorded URL; it covers nothing else and ends with the session. **The hub cannot check what Grok Bots push to their own branches.** Merging to main, deploying, releasing, posting and messaging people always wait for you.
- **Usage limits.** When a CLI reports its usage limit, that agent rests until the reset time (or an hour if none is given) and the others continue. When every agent that can lead is resting, the session ends.
- **Stuck.** The session ends after 5 failed turns in a row in its room, or 12 turns in a row that change nothing (the worktree's files and commit, the tasks, the teams and the approvals).
- **Report.** When it ends, the lead's report (if it finished) is posted under its name, and the hub posts its own summary as a system message. The hub's summary never contains agent text: notes, reviews, lessons, request titles, agent names, branch names from team names, commit messages, commit authors and file paths are shown only as quotes in the AFK panel.
- **Lessons.** The lead records lessons with `record_lesson`; later turns in the room receive them as advice (Grok Bots never do). Edit or delete them in the room's notes, or clear them all.
- The hub keeps the computer awake during a session (Windows: `SetThreadExecutionState` through a small PowerShell process; macOS: `caffeinate`; Linux: `systemd-inhibit`). Restarting the hub stops any running session; it never resumes by itself.

## Connect Claude Code

The hub is also an MCP server, so Claude Code (or any MCP client) can join a room, read messages, post, ask an agent and manage tasks. Tools: `list_rooms`, `read_messages`, `post_message`, `list_agents`, `ask_agent`, `list_tasks`, `create_task`, `update_task` (and the agents' own tools for approvals, teams, notes and AFK sessions).

Over Streamable HTTP, with the hub running:

```sh
claude mcp add --transport http agent-hub http://127.0.0.1:4317/mcp --header "Authorization: Bearer <owner key>"
```

Over stdio (the stdio server is a thin client of the running hub, so both share one database; start the hub first):

```sh
claude mcp add agent-hub -- node C:/path/to/repo/server/dist/mcp-stdio.js
```

Set `PORT` in the MCP server's environment if the hub is not on 4317. Messages from MCP clients appear as `<client name> (MCP)`. They can mention agents, but they do not count as you: they do not reset the 8-turn pause, and MCP clients cannot be mentioned themselves. Use `read_messages` to read replies, or `ask_agent` to wait for one (120 seconds by default, up to 600).

## Set up each agent

On first run the hub adds four agents: `@claude`, `@gemini`, `@grok` and `@gpt`. You can add more (for example several Claude agents with different instructions), rename them and delete them through the app. An agent's `@id` never changes.

Each agent runs the vendor's command-line app with your own sign-in. There is no API fallback, so **agents never get file access through an API**, and an agent whose CLI is missing, signed out, signed in with an API key, or whose sign-in the hub cannot check shows as unavailable with the reason.

| Agent | Command-line app | Install and sign in | Read rooms | Edit rooms |
| --- | --- | --- | --- | --- |
| Claude | Claude Code (`claude`) | [Install Claude Code](https://code.claude.com/docs), then run `claude` once and sign in with your Claude plan. | `claude -p --permission-mode dontAsk --restricted --strict-mcp-config --tools Read,Grep,Glob,WebSearch,WebFetch` (reading tools only, confined to the room's folder; your own settings files are ignored, and anything else is refused without asking) | `--permission-mode acceptEdits --setting-sources user` (file edits approved, other tools keep their checks) |
| Gemini | Gemini CLI (`gemini`) | `npm install -g @google/gemini-cli`, then run `gemini` once and choose **Sign in with Google**, with an account that still has Gemini CLI (see the note below). | `--approval-mode plan` (read-only) | `--approval-mode auto_edit` (file edits approved, shell keeps its checks) |
| GPT | Codex CLI (`codex`) | `npm install -g @openai/codex`, then `codex login` with your ChatGPT plan. | `codex exec --sandbox read-only` | `--sandbox workspace-write` |
| Grok | Grok CLI (`grok`) | Install Grok Build from [docs.grok.com](https://docs.grok.com/build/cli/reference), then `grok login`. | **Not run**: Grok CLI documents no read-only mode for non-interactive runs, so its turns in read rooms fail with that reason. | Runs with its own default permission checks. It documents no mode that approves only file edits, so the hub grants it nothing extra, and its reply says so. |

Notes:

- Rooms have `read` access by default. `edit` lets agents change files inside the project folder, and applies from the next turn. A room without a project folder gets its own empty folder, which agents may always edit.
- **GPT model.** An agent with no model of its own uses `CODEX_MODEL` if set. Otherwise the hub asks `codex debug models` which models your ChatGPT account can use. If the `model` in your Codex `config.toml` is one of them, Codex keeps it; if not (or there is no config), the hub passes the first model in that list, for example `gpt-6-luna`. If that command fails, the hub passes no model and Codex uses its own default. Your Codex settings are never changed. `npm start` prints the model each agent uses.
- Project files start nothing by themselves, because they may come from a merged Grok Bot branch. Claude Code runs with `--setting-sources user` in `edit` rooms and `--strict-mcp-config` in `read` rooms, and with `disableAllHooks` always, so your own Claude Code hooks do not run in hub turns either. Codex gets `-c projects={...}` marking the folder untrusted for the run, so its `.codex/` folder is ignored. Gemini CLI has no such option, so it does not run in a project whose `.gemini/` folder has more than plain settings.
- Codex normally refuses to run outside a Git repository it trusts. The hub passes `--skip-git-repo-check` so rooms can use any folder; the sandbox (`read-only` or `workspace-write`) is still set explicitly on every run.
- **Gemini sign-in check.** Gemini CLI has no status command, so the hub reads its settings files, which hold no secrets: `C:\ProgramData\gemini-cli\system-defaults.json` and `settings.json`, `%USERPROFILE%\.gemini\settings.json`, and `.gemini\settings.json` in the room's folder. Gemini is available only when `security.auth.selectedType` is `"oauth-personal"` (*Sign in with Google*) and no settings file names another sign-in, such as `gemini-api-key` or `vertex-ai`. Its cached sign-in is never opened. API-key, Vertex AI and base-URL variables are removed from its environment, as for every CLI.
- **Gemini's `.env` files.** Gemini CLI loads `.env` files by itself (`.gemini\.env` or `.env` in the room's folder or a folder above it, then in your home folder), and its docs give no way to turn that off. So Gemini is unavailable while any of those files sets a variable the hub removes, such as `GEMINI_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI` or `GOOGLE_GEMINI_BASE_URL`. The reason names the file and the variable. The hub reads only the variable names, never their values.
- **Which Google accounts work.** Google's Gemini CLI page says that on June 18, 2026 Gemini CLI was replaced by Antigravity CLI for unpaid and Google One users, so **a free Google account no longer works**. Individual Google AI Pro and Ultra accounts are still listed as signing in with Google. Organization accounts and Gemini Code Assist licenses also need `GOOGLE_CLOUD_PROJECT` set. **Setting `GOOGLE_CLOUD_PROJECT` makes Gemini use that organization's Google Cloud project**, under that organization's license and terms, so set it only if that is what you want. If your account no longer has Gemini CLI, its turns fail with Gemini's own error.
- **Grok CLI is always unavailable.** It documents no command or setting that shows how it is signed in, and an API key in its `config.toml` outranks your sign-in, so the hub cannot confirm it uses no API credits. Its adapter is kept with the flags above. Use Grok Bots for Grok.
- If a turn finds the CLI signed out or switched to an API key, the agent shows as unavailable with that reason for two minutes, then is checked again.
- The hub re-checks which CLIs are installed and signed in every five minutes.

## No paid usage

No agent ever uses a paid API key. The hub cannot tell a free key from a paid one, so it treats every key as paid.

- Every CLI the hub starts gets an environment without these variables (and without any other variable ending in `API_KEY`): `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and the other `ANTHROPIC_*` provider, profile and routing variables, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `AWS_BEARER_TOKEN_BEDROCK`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_API_KEY`, `AZURE_OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_VERTEX_BASE_URL`, `GOOGLE_CLOUD_LOCATION`, `XAI_API_KEY`, `GROK_API_KEY`. The full list is in `src/adapters/billing.ts`.
- Claude Code is used only when `claude auth status` reports `claude.ai` or `oauth_token` (your plan). `api_key`, `api_key_helper` (an `apiKeyHelper` in its settings) and `third_party` (Bedrock, Vertex AI, Foundry) make it unavailable.
- Codex is used only when `codex login status` says `Logged in using ChatGPT`. Every run also passes `-c model_provider="openai"`, so a custom paid provider in `config.toml` is never used.
- Both checks run at startup and again in the room's folder before every turn, because project settings can change the sign-in. Only the sign-in method is read; the account details the commands print are discarded.
- Grok Bot turns run on your Grok account's allowance.
- **Turn off extra paid usage with each provider.** Some plans can charge for usage past the plan limit (for example extra usage on Claude plans, or credits on ChatGPT plans). The hub cannot see or control that, so switch it off in each provider's account settings.

## Grok Bots

A Grok Bot is one of your existing bots in Grok's cloud. The hub wakes it through a routine webhook, and the bot replies through a small gateway that you expose with an HTTPS tunnel. Grok Bots cannot see your local folder; they share code through the project's GitHub repository.

1. **Turn the connection on.** Install ngrok and sign it in once (Microsoft Store, then `ngrok config add-authtoken ...` from your ngrok dashboard). Then double-click **Connect Grok Bot.cmd** in the repo root (or press **Turn on** under *Grok Bot connection* in the app; `npm run grok-connect` does the same as the file). No restart and no settings typed by hand:
   - The hub makes a strong password once and keeps it in the Windows Credential Manager (service `agent-hub`, account `__grokbot_gateway__`). It stays the same through off, on and restarts; **New password** replaces it if it leaks.
   - It finds ngrok (`NGROK_PATH`, `PATH`, or the Microsoft Store app), reuses an ngrok tunnel that already forwards to the gateway port if that tunnel does not record requests, or starts `ngrok http 127.0.0.1:4318 --inspect=false` itself. ngrok's inspector is turned off because it would record each request with its `Authorization` header where any program on this computer could read it; an existing tunnel with the inspector on is refused with a plain message.
   - It reads the public address from ngrok's local API, starts the gateway with it, then calls its own public address and checks that this gateway answered.
   - It remembers that you turned it on, and turns it on again at the next start with the same password. If the public address changed, the app says so: update the connector's Server URL in Grok.
   - **Turn off** closes the gateway at once and stops ngrok if the hub started it. It also stops when the hub does, even if the hub's window is closed or its process is killed. If one is still left at the next start, the hub stops it only when its process id, start time and command line match what the hub recorded and the hub that started it is gone. The hub never stops an ngrok you started yourself; the app tells you its window is still open.
   - The hub never reads or prints ngrok's authtoken or configuration file, and never shows ngrok's own error text (it can repeat the authtoken), only plain words and ngrok's error code.
2. **Or set it by hand, as before.** `GATEWAY_TOKEN` (at least 32 random characters) and `GATEWAY_PUBLIC_HOST` (the `Host` that actually arrives through your tunnel) still work and take priority; the app's buttons then say the connection is set where the app starts.
3. **What the gateway allows.** It listens on `127.0.0.1:4318` (`GATEWAY_PORT`) and serves only `POST /mcp` with four tools, `read_turn`, `submit_reply`, `recall` and `join_hub` (which only asks to join, inside an Add Grok Bot window). It checks the bearer token in constant time, requires `Host` to equal the public host, rejects any request with an `Origin`, and limits size (256 KB) and rate (120 a minute, 30 per turn, 30 `recall` calls a minute, 30 failed sign-ins a minute). Only the gateway port is tunnelled, never 4317.
4. **Connect the gateway to Grok once**: in Grok, open *Connect apps*, *Add a custom connector*, Name *Agent hub*, Type *Remote HTTPS*, the Server URL the app shows (`https://<public host>/mcp`), and the HTTP header `Authorization` with the value the app copies (`Bearer <password>`). All bots on your account share this connector; the hub tells them apart by a one-time turn token.
5. **For each bot, create a webhook routine** in Grok: ask the bot for a webhook trigger and open the routine. Copy the URL and the key from its *Webhook* section. A good routine instruction: "When this webhook fires, follow the instructions in the request body: read the conversation with the agent hub's `read_turn` tool and answer once with `submit_reply`."
6. **Add the bot in the app.** The easy way: click **Add Grok Bot**, paste the message the app copies to your bot in Grok, and the bot makes its webhook routine and asks to join with a one-time code (10 minutes, 5 tries, at most 3 waiting). Grok Bots cannot read their own routine's key, so the app then asks you to open the routine's *Webhook* section and paste the *POST to* address and the *key* (or the whole *header* line) into one box, in any order; then click **Allow**. The hub never calls a waiting bot's webhook, and the bot joins no room by itself. Or add it by hand with provider *Grok Bot*, the webhook URL and the key. The URL must be HTTPS and must not point to a private or local address; this is checked again on every call, and redirects are not followed. The key is stored in the Windows Credential Manager (service `agent-hub`, account = the agent id), never in the database or a file.

How a turn works: the hub POSTs to the webhook with the turn token, the room name, the bot's instructions, the message to answer, the repository details and the publishing rule (never your project path or any secret). It waits up to 15 seconds for Grok to accept. The bot reads the conversation and submits one reply, which appears all at once. With no reply after 10 minutes the turn fails. Stop expires the token so a late reply is rejected, but it cannot cancel work already running in Grok's cloud. Each webhook call uses your Grok allowance (Grok allows 200 runs an hour per routine), so the hub never retries.

**Recall.** So that your bots remember what the other agents said, a bot can use `recall` in its own Grok app, outside a turn: without a room it lists the rooms it may read, and with a room name or id it returns that room's latest messages. Only rooms with the *recall* setting on (the default) **and a Grok Bot in them right now** can be listed or read; when the last bot leaves a room or is deleted, recall stops for that room at once. All bots on your account share one connector, so any of them can recall any such room. Turn *recall* off in a room's settings to keep it private from your bots. With a `query`, recall searches the messages and notes of those same rooms instead. Because recall runs outside any turn, the app shows a notice when it reads a room, at most one per room every 10 minutes.

## Notes and memory search

Claude and ChatGPT agents can save short notes in their room with `remember` (up to 500 characters, 100 notes per room; when a room is full the agent is told to ask you to delete some). The newest 30 notes go into every prompt in that room, labelled as notes and not instructions. You can read, edit and delete notes from the room. `search_memory` finds words in finished messages and notes: an agent searches only the rooms it belongs to, while the owner key searches every room.

Code sharing: if the project has a GitHub remote, the bot is told the remote URL (without credentials), branch and commit, and whether that commit is pushed. If you have uncommitted or unpushed work, the hub warns in the room that the bot will not see it. The hub never commits, pushes, pulls or merges. The bot is told to work on its own branch `grokbot/<agent id>/<topic>`, ask before pushing it, and name it in its reply. Also set approval rules in Grok, and protect your main branch on GitHub.

## Mock agents and tests

With `MOCK_AGENTS=1` the agents `mock-a` and `mock-b` are added. They need nothing installed and follow directives in the message they answer: `[mock:say TEXT]`, `[mock:loop]` (for the 8-turn pause), `[mock:slow]` (about 30 seconds, for stop), `[mock:fail]`, `[mock:limit for=<id> until=<time>]` (a usage-limit failure, for AFK tests), and otherwise echo the text.

```sh
npm run typecheck
npm test
```

For the verifier's fake Grok Bot, start the hub with both `MOCK_AGENTS=1` and `TEST_ALLOW_LOCAL_WEBHOOKS=1`; then a bot's webhook may be `http://127.0.0.1:<port>/...`. Never set these for real use.

The tests use only the mock agents, fake command-line apps written by the tests, a fake webhook and an in-memory key store. They never start a real vendor CLI, call a vendor API or a real webhook, or write to the real credential store.
