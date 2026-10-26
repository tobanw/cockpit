# Cockpit — technical spec

This doc describes Cockpit as built today: its parts, names, rules and numbers. The requirements are in [SPEC.md](SPEC.md) and the reasoning behind the design in [REASONING.md](REASONING.md); git holds the history.

For macOS hosting, localhost authentication and Codex provider behavior, see [LOCAL.md](LOCAL.md).
The deployment and Claude-specific sections below describe the original Google/HTTPS Linux setup.

## 1. Shape

- One Python 3.12 process, `cockpit-server` (`server.main`): FastAPI + uvicorn on `127.0.0.1:8790`, behind Caddy at the setup's `origin` (see 13). At start it tells sessions whose step commands the restart stopped (`commands.interrupted`) and starts eight daemon threads (see 4).
- One SQLite file, `~/.local/share/cockpit/cockpit.db` (see 3).
- The page is static files in `static/`, without build step or framework. `/` serves `index.html`; `/spec`, `/skills`, `/skills/<name>` and `/writing` serve `spec.html`; `/briefing` and `/usage` have their own pages (see 11).
- The CLI `cockpit` (`cli.main`) calls the API with the agent token (see 10). Two more console scripts: `cockpit-attribution-hook` and `cockpit-standing-rules` (see 6).
- The server is the only writer of `docs/SPEC.md` in `spec_repo` and of `<skills_repo>/<skills_folder>/<name>/SKILL.md`; `spec.py` commits each edit and pushes a skill's (see 11); spec commits reach GitHub through the post-commit hook (see 13).
- The `cockpit` skill (user's skills repo) teaches agents the CLI and the sweep.

### Files and setup

`~/.config/cockpit/` (0700) holds `setup.toml`, `token`, `cookie-key` and `google-oauth-client.json`, each 0600. Other paths and `SWEEP_PROMPT` are constants in `config.py`.

`setup.toml` holds what differs between installs (SPEC SCOPE-5): `name`, `email`, `origin`, `checkouts`, `spec_repo`, `skills_repo`, `skills_folder`, `skills_branch`, `gcloud`, `attach` and `timezone`; `docs/setup.example.toml` explains each. `config.setup()` reads it once. All keys are required, no others allowed; paths must be absolute (or start `~/`), `email` contain `@`, `origin` start `https://` without a trailing `/`, `attach` contain `{session}`, `timezone` be a zone name. A failure raises `SetupError` naming the key, and the server does not start. Text naming the user uses `config.user_name()`; the actor `user` and names like `waiting_on_user` stay.

### Modules (`src/cockpit/`)

- `app.py`: routes, API, sign-in, access guard, headers
- `attach.py`: `cockpit attach`, a session in the user's tmux
- `attribution.py`: hook refusing posts whose first line lacks `[Claude Code]`
- `auth.py`: Google sign-in, cookie, token, secret files
- `briefing.py`: the morning briefing
- `cli.py`: the CLI
- `commands.py`: one-press step commands
- `db.py`: schema, migrations, backup
- `delivery.py`: message delivery
- `explain.py`: Claude explains each open call
- `failures.py`: why a message failed
- `gcloud.py`: check and renew the gcloud sign-in
- `github.py`: who opened each item's PR
- `history.py`: an item's history: step versions, session turns, summaries
- `limits.py`: continue sessions the usage limit stopped
- `patterns.py`: events log and its summary
- `permissions.py`: allow rules and reported tool calls
- `questions.py`: a blocked session's question as a step
- `rank.py`: queue order
- `render.py`: safe Markdown
- `server.py`, `config.py`: entry point and loops; paths and setup
- `sessions.py`: live Claude Code sessions
- `sidechat.py`: side chats, questions to a read-only copy of a session
- `spec.py`: block edits of the spec and skills
- `spend.py`: Claude spend per session and skill
- `standing_rules.py`: standing allow rules
- `store.py`: rules over the tables, and the page state
- `sweeper.py`: sweeps and sweeper wake-ups
- `timesheet.py`: the user's time
- `usage.py`: rate-limit windows

## 2. Access

The `guard` middleware in `app.py` names each request's caller: `agent` when `Authorization: Bearer <token>` matches (constant-time), else `user` when the session cookie is valid, else none.

- Public: `/healthz`, `/auth/google`, `/auth/google/callback`, `/auth/sign-out`, `/static/*`. Elsewhere no caller gets a 302 to `/auth/google`, or 401 JSON on `/api/*`.
- A non-GET/HEAD/OPTIONS request from a non-agent, sign-out included, needs `Origin` equal to `origin`, else 403. `SameSite` cannot guard writes: every `*.sslip.io` host is one site.
- An agent write needs `X-Cockpit-As` matching `[a-z0-9-]{1,32}`, else 400; the actor is `agent:<name>`. The user's actor is `user`, the server's own `cockpit`. Rows store it in `updated_by`.

### Browser sign-in (`auth.py`)

OpenID Connect code flow with PKCE (S256), scope `openid email`, admitting only the setup's `email`.

- `GET /auth/google` redirects to Google with `state`, `code_challenge`, `login_hint` and `hd` (the email's domain; left out for gmail.com and googlemail.com), and sets `__Host-cockpit_sign_in` = `<state>.<verifier>` for 10 minutes.
- `GET /auth/google/callback`: an `error`, a missing or wrong state, or no code gives 400. Else it exchanges the code with secret and verifier at Google's token endpoint (15 s; failure 502) and decodes the ID token without a signature check (it came over TLS). `auth.admitted` requires `iss` Google, `aud` the client id, unexpired `exp`, `email_verified`, `hd` equal to the email's Workspace domain (absent for a personal account), and `email` equal ignoring case; else a 403 page naming the account.
- Success sets `__Host-cockpit_session` = `<expires>.<HMAC-SHA256 of email and expiry>`, 30 days, `Path=/; Secure; HttpOnly; SameSite=Lax`. It is stateless: a new setup email or a replaced `cookie-key` signs all browsers out; `POST /auth/sign-out` clears it in one browser.
- `read_or_create_secret` creates `token` and `cookie-key` on first start, refusing a file open to group or others or under 32 characters; a separate key keeps token holders from forging cookies. The OAuth client ("Web application") has redirect URI `<origin>/auth/google/callback`.

### Who may do what

Both callers read everything, write items and steps, run sweeps, edit the spec, put briefings, add images and dismiss messages. Beyond that:

- `user_only` routes (403 for agents): Add, a step's hand-off, Run, Allow and timers, goals, permission rules and answers, a message's send-now, release and restore, session restart, gcloud sign-in, feedback, Full sweep now, Update, presence, skill edits (9 marks each).
- `session_only` routes (403 for the browser): withdraw, withdraw-all, propose on a permission request; it must be the sending `session_id`'s (agents share one token, so this catches mistakes only).
- `store.py`: `reopen`, `snooze` and `take` are the user's (`USER_ACTIONS`); agents `done`, `dismiss`, `withdraw`, `yield`, `return` (`AGENT_ACTIONS`; limits in 7). An agent retries only its own messages and removes only its own images. Item fields the user set (`priority`, `goal_id`, `blocks`, `archived`, and the summary of an item the user added) are listed in `user_fields`; agent upserts leave them and return them in `kept`, except an agent's summary on an item whose summary is the user's, which goes to `agent_summary` (VIEW-16).
- An agent message with a line matching `store.FORGED_HEADER` (`message from … via cockpit`, or `message from cockpit itself`) is refused (400). Agent-written text that Cockpit itself forwards inside a message (a step's ask and body and an item's title and links in the context `delivery.compose` appends, a command's output) goes through `store.defused`, which puts `[quoted] ` before such a line.

### Headers

All responses: `Content-Security-Policy: default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`, `nosniff`, `Referrer-Policy: no-referrer`. `/api/*` is `no-store`, item images `private, max-age=31536000, immutable`; pages `no-cache`. The main page names each of its `/static/` files with a tag of the server process (`?v=<build_version>-<random>`, made at start); a request with the current tag is `public, max-age=31536000, immutable`, any other `/static/*` request `no-cache`, so a reload asks for no file it has and each restart changes every name (UI-39). The random part covers a deploy, which installs the new files before the restart: the old process may serve them under its tag, which no later page asks for. `static/boot.js`, loaded before the stylesheets, asks for `/api/state` and `/api/permissions` at once; `app.js` takes each answer once for its first drawing (`bootOr`). A shared page (`/pages/<id>`) has its own policy, `app.PAGE_CSP` (a sandbox without same origin); `/pages/<id>/figure`, the same page as a figure in a step, has `app.FIGURE_CSP`, which differs only in `frame-ancestors 'self'`, and ends with `app.FIGURE_SIZE_SCRIPT`, which posts the height of the page's content (not of its body box) to Cockpit's page when it changes, measured on resize and twice a second.

## 3. Data model

One SQLite file, `~/.local/share/cockpit/cockpit.db` (`config.DB_PATH`). Schema, migrations and row helpers are in `db.py`.

### Conventions

- **Connections.** `db.connect` opens one connection per request or worker thread: autocommit (`isolation_level=None`), WAL, `foreign_keys = ON`, busy timeout 10 s, `check_same_thread=False` (FastAPI opens and closes a request's connection on different threadpool threads). Multi-statement writes use `with db.transaction(conn)` (`BEGIN IMMEDIATE`). A transaction holds the write lock from its start, and SQLite gives a freed lock to whichever waiter polls first, so a loop of transactions that each read for a while can starve the other writers past the busy timeout: keep reads and other slow work outside the transaction. The startup history backfill did so until 22 Oct 2026, and every start logged "database is locked" from three workers.
- **Errors.** `sqlite3.IntegrityError` becomes HTTP 400 with SQLite's message; `sqlite3.OperationalError` becomes 503 and an error log.
- **Times** are ISO 8601 UTC strings `YYYY-MM-DDTHH:MM:SSZ` (`db.now_iso`), so they compare as strings. API input must carry an offset and is converted to UTC (`app._utc_time`); `pinged_at` and `touched_at` more than 5 minutes ahead (`CLOCK_SKEW_MINUTES`) are refused.
- **JSON columns** (`db.JSON_COLUMNS`): `waiting_on, sessions, links, user_fields, details, reasons, data, tool_input, answers, command, permission, once_rules, asked_by, earlier_call, explanation`. `db.row`/`db.rows` decode them. Lists default to `[]`, optional objects to `null`.
- **Actors** (`updated_by`, `author`, `actor`, ...) are `user`, `agent:<name>` or `cockpit`.

### Work: items and steps

**items**: one piece of work or one thing to answer.

| column | meaning |
| --- | --- |
| key | unique source key, matched by upserts. API pattern: `gh:<owner/repo>#<n>`, `linear:<id>`, `slack:<channel>/<ts>`, `session:<uuid>`, `note:<slug>`, or `todo-<id>` for an item the user added with Add |
| title, summary, project | title at most 300 characters (`TITLE_CHARS`); an agent's put that sends a title is refused past 5 words or 40 characters (`AGENT_TITLE_WORDS`, `AGENT_TITLE_CHARS`, SESSION-3), also when it resends an older long title; the user's and Cockpit's own titles are not checked; summary is one line on where it stands |
| stage | `planning, building, review, dev, staging, prod, done` or null |
| waiting_on | list of `{kind: agent\|bot\|person\|release, who}`; an agent's write naming the user as a person (their name as the first word, or "you", "user", "the user", "me") is refused with a message to put a step instead (`check_agent_waiting`, STATE-1) |
| priority | `urgent, high, normal, low` |
| goal_id | → goals, null when none; naming a missing or dropped goal is 400 |
| blocks | whose goal it blocks, in words |
| sessions | session UUIDs; the first is the primary session |
| links | list of `{label, url}` |
| pinged_at, touched_at | last ping of the user about it; when the user last worked on it |
| seen_at, set_aside | when the user last saw it on the page (SPEC RANK-14): any user event on the item (`patterns.record` calls `mark_seen`) or a timer start on one of its steps; null until then. `set_aside` 1 when that look snoozed a step or lowered the item's priority, which ends its unseen rise and effort bonus; the migration fills both from past user events and timer spans |
| archived, todo | 0/1; `todo` 1 marks a plain to-do: an item the user added with Add, or one an agent marked with `todo: true` on a put (CONTROL-16); the page shows a To-do chip |
| pinned_at | when the user pinned it (CONTROL-13), null when not pinned; set through `pinned: true\|false` on an upsert, which only the user may send (403 otherwise); a re-pin keeps the first time. A pinned item stays in the page state after its 7 days done |
| user_fields | fields the user set on the page (`USER_ITEM_FIELDS`: priority, goal_id, blocks, archived; plus summary on a `todo` item). Agent upserts leave them unchanged and report them as `kept` |
| agent_summary | the owning session's latest status on an item whose summary is the user's (VIEW-16): an agent's `summary` on such an item lands here. The closed row and the Pinned list show it in place of the user's words; the open row shows the user's words, then it under "Latest from the session". `''` until an agent writes one |

**steps**: what the user needs to do now on an item. Unique on `(item_id, need)`; upserts match on it.

| column | meaning |
| --- | --- |
| need | stable name, e.g. `reply:<ts>`, `review:<sha>`; a closed step stays closed, so a recurring ask carries a qualifier |
| session_id | session that gets the user's answer when it is not the item's primary one |
| ask, why, body | visible-character limits 120/160/1,800 (`TEXT_LIMITS`); quoted `>` lines are exempt. The Markdown source has its own caps, links and quotes included: 300 characters for ask and why, 20,000 for body, draft and each details body (`StepPut` in app.py), so an ask whose link is longer than about 250 characters is refused though its visible text is short (CODEX-67). The body and each details section may show figures (NEXT-17): `![words](page:N)` draws the item's shared page N in a sandboxed frame (`render.step_markdown_html`) that takes the height the page reports (80–900 px), and `![words](image:N)` draws item image N; a put refuses a figure that is not on the step's item. The page keeps a figure's frame loaded through redraws (`parkFigures`, `placeFigures` in app.js) until the page is updated, as the frame's address carries the page's `revision` (one more on every update), and a step card's image strip leaves out the images its text shows |
| details | at most 3 `{title, body}` sections (`DETAILS_LIMIT`), body ≤ 2,500 (`DETAIL_CHARS`) |
| draft | Markdown draft reply or comment |
| answers | up to 4 one-click replies `{text, closes}`, text ≤ 80 characters; a closing answer (`closes` true) completes the item (CONTROL-15); a put may send plain strings. A step whose need starts with `merge` or `approve` (`ACTION_NEED`) needs at least one answer that does not close, the action itself ("Merge it"): a put that creates it, brings it back from withdrawn or sends `answers` is refused without one (NEXT-21). A step whose need starts with `merge` (`MERGE_NEED`) has no closing answer: the session follows the merged change through dev, staging and prod, so "I merged it on GitHub" hands the step to it; a put that sends a closing answer on one is refused (feedback 243) |
| command | `{run, cwd}` only the user may run (Run), or null |
| permission | `{list: allow\|auto, rule}` the session needs (Allow), or null |
| score, reasons | 0–100 (default 50) and chip labels, set by the sweeper |
| size, progress | `small, medium, large` (the user's part) and 0–100 (the item's work done), or null (NEXT-35); the step's session sets both, the sweeper fills in what is missing; the page draws a bar only when both are set |
| status | `open, done, dismissed`; `closed_at` when closed |
| snoozed_until | null when not snoozed |
| withdrawn_at | set when an agent withdrew the step; the row keeps its id |
| queued_at | when it took one of the user's four places; null while "ready next" |
| taken_at | when the user took it to the top (NEXT-36); it leads the queue while `taken_at = queued_at` (`rank.taken`) |
| handoff_message_id | → messages; the message that handed it to an agent |
| prepared_by, prepared_at | agent that last wrote its text, and when |
| checked_at, checked_by, check_note | last check against live state |

An open step is `status = 'open' AND withdrawn_at IS NULL` (`store.OPEN`). Places, withdraw, yield and hand-off: see 7.

**item_images**: `id` (AUTOINCREMENT, never reused: the page caches by URL), `item_id` (cascade), `content_type` (CHECK: png, jpeg, gif, webp; the first bytes must match), `size`, `content` BLOB, `created_at`, `added_by`. At most 10 MB each (`IMAGE_MAX_BYTES`) and 10 per item (`ITEM_IMAGES_MAX`). An agent may remove only images it added (403).

**closures**: one row per close by anyone but the user: `kind` (`step`/`item`), `ref_id`, `item_id` (cascade), `action` (`done, dismissed, archived, stage done`), `closed_by`, `closed_at`, `note`. The Closed group reads it (11).

**held_changes**: an agent's write to the step the user is on, waiting until its timer stops (7): `step_id` (cascade), `kind` (`step_put`, `step_action`, `item_put`), `actor`, `data` (JSON: the put's fields, or `{action, body}`), `created_at`.

**item_finishes**: each Task done or Close item of the user's (CONTROL-15): `item_id` (cascade), `step_id`, `how` (`complete`, `close`), `reason` (Close item's), `message_id` (the closing answer or Cockpit's message that told the session), `before_fields` (the item's stage, waiting list, archive and user fields before), `closed_steps` (each step the finish closed: its id, `queued_at`, `withdrawn_at` and `handoff_message_id` before; a finish from before 16 Oct afternoon kept only the ids), `at`, `reopened_at` (Undo). A message that carries a closing answer has `completes` 1.

**goals**: the user's ordered goal list: `text`, `position` (1 = most important, among goals not dropped), `created_at`, `paused_at`, `dropped_at`. Dropped rows stay, for Undo.

### Messages, permissions, sessions

**messages**: one message to a session. `author`; `item_id`, `step_id` (context); `session_id`, or `new_cwd` + `new_name` for a new session; `text`; `state` (`queued, sending, sent, failed`); `via` (`socket, resume, new`); `detail` (delivery note or error); `created_at`, `sent_at`; `dismissed_at/by`, `dismiss_reason` (a note on a failed message; `state` keeps how delivery ended); `as_prompt` (1 for the user's own message, delivered as a prompt); `waits_since` (when it first found the session mid-turn); `step_ask` (the step's ask when written); `hands_off` (1 when it handed its step over); `take_back_until` (hold for Take back, null once released). Delivery is in 5.

**permission_requests**: tool calls the user's hooks report. `kind` (`denied` by auto mode, `asked` by a dialog); `state` (`open, allowed, denied, dismissed, answered, expired, withdrawn`); `session_id, cwd, tool_name, tool_input, tool_use_id` (empty for a dialog); `reason`; `count` (repeats of the same denial); `created_at, last_at, resolved_at`; `rule`, `rule_list` (`allow`/`auto`) of the allow; `message_id`; `proposed_sentence`; `rule_once`, `rule_expires_at`, `rule_ended_at`, `once_rules` (allow-once state); `user_active_at`, `withdrawn_at`; `asked_by` (`{author, at, text}`), `earlier_call`, `explanation` (`{heading, plain, sentence, moved_on, count}`, without `heading` before PERM-22 went out on 2026-10-23, `{plain, sentence}` before that day, `{short, changes, where, how_much, why, undo}` before 2026-10-12, or `{error, failed_at}`: the card's sentence on why it failed, retried `explain.RETRY_MINUTES` after `failed_at`). Behaviour in 6.

**command_runs**: each Run: `step_id` (cascade), `session_id`, `command_text`, `cwd`, `started_at`, `finished_at` (null while running), `exit_code` (null when it did not finish), `output`, `result_message_id`.

**side_chats**: one question in an item's side chat (SPEC MSG-11). `item_id` (cascade), `session_id` (the session copied); `question`; `answer` (Markdown) or `error`; `state` (`asking, answered, failed`); `asked_at`, `answered_at`; `usage` (the copy's own token use from `claude -p`'s `usage`; its `total_cost_usd` counts the whole session it started from); `sent_message_id` (the message that sent the question on to the session, null until the user did). Behaviour in 5.

**session_archives**: one row per Archive the user pressed on a session's last open step: `session_id, step_id, message_id` (null for a stopped session), `asked_at, stopped_at, failure, cancelled_at, revived_at`. Pending while the last four are empty (`store.ARCHIVE_PENDING`); at most one pending per session.

### Tracking, sweeper and other state

- **events**: append-only log `at, actor, kind, item_id, step_id, need, data`, written by `patterns.record`. Kinds: `step.<action>` plus `step.created/updated/checked/command_finished` (data: source prefix of the item key, score, minutes open), `item.added/edited/image_added/image_removed`, `goal.*`, `feedback.added`, `message.sent/failed/dismissed/restored`, `permission.*`, `session.archived/archive_cancelled/archive_failed/stopped`, `sweep.requested/started/finished/paused/resumed`. New events wake the sweeper except `sweeper.QUIET_KINDS` (7).
- **time_spans**: the user's timer on a step: `step_id` (cascade), `started_at`, `ended_at` and `ended_by` (null together while running; `pause, switch, hand_off, ran, allowed, done, dismiss, withdraw, snooze, away, corrected`), `away_kept_until`. A partial unique index allows one running span. See 8.
- **input_minutes**: `minute` (`YYYY-MM-DDTHH:MM`, UTC), each minute with the user's input on a page (8).
- **feedback**: the user's comments: `step_id, item_id, text, target` (`""`, `spec:<part>`, `skill:<name>:<part>`, `page:<element>`), `quote`, `seconds` (writing time, nullable), `created_at, read_at`.
- **writing_examples** (FEEDBACK-8): writing the user marked as good: `kind` (`step`, `page`, `part`), `title`, `target` (`step:N`, `page:/pages/N`, or the feedback pick's `page:` target), `text` and `format` (`markdown` for a step, `html` for a page, `text` for a part), `note` (the user's why), `step_id`, `item_id`, `page_id` (each SET NULL), `session_id`, `session_name`, `written_by` (the agent that put the step's text or added the page; a step's title, text, writer and time come from its newest `step_versions` row, so they belong to one version), `skills`, `created_at`. The text is a copy, so a later rewrite of the step or page leaves the example as marked. The session is the one the picked message names (a session's reply in a step's history carries its session as `data-session`, and each history line is a part of its own in `PICKABLE`), else the step's `session_id`, else the item's primary session. A part keeps the whole passage, up to 20,000 characters (feedback's quote stops at 2,000). `skills` (feedback 283) lists the skills the writing session had loaded when it wrote the text, each `{name, folder, version, loaded_at}`, from `sessions.skills_loaded`: it reads the session's transcript up to the step's last text or the page's last change (now, for a message or a tab's words) and parses only the lines that hold a skill's base directory, a Skill tool load or the `invoked_skills` list Claude Code carries over a compaction (a carried skill keeps its earlier load). `version` is the skill folder's last git commit before the load, else `md5:` and the start of the MD5 of the loaded text (with any arguments). A session with no transcript here (Codex) records none. The read runs before the insert's transaction: a 400 MB transcript takes about 2 s warm and 8 s cold.
- **briefings**: one per `day` (unique, user's timezone): `since, until` (UTC window), `body` (Markdown), `created_by, created_at, updated_at`. A second put the same day replaces the body (7).
- **pull_authors**: per PR, asked once: `ref` (`owner/repo#n`), `pull` (0 for an issue), `author`, `mine` (1 when the user opened it), `checked_at` (`github.py`).
- **kv** (`key`, JSON `value`; `db.kv_get`/`kv_set`): `last_sweep` `{id, by, started_at, finished_at, summary, error}`; `sweep_launch` `{message_id, kind: sweep|check, step_ids}`; `sweep_launched_at` (the latest sweep launch, which a check's launch leaves; `wake_due`'s gap on a quiet board counts from it); `sweep_seen_event` (last event id the sweeper saw); `sweeps_paused` `{at, away_since}` or null; `user_seen` and `user_input` (last board fetch and last input, each written at most once a minute); `input_minutes_since`; `gcloud` `{ok, error, checked_at, since, signed_in_at}`; `briefing_launch` `{day, since, until, message_id}`; `briefing_read` (highest briefing id opened); `team` (the people the briefing follows, in the user's words; "" for no one, absent until the page asked); `in_progress` `{entries: [{item_id, line}], by, at}`, the sweeper's list for the sidebar's In progress (VIEW-17), replaced whole by `cockpit progress put` (`PUT /api/in-progress`: at most `IN_PROGRESS_MAX` 5 entries on distinct open items, each line one line of at most 90 chars). The state's `in_progress` leaves out entries whose item is since done, archived or waiting on the user (ball `you`).

- **step_versions**: each text an agent or the user put on a step: `step_id` (cascade), `at`, `actor`, and the step's `ask, why, body, details, draft, answers, command, permission` as they stood. `store.upsert_step` calls `history.record_version`, which adds a row only when one of these differs from the last version; a score or rank change adds none. Migration 39 seeded one version per existing step.
- **session_turns**: each turn a session ended: `session_id, started_at, ended_at` (unique together), `reply` (the text the turn ended with, at most `history.REPLY_CHARS`, 20,000 characters; a longer one ends in a note where it was cut). `history.read_turns` reads transcripts from **transcript_reads** (`path`, `session_id`, `offset`: the byte after the last turn read), so each pass reads only what was added.
- **summaries**: a one-sentence summary per long text, by `ref` (`message:<id>`, `version:<id>`, `turn:<id>`), and an item's story by `story:<item>:<hash of what Claude read>`, one line per turn of the work, each starting with its UTC time ("2026-10-17 09:41: …", `history.STORY_LINE`; the page shows the age): `at, text, summary, failed` (the error after `history.ATTEMPTS` tries), `asked_at, made_at`. A row is added when the history first shows a text longer than `history.SHORT_CHARS`; the `item-history` loop fills it (4).

### Migrations

`db.MIGRATIONS` is an ordered list of SQL scripts; `PRAGMA user_version` holds how many have run. `app.create_app` calls `db.migrate` at startup, which runs each pending script in its own transaction and sets `user_version`. Foreign keys are switched off around the run (the pragma has no effect inside a transaction), so a script that rebuilds a table does not cascade the drop into referencing rows; `PRAGMA foreign_key_check` runs before each commit, and a broken reference rolls that migration back and stops startup with `MigrationError`.

To change the schema, append a script; scripts that have run stay as they are. Changing a CHECK needs a rebuild (`new_<table>`, copy, drop, rename, recreate indexes). A new JSON column goes into `db.JSON_COLUMNS`.

### Backups

A `backup` thread calls `server.backup_once` at startup and every 24 h: it copies the database with SQLite's online backup API (`db.backup`) to `~/.local/share/cockpit/backups/cockpit-<UTC date>.db` (one file per day, overwritten within the day) and deletes files older than 14 days (`config.BACKUP_KEEP_DAYS`). A failure logs an error and the loop continues.

## 4. Server loops

`server.main` builds the app (`create_app` migrates and runs `delivery.mark_interrupted` and `sidechat.mark_interrupted`, see 5, and `codex_agent.mark_interrupted`, which fails the Codex turns a restart cut off), runs `end_interrupted_runs` (see 5), starts eight daemon threads and serves with uvicorn. Each loop opens its own connection per round and logs exceptions without stopping.

| Thread | Every | Does |
|---|---|---|
| `backup` | 24 h | `db.backup` to `BACKUP_DIR/cockpit-YYYY-MM-DD.db`, deletes copies older than 14 days |
| `sweeper-wake` | 30 s (`sweeper.WAKE_POLL_SECONDS`) | the wake loop, below |
| `gcloud-check` | 10 min | `gcloud.check` (forced token refresh) into kv (see 11) |
| `pull-authors` | 60 s | `github.check_once`: who opened each open item's PR, into `pull_authors`; failures retried after 1 h |
| `explain-calls` | at once while calls wait, else 5 s | `explain.explain_next` (see 6) |
| `claude-spend` | 60 s | `SpendIndex.refresh` (see 8) |
| `codex-update` | 24 h (`updates.CHECK_SECONDS`) | `updates.update_codex` (SESSION-15): `npm view @openai/codex time`, then `npm install --global` of the newest release out for 3 days (`updates.MIN_AGE`, npm 10 lacks `min-release-age`) when it is newer than the installed CLI. Claude Code and Codex's app-server update themselves |
| `item-turns` | 10 s (`history.TURNS_SECONDS`) | `history.read_all_turns` (new turns from every transcript), on its own so a reply is not held up behind summaries (feedback 251) |
| `item-history` | 60 s (`history.PASS_SECONDS`) | once per start `history.backfill` (every item with a user message since `history.SINCE`); then `history.summarize_next` until none wait: one `claude -p --model haiku` run per text, with no tools, settings, MCP servers or transcript, in `DATA_DIR/summaries` |

A wake-loop round, starting at startup:

1. `permissions.expire_once`, `permissions.finish_withdrawals` (see 6).
2. `briefing.launch_once` (see 7).
3. Unless the session listing failed (`SessionCache.failed`): `questions.sync`, `limits.sync`, `delivery.waiting_due`, `delivery.archives_due`, `delivery.stops_due` (see 5).
4. `delivery.take_back_due` (see 5), `store.release_held` (see 7), then `store.fill_queue` (see 7).
5. `sweeper.pause_once`, else `wake_once`, else `check_once`, else `fill_once` (see 7).

Messages from 3–4, archives and idle stops (`server.stop_idle`) run on threads of their own, started once the round's connection closes, also when a later part of the round failed; the sweeper's message in the loop thread. Delivery after an API call runs in FastAPI `BackgroundTasks`.

## 5. Sessions, messages and delivery

### Session listing (`sessions.py`)

`list_sessions` runs `claude agents --json --all` (30 s timeout) and reads each `~/.claude/jobs/<short id>/state.json` (missing is normal; unreadable adds a banner warning). Every `claude` call goes through `claude_command`, which prefixes `systemd-run --user --scope --collect --quiet --`, so the Claude daemon lives outside `cockpit.service`'s cgroup and survives a Cockpit restart.

`Session` holds `id` (short), `session_id` (UUID), `name`, `state` (`working|blocked|done|stopped|failed`), `pid`, `status` (`busy|idle`), and from the job file `tempo` (`active|idle|blocked`), `job_state`, `detail`, `needs`, `intent`, `updated_at`, `links`, `in_flight` (the job file's running background kinds: `local_bash`, `local_agent`, `session_cron`, …). Derived:

- `working_now`: state `working`, tempo `active` or empty.
- `waits_on_dialog`: alive, job_state `working`, tempo `blocked` (a dialog in its terminal, opened at `updated_at`).
- `turn_over`: alive, status `idle`, state `done` or `blocked`, not at a dialog.
- `asks_user`: alive, job_state `blocked`.
- `runs_subagent`: `local_agent` in `in_flight`.

`turn_ended(uuid)` reads the transcript: the turn is over when the newest prompt, reply or tool result is Claude Code's `turn_duration` note or a reply with `stop_reason` `end_turn`. The job file cannot tell, since its state follows the wording of the last reply.

`SessionCache` shares one listing for 10 s. A `get()` after that answers with the last listing at once and starts the next one in a background thread (a listing takes 4 to 14 s on a busy devbox, UI-39); only the first `get()` and the first after `invalidate()` wait for a listing. A failed listing keeps the last one and sets `failed`. Delivery uses `find_session`, which skips the cache. Transcripts (`~/.claude/projects/*/<uuid>.jsonl`) are read from the end: `last_message` (last 1 MB), `limit_stop` (last assistant entry has `"error": "rate_limit"`), and for 6 `last_instruction`, `calls_before`, `transcript_before` (widening ×4 up to 16 MB).

### Messages

`store.create_message` records a `queued` row by `user`, `agent:<name>` or `cockpit`. The page sends the target it shows (`session_id` or `new_cwd`); otherwise `store.target_session` takes the step's `session_id`, else the item's first session. `new_cwd` must be in `store.checkouts`. Agent text with a line like a sender header (`FORGED_HEADER`) is refused. `as_prompt` is 1 for the user. States: `queued → sending → sent | failed`.

### Delivery (`Deliverer._send`)

Under a lock per session (or per `new:<cwd>`): claim (`UPDATE … SET state='sending' WHERE state='queued' AND take_back_until IS NULL`); for the user, also claim the user's other waiting messages to that session and join them oldest first into one prompt (`compose_batch`); look the session up fresh; then:

| Case | Action (`via`) |
|---|---|
| new | `claude --bg --model opus --effort high --name <name> <text>` in `new_cwd`; maps `backgrounded · <short id>` to a UUID, every 2 s up to 30 s (`new`) |
| no such session | `failed` |
| live, agent or Cockpit | one line `{"type":"user","message":{"role":"user","content":…}}` to `<SOCKETS_DIR>/<pid>.sock` (`socket`) |
| live, the user, `turn_over` | stop, resume (`resume`) |
| live, the user, `asks_user`, or turn ended with only a background command or scheduled prompt running (`background_only`: `turn_ended` and no subagent) | stop, resume, append `AFTER_TURN` |
| live, the user, waited 15 min | stop, resume, append `CUT_SHORT` |
| live, the user, mid-turn | back to `queued` with `waits_since` |
| stopped | `claude --bg --resume <uuid> <text>` in its cwd, no other flags; waits ≤30 s for the process (`resume`) |

Claude records a socket line as a peer's turn and a `--bg` prompt as the user's, so the user's words reach a live session by stop-and-resume (SPEC MSG-3). A resume with extra flags starts a copy; output naming another short id fails with Claude's `note:` lines. `_stop` runs `claude stop`, polls until the pid is gone (≤30 s), then waits 5 s. Before each `--bg`, `trust_checkout` gives the git checkout a trusted entry in `~/.claude.json`, else Claude refuses "Workspace not trusted". After a send: `message.sent` event, the user's message sets the item's `touched_at`, a new session goes first in the item's `sessions`.

`compose` prepends a sender line (`Message from <name> via Cockpit:`, `Message from Cockpit itself (automatic, …):`, `Message from agent <name> via Cockpit (another agent, not <name>):`) and, for a step, a `Cockpit context:` block: step and item, the ask when written (`step_ask`) and now, body and links for a new session, and what to do with the step (close, return, or leave it).

### Waiting, Send now, Take back

- `waiting_due` sends, per session, the oldest waiting message once the session left the listing, stopped, has `turn_over`, `asks_user` or `background_only`, or the message waited 15 min (`WAIT_LIMIT`) since it reached the front (SPEC MSG-7).
- Send now (`deliverer.restart`) stops the session at once and resumes it, appending `CUT_SHORT` mid-turn and `AFTER_TURN` when the turn had ended.
- A hand-off sets `take_back_until` = now + 60 s (SPEC MSG-8); the page's `release` or `take_back_due` frees it. Take back while queued sets it aside unsent, and the user's `return` answers with the step plus `stopped` (it set the message aside before it went) and `unsent` (the text of a stopped message of the user's own, else null), both read inside the return's transaction. The page puts that text, and any words in an open Add more box, back in the step's reply box, opens the step and the box, drops the failed receipt and says so in its notice; a failed message the user set aside shows no receipt in any tab (feedback 244). Run and Allow hand-offs go at once.
- While a step of an item is with an agent, an agent's put of a new step on that item is 409 (`store.refuse_answer_elsewhere`, called from `POST /api/steps`; SPEC NEXT-37): the answer, and any decision that follows, goes on the handed step, by a put on its need and a `return`, or the agent closes that step first. The user's puts, a put on an open need of the item, Cockpit's own puts and the finish step an item put asks for are not checked. The hint names the step handed to the put's `session_id`, else every handed step of the item, and offers closing only on a step that is not a finish step (an agent's Done on a handed finish step returns it). An agent's return of a finish step the user handed it with a message (`return`, or the Done, Dismiss or item close that returns it) is 400 without a `note` saying what came of that message (`store._require_done_note`, CONTROL-15, feedback 324); the refusal quotes the message and says to keep the step, rewritten as what is left and who holds it, while part of it is pending. An agent's withdraw of such a step is 403 with the same text, as a withdraw and a new put would bring it back with no note. The note is the step's check note, as an agent's note on any return is. A session that stops to ask while it holds a handed step whose message reached it gets its question on that step, which goes back to the user (`questions._ask_on`), instead of a new question step, also while another step covers the session. The question replaces the step's answers, Run, Allow, draft and details and names the session that asks; every step that takes a question takes its need (`question:<uuid>:<updated_at>`), so the poll weighs it like any question step, and a finish step that takes one stops being a finish step. Such a step stays while the session asks that question, also when another step names the session. A session that stops to ask again asks its new question on its open question step in place (`questions._ask_in_place`, which `_ask_on` shares), so the step keeps its place and history and nothing closes, also not into an item's finish step; when a step the user handed the session holds the question instead, the old question step closes. Each question step is weighed in one transaction on a fresh read (`questions._weigh`), and a step the user took back or handed on since the poll read it is left as it is; one the store refuses is logged and the poll goes on. A step the user's timer runs on keeps its question until they pause it. A question step the user handed to an agent is left to that agent, and `questions._put` reads which sessions are covered in the transaction of its put, before it picks the question's item, so a question just put back on a handed step covers the other sessions of its item in the same poll, and a covered session gets no `session:` item.
- Add more on that notice (SPEC MSG-10) opens a box in it; the notice waits while the box is open. `store.add_follow_up` appends the text to the first message (a blank line between) while it is still queued, so the session reads both as one prompt; once it went, the text goes as a new message to the same session (a new session's first message: the session it started), which delivery keeps behind the first. While the box is open the page calls `POST /api/messages/{id}/hold` every 20 s (`FOLLOW_HOLD_MS`), which starts the message's wait for Take back again (`store.hold_message`), so the first message waits for the follow-up; a joined follow-up starts it again too. The page stops asking once the notice went (Take back, another notice) or the box closed. Delivery reads each message again once it has claimed it, the ones that waited and go in the same prompt too (`_claim_waiting`), so text joined meanwhile goes with it. When the first message is starting a new session (delivery claimed it, so it no longer takes text), the follow-up waits for that start (`Deliverer.wait_for_start`) and then goes to the new session; when the first never reached a session, `add_follow_up` refuses it (409) and the page keeps the words in the error's tooltip.

### Side chats (`sidechat.py`, SPEC MSG-11)

A question about an item's work that leaves its session alone. `POST /api/items/{id}/side-chat` records the question (`asking`) and starts a thread (`side-chat-N`) that runs `ask_copy`: `claude -p --resume <session> --fork-session --no-session-persistence` on the session's own account, in its cwd, with the model of its last assistant entry (`sessions.last_model`), so the copy reads the session's prompt cache. The prompt (`prompt`) says the user asks from a side chat, the session does not see it, and the copy changes nothing; it carries the earlier answered exchanges of the same item and session, newest first up to 20,000 characters (`EARLIER_CHARS`), then the question. The copy runs with `--setting-sources ""` and `--strict-mcp-config` (no hooks, so no permission cards reach the page, and no MCP tools), `--permission-mode dontAsk` with no tool allowed, and the secret files denied (`SECRET_FILES`): only what Claude Code allows without asking goes through, which is reading files under the session's folder and the shell commands on Claude Code's own read-only list (such as `git log`); writes, other commands and reads elsewhere are refused. A shell allow list by command prefix is not read-only (`rg --pre` runs a program, `git log --output` writes), so the copy has none. A session that works in the home folder, or above it, has no side chat, since its copy could read every credential there. Text the session already holds, secrets included, can still reach an answer. It keeps no transcript, so its use is missing from the spend index; the row keeps its `usage`. The thread stores the answer or the error (10 min timeout, `TIMEOUT_SECONDS`; `timeout` also ends a copy that a Cockpit restart left running in its own scope). A restart fails the questions still `asking` (`mark_interrupted`). `POST /api/side-chats/{id}/send` sends the question on to the session as the user's own message (normal delivery, so it waits for the turn), once; a message that did not arrive shows so and goes again with its own Retry. The page keeps each draft's "To" choice (`cockpit.draft-targets`) with the draft; a send that Cockpit refuses, also one a reloaded page sends from the outbox (errors.js), puts the choice back with the words unless the user chose again since. It toasts when an answer arrives. Claude sessions only.

### Failures

Cockpit never resends on its own.

- Nothing reached Claude (connect refused, non-zero exit, unknown session, cwd gone, a copy): `failed` with the reason.
- Claude may have it (write broke off, 60 s timeout, signal, process never showed): `Delivery uncertain: … Check the session before retrying.`
- New session without a found UUID: `sent`; the item shows in `store.unlinked_warnings`.
- At startup `mark_interrupted` fails `sending` (uncertain) and `queued` messages that wait for neither turn nor Take back.
- Retry: `failed → queued` atomically, agents only their own, not while dismissed. Dismiss (agents give a one-line reason) sets `dismissed_*` on a failed message, or turns a waiting one into failed "Not sent"; restore is the user's. Each failure records a `message.failed` event.
- `failures.failure_reason` and `store.failure_sentence` word the failure for the page.

### Dialogs, questions, limits

- A session at a dialog reads socket messages only once it is answered (`behind_dialog`). Restart (`/api/sessions/{uuid}/restart`, SPEC PERM-8) queues `store.restart_message` (the reason plus messages sent behind the dialog) and runs `deliverer.restart`. For `ANSWER_SETTLE_SECONDS` (120) after the user answers a dialog, `permissions.just_answered` keeps the session out of `waiting_sessions` while the listing still shows it at that dialog; a Restart refused because no dialog waits (409) drops the card on the page.
- `questions.sync`: a blocked session not at a dialog, not the sweep's, whose last prose line ends in `?` or that says `needs input:` asks the user. With no open step covering it (by `session_id` or its item), it gets a step by `cockpit`: on its item, else a new `session:<uuid>` item; need `question:<uuid>:<updated_at>`; ask from `needs` (120 chars); body = its last message quoted; score 70. It closes when the session stops asking or another open step names it: done if the user messaged on it, else withdrawn unless pinned, snoozed or the user is on it. There is no stop hook; the listing is the source.
- `limits.sync` (SPEC SESSION-8): sessions `blocked` on, or `stopped` after, a `limit_stop` from the last week (`LONGEST_WAIT`) that no message followed get one Cockpit message to continue once `usage_back` finds Claude's newest answer to a session on the same account after the stop went through (`sessions.last_answer`), every used-up window in `~/.claude/rate-limits.json` reset, or the reset time the stop names passed. A record's `captured_at` alone is no sign: the status line writes it again with the last numbers whenever it runs, also after the limit stopped the turn. Cockpit closing an idle session leaves it `stopped`, and it still waits (2026-10-24: five sessions waited past their reset that way); a `stopped` session the user archived, or an agent closed, after the stop does not (`ended_on_purpose`). An agent's close of a session that is already stopped records `session.closed` too (`Deliverer.close`, `_record_closed`), so that close counts; it is refused (409) while a step open on Cockpit goes to the session, as for a live one (`store.close_refusal`). Claude Code's own `<synthetic>` notes are no answer, and an answer from before the user moved a session to the account says nothing of it (`moved_at`). `limit_stop` and `last_answer` share `sessions.transcript_usage`, which keeps its answer while a transcript keeps its size and modification time, since every poll asks it of every stopped session; a failed read is not kept.

### Archive and step commands

- Done on a session's last open step (`store.archive_session`, SPEC SESSION-4) adds a `session_archives` row and a Cockpit message that waits like the user's; `archives_due` runs `claude stop` once the turn after it is over, or gives up after 1 h; `Deliverer.archive` looks the session up, then claims the row (sets `stopped_at` while it is still pending) before the stop (a failed lookup leaves it pending; a failed stop clears `stopped_at` and records `failure`), so a cancel lands before the claim (no stop) or counts as a cancel of a stopped session. Reopening cancels; any later message revives.
- Idle stop (`delivery.stops_due`, SPEC SESSION-15): a live background session whose turn is over (`turn_over`) and that `close_refusal` would let the sweeper close is stopped by `Deliverer.close_idle` as actor `cockpit`, once idle (job file `updatedAt`) an hour (`IDLE_STOP_AFTER`); its next message resumes it on the current Claude Code. Each stop frees the 300 to 450 MB of the session's process and its launcher. `Session.version` is the name of `/proc/<pid>/exe` (the installer names each release's binary after it; ` (deleted)` stripped). Recorded as `session.closed` with the reason (a quiet kind). `close_idle` judges the session again (`delivery.idle_stop`) on a fresh listing under its lock, so one that since started a turn, a background command or a scheduled prompt, or ended a turn, keeps running: it answers 409, logged at info.
- Task done and Close item (`store.finish_item`, SPEC CONTROL-15) end the whole item from its step: every open step closes (`done` or `dismissed`), the item goes to stage done (complete) or is archived with the user's reason (close), and an `item_finishes` row keeps what Undo (`reopen_item`) puts back. A closing answer goes to the session as the user's message with `completes` 1 and waits for Take back; without one, Cockpit's message (`finish_text`) tells the session. On the session's last open step that message also archives it, as Done does. A result to read (a `read:` step) has no square Done key (feedback 313): with no answers its key is Task done, and with answers, which name the next action, it has no key of its own and E does nothing (`readAsksNext`); an agent's or the CLI's `done` on it still closes only that step and keeps the session. Undo restores the item and steps, each step with its place in the user's queue, its withdrawal and its hand-off as before, cancels the archive, and sets aside a message still waiting or tells the session when it is on its way or was sent. A finish blocks a new one only while its item is archived, or is still done after Task done; once the work went on (the session moved the item back to building), a new finish retires the old one, which Undo then leaves alone (`_retire_finish`): the old finish's archive, while still to happen, is called off, and Cockpit's message that announced it is set aside while it waits, so the new finish archives the session and tells it, and its Undo calls both off. Undo restores every step first and then gives back the places taken since, once (`_give_back_places` keeps all the restored steps). The page counts every step of the item as closed by the user while the finish goes, so none shows as "Left your queue", and a Close item the server refused opens its box again with the reason, saved again as a draft (`restoreDraft`) so a reload keeps it. A running timer on a step it closes ends as `done` (complete) or `dismiss` (close).
- Every close is explicit (SPEC CONTROL-17): Task done, a closing answer, Close item and the row's Close are solid plum keys (`--complete`), play the close animation (`closeAnimation`, feedback 242: the key goes down on `:active`, springs back with a flood of light and a ring, with sparks when the task is done by Task done or a closing answer; then a copy of the card or row tears from the key into up to 24 clipped pieces, built three a frame with their flights paused and all started at one `startTime`, that spin and fall away) and show the plum notice "Closed! (N in the last 24h)" with Undo. The state's `closed_by_user` (`store.closed_by_user`) holds the ids N counts: `finished`, items with an unreopened `item_finishes` row from the last 24 h, and `archived`, items still archived whose latest user `item.edited` event naming `archived` archived it (the event's data keeps the value; an event from before 2026-10-17, without it, counts while the item stays archived), in that time, with no agent's archive after it; `counts.closed_by_user` is the number of items in either. The page adds and drops ids at once on a close or an Undo (`closedAs`), so a replayed change or an item closed both ways counts once; a finish's Undo drops both, and an unarchive keeps `finished` only for an item at stage done (the Closed list's item rows carry `stage`). The user's archive ends a running timer on the item's step as `dismiss`. On the page, archives and unarchives of one item reach the server in the order pressed (`ui.archiving` in `patchItem`), so Close, Undo, Close leaves it closed.
- Run (`commands`, SPEC NEXT-18) refuses a command, folder or receiving session changed since the page showed them, hands the step off, runs `bash -lc` in its folder (30 min limit) and sends the exit code and the last 20,000 characters. At startup `commands.interrupted` tells sessions whose runs were cut.

## 6. Permissions

### Rules

`~/.claude/settings.json` holds `permissions.allow` (tool rules; a match skips auto mode) and `autoMode.allow` (sentences auto mode weighs; `$defaults` keeps the built-in ones). Claude Code reloads it in running sessions. Only the user edits it, from the page (`add_rule`, `remove_rule`), atomically under `_write_lock`. A rule is a tool name with an optional `(pattern)`, ≤500 characters, never an any-command rule; a sentence is one line of 10–500.

`cockpit-standing-rules` (SPEC PERM-12) adds the git-kept rules (most cockpit commands, `git status`, PR reads, Keeper-Dating comments, Linear reads and comments) and the PreToolUse hook `cockpit-attribution-hook`, which refuses a GitHub/Linear comment or `gh pr review` lacking `[Claude Code]` in its first line.

### Reported calls (SPEC PERM-1)

- `PermissionDenied` → `cockpit permission report`: a `denied` request; the same open call counts up. A labelled block also stores `asked_by` and `earlier_call`.
- `PermissionRequest` → `cockpit permission ask`: an `asked` request; every 2 s it prints Cockpit's answer, or settles `answered` when the result appears in the transcript, or after 1500 s settles `expired` and leaves the dialog.

Hooks clip strings to 2,000 characters and lists to 50; the server refuses inputs over 20,000. `report` stores two dialogs as `allowed` by `cockpit`, and the hook allows them at once: `EnterWorktree` into `<checkouts>/<repo>/.claude/worktrees/<name>`, and a call repeated within 15 min of an allow given by restart.

### Cards and answers

`open_requests` lists asked requests while the hook waits or the session still waits at that dialog (request within 60 s of its opening), and open denied ones under 24 h old, with summary, description, changes, suggestions, cause and `hook_ended_at`. Answers are the user's and apply only to an unchanged state (else 409):

- Allow with a rule adds it; a denied call's session gets a retry message. An asked call allowed without a rule runs once.
- Both Allows of a denied call take an optional one-line `note` (at most 300 characters; SPEC PERM-7). The retry then ends with "<user>'s note with this answer: …" and goes as the user's own message (`_retry_author`), so auto mode counts the note as the user's words. A note is refused on a dialog's call and on a call its session took back, before any rule changes: neither gets a retry. A retry blocked again after a noted Allow once is read like any other block, since it followed the user's words (`block_cause`).
- Allow once (denied): exact Bash rules (`once_rules`) plus a temporary sentence naming the session and call, until now + 15 min rounded up to the minute; `expire_once` removes both then, unless the user made them lasting or another allowance holds a rule. `once_reason` says when auto mode may still judge the retry; the card puts it in the button's tooltip, since no other button does better then.
- Deny, Dismiss; Tell sends the user's own words (state `answered`).
- On an asked card whose hook stopped, Allow and Deny restart the session with the answer (`restart_with_answer`, see 5).
- Allow on a step with a `permission` (`allow_step`) adds the rule and hands the step off. It refuses (409) a rule or receiving session changed since the page showed them (`store.check_seen_target`), as Run and the finish keys do.

Sessions may withdraw their calls or propose a sentence (session-only endpoints, SPEC PERM-6, PERM-7); while the user is on the card only `withdrawn_at` is set, and `finish_withdrawals` closes it later (SPEC PERM-9). An answer to a taken-back call keeps its rule and sends nothing.

### What the card works out

- `suggest_sentences` (SPEC PERM-4): one sentence per kind of work the call does. A connector's tool gets the kind of work in its service from the first word of its name that `CONNECTOR_WORK` knows (read, add, add and change, change, delete, send), then the whole connector; a helper agent (`Agent`) gets the sentence for each connector tool its prompt names, then `HELPER_AGENTS`. `work_kinds` returns these as kinds, each a list of alternative sentences (a connector's kind of work, or every tool of that connector); a call counts as covered when each kind has one alternative among the allowed sentences, so a helper agent that names a Notion tool needs a Notion sentence and the helper-agent one. A shell call that reads secrets with `gcloud secrets` gets the credentials it reads, named by the project gcloud takes for each secrets command (its last `--project`, a `projects/x/secrets` name, `CLOUDSDK_CORE_PROJECT=` before it, or the last export earlier in the call; an export after the command is not its project. gcloud takes a resource name given as the secret's argument before `--project`, but telling that argument from a flag's or filter's value needs the shell's words, which this scan does not have) or else the stages (dev, staging) it names (`secret_sentence`: "Sessions may get keeper-dating-staging credentials."), and never its program in its checkout; one that names neither gets no sentence for them. `secret_sources` reads the whole command with line continuations, quotes and backslashes removed, heredocs and `bash -c` scripts included, and counts a call whose text has the words `gcloud` and `secrets` anywhere, in any order, as a secrets read (`SECRETS_READ`); it takes a project only from a command up to a shell operator that holds both. Its tool rules keep only the exact command, and only when that command names its project by itself (a stage word, or the project's name inside the secret's, may name only the secret; an export earlier in the call is gone when the rule allows the command alone): any wildcard would let production's run unchecked. One whose text names production anywhere (`reads_production_secrets`) gets no suggestion at all: no sentence of its kinds, no tool rule, and `shown` drops the session's proposed one and Claude's; `propose` refuses one (400). The user's AGENTS.md keeps production credentials with the user. Allow once still makes the exact rule for that one call.
- `suggest_rules` (SPEC PERM-11): exact, script, or subcommand rules, narrowest first; never a whole program.
- `covered_by`: allowed sentences already covering it; `call_changes` (SPEC PERM-3): edit lines or what scripts say they do.
- `block_cause` (SPEC PERM-13): auto mode's `[Label]` in words, the credentials or earlier call behind it, whose instruction came before, and a draft in the user's words. Its `help` says only what changes which button to press: an earlier block still open, an instruction to hold off, or that no tool rule fits; the rule editor shows the rule that would help and the commands it leaves to auto mode.

`explain_next` (SPEC PERM-3) runs one `claude -p --model opus --tools ""` per open call (300 s, 2 tries) on the call, its scripts, what each path an `rm` in it deletes is (`permissions.call_removals`: a link and its target, a folder and its entry count, a file and its size, or not there; only paths the command spells out, so patterns, variables, `$( )`, a `cd $X` and wrapper options such as `sudo -u` name none; feedback 317 had Claude guess "likely a link"), `block_cause`'s text and `covered_by`, the session's work and transcript and the user's global `~/AGENTS.md` (passed in the prompt, since `--setting-sources ""` keeps it out; a missing file is an error on the card), storing `heading` (at most eight plain words for the card's heading, without spec, ticket or feedback numbers, times or file names, which the session's own line often carries; the card falls back to that line without it), `plain` (two to four sentences, at most 60 words: what the session wants and why, the facts around why auto mode stopped it, and what is at stake, without code names or guesses), the request's `count` as it read it, and for a blocked call `moved_on` (one sentence on how the session got past the call without it, read from `sessions.transcript_after`, else empty) and `sentence` (one "Sessions may" sentence naming the blocked action itself, empty for a dialog, a production write or privileged credentials), or an error. `action_sentence` holds Cockpit to those exclusions itself, since a model that read the call wrote the sentence: it drops a sentence already allowed, one on a call that names production (`PRODUCTION`, which also finds it inside `prod_db` or `keeper_dating_prod`) or reaches for credentials (`credentials_in`, whose `SECRET_COMMAND` allows gcloud's global flags before `secrets`), and one whose words name production or a secret (`HARD_RAIL_WORDS`). `shown` puts the sentence it keeps first among `suggested_sentences`, after a session's proposed one, drops the suggestions already allowed once it is in, and returns it as `action_sentence`; the top card then opens on sentences even when `covered_by` holds some (SPEC PERM-13). The card shows `block_cause`'s text and quotes `covered_by` only until `plain` is in. A refusal waits `permissions.HOLD_SECONDS` (60) before `explain_next` reads it and before `open_requests` shows it, and until it has an explanation, at most `HOLD_MAX_SECONDS` (240): between 15 and 23 Oct 2026, 19 of the 59 refusals the user allowed were ones the session had got past, 18 of them within a minute (SPEC PERM-18). `open_requests` marks a card `held` while it waits and `moved_past` while `moved_on` is set and the request's `count` is still the one Claude read; `/api/state` lists the held ones under `held_requests` and the others under `moved_past`, both out of `permission_requests` and the Blocked count. The page folds `moved_past` under one line at the end of Blocked; `cockpit permission list` shows the session all three, so it can withdraw a call while it is held. A repeat of the refusal raises `count` and brings the card back. A dialog shows at once and never folds away: its session waits at it. The scripts a call names go into the prompt only when `permissions.showable` allows them, which refuses `SECRET_PLACES`: credential files, `~/.codex/auth.json`, and Cockpit's own token, local-login token, cookie key and Google client secret.

## 7. Queue, ranking and the sweep

### Places and ready next

The user's queue has four places (`store.QUEUE_LIMIT`). A step with a place has `queued_at`; an open, unsnoozed, not handed-off step without one is "ready next". `store.fill_queue` gives each free place to the strongest ready-next step by rank. It runs in the transaction of every step put, step action, item put and hand-off, and in the wake loop (see 4).

- Close, withdraw, yield, hand-off and snooze free the place; a snoozed step keeps `queued_at` and returns when it wakes.
- Return (an agent's, or the user's Take back) puts the step at the top of the queue as a take (`_take_place`, shared with Take), since it answers the user's message (feedback 251); the queue stays at four (counted after the take, so a returned step the user had snoozed keeps its snooze and pushes no step out until it wakes), and an agent's yield of it is 409 like any take's.
- Reopen and an early wake (`until: null`) call `_give_back_places`: while the queue is over four, steps that took a place since the step left go back to ready next, newest first; the step the user is on and taken steps stay.
- A to-do the user added (CONTROL-8): a new step on an open item with a `todo-` key (`_asked_by_user`; only Add makes those keys, so a to-do an agent marked does not count), from a step put or the finish step an agent's close puts, takes a place at once (`_join_queue`), by rank among the rest rather than on top. A new finish step (need `complete` or `complete:<n>`, `rank.finishing`, CONTROL-15) takes a place at once in the same way, on any item. When that puts the queue over four, the weakest step goes back to ready next, never the new step, the step the user is on or a taken step; it moves at most one, so a queue already over four (a snoozed step that woke) stays as it was. A new finish step moves no other finish step. When no step can give way (finish steps, the step the user is on and taken steps hold all four places), the new step waits as ready next, so the queue keeps four (CODEX-66), and gets a place by rank like any ready-next step when one frees (`fill_queue`); finish steps lead ready next, so a waiting finish step takes the next place. An update or a later put on the same need keeps the place as any step does. Under the Add box, `renderAsked` lists the five `todo-` items added last with where each stands (its step's list, else done, session blocked at a dialog, session working as the overview counts it, stage, `waiting_on`, session idle, session stopped, no session yet) and redraws on every render.
- Take (NEXT-36, the user's): a ready-next step gets `queued_at = taken_at = now`. `rank.order` puts taken steps first, newest take first, then finish steps by rank (CONTROL-15, feedback 288: each takes a moment; their chip "finish steps come first" shows in the info mark), then the rest by rank. When the take puts the queue over four, its last step in that order that the user is not on goes back to ready next. 409 when the step is not ready next. An agent's yield of a taken step is 409.
- Yield (`cockpit step yield`) clears the step's `queued_at` and gives the place to the strongest ready-next step, a swap. 409 when the step has no place, is snoozed, or nothing outranks it.
- The user on it (NEXT-16): the step whose timer runs (`store.running_step`). An agent's step put on it and its `done`, `dismiss`, `withdraw` or `yield` are stored in `held_changes` (`store._hold`) and answer 200 with `held` saying so. An agent's item put that archives or finishes its item waits for nothing: the item stays open and Cockpit puts a finish step for the user at once (`store._ask_to_finish`, SPEC CONTROL-15). Its ask is the first sentence of the agent's note (`SENTENCE_END`: up to a `.`, `?` or `!` before a space, or a line break; a final full stop dropped), which names what was done ("PR renamed", feedback 311), and its why is the rest of the note, or "<agent> reports it done; …" when the note has nothing past its first sentence; with no note the ask is "<agent> reports it done" (or "no longer needed" for an archive). An agent's move to stage done of an item whose PR merged closes it with no finish step (feedback 312): before its transaction the put asks GitHub (`store._merged_pull`, `github.pull_merged`, a `gh api graphql` query on `merged`) about the PR `github.pull_ref` finds on the item as the put leaves it (`_pull_of`), and when it merged, the item still names that PR inside the transaction, no step is open on the item but finish steps nobody handed back to an agent (a finish step the user handed off waits for the agent to act on the user's words), and no timer runs on one of its steps (`_merge_closes`), the item moves to stage done, its open finish steps close as done, and an item closure at `stage done` with the agent's note and an `item.merged` event with the PR are recorded (`_close_merged`). The response's `merged` names the PR and the CLI prints `closed: …`. A GitHub error (`gh` failing or missing, an answer that is not an issue or PR) is a `GitHubError`, logged, and the close gets a finish step. The state's `merged_closes` (`store.merged_closes`) lists the latest `item.merged` event per item from the last 24 h whose item is still done, when its id is above the user's latest `step.*` or `item.completed` event (ids, since times have second resolution), with the PR recorded then. Next up shows them in one line above the step (`mergedNote`), which goes once the user acts on a step. Tests answer `pull_merged` from the `merged_pulls` set (`tests/conftest.py`), never from GitHub. An agent's item put, or an agent's `done` or `dismiss` of a step, that leaves shipped work with no next move asks the same (`store._shipped_untended`, SPEC STATE-5): the item is on prod, open, with an empty `waiting_on` and no open step. The step's ask is "On prod and waiting on no one", its why "<agent>: it is on prod and waits on no one", the response's `finish_how` is `shipped`, and the CLI prints `asks: …` with how to withdraw it when work is left. An item put that finds the item so already asks nothing, and neither does a withdraw, so a finish step the user dismissed or the agent withdrew is not asked again on every put; the sweep walks those; `release_held` still replays an item put an older server held. `store.release_held` replays them in order once no timer runs on the step: after a pause, a switch, an away answer, a hand-off and the user's own step action, and in the wake loop. Each replay deletes its row and applies it in one transaction (a nested `db.transaction` is a savepoint), so a replay that no longer applies (the step closed meanwhile) is logged and dropped, and one that fails otherwise stays held for the next release. `questions.py` leaves an answered question's step while its timer runs.

### Ranking (`rank.py`)

`rank.order` sorts the queue by `rank = score + item + live + unseen + effort`, ties to the oldest.

- `score` (0–100) and `reasons` are set only by the sweeper. A question step from `questions.py` gets 70 and "question for you".
- `item`: priority urgent +40, high +20, normal 0, low −15; a goal among the unpaused goals adds 20 for place 1, 4 less per place, at least 4.
- `live`: `touched_at` adds up to 10 decaying linearly over 24 h, `pinged_at` up to 10 over 12 h, computed per request. Sweeps set `touched_at`, as does sending the user's message about the item.
- `unseen` (SPEC RANK-14): counted from the later of `seen_at` and `touched_at`, or from `created_at` when neither is set; after `UNSEEN_GRACE_DAYS` (3) it rises `UNSEEN_PER_DAY` (4) a day up to `UNSEEN_MAX` (40), with the chip "unseen for N d" or "never seen, N d old". None while `set_aside` holds for the latest look.
- `effort`: a point per minute of the user's timer on the item over the last `EFFORT_DAYS` (7) (`store._recent_effort`), up to `EFFORT_MAX` (25); a chip from 5 minutes. None while `set_aside` holds.

### The sweeper session and launches (`sweeper.py`)

One session, "Cockpit sweep", in the setup's `checkouts`, runs sweeps and checks per the cockpit skill's `references/sweep.md`. `sweeper.launch` queues each launch message to the session the last launch reached while it exists, else to a new session of that name, and stores `{message_id, kind, step_ids}` in kv `sweep_launch` in the same transaction, and a sweep's time in `sweep_launched_at`. `sweeper.busy` refuses (409) while a sweep runs, the launch message is queued or sending, a sent sweep launch has not seen `cockpit sweep start` within `CHECK_IN_MINUTES` (10), or a check is under way.

Launchers: Full sweep now (`POST /api/sweeps/run`, sends `config.SWEEP_PROMPT`); Update (`POST /api/update`, a check, or the sweep prompt when the queue is empty); the wake loop every 30 s (`pause_once`, else `wake_once`, else `check_once`, else `fill_once`).

### Wake-ups

`unseen_changes` returns events after kv `sweep_seen_event` not written by the last sweep's actor, minus `QUIET_KINDS`, except an `item.image_added` on an untriaged to-do (`store.UNTRIAGED`). `wake_due` fires once the newest is `WAKE_QUIET_SECONDS` (60) old and at least `WAKE_GAP_MINUTES` (5) after the last sweep finished or a launch failed (30 when the user is away). With no changes, it also fires while `patterns.full_sweep_due` holds and the user has Cockpit open (`user_present`: kv `user_seen` at most `USER_PRESENT_MINUTES` old), once no sweep was started or launched for `SLOW_GAP_MINUTES` (`sweep_launched_since`; checks do not count, since a timed-out check is retried every few minutes), so a full sweep comes at least every few hours on a quiet board (SCOPE-3); that text says the board is quiet and lists no changes. The text, author `cockpit`, starts "Cockpit wake-up:", names the skill files to Read, says which sweep to run, and lists the last 30 changes in plain words (`describe`). It asks for a full sweep while `patterns.full_sweep_due` holds (no `sweep.finished` without an error and with a summary starting "Full" in the last `FULL_SWEEP_HOURS`, 3), otherwise a light one (SCOPE-3); a fill (below) likewise asks for a full sweep then instead of a quick one. `store.finish_sweep` returns a `warning` (printed by `cockpit sweep finish` on stderr) when a light sweep or fill finishes while a full one is due. Agents ask for one with `cockpit sweep request --reason`.

### Checks

A check covers the first `CHECK_TOP` (2) steps of the user's queue (`store.queue_top`). The sweeper answers per step with `cockpit step checked <id> --note` (`POST /api/steps/{id}/checked`, note ≤ 300 chars, 409 on a closed or withdrawn step; sets `checked_at`, `checked_by`, `check_note`), or closes or withdraws the step. `check_due` launches one by itself when kv `user_seen` (set by the user's `GET /api/state`) is at most `USER_PRESENT_MINUTES` (5) old, the last check went out at least 5 min ago, and a top step's check is older than `CHECK_EVERY_MINUTES` (30) or missing. `sweeper.checking` holds until each listed step has a later check or left the user's view, `CHECK_MINUTES` (10) pass without a verdict, counted from the send and from each verdict after it, or the message failed.

A fill (SWEEP-7) is a quick sweep for work, sent as a sweep launch ("Cockpit fill: …", sweep.md section "Fill") with no change on the board. `fill_due` holds while kv `user_seen` is at most `USER_PRESENT_MINUTES` old, sweeps are not paused or busy, `store.queue_top` is empty (so nothing waits as ready next either, since `fill_queue` runs first), and no sweep started and nothing was launched in the last `FILL_EVERY_MINUTES` (15).

`patterns.sweep_times(conn, days, now)` (SWEEP-16) gives, for full sweeps (summary starting "Full"), fills ("Fill") and light sweeps (the rest; `patterns.sweep_kind`), the count, median and slowest seconds from `sweep.started` to a `sweep.finished` without an error. The state carries it for the last `SWEEP_TIME_DAYS` (7) as `sweep_times` with `sweep_time_days`, shown in the Full sweep menu's tooltip; `cockpit patterns` prints it for its window.

### The user away (SWEEP-11)

`user_last_active` is the later of kv `user_input` and the user's newest event. `user_input` and `input_minutes` come from `POST /api/presence`, at most once a minute.

- From `SLOW_AFTER_MINUTES` (60): the wake gap is `SLOW_GAP_MINUTES` (30).
- From `PAUSE_AFTER_MINUTES` (120), when not busy: `pause_once` sends a last check ("Cockpit pause: …", section "Pause") when the queue has steps, then sets kv `sweeps_paused` `{at, away_since}` and records `sweep.paused`. Wake-ups and checks stop.
- `sweeper.resume(conn, how)` clears it and records `sweep.resumed`, which wakes the sweeper. The user's writes (message, hand-off, Run, Allow, Add, goal, feedback), Update, Full sweep now and `POST /api/sweeps/resume` call it; presence does not.

### Sweeps

`cockpit sweep start` (`store.start_sweep`) writes kv `last_sweep`, sets `sweep_seen_event` to the newest event and records `sweep.started`; 409 while one runs. A sweep runs until `cockpit sweep finish <id> --summary|--error` (409 for a replaced or finished sweep). Its heartbeat (`store.sweep_last_active`) is its actor's newest event since it started, other than the delivery worker's `message.sent` and `message.failed`, or its newest item, step or message write; after `SWEEP_SILENT_MINUTES` (20) without one it counts as abandoned. Summaries start "Full:" or "Light:".

### Patterns (`patterns.py`)

`GET /api/patterns?days=N` (1–90) returns `repeats` (sentences for counts ≥ `REPEAT_AT` (3) of a need kind dismissed, withdrawn or reopened, of one failure reason, or of feedback), `by_kind` and `by_source` (step outcomes; an agent's or Cockpit's done or dismiss counts as "closed by agents"), `median_minutes_to_done`, `messages`, `feedback` and the last 10 `sweeps`.

### Morning briefing (`briefing.py`, VIEW-8)

The team is kv `team`, the user's own words (≤ 2,000 chars, `PUT /api/team`): Cockpit's page asks for it while it is unset, and the Briefing page changes it. The wake loop calls `briefing.launch_once`: from 07:00 (`BRIEFING_HOUR`) in the setup's `timezone`, once a day while the team is not empty, it queues `prompt()` (a briefing under 500 words that opens with `## Executive summary`, VIEW-9) to the session the last request reached, else to a new "Cockpit briefing" in `checkouts`, and stores kv `briefing_launch`. Windows run back to back. A failed request is retried after `RETRY_MINUTES` (60) the same day, unless that day's briefing was stored: one that failed as Delivery uncertain may have reached the session, whose turn has written it by then. The team goes into the prompt through `store.defused`, since an agent may set it. `cockpit briefing put` (`POST /api/briefings`) stores that day's Markdown (≤ 20,000 chars), replacing an earlier put.

## 8. Tracking and usage

### Timers (TRACK-2, TRACK-4)

One `time_spans` row runs at a time.

- `POST /api/steps/{id}/timer/start` (The user; `{press}`, the page's id for the press, kept on the span as `start_press` and sent as its `X-Cockpit-Action`, so a repeat does it once): ends any running span as `switch`, starts one; `{started: false}` when this step's runs; 409 unless open, not handed off and not snoozed. The page sends a press again through a dropped connection, one press after another in the order made, and starts no new try of a play 60 s after the press (`TIMER_PRESS_MS`): the play then goes back on the page as failed, and its span starts when it arrives.
- `…/timer/pause` (`{ago_ms, start_press}`: how long before this request the user pressed pause, by the browser's clock, and the `press` of the page's start of the step just before it, or null): ends the span that ran on the step at the press, as `pause`, at the press (of two in the press's second, the earlier); one a done, hand-off, switch or other pause ended after the press ends at the press instead, and a timer started after the press on another page runs on. The span `start_press` began at or after the press (the page's start landed late) ends where it started. 409 when no span ran at the press. The page sends it as an action (`sendPressed`, with `X-Cockpit-Action`, so a repeat does it once) for as long as the page is open, counted under "waiting to send"; it waits in that page only, so leaving asks first (page error 8, 26 Oct: a pause pressed offline was given up a minute later). Without a body (a page loaded before 26 Oct) it ends the running span now; 409 when none runs. A time correction (`set_item_time`) made after a late pause's press and before it arrives starts the timer anew, and the late pause leaves that one running. Start, pause and away then apply the changes held for the step (7).
- Done, dismiss, withdraw, snooze, hand-off, Run and Allow end it with that action's name.
- `store._away_since`: the end of the user's last input before a stretch of at least 30 min (`AWAY`) without `input_minutes`, counted from the span's start or `away_kept_until`. `POST …/timer/away {answer, since}`: `remove` ends the span at `since` as `away`; `keep` sets `away_kept_until` to now.
- `POST /api/items/{id}/time {seconds}` sets the item's time. Lower: newest spans first; a running span ends as `corrected` and a new one starts. Higher: the difference is added as by `/time/add`.
- `POST /api/items/{id}/time/add {seconds}` (TRACK-7) adds time the timers missed: a `corrected` span for the newest span's step, at the latest time before that span started that no timer span with a length (of any item) and no feedback's writing time covers, so the timesheet counts all of it. A running span keeps its start, so the away question does not count the added time. 400 on an item with no span, and above `ADD_LIMIT` (24 hours) at once, which also bounds a higher `/time`.

Timer writes log no event.

### Timesheet (`timesheet.py`, TRACK-3)

`GET /api/time?days=N&tz=<IANA>` (1–90; bad zone 400) returns per local day, today first, `{date, worked, on_steps, on_feedback, active_without_timer}` in seconds, `totals`, `items` and `kinds` (timer time per item and need's first word), `sizes` (per step size that had timer time: `{size, steps, seconds, median}`, the median of the steps' own totals; NEXT-35), and `input_since` (kv `input_minutes_since`). Feedback time is `created_at − seconds` to `created_at`, minus timer time. Active time is `input_minutes` merged into stretches when at most `ACTIVE_GAP` (5 min) apart, each ending a minute after its last input, minus timer and feedback time.

### Usage (`usage.py`, UI-12, UI-21)

`usage.read` parses `~/.claude/rate-limits.json`, written by the user's status line script, into the state's `usage: {accounts, error}`, newest `captured_at` first. Each account has windows `five_hour` and `seven_day` with `used`, `elapsed`, `pace`, `resets_at`, `paced`. `pace`: with `f` the share elapsed and `lead = used − 100f`, `over` when lead > 20 − 20f, `under` when lead < 2 − 7f, else `near`. A missing or reset window is null. While another account's week is at 100 % with its reset ahead, `_bridge` measures this account's 7-day `elapsed` from the later of its window start and that account's `captured_at` to the earlier reset (`paced`).

Accounts with a signed-in folder come first, in the order new work picks them (`pick_key`, SESSION-17; `accounts.pick` gives the same choice with its reason): the user's choice (`preferred_until`), then an account holding a banked reset about to expire, then by `pick_score`, the product of the week ending soon (`exp(−hours/48)`), the week's room for a session, the week lasting to its reset and the 5-hour window lasting, each smooth with no steps. The week lasting reads `Room.week_runs_out_early`, the hours before its reset the week runs out at its rate since it started (counted over at least `WEEK_MIN_HOURS`, a day) from what is left for a new session: half at a day early (`WEEK_EARLY_MIDPOINT`, `WEEK_EARLY_SPREAD`), never below `WEEK_EARLY_FLOOR` (0.05), so a week with room still beats one with none. The week's room counts `Room.week_left`: the share not used less 1.5 % (`RUNNING_SESSION_USE`, the average session's use of a week) for each session running on the account (`sessions.running`: alive with its turn not over, as `running` on each account). `server.pick_account` counts them from the session cache's last listing, which waits on a listing only while none has finished yet, at Cockpit's start.

### Spend (`spend.py`, SESSION-9)

`SpendIndex` reads `~/.claude/projects/**/*.jsonl` written in the last `HORIZON_DAYS` (35), then new lines every `REFRESH_SECONDS` (60), on its own thread. Each message id counts once, priced by `PRICES`; an unpriced model logs one error and counts $0. A turn runs from one real prompt to the next (task notices, hand-backs and a socket message's wrapper continue it); a subagent's use joins the turn it started in, and calls after a background task's notice woke a session whose turn had ended are the turn's `woken` part; a turn splits its use evenly across its loaded skills. Each turn has an `origin` from its prompt (`ORIGINS`: typed, the user's Cockpit message, sweep, the sweeper's or another session's message, Cockpit itself, a `claude -p` script) and each session a kind (the sweeper, or its first turn's origin). Use shows as USD, `week_percent` of `WEEK_LIST_USD` (2300) and `plan_usd` ($0.5 per percent). A call is a cache miss (SESSION-16, `mark_miss`) when the transcript's previous call had cached input and this call reads back less than half of it: the missed tokens are the smaller of the two inputs less this call's cache read, and the miss costs what those tokens cost over a cache read. A transcript's first call and the first after a compaction (its `compact_boundary` entry) miss nothing; a miss `PAUSE_MINUTES` (5) or more after the previous call is also counted as `paused_miss_usd`. Each use carries `misses`, `miss_tokens`, `miss_usd` and `paused_miss_usd`. `GET /api/spend?period=week|N` (the accounts' current weeks, or 1–35 days) gives `total`, `sessions`, `skills`, `origins`, `session_kinds`, the 50 costliest `top_turns`, the `MISS_TURNS` (10) turns with the costliest misses as `miss_turns`, `limits`, `codex` and `daily` (30 days of use per hour and steps closed); the state adds `spend` per session.

## 9. API

Routes live in `create_app` (`app.py`); bodies are JSON (Pydantic models atop `app.py`) except item images. Errors are `{"detail": "..."}`: 400 invalid (`store.Invalid`, validation, SQLite integrity), 401 not signed in, 403 forbidden, 404 not found, 409 conflict, 413 too large, 503 database busy. `/api/*` responses carry `Cache-Control: no-store`. The `guard` middleware sets the caller and the actor recorded on rows; the rules (bearer token, cookie, `Origin` check on browser writes, `X-Cockpit-As` on agent writes) are in 2.

Who column: **public** needs no sign-in; **any** is the user (cookie) or an agent (token); **The user** is `user_only`; **session** is `session_only`, the agent token.

### Pages and sign-in

| Method, path | Who | What |
|---|---|---|
| GET `/healthz` | public | `{"ok": true}` |
| GET `/auth/google`, `/auth/google/callback` | public | Google sign-in (see 2) |
| POST `/auth/sign-out` | public | clears the session cookie |
| GET `/`, `/spec`, `/skills[/{name}]`, `/writing`, `/briefing`, `/usage` | any | pages (see 11); `/static/*` is public |

### Board

| Method, path | Who | What |
|---|---|---|
| GET `/api/state` | any | everything the page and `cockpit get` show; a GET by the user counts as seen (`sweeper.user_seen`) (see 11) |
| GET `/api/items?key=` | any | one item with all its steps |
| GET `/api/items/{id}/history` | any | the item's history (`history.item_history`, VIEW-10, VIEW-13), 404 for no such item; see 11 |
| PUT `/api/items` | any | upsert an item by key; the user's fields are `kept` (see 7) |
| PATCH `/api/items/{id}` | any | the same upsert by id |
| POST `/api/items/add` | The user | Add: a `todo-<n>` item; body `{text, part, pinned}` |
| POST `/api/items/{id}/images` | any | raw image body, at most 10 MiB (`store.IMAGE_MAX_BYTES`) |
| GET `/api/item-images/{id}` | any | the bytes, cached immutable |
| DELETE `/api/item-images/{id}` | any | an agent removes only images it added |
| POST `/api/items/{id}/finish` | The user | Task done or Close item from a step: body `{step_id, how: complete\|close, answer, reason, session_id}` (`store.finish_item`; `session_id` is the step's session the page showed, null for none, and a changed one is refused with 409): closes every open step, moves the item to stage done or archives it, and tells the step's session, archiving it on its last open step (see 5) |
| POST `/api/items/{id}/reopen` | The user | Undo of the latest finish (`store.reopen_item`) |
| POST `/api/steps` | any | upsert a step by (`item_id` or `item_key`, `need`); a `permission` rule is checked (see 7) |
| POST `/api/steps/{id}/{action}` | any | `reopen`, `snooze`, `take` are the user's (`store.USER_ACTIONS`); `done`, `dismiss`, `withdraw`, `yield`, `return` anyone's (see 7). The user's `return` adds `stopped` and `unsent` (see 5). The user's `done` on a session's last open step archives the session; `reopen` cancels a pending archive (see 5) |
| POST `/api/steps/{id}/checked` | any | the step still holds; `note` required |
| POST `/api/steps/{id}/hand-off` | The user | hand the step to a session (see 5, 7) |
| POST `/api/steps/{id}/run` | The user | run the step's command on a thread (`commands.execute`) |
| POST `/api/steps/{id}/allow` | The user | add the step's permission rule, tell the session (see 6) |
| POST `/api/steps/{id}/timer/start`, `/pause`, `/away` | The user | step timer (see 8) |
| POST `/api/items/{id}/time` | The user | set an item's tracked seconds (see 8) |
| GET `/api/goals` | any | goals, in order |
| POST `/api/goals`, PUT `/api/goals/{id}` | The user | add, reword |
| POST `/api/goals/{id}/move` | The user | new `position` |
| POST `/api/goals/{id}/{pause\|resume\|drop\|restore}` | The user | |
| GET `/api/feedback?unread=` | any | feedback; unread by default |
| POST `/api/feedback` | The user | new feedback |
| POST `/api/feedback/read` | any | mark `ids` read |
| GET `/api/writing`, `/api/writing/{id}` | any | good writing examples, newest first, with `item_title` and `text_html` (Markdown rendered) |
| POST `/api/writing` | The user | mark `kind` step (`step_id`), page (`page_id`) or part (`target`, `quote`, optional ids and `session_id`) with a `note`; a part without words is 400 |
| DELETE `/api/writing/{id}` | The user | remove an example |
| POST `/api/presence` | The user | page input (see 7, 8) |

### Messages and sessions (see 5)

| Method, path | Who | What |
|---|---|---|
| POST `/api/messages` | any | queue a message to `target` and deliver it in the background |
| GET `/api/messages/{id}` | any | one message with its state |
| POST `/api/messages/{id}/retry` | any | an agent retries only its own |
| POST `/api/messages/{id}/dismiss` | any | an agent gives a `reason` |
| POST `/api/messages/{id}/restore` | The user | undo a dismiss |
| POST `/api/messages/{id}/send-now` | The user | stop the session and resume it with the message |
| POST `/api/messages/{id}/release` | The user | a hand-off message stops waiting for Take back |
| POST `/api/messages/{id}/hold` | The user | The user is writing more in the notice with Take back: the message's wait for Take back starts again (MSG-10) |
| POST `/api/messages/{id}/follow-up` | The user | `text` joins the user's message while it is queued, else goes as a new message to its session after it; `joined` says which (MSG-10) |
| POST `/api/items/{id}/side-chat` | The user | `{session_id, text}`: ask a read-only copy of the session; the answer shows in `side_chats` (MSG-11) |
| POST `/api/side-chats/{id}/send` | The user | send the side chat's question to the session itself as the user's message, once (MSG-11) |
| POST `/api/sessions/{id}/restart` | The user | stop and resume a session at a dialog |
| POST `/api/gcloud/sign-in`, `/api/gcloud/code` | The user | gcloud sign-in from the page: Google's URL, then the code |

### Permissions (see 6)

| Method, path | Who | What |
|---|---|---|
| GET `/api/permissions` | any | the settings file's mode, `allow` rules and auto-mode sentences |
| POST `/api/permissions/rules`, `/rules/remove` | The user | add or remove a rule |
| POST `/api/permissions/rules/edit` | The user | change rule `old` into `rule` in place: the Undo of a change (PERM-11) |
| POST `/api/permissions/requests` | any | a hook reports a blocked call (`denied`) or a dialog (`asked`) |
| GET `/api/permissions/requests/{id}` | any | one request; the `ask` hook polls it |
| POST `.../{id}/allow` | The user | with `rule`+`list`, or allow once; `replaces` changes that rule in place (PERM-11) |
| POST `.../{id}/deny`, `/dismiss`, `/tell`, `/active` | The user | answer, set aside, write to the session, mark worked on |
| POST `.../{id}/withdraw`, `/propose`, `/requests/withdraw-all` | session | only for the request's own `session_id` |
| POST `.../{id}/settle` | any | the `ask` hook stopped: `answered` or `expired` |

### Sweep, briefing, docs, reports

| Method, path | Who | What |
|---|---|---|
| POST `/api/sweeps/start`, `/finish` | any | claim a sweep (409 while one runs); finish with `summary` or `error` (see 7) |
| POST `/api/sweeps/request` | any | ask for a sweep with a `reason` |
| POST `/api/sweeps/run` | The user | Full sweep now |
| POST `/api/update` | The user | Update: a check of the queue's top, or a sweep when empty |
| POST `/api/sweeps/resume` | The user | resume paused sweeps |
| GET `/api/briefings`, `/api/briefings/{id}` | any | list, one briefing (see 7) |
| POST `/api/briefings` | any | store today's requested briefing, at most 20,000 characters |
| POST `/api/briefings/{id}/read` | The user | mark read |
| GET `/api/spec` | any | text, `version`, blocks with comments of the last 14 days |
| POST `/api/spec/part`, PUT `/api/spec` | any | edit one part, or the whole spec at a `version`; the server commits (see 11) |
| GET `/api/skills`, `/api/skills/{name}` | any | the skills list, one skill |
| POST `/api/skills/{name}/part`, PUT `/api/skills/{name}` | The user | edit a skill |
| GET `/api/patterns?days=1..90` | any | pattern summary (see 7) |
| GET `/api/spend?period=week\|1..35` | any | spend per session and skill, and cache misses (see 8) |
| GET `/api/time?days=1..90&tz=` | any | timesheet in an IANA zone (see 8) |

## 10. CLI

`cockpit` (`cli.py`, console script `cockpit.cli:main`) is the agents' client. It sends JSON to `http://127.0.0.1:8790` (`config.API_BASE`) with `Authorization: Bearer` and the token in `~/.config/cockpit/token`, and every write's required `--as NAME` as `X-Cockpit-As`. Requests time out after 60 s. Exit codes: 0 done, 1 error (the server's `detail`, or "not reachable"), 3 `step put` left a closed step alone (`StepSkipped`). `item put` and `step put` list their JSON fields in `--help` (`ITEM_FIELDS`, `STEP_FIELDS`).

| Command | Calls |
|---|---|
| `get [--json]` | GET `/api/state`: a text summary (counts, last sweep, warnings, failed messages with how to dismiss or retry them); `--json` without HTML, item copies, session prompts or tool inputs (`lean`) |
| `item get KEY` | GET `/api/items?key=` |
| `item put` (stdin) | PUT `/api/items` |
| `step put` (stdin) | POST `/api/steps` |
| `step done\|dismiss\|withdraw\|yield\|return ID [--note]` | POST `/api/steps/{id}/{action}`; `--note` only on done and dismiss |
| `step checked ID --note` | POST `/api/steps/{id}/checked` |
| `goals` | GET `/api/goals`, printed most important first; a paused goal has no place |
| `image get ID --out PATH` | GET `/api/item-images/{id}`, written to PATH |
| `image add ITEM --file PATH` | POST `/api/items/{id}/images`; ITEM is a key or id; type from the file's first bytes (PNG, JPEG, GIF, WebP) |
| `image remove ID` | DELETE `/api/item-images/{id}` |
| `send [--item ID [--step ID]] [--session UUID \| --new-in DIR] [TEXT\|-]` | POST `/api/messages`, then polls GET `/api/messages/{id}` each 1 s for up to 150 s; exits 1 if it fails or stays unsettled |
| `message dismiss ID --reason` | POST `/api/messages/{id}/dismiss` |
| `message retry ID` | POST `/api/messages/{id}/retry`, then waits as `send` |
| `feedback [--all \| --mark-read NAME (--through ID \| --ids A,B)]` | GET `/api/feedback`; marking posts `/api/feedback/read` |
| `deploy` | No API: installs the committed `deploy_branch` into the service's venv, pushes it and restarts the service (docs/LOCAL.md) |
| `writing list [--json]` / `writing get ID` | GET `/api/writing`, each with who wrote it and the path of that session's transcript under `~/.claude/projects/` / GET `/api/writing/{id}`, the whole text |
| `spec get --out PATH` | GET `/api/spec`; prints the version |
| `spec edit --old-file A --new-file B` | POST `/api/spec/part`; an empty B removes the part |
| `spec put --version V PATH` | PUT `/api/spec` |
| `patterns --days N [--json]` | GET `/api/patterns` |
| `briefing put` (stdin) / `briefing get` | POST `/api/briefings` / GET the newest |
| `sweep request --reason` | POST `/api/sweeps/request` |
| `sweep start` | POST `/api/sweeps/start`; prints the sweep id |
| `sweep finish ID (--summary\|--error)` | POST `/api/sweeps/finish` |
| `permission report` (hook JSON) | PermissionDenied hook: POST `/api/permissions/requests`, kind `denied` |
| `permission ask` (hook JSON) | PermissionRequest hook, below |
| `permission list --session UUID` | GET `/api/state`, filtered to the session's open and allowed-once calls |
| `permission withdraw (ID... \| --all) --session UUID` | POST `.../{id}/withdraw` or `/requests/withdraw-all` |
| `permission propose ID --session UUID [--sentence]` | POST `.../{id}/propose`; stdin without `--sentence` |
| `attach SESSION` | no server call: finds the session in `claude agents` and shows it in tmux (`attach.py`, see 11) |

`permission ask` posts the call (kind `asked`) with strings clipped to 2,000 characters and lists to 50. When the reply is already `allowed`, it prints the allow decision at once. Otherwise it polls every 2 s for up to 1,500 s (`permissions.ASK_WAIT_SECONDS`). Each round it reads the transcript's last 4 MiB: a result for the call there means the session answered the dialog, so it posts `settle` `answered` and exits silent. An `allowed` or `denied` state on Cockpit is printed as the hook's decision. An unreachable server is waited through. At the end it posts `settle` `expired` and prints the user's answer if one landed meanwhile (see 6).

## 11. The page

Six routes serve static HTML from `src/cockpit/static/` with `Cache-Control: no-cache`: `/` (`index.html`, `app.js`, `views.js`), `/spec`, `/skills`, `/skills/<name>` (all `spec.html`, `spec.js`), `/briefing` (`briefing.*`), `/usage` (`usage.*`). All share the header with the tabs Cockpit, Board, Briefing, Usage, Spec, Skills, and load:

| File | Role |
|---|---|
| `style.css`, `motion.css` | layout, function and the base rules |
| `marks.css` | where each mark (UI-25, UI-34) stands and its size: the CSS sets `--glyph` to a `--mark-NAME` mask |
| `look.css` | loaded last; the page's skin (paper, white cards, hairlines, Source Serif headings, Inter), every rule under `:root` |
| `icons.js` | `<head>`, no defer: every icon as a 16×16 line drawing; sets each as a mask on `:root` (`--mark-NAME`), and `Icons.icon(name)` makes the inline SVG |
| `motion.js` | tooltips, entrances, redraw animation (`Motion.redraw`) |
| `presence.js` | `POST /api/presence` on real input, at most once a minute (see 7) |
| `shell.js` | `CockpitShell.lines(command)`: a blocked Bash call's command one part per line, each word with its kind for the colours (PERM-22); node tests load it with `require` |

Text goes in with `textContent`; only the server's `*_html` fields use `innerHTML`. `render.py` makes them: CommonMark with tables, raw HTML escaped, images off, links limited to http/https/mailto, opened in a new tab; the one HTML passed through is GitHub's `<details>`/`<summary>` block.

### Board: two views, one poll

`index.html` holds both views; `views.js` sets `data-view` from the URL (`#board` is Board, else Cockpit). Both stay in the DOM, one hidden, so every section stays current. Cockpit holds `#blocked`, `#next`, `#queue`, `#goals`, `#feedback`; Board holds `#work`, `#sessions`, `#messages`, `#patterns`, `#time`, `#permissions`. Above both, the overview strips (VIEW-2/5/6/7) show one lamp per open item by `ball` and again by stage; a group's plate lists its items, and a ring marks items new or moved since the user last opened that plate (`localStorage` `cockpit-overview-seen`; open 800 ms marks seen). An item counts as worked on while one of its sessions, or of the sessions its open steps name or went to (`step_sessions` on the board's items), uses Claude now (`working_now`) or, while it runs (`alive`), waits for a command or subagent it started (`in_flight` `local_bash`, `local_agent`); a session at a dialog, or one that only waits for a scheduled prompt, does not. By stage, an item before dev with no PR goes under Research: a PR is the item's `pull`, a `/pull/` link, or a `gh:` key with no `/issues/` link.

`app.js` polls `GET /api/state` every 5 s (`POLL_MS`) while the tab is visible and redraws at least every 60 s (`RERENDER_MS`). It redraws when a fingerprint of the state less `now` and `usage` changes; usage redraws only its header pill. `render()` draws the header, then each entry of `SECTIONS` (`renderBlocked`, `renderSteps` for `#next`/`#queue`, `renderWork`, … `renderPermissions`) inside `Motion.redraw`. Patterns, Your time and Permissions fetch `/api/patterns`, `/api/time?days=14&tz=…`, `/api/permissions` when opened.

Redraw rules (UI-16):

- A poll skips a section holding the focused field or the feedback pick, and redraws once focus leaves. The user's own actions redraw all and restore focus and caret by `data-key`.
- `safeRender` waits while text is selected and from pointer press until the click lands (≤ 3 s; 400 ms after release on touch).
- Open sections and folds survive: `rememberOpen` saves a disclosure's state on the click, before the toggle event.
- Drafts live in `ui.drafts` and `localStorage` `cockpit.drafts`; a send clears one only if it still holds the sent text.
- Actions draw optimistically (`ui.pending`); a counter (`ui.tick`) drops the optimistic change once a state requested after the server's answer arrives. Undo and Take back queue behind the action they undo.
- The message box on an item row and on a step card has an Ask while it works button beside Send while it writes to the item's Claude session and that session works (MSG-11); its tooltip says Send waits for the session's turn. The button calls `askSideChat`, which toasts at once. `sideChatBlock` draws the item's `side_chats` above that box, the last three exchanges open and the older ones under Earlier; Send to the session calls `/api/side-chats/{id}/send`.
- Motion animates heights (240 ms), moves, entrances and exits, and holds the scroll on what the user looks at; not on first paint, after the tab was hidden, within 2 s of a key press, or past 80 moves. Changed words get a 1.2 s grey wash; Next up compares part by part (`data-parts`). Reduced motion keeps fades and the wash.

### Steps and items

- **Next up** is the first queue step as a large card; five more show as rows (`QUEUE_TOP` = 6), then "Show N more", then the groups Ready next and Snoozed (see 7). The work beyond the queue follows in the same list (`renderWork`, VIEW-18), under no heading and as close as the queue's own groups (`--section-gap`): Matters most, the groups by `ball` except `you`, then Closed. A row expands in place to the card. A closed row leads with the item's short title in bold, the ask after it in the second colour (SESSION-3; a long older title stops at 26 characters, whole in its tooltip); on a phone the title takes a line of its own.
- A card: priority tag, the item's title (on Next up a 19 px heading in the "Next up" line, SESSION-3), "step 1 of 2" beside it while the item has other open steps (`stepOf`, SESSION-4; a row shows it after the item's title too), goal and blocks chips, check mark, the ask, why-now with ≤ 2 reason chips, the body (labels "What changes.", "What you decide.", "Ready.", "After." become margin icons), images, details, the draft (Copy writes `text/html` and Markdown `text/plain`; folds past 6 lines or 480 chars), links (4, then "+N"), the last run, a command or permission block with Run or Allow (NEXT-18), one-click answers (NEXT-21; a closing answer in plum, CONTROL-15), the keys Done (a square check that closes only the step; on the session's last open step the key reads Archive session; Done on a `read:` step is always the check, as the server only closes it), Snooze, More (with Dismiss and Close item, which asks for a reason and names the item) and the session key, and the composer. On the item's last open step Done carries a chevron and opens the finish panel under the keys (`finishPanel`): the question "How does <item> end?" and three options, each with a line on where the task goes and how to get it back: Task done (plum; the item moves to Done this week in All work, Undo on the notice), Not needed: close it (opens Close item's reason box; Closed under the queue lists it for a day with Unarchive) and Not done yet (focuses the reply box; the task stays open). A footer says which session hears the choice and that nothing is deleted. E opens the panel with Task done focused, so E then Enter finishes from the keyboard. Task done plays a short check-mark burst while the card lifts away and the item's light leaves the status lights; Undo shows at once.
- **Overlay** (UI-19): while a step's timer is not running, its content after the why is blurred under "Start this step" ("Continue this step" once timed); a press removes it and starts the timer, a pause covers it. On a snoozed step it reads "Unsnooze and start": `wakeAndStart` wakes the step (`snooze` with `until: null`, as Unsnooze) and starts its timer once Cockpit answered, since `start_timer` refuses a snoozed step (feedback 248, 249). Answers, Run and Allow work without it.
- **Running or paused** (TRACK-6): a step card is `on-clock` while its timer runs and `paused-clock` once it ran (`clockClass`). Running: its clock ticks in a lit readout (a soft amber block, no outline), and `body.timing` steps every other section (and the other queue rows) back to 55 % and mostly grey; the card carries a 6 px solid accent bar along its top, inside the card and over its edge (`.next-card.on-clock::after`), and a running queue row a 4 px top bar; no frame, halo or label. A capture-phase `click` or `focusin` on a field outside that card (`pauseOutside`) pauses the timer after the press lands and toasts "Paused: you left the step" with Continue; `KEEPS_TIMER` lists what leaves it running (header clock, page tabs, the brand menu that holds them and the feedback entry on a phone, dialogs, toast, feedback). Paused: the overlay shows the stopped clock above its key, and the header shows a "Paused" chip with play for `ui.pausedStepId` (the step last paused here) or Next up. Paused clocks (`.paused-time`) breathe slowly (to 50 %, 900 ms fades) with `body.pulse-dim`, which `tickTimers` toggles each second.
- **Time added while away** (TRACK-5): the page notes when the user left it (`ui.leftAt`: window blur or hidden; or `ui.lastInput` once three minutes pass without pointer, key or wheel input, `IDLE_MS`). On return, while a timer runs and it counted 30 s to 30 min meanwhile, `cameBack` waits `BACK_SETTLE_MS` (1.5 s), so the press that brought the user back can land, and `offerUndoAdded` sets `ui.added` only when the same step's timer still runs and the step is still in the user's queue or ready next and not handed off: the header shows "+1m 35s" beside the clock (`.time-added`, a pop and three glows, kept in place across redraws by a negative `animation-delay` set through `el.style`, since the page's Content Security Policy drops a `style` attribute, gone after 15 seconds, `ADDED_SHOWS_MS`; two minutes lingered, feedback 250), and a toast offers Undo. Leaving again before that check ran keeps the first leave (`leftPage` cancels the pending `ui.backCheck`), and the count runs from the later of the leave and the timer's `started_at`, so a time correction meanwhile restarts it; the badge goes up through `safeRender`, which waits while a press is under way. A press under way puts off the whole offer, which then checks again; while a notice with Take back shows, only the badge offers Undo, since replacing that notice would send its message at once. Pressing the badge asks "Undo adding 1m 35s?" in the time dialog. Undo is a correction (`POST /api/items/{id}/time`) to the item's time less the added seconds, so the running timer runs on from then. Half an hour or more is TRACK-4's server-side question.
- **Steps the user is on** (NEXT-16, NEXT-28): the queue follows the server's order, except placed steps (`ui.placed`, id → index): a step takes the place it is drawn at when its timer starts and keeps it, paused too, until the user presses Reorder or it leaves the queue (`placeSteps`, `shownOrder`). Reorder shows on a placed step drawn away from its ranked place; it pauses the step's timer, drops the placements of steps whose timer no longer runs and scrolls to Next up. A step the user has open, drafted, timed or placed that leaves stays as a dimmed "Left your queue" row. An agent's rewrite marks it "Updated".
- **Priority tag** (CONTROL-7): click cycles normal → high → urgent → low, right-click back; it PATCHes the item and reorders with `PRIORITY_BONUS`, a copy of `rank.py`'s.
- **History** (VIEW-10, VIEW-13): `historyBlock` draws `GET /api/items/{id}/history`, fetched again when `historyVersion` (the item and its open steps) changes or after 15 s (`HISTORY_STALE_MS`); `refreshShownHistories` checks every 5 s for a drawn history that old and refetches it, redrawing only when it changed, since a reply can come in with no other change to the page. Turns are read every 10 s, so a reply shows within about half a minute (feedback 251). Each entry is one exchange: the user's action (a message, an answer, Run or Allow; a text over 140 characters shows its summary, or its first words, with Show all) and what came back: the step version an agent put up after it ("Step"), a closure ("Closed", "Dismissed"), else the reply the session's next turn ended with ("Reply"). Between two entries a bar splits the time into agents working (a turn of one of the item's sessions, or a session working now), you on it (the step timer), waiting on you (an open step in the user's queue) and waiting; each stretch's times are its tooltip, the totals sit under it, and other authors' messages fold into one line. Run and Allow are answered only from the session Cockpit handed the step to with the press (`history._pressed_session`), and the user's Done and Dismiss come from their `step.done`/`step.dismiss` events. Waiting on you ends when the item's last open step closes, and the user's own Done or Dismiss waits for no answer. An action that is only a press (Run, Allow, the user's Done or Dismiss) whose answer is a closure or nothing becomes a note on the entry before it, which takes over its time and its others (`history._fold_presses`, feedback 291). The entry's `folded` keeps each such press's time and step: the card counts it as an action on that step when it picks the current exchange, and the story's input lists it at its time. A press an agent answered with a step or a reply, or has yet to answer, stays an entry. On a step card, after play, it sits above the body: the story so far as lines, each with its age (`storyEntry`, feedback 289), Earlier (N) with one bar for the time of all the exchanges it folds, a part per kind (`earlierTime`, feedback 286), the previous exchange in quiet lines, then the current one (the user's last action on this step or on the item, else the item's last action), whose answer is the step itself; a reply there shows whole, not its summary (feedback 251). On an open item row under All work every exchange shows. Ages read "… ago" with the exact time on hover, as on message rows (MSG-6). An entry's age under an hour sits on green that shows how fresh it is (VIEW-19, feedback 318): `freshness` is 1 up to two minutes (also for a time ahead of the browser's clock) and falls on a log scale to 0 at an hour, and `.hist-when.fresh` mixes `--fresh-green` at 10 % + 45 % × that into its background; from an hour on there is none. `--fresh-green` is `--ok` in the light look and a darker green in the dark one, so the text keeps 4.5:1 at full strength. The green reaches into the column gap; under 640 px the age column is 64 px wide (was 56) so "20 min ago" and its green fit. `histWhen` draws the age with `data-ago`, and `tickTimers` sets each one's words and green every second, so both follow the clock between history redraws. Test: `tests/browser/fresh_ages.cjs`.
- **The work beyond the queue** (`#work`) groups items by `ball`. Each item shows once: an item with a step on Next up, in the queue, Ready next or Snoozed shows only as that step, so it has no row there, also when its `ball` is `agents` because its session works on while its `read:` step waits (feedback 275). The status lights still count by `ball`, so a group's caption adds how many more of its items show as a step above. A step card folds in its item's project, sessions and controls (`taskFold`: priority, pin, goal, stage, blocks; Close item stays in the card's More menu). `itemControls` takes a `place` that keys its menus and Blocks field per copy (`${item.id}` on the row, `${item.id}:step:N` in step N's fold), so two steps on one item keep their own open menu and focus. A to-do's step card carries `data-drop-item` as its row did, so pasted images attach. `openInWork` (views.js) opens an item's row, or its step through `openItemStep` when it has no row, and returns what it showed. **Blocked and waiting** draws the cards of 6; **Sessions** shows 10 rows, each with an iTerm2 link (`iterm2:/command?c=…` from the state's `attach` with the short session id; none on touch screens).

### Header and overlays

- Counts, each when non-zero: "for you", waiting permissions, one red count for auto-mode blocks plus failed messages, `agents_working`, sessions at a terminal dialog. Then the usage pill (UI-12; per window share used, time gone, gauge coloured by `pace`; hourglass when the report is over 30 min old), the gcloud gauge (UI-17; a cloud filled by the time left, emptying from the top, green then orange from half, a warning sign in the last hour, a red error sign once signed out; sign-in box in the banner via `/api/gcloud/sign-in` and `/code`), Update with its freshness bar, and the sweep menu (Full sweep now). The brand menu holds the per-browser Vim editing switch above Sign out on every page (`prefs.js`).
- **Build version** (UI-13): `app.build_version` hashes every file of the package (`__pycache__` excluded) to 12 hex once at `create_app`; the state carries it as `version`. When it differs from the page's first, "New version · Reload" shows; the page never reloads itself. Reload keeps open rows, order, focus and scroll in `sessionStorage` `cockpit.reopen`.
- Banner: sweeps stopped (Restart, `POST /api/sweeps/resume`), gcloud signed out, server warnings, "Cockpit could not refresh" after 60 s of failed polls.
- Toasts: one at a time, 8 s, paused under the pointer; Undo sends the opposite action; `gone` runs when one leaves unpressed and releases a hand-off (`releaseHandOff`, see 5). While a toast's Add more box is open, a new toast waits (`ui.toastWaiting`, the newest of several) and shows once the box closes or the toast goes. Each toast gets its number (`ui.toastCount`) when it is asked for, waiting or not; `ui.toastShown` is the number on screen, and `retoast` and `offerFollowUp` on a waiting toast apply when it shows. A press on a toast's button closes it (`closeToast`), runs the action, then shows the waiting toast, so the action reads the toast it was pressed on.
- A refused send puts its words and To back into their box (`putBack`), unless the box's To changed since, also when the box is empty now: the refusal's toast then keeps the words in its tooltip. Words a closed page left unsent (errors.js `notSent`, reported on the next page load) go back by the same rule, read from the stored choices (`writesElsewhere`), and otherwise stay in the notice.
- A priority's box saves on leave or Enter (`rewordGoal`); words saved while its earlier save is on its way wait in `ui.goalsAfter` (a newer wording replaces a waiting one) and are compared with the text that save left on the server once it is done.
- A priority moves by dragging its place number (CONTROL-11, `dragGoal`), with a mouse or a finger: past 4 px the row lifts (`li.dragging`) and follows the pointer, a neighbour steps round it once the row's edge passes the neighbour's middle (read from `offsetTop`, so the glide animation does not count), and letting go sends one `POST /api/goals/{id}/move`. The place sent is right after the goal now above the row, counted in the goals of the latest state (`dropPlace`), so a goal a poll added or dropped meanwhile does not shift it; when that goal is gone the drag ends as a cancel. A cancel or a lost pointer capture puts the list back. One drag runs at a time, heard on the document for its own pointer id only, so a second finger does nothing and a lost capture still ends it when the handle has left the page. No drag starts while feedback picks a part or a new goal is still being saved (a string id in the drawn state), and one that ends while feedback picks moves nothing. From the press on, `ui.goalDrag` holds back the `goals` redraw (`render` sets `pendingRender`), so the save of a goal's box that the press blurs does not redraw the list under the pointer; motion.js shows no hover tooltip while a button is held. The place has `tabindex="-1"` because Chromium's touch adjustment would otherwise move a finger's press onto the goal's text box. The up and down keys stay for the keyboard.
- Feedback mode (FEEDBACK-2..4, key `f`): a capture-phase click listener picks the nearest `PICKABLE` part; Wider/Narrower walk up to the whole page; Send posts `target` (`page:<area>[/step N|/item N][/session UUID][/<kind>]`), `quote` (≤ 2,000 chars) and `step_id` or `item_id` to `POST /api/feedback`. Writing feedback pauses the step's timer and times the feedback (`ui.feedbackHold`). Good writing (FEEDBACK-8) in the same box posts the pick to `POST /api/writing` instead, with the box's text as the note: a step card as `step`, a link to a shared page as `page`, anything else as `part`; a step's More menu marks the whole step, and the other tabs (`feedback.js`) mark parts. Good writing ends feedback mode, as Send does.
- `#time-dialog` (TRACK-4) asks about an `away_since` on the timer and sets an item's time: lower, higher, or `+20m`, which goes to `/time/add` so the browser's clock does not change the amount (TRACK-7). The header chip has no + of its own (feedback 246): its clock opens the dialog.
- Tooltips: every `title` moves to `data-tip`, opens after 400 ms; `data-time` adds the exact time, `data-key` the shortcut; a 500 ms long press shows it on touch. An element with `data-tip-card="<name>"` and a `tipCard()` builds a card instead (the usage pill's, UI-37): it takes the pointer, stays 300 ms after the pointer leaves the element or the card (`CARD_LEAVE_MS`) and while the pointer is on either, and a redraw fills it again from the element of the same name, however it opened, keeping focus on the control of the same name. Opened by focus, it stays while focus is on the element or a control; Tab on the element steps into its controls, Tab past the last returns to the element, and Escape on a control goes back to the element. The usage card ends with the account choice of the Usage page (SESSION-17): 30 min, 2 h or 1 day per signed-in account, and Back to the usual order, through `POST /api/accounts/prefer`. A card is at most the window's height less 16 px and scrolls inside itself; a scroll elsewhere on the page closes it, its own scroll does not.

### Looks and layout

One look (UI-29): Inter, Source Serif 4 headings, hairlines, rounded corners; fonts ship in `static/fonts/`. Icons and marks are line drawings in one style (UI-34): 1.5 px round strokes on a 16 px grid, drawn at 12 px beside small text, 14 px before a heading and in buttons, 16 px elsewhere. A visual change is checked light and dark, at 1440 and 390 px. Colours are OKLCH tokens: amber waits on the user, red failure, blue agent working, green done (usage pace excepted). Max width 1320 px; breakpoints 1000 px (side column below, two-line header), 1001–1279 px (Spec, Skills, read Briefing move to the brand menu), 640 px (phone) and 400 px; `pointer: coarse` gives small controls 44 px tap areas.

The command switcher (`keyboard.js`, Ctrl+K) lists pages, actions, the unarchived items in the state (open work and recently done work) and sessions. An item matches on its key, title, summary (a to-do's own words) and `agent_summary`. A session matches on its name, provider, folder and id, and on the title, summary and `agent_summary` (not the key) of every item not yet done whose `sessions` lists it; a session found only through those words ranks just below the best-scoring of those items, so Enter opens the work (SESSION-3).

Session prompt/reply composers can opt into CodeMirror 6 with `@replit/codemirror-vim` through **Vim editing** in the brand menu (every page) or the command switcher. `frontend/prompt-editor.js` builds to the checked-in `static/prompt-editor.js` using the locked dependencies and `build.mjs`; the latter also collects complete dependency licenses. Node is needed only to rebuild this artifact. `prompt-editor.css` skins the editor. The setting is browser-local (`cockpit.vim`, off by default) and follows storage events between tabs. Other textareas stay native.

`CockpitEditor.create` wraps the existing draft textarea. CodeMirror changes update that backing field and emit its normal input event, so saving, recipient selection and Send share the existing path. Views are keyed by draft key and reused across synchronous redraws to retain selection, Vim state and undo history. `captureFocus` and `focusDraft` include editor content; polls hold a section while it has editor focus, as with native fields. Removed composers destroy their views. Cmd/Ctrl+Enter uses the current composer's Send callback; normal app shortcuts already suspend within contenteditable fields, including Vim Normal mode. Tab remains available to leave the editor. The index response adds a fresh **style-only CSP nonce**, consumed by CodeMirror's style facet; inline scripts remain disallowed.

### Spec and skills pages (`spec.js`, `spec.py`)

`spec.js` picks from its path the spec (`/api/spec`), the skill list (`/api/skills`) or a skill (`/api/skills/{name}`), and polls every 15 s while visible. `spec.blocks()` splits Markdown into headings, paragraphs, list items (`- ` or `7. ` with indented lines), table rows (not header or separator) and code blocks (fences, a skill's frontmatter), each with exact text, line range and key: `spec:<ID>` for a requirement row, else `spec:<section>:<first words>` or `spec:#<heading>`; skills use `skill:<name>:`. The view adds HTML, `version` (16 hex of the text's SHA-256), and comments from 14 days (`SPEC_COMMENT_DAYS`) by key, plus `unplaced_comments`.

- **Comment**: `POST /api/feedback` with the block key as `target`; a sweep handles it (see 7).
- **Part edit**: `POST …/part` with `old` (the block's text) and `new` (empty removes). No match, or several, is a conflict. The user's edit of a requirement row replaces its Last change with "YYYY-MM-DD edited by <name> on Cockpit"; git keeps every earlier change.
- **Whole edit**: `PUT` with the starting `version`; a mismatch is a conflict, and "Save over newer changes" resends with the latest version.
- Edits run under one lock, write via a temp file and commit that file alone. A skill edit requires the checkout on its sync branch, pulls `--rebase --autostash` before and after the commit, and pushes `HEAD:<branch>`. Git calls time out at 30 s. The reply has `changed`, `committed`, `commit_error`. A poll that finds the file changed keeps an open editor and shows a reload banner. Skill edits are user-only (see 9).

`/writing` (FEEDBACK-8), linked from the Skills list, lists `/api/writing` newest first: title, kind, date, the item, who wrote it and the session, the skills it had loaded with their versions (folder and load date on hover), the user's note, and the text (a step as rendered Markdown, a page as a link to it, a part as a quote; long texts fold). Remove takes two presses.

### Briefing and usage pages

- `/briefing` (VIEW-8): the newest briefing or `?id=N`, earlier days beside it, and while the newest request is unanswered, that it is being written or why not. Opening an unread one posts `/api/briefings/{id}/read`. Checks every minute. The tab shows an amber light while `briefing.unread`.
- `/usage` (SESSION-9, SESSION-16): `/api/spend?period=` this week, 1, 7 or 30 days, as share of a weekly limit, API list price or that share at the plan's price. Top to bottom: the weekly meters; the last 30 days as bars of use and steps done; three tiles (the period's total with its calls, turns, sessions and the subagent and after-task shares; the cost lost to cache misses; the share of input read from the cache) and the cost by kind of token as one bar with a legend; Where it went, ranked bars of the six biggest sessions, skills and starts of work; Cache misses, the definition in words and ranked bars of the sessions and turns with the costliest misses. One disclosure, All the tables, holds the sortable tables (by model, session, skill, start of work, kind of session, the biggest turns, Codex), each with Subagents, After tasks and Cache misses columns; a card's All in the table opens it at that table. Refreshes every minute, every 5 s while the server is still counting (see 8).

## 12. Tests

- `uv sync --extra test`; `.venv/bin/python -m pytest -q -p no:warnings`; lint `uvx ruff check src tests`.
- One `tests/test_<area>.py` per module or feature. `conftest.py` uses `tests/setup.toml` (a user named Sam); its `world` fixture builds the app on a temporary database with a signed-in `TestClient`, a temporary git `spec_repo`, temporary Claude settings, `FakeCache` sessions, `FakeRunner` for every `claude` command and `fake_gcloud.py`. `world.agent(name)` gives agent headers; `anonymous` has no cookie. No test touches live data or sessions.
- `test_setup.py` fails when any file in the repo contains the installed user's name or the part of their email before the @ (read from `~/.config/cockpit/setup.toml`), so code, tests and docs say "the user" and take the name from the setup. Without an installed setup it is skipped.
- `test_history.py`: step versions, turns read once each, pairing actions with answers, the time split, summaries and a failed one, the route.
- Pages have no unit tests. `tests/browser/` holds hand-run Node 18+ scripts using Playwright's Chromium (`README.md` there details them). `serve_slow.py` serves the checkout on copies of the live database and Claude files, with fake sessions, holding each non-GET `/api/` call 2 s; `serve_preview.py` does not hold. `instant_update.cjs` (UI-8, ~3 min) passes each control whose effect shows within 300 ms; `usage_colours.cjs` (UI-12) checks the usage pace colours; `shots.cjs` takes screenshots.

## 13. Deployment

1. Non-editable install, so the service ignores checkout edits: `uv pip install --reinstall-package cockpit --python ~/.local/share/cockpit/venv/bin/python <checkout>`. `~/.local/bin/cockpit` links to the venv's `cockpit`; `desk` to `cockpit`.
2. `~/.config/cockpit/` as in 1; the server creates `token` and `cookie-key`.
3. systemd user unit `cockpit.service`: `ExecStart` the venv's `cockpit-server`, `Restart=on-failure`, `RestartSec=5s` and the full login `PATH`, which sessions it starts inherit. Lingering is on. `claude` runs in its own scope (see 5), so a restart leaves sessions running.
4. Caddy serves `cockpit.34-74-51-185.sslip.io` (ACME TLS, HSTS) with `reverse_proxy 127.0.0.1:8790`, removing `Authorization`, `Forwarded` and `X-Forwarded-*`; uvicorn has `proxy_headers=False`. `desk.34-74-51-185.sslip.io` redirects there. Apply: `sudo caddy validate`, `sudo systemctl restart caddy` (no admin API, so no reload).
5. `~/.claude/settings.json` runs `cockpit permission ask --as permission-hook` on `PermissionRequest` (1800 s) and `cockpit permission report --as permission-hook` on `PermissionDenied` (10 s). `cockpit-standing-rules` adds the standing rules and attribution hook (see 6).
6. The checkout `~/dev/keeper/desk/.claude/worktrees/desk-v1` (on the user's long-lived personal branch, named by `git config cockpit.pushBranch`) has `.githooks/post-commit`, and the repo's `core.hooksPath` (shared by every worktree) names that folder by its absolute path; the hook pushes each commit on that branch to the branch of the same name on `Keeper-Dating/cockpit` within 20 s (CODE-1), and a failed push is retried by the next commit. `main` takes changes through pull requests (CODE-4).

Redeploy: step 1's install, then `systemctl --user restart cockpit`; the page sees the new build version and offers Reload (see 11).
