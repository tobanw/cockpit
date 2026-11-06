# Cockpit

Cockpit is a web page that shows one person all of their work in one place and what needs them next. This README and the docs call that person the user; the page and the messages to sessions use the name in the user's setup file (see "Running your own copy"). It brings together Claude Code and Codex sessions, GitHub pull requests, Linear tickets and Slack threads. Agents keep the page up to date through a command-line tool, `cockpit`. The user reads the page and answers from it, and Cockpit sends each answer back into the agent session that asked.

Cockpit was built with Claude Code, starting on 2026-10-04. Each copy runs on its user's own machine, with Google sign-in for an HTTPS deployment or a private local sign-in for localhost. This repo holds the code so the team can read it and run their own copy.

## What it does

Cockpit tracks two things:

- **Items.** An item is one piece of work: a pull request, a Linear ticket, a Slack thread, a Claude Code session, or a note. Each item says where the work stands and who has the next move. Any agent may update an item at any time.
- **Steps.** A step is something the user has to do now on an item, such as merge, approve, decide or reply. The user sees at most four steps at a time. The agent session that owns the work prepares each step before it reaches the user, so the user can act on it in a few minutes.

One long-running Claude Code session, the **sweeper**, decides what has priority. Cockpit wakes it when items or steps change. The sweeper ranks the open work and asks the agent sessions that own the top items to get them ready.

Cockpit also:

- delivers messages to Claude Code sessions: over the session's socket while it runs, by resuming it when it has stopped, or by starting a new background session;
- shows Claude Code's permission prompts on the page, so the user can allow a tool call without going to the terminal. This covers both the dialogs that ask the user and the calls that auto mode blocked (auto mode is the Claude Code mode where a classifier approves or blocks each tool call instead of asking). Two Claude Code hooks send these to Cockpit; see step 7 of the setup below. A dialog that waits in a terminal after its hook has given up can only be answered in that terminal, or restarted from the page;
- shows its own living spec (`docs/SPEC.md`) and the user's skills, and lets the user comment on and edit both from the page.

## How it is built

Cockpit is one Python 3.12 process (FastAPI and uvicorn) with one SQLite database. The page is HTML, JavaScript and CSS. The optional prompt editor ships as a checked-in browser bundle, so running or installing Cockpit needs no frontend build. The code is in `src/cockpit/`:

| Part | Files |
| --- | --- |
| HTTP server: the page, the JSON API, Google sign-in | `app.py`, `auth.py`, `server.py` |
| Database, and Cockpit's rules on top of it | `db.py`, `store.py`, `rank.py` |
| The `cockpit` command that agents use | `cli.py` |
| Messages to Claude Code sessions, and the list of live sessions | `delivery.py`, `sessions.py`, `failures.py` |
| Waking the sweeper | `sweeper.py` |
| Permission dialogs and permission rules | `permissions.py` |
| The spec and skills pages | `spec.py` |
| One-press commands, the gcloud sign-in, Claude usage | `commands.py`, `gcloud.py`, `usage.py` |
| The page itself | `static/` |

The `docs/` folder explains the design:

| File | What it holds |
| --- | --- |
| [`docs/DEVBOX.md`](docs/DEVBOX.md) | A Google Cloud devbox setup guide for teammates and their agents: billing, reference hardware, `sshdev`, tools and checks |
| `docs/SPEC.md` | Every requirement, with the user's own words as evidence, how strongly the user asked for it, and whether it is built |
| `docs/TECH.md` | The design as built: API, database, page, message delivery, deployment |
| `docs/REASONING.md` | Why each area is built the way it is |
| `docs/REVIEWS.md` | Findings from reviews of Cockpit, and what happened to each |
| `docs/PLAN.md` | The first plan, from when the tool was called Desk |

## The agent side: the `cockpit` skill

Agents learn to use Cockpit from the `cockpit` skill: the commands, how to write a step for the user, and how to run a sweep. The skill lives with the user's other skills in one checkout, which the setup names (`skills_repo`, `skills_folder`, `skills_branch`). It is kept in one place only, because Cockpit's Skills page edits it there and pushes the change. The skill also uses the `writing-style`, `pr-triage` and `manage-skills` skills from the same folder. The Keeper team's current copies of these skills are in the [keeper-agents repo](https://github.com/Keeper-Dating/keeper-agents) on the [`fela/skills-sync` branch](https://github.com/Keeper-Dating/keeper-agents/tree/fela/skills-sync/user-skills/fela), under `user-skills/fela/`. That repo's `main` holds only an older set without the `cockpit` skill.

## Running your own copy

Keep a long-lived personal branch for your workflow, and cherry-pick useful changes from other people's branches. Shared capabilities should go through feature branches into `main`, which personal branches can merge periodically. A fork also works. Use your own branch for app and skill edits. The post-commit hook below pushes only the branch named by `git config cockpit.pushBranch`; leave that unset unless the branch is the one your Cockpit runs from.

### Local hosting on macOS

Requires Python 3.12+, `uv`, and a working Codex CLI signed in with `codex login` (or Claude Code if you select Claude). No cloud VM, Google OAuth client, reverse proxy or frontend build is needed.

```bash
uv venv --python 3.12 ~/.local/share/cockpit/venv
uv pip install --python ~/.local/share/cockpit/venv/bin/python .
mkdir -p ~/.local/bin
ln -s ~/.local/share/cockpit/venv/bin/cockpit ~/.local/bin/cockpit
# Put ~/.local/bin on PATH if it is not there already.
cockpit setup --local --provider codex --timezone America/New_York
cockpit service install
cockpit login
```

Run setup from your Cockpit checkout, or pass `--repo /path/to/cockpit`. Setup preserves an existing setup file, enables only the chosen provider, and includes a portable Cockpit skill. It detects a working Codex CLI on PATH or in the desktop app. Use `--provider claude` for a Claude install, or edit `providers` and `default_provider` in `~/.config/cockpit/setup.toml` to enable both. Claude's permission hooks still need step 7 below.

The page is at `http://127.0.0.1:8790`. `cockpit login` exchanges its private login token over loopback for a one-time code that expires after two minutes, then opens the page with that code in a URL fragment. The page removes the fragment before exchanging the code for an HttpOnly session cookie. The login token is separate from the agents' API token and is saved with mode 0600. Local mode requires the exact loopback host and an exact Origin on browser writes. It cannot be used for a publicly exposed deployment; keep Google/HTTPS mode for that.

`cockpit service install` installs and starts a per-user LaunchAgent. It runs after login, restarts on failure, and logs to `~/.local/share/cockpit/logs/server.log`. `cockpit service status`, `start`, and `stop` manage it. To run in the foreground instead, use `~/.local/share/cockpit/venv/bin/cockpit-server`; this also works on Linux. While the Mac sleeps or is offline, Cockpit and its agents cannot work. To keep it awake temporarily while plugged in, run `caffeinate -s` in a terminal.

The installed service is separate from the working checkout. `deploy_branch` in `~/.config/cockpit/setup.toml` names the branch of `spec_repo` that Cockpit runs: your long-lived personal branch, such as `<you>-main`. Keep that checkout on it, with `skills_branch` set to the same branch (the Skills page edits only on that branch). Setup fills both with the checkout's current branch. `cockpit deploy` installs the branch's last commit into the service's venv, pushes the branch to `origin`, and restarts the service. Uncommitted changes are not deployed, and a commit that fails to import is refused before the running copy changes.

#### Feedback from the page, live without leaving it

Send **Feedback** on any part of the page. The sweep agent reads it (`cockpit feedback`), makes and tests the change in `spec_repo`, commits it to `deploy_branch`, and runs `cockpit deploy`. A few seconds later the page shows **Reload** at the top right; it keeps your drafts and open rows. Feedback that needs a decision becomes a step in your queue instead. The skill's sweep reference (`src/cockpit/skills/cockpit/references/sweep.md`, section "Feedback") holds the agent's rules. With Codex, writing the service venv and pushing run outside the workspace sandbox, so the first deploy can show an approval card on Cockpit.

### Codex sessions

The page's new-session menu selects an enabled provider. Agents can also start a Codex thread with:

```bash
cockpit send --new-in /absolute/path/to/checkout --provider codex --as helper "Work on this task"
```

Cockpit owns one `codex app-server` subprocess and reuses the CLI's existing login and default model. It starts threads, queues messages during active turns, resumes saved threads after a restart, interrupts a turn for Send now, and shows command/file/permission approvals and structured questions on the page. Grants are for one call or turn, and only the signed-in user can answer. Codex replies are recorded in item history. The sweeper uses `default_provider` for new sessions and the configured skill paths.

Only Codex threads started by Cockpit are controlled. Other desktop/terminal conversations remain visible in usage tracking; Cockpit does not attach a second controller to them. Use Cockpit's message boxes for its Codex threads; the iTerm2 attach link applies to Claude. Restarting the service interrupts Codex turns and clears live approval requests; saved conversations can be continued afterward. A message interrupted during delivery is marked uncertain instead of silently resent.

Claude's permission-rule editor, permission explanations and generated history summaries remain Claude-specific. Codex retains its own sandbox and approval rules. Slack/Linear collection requires the corresponding tools to be available to the selected agent; the bundled skill reports unavailable sources instead of claiming to have checked them. gcloud checks can be disabled with `gcloud = ""`. Morning briefings stay off until you name your team in the question Cockpit asks on its page.

Protocol reference: [Codex app-server](https://developers.openai.com/codex/app-server).

### Google sign-in and Linux deployment

To set up the machine first, follow [Set up a Google Cloud devbox](docs/DEVBOX.md). It includes an agent handoff and the portable [`sshdev` helpers](scripts/devbox.sh).

Cockpit is built for one person on one machine. What belongs to that person is in one setup file, `~/.config/cockpit/setup.toml`; `docs/setup.example.toml` shows and explains every key:

| Key | What it is |
| --- | --- |
| `name` | What the page and the messages to sessions call you |
| `email` | The one Google account that may sign in: a Google Workspace or a gmail.com address |
| `origin` | The web address |
| `checkouts` | The folder of git checkouts that new sessions and the sweeper start in |
| `spec_repo` | The checkout whose `docs/SPEC.md` the spec page edits |
| `skills_repo`, `skills_folder`, `skills_branch` | Your skills: the checkout, their folder in it, and the branch the Skills page pushes edits to |
| `gcloud` | The gcloud whose sign-in the page checks and renews |
| `attach` | The command the page's "Open in iTerm2" link runs, with `{session}` where the session's id goes |

Every key is required. Cockpit stops at start with an error that names a key that is missing or wrong.

The provider/authentication keys shown in the example have backward-compatible defaults: Google sign-in and Claude only. Existing setup files keep working.

Cockpit also needs:

- Claude Code with background sessions (`claude --bg` and `claude agents`);
- the GitHub CLI `gh`, signed in;
- the Slack and Linear connectors in Claude Code, which the sweeper uses to read Slack messages and Linear notifications;
- a Google OAuth client of the type "Web application".

The setup, in short (section 14 of `docs/TECH.md` has the details):

1. Install Cockpit into a venv of its own, so the running service does not change when the checkout changes:
   ```bash
   uv venv --python 3.12 ~/.local/share/cockpit/venv
   uv pip install --reinstall-package cockpit --python ~/.local/share/cockpit/venv/bin/python .
   ln -s ~/.local/share/cockpit/venv/bin/cockpit ~/.local/bin/cockpit
   ```
2. Copy `docs/setup.example.toml` to `~/.config/cockpit/setup.toml`, fill in every key, and make it readable only by you (`chmod 600`).
3. Download the OAuth client's JSON file from the Google Cloud console and save it as `~/.config/cockpit/google-oauth-client.json`, readable only by you (mode 0600). On its first start the server creates two more files in that folder: the token that the `cockpit` command sends with each request, and the key that signs the browser's sign-in cookie.
4. Run `cockpit-server` as a systemd user service named `cockpit.service`. It listens on `127.0.0.1:8790`.
5. Put a reverse proxy with TLS in front of it. On the devbox, Caddy does this.
6. Add the redirect URI `<your web address>/auth/google/callback` to the OAuth client.
7. Add two hooks to `~/.claude/settings.json`, so that permission dialogs reach Cockpit:
   ```json
   "hooks": {
     "PermissionRequest": [{"hooks": [{"type": "command", "command": "cockpit permission ask --as permission-hook", "timeout": 1800}]}],
     "PermissionDenied": [{"hooks": [{"type": "command", "command": "cockpit permission report --as permission-hook", "timeout": 10}]}]
   }
   ```
8. Install the `cockpit` skill: copy or link its folder (see above) to `~/.claude/skills/cockpit`, and do the same for the `writing-style`, `pr-triage` and `manage-skills` skills.

To deploy a change, run the install command from step 1 again, then `systemctl --user restart cockpit`.

## Keyboard navigation

### Vim editing for prompts

Open the **Cockpit (brand) menu → Vim editing**, or use **Cmd+K → Enable Vim editing**. This replaces session prompt and reply fields with [CodeMirror 6](https://codemirror.net/) and its [Vim extension](https://github.com/replit/codemirror-vim). The setting starts off and is saved per browser, with changes synchronized between tabs.

The editor starts in **Normal** mode: `i` enters Insert, `Esc` returns to Normal, and motions, operators, Visual mode, search, undo and redo work as in Vim. The mode appears below the prompt. **Cmd+Enter** (Ctrl+Enter elsewhere) sends from either mode, **Tab** leaves the editor, and **Cmd+K** opens the app switcher. Drafts keep saving, and cursor position, mode and undo history survive a redraw while the composer remains open. Switching Vim editing off preserves the text in an ordinary textarea. Feedback, Add and small form fields keep their existing editing behavior.

To change the editor implementation, edit `frontend/prompt-editor.js`, then run `npm ci && npm run build` in `frontend/`. Commit the generated `src/cockpit/static/prompt-editor.js` and license notices with the source and lockfile. Dependencies are bundled locally; the browser never fetches editor code from a CDN. See [`tests/browser/README.md`](tests/browser/README.md) for the isolated editor checks.

### Navigation shortcuts

Open **Search** in the header or press **Cmd+K** (Ctrl+K on Windows/Linux) to find pages, work, sessions and actions. Type a title or a few matching letters, use arrows to select, then Enter to open. Press **?** for the full shortcut guide on any page.

| Keys | Action |
| --- | --- |
| J / K or ↓ / ↑ | Highlight the next / previous visible row |
| Enter or O | Open the highlighted row |
| R | Reply to the highlighted work/session, or to Next up |
| G then H / B | Go to Cockpit / Board |
| G then S / M / P | Go to Sessions / Messages / Priorities |
| G then U / D / K / R | Go to Usage / Spec / Skills / Briefing |
| A or C | Add work |
| U / F | Update / feedback on part of the page |
| E / X / Z | Done / dismiss / snooze Next up (on Cockpit) |
| Cmd+Enter | Send from the current composer |
| Esc | Close the switcher/help or clear the row highlight |

G shows the available destinations and waits 1.5 seconds for the second key. Single-key commands pause in text fields, during IME composition, in modal dialogs, and while selecting text. Cmd+K works from text fields and restores focus on close. Existing guards for unsent replies and a removed text box still protect Next up actions. The switcher and J/K navigation follow [Linear's command-bar and highlight conventions](https://linear.app/docs/select-issues).

## Development

```bash
uv sync --extra test
.venv/bin/python -m pytest -q -p no:warnings
uvx ruff check src tests
uvx ty@0.0.89 check   # type check src; must pass
```

ty reads `[tool.ty]` in `pyproject.toml`. The findings it reported when it was added are baselined as `# ty: ignore[...]` comments, mostly database and timestamp values that are Optional by type but set where they are used. New code should pass without new ignores; to move to a newer ty, run it, fix or baseline what it adds, and update the pinned version here and in the skill's sweep reference.

On macOS, use a short temporary root for the Unix socket tests, for example `.venv/bin/python -m pytest -q -p no:warnings --basetemp=/tmp/cockpit-tests`.

## How this repo stays current

The copy in this repo is built on one devbox, and every change reaches this repo from there:

- The working checkout is `~/dev/keeper/desk/.claude/worktrees/desk-v1`, on the user's long-lived personal branch, which `git config cockpit.pushBranch` names.
- Agents commit to that branch directly, without pull requests. The server also commits each spec edit made on the page.
- A post-commit hook, `.githooks/post-commit`, pushes every commit on that branch to the branch of the same name here. The checkout turns the hook on with `git config core.hooksPath "$PWD/.githooks"`, run in that checkout. The path is absolute and names this checkout: on 2026-10-11 the relative `.githooks` was rewritten to the main checkout's folder, which has no hook, and commits stopped reaching `main`.
- `main` takes changes through pull requests. A fix or improvement on the personal branch that the team is likely to want goes to `main` as a pull request from a branch off `main`, merged at once; the user's own workflow stays on the personal branch, which merges `main` regularly.
- When a push fails, the hook prints the reason, and the next commit pushes again.

A commit pushed straight to `main` on GitHub makes the hook's pushes fail until the devbox checkout pulls it in.
