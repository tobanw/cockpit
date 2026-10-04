# Desk — technical spec

This spec turns [PLAN.md](PLAN.md) into a buildable design after the plan reviews (Fable and Codex astra, 2026-10-04). The requirements and their evidence are in [SPEC.md](SPEC.md); the reasoning is in [REASONING.md](REASONING.md).

## 1. Shape

- One Python 3.12 process: FastAPI + uvicorn on `127.0.0.1:8790`, a systemd user unit `desk.service`.
- One SQLite file: `~/.local/share/desk/desk.db` (WAL mode). A daily `sqlite3 .backup` copy goes to `~/.local/share/desk/backups/`, kept 14 days, run by the server's own background thread at the first request after 03:00 UTC.
- Caddy publishes `https://desk.34-74-51-185.sslip.io` → `127.0.0.1:8790`, with the same `tls { issuer acme { disable_http_challenge } }` block the your-type site uses.
- The page: `static/index.html`, `static/app.js`, `static/style.css`. No build step and no framework. It polls `GET /api/state` every 5 s while the tab is visible.
- CLI: `desk` (a Python console script in the same package) that calls the HTTP API on `127.0.0.1:8790` with the agent token.
- Skill `desk` in the canonical skills repo: how agents use the CLI, and the sweep procedure.

There is no relay session and no delivery mod: the server delivers messages itself (section 6).

## 2. Access

**Browser.** Google sign-in (OpenID Connect code flow with PKCE), copied from the your-type proxy (`your-type-demo-v1/app/src/your_type/loopback_research_proxy.py`).

- `GET /auth/google` → Google with `state`, `code_challenge`, `hd=keeper.ai`, `login_hint=fela@keeper.ai`; a 10-minute `__Host-desk_sign_in` cookie holds `state.verifier`.
- `GET /auth/google/callback` → exchange the code (client secret + verifier) at Google's token endpoint, decode the ID token from that TLS response, and admit only when `iss` is Google, `aud` is the client id, `exp` is in the future, `email_verified` is true, `hd` is `keeper.ai` and `email` equals `fela@keeper.ai`. Anything else gets a 403 page naming the account.
- On success: a 30-day `__Host-desk_session` cookie, `<expires>.<hmac>`, keyed by HMAC(client secret, "desk-cookie-key"), with `Path=/; Secure; HttpOnly; SameSite=Lax`.
- `POST /auth/sign-out` clears it.
- The OAuth client is the existing "web" client in project keeper-fela-dev, copied to `~/.config/desk/google-oauth-client.json` (0600). Fela adds the redirect URI `https://desk.34-74-51-185.sslip.io/auth/google/callback` in the Cloud console once.

**Agents.** `Authorization: Bearer <token>`; the token sits in `~/.config/desk/token` (0600), created on first start. The token is the same trust level as the devbox user.

**Every route but `/auth/*` and `/healthz` needs one of the two.** Unauthenticated page requests redirect to `/auth/google`; unauthenticated API requests get 401 JSON.

**Writes from the browser** (POST/PUT/PATCH/DELETE with the cookie) must carry an `Origin` header equal to the configured origin; otherwise 403.

**Who can do what.** Both callers can read and write items, steps, goals, guidance and sweeps. Only the browser can create a message authored by Fela and only the browser can write feedback. Messages created with the token are authored `agent:<name>` (the CLI passes `--as <name>`, default `agent`) and are delivered with a different prefix (section 6). Every row records `updated_by` (`fela` or `agent:<name>`).

## 3. Data

SQLite tables. JSON columns hold lists; times are ISO 8601 UTC strings.

**items** — one piece of work or one thing to answer.

| column | type | notes |
| --- | --- | --- |
| id | integer pk | |
| key | text unique | stable source key, e.g. `gh:Keeper-Dating/algo#1540`, `linear:AI-3508`, `slack:C123/1727.55`, `session:<uuid>`, `note:<slug>`; upserts match on it |
| title | text | short |
| summary | text | one line: where it stands |
| project | text | repo or area, e.g. `algo` |
| kind | text | `work` (code, ticket), `reply` (Slack, Linear comment, email), `other` |
| stage | text | `planning`, `building`, `review`, `dev`, `staging`, `prod`, `done` (work items); null for replies |
| waiting_on | json | list of `{kind, who}`; kind ∈ `fela`, `agent`, `bot`, `person`; who is a session id, bot name (`IG-11`, `R2`, `Codex`, `CodeRabbit`) or a person's name |
| priority | text | `high`, `normal`, `low` |
| goal_id | integer null | → goals.id |
| blocks | text | whose goal it blocks, in words; empty when none |
| near_done | integer | 0/1, set by the sweep (last approval, final merge, release) |
| sessions | json | list of session UUIDs |
| links | json | list of `{label, url}` |
| pinged_at | text null | when someone last created it or pinged Fela about it |
| touched_at | text null | when Fela last worked on it (his last message in a linked session or thread) |
| created_at, updated_at, updated_by | text | |
| archived | integer | 0/1; archived items leave all views |

**steps** — what Fela needs to do now on an item.

| column | type | notes |
| --- | --- | --- |
| id | integer pk | |
| item_id | integer | → items.id |
| ask | text | one line, the action, e.g. "Pick how to clean up dev and staging" |
| why | text | one line: why now |
| body | text | Markdown: context for someone with no memory of the item |
| details | json | list of `{title, body}` collapsed sections (Markdown) |
| draft | text | Markdown draft reply or review comment; empty when none |
| kind | text | `decision`, `review`, `reply`, `approve`, `test`, `unblock`, `read` |
| score | integer | 0–100 from the sweep |
| reasons | json | list of short labels shown as chips, e.g. `["weekly goal", "2-min decision", "blocks Cody"]` |
| status | text | `open`, `done`, `dismissed` |
| pin | integer null | Fela's pinned order (1 = top); null when not pinned |
| nudge | integer | Fela's persistent adjustment, −30…+30 in steps of 15 |
| snoozed_until | text null | |
| created_at, updated_at, updated_by, closed_at | text | |

**goals** — `id, week ('2026-W40'), text, position`.

**messages** — `id, author ('fela' | 'agent:<name>'), item_id null, session_id null, new_cwd null, new_name null, text, state ('queued','sent','failed'), via ('socket','resume','new'), detail, created_at, sent_at`.

**feedback** — `id, step_id null, item_id null, text, created_at, read_at null`.

**kv** — `key, value (json)`: `guidance` (Fela's free text), `last_sweep` (`{started_at, finished_at, summary, error}`).

Migrations: a `schema_version` pragma and an ordered list of SQL scripts applied at start.

## 4. Live sessions (no model, no sweep)

On each `/api/state` the server uses a 10-second cache of:

- `claude agents --json --all`: id, sessionId, name, state (`working`, `blocked`, `done`, `stopped`, `failed`), status (`busy`, `idle` when alive), pid, cwd, startedAt.
- `~/.claude/jobs/<id>/state.json`: `detail`, `needs`, `intent`, `children` (linked PRs), `updatedAt`.
- the last line of `~/.claude/jobs/<id>/timeline.jsonl` for blocked sessions: `text` (the session's last message, Markdown).

The docs call `claude agents --json` the supported interface and the jobs directory unstable; Desk reads the jobs directory for the extra fields and degrades to the agents list alone when a file is missing or malformed (logged as an error, shown as a source warning in the header).

**Raw steps.** A session in state `blocked` whose UUID is not in any item's `sessions` with an open step gets a raw step, computed per request and never stored: ask = `needs` (or `detail`), body = last timeline `text`, links = `children`, kind = `decision`, reasons = `["session waiting"]`, a muted "raw" tag. The sweep replaces raw steps with written ones by creating an item linked to the session.

## 5. Ranking

Order of the queue:

1. Pinned steps, by `pin`.
2. All other open, unsnoozed steps by `rank = score + nudge + live` (ties: oldest first).

- `score` (0–100) and `reasons` come from the sweep, which applies Fela's ranking factors (SPEC RANK-2…RANK-11), his guidance text and his feedback. The skill states each factor and how much it usually weighs; Fela changes the weighting by editing guidance, not numbers.
- `live` (0–20) is computed by the server at request time so time-based factors stay current between sweeps:
  - `touched_at` within the last day: up to +10, falling linearly to 0 at 24 h;
  - `pinged_at` within the last 12 h: up to +10, falling linearly to 0 at 12 h.
  - These add a chip ("touched 40 min ago", "pinged 2 h ago").
- Raw steps: score 50.
- `nudge` is Fela's "more like this / less" per step: ▲ adds 15, ▼ subtracts 15, clamped to ±30, shown as a chip ("you raised").

Fela's controls: pin / unpin and reorder pins (▲▼ inside the pinned group); raise / lower (nudge); snooze (1 h, 4 h, tomorrow 08:00 local, next Monday 08:00 local — the browser computes the time); done; dismiss; feedback text; guidance text. All stay until he changes them; a sweep never clears a pin, nudge or snooze.

**Next up** is the first step in this order. The page keeps the card it shows until Fela acts on it or clicks "next", even if the order changes underneath; it then shows a small "order changed" note.

## 6. Messages

Fela writes in one composer. The target defaults to the item of the step he is looking at; he can change it to any item, any session (searchable list), or "new session in <repo>" (a list of `~/dev/keeper/*` checkouts). Text is required; a message without a target cannot be sent.

Resolving the target: an item resolves to its most recently updated linked session; a session is itself. Then:

1. Look up the session fresh (bypassing the cache): `claude agents --json --all`.
2. **Alive** (has a pid): connect to `/run/user/<uid>/cc-socks/<pid>.sock` and write one line: `{"type":"user","message":{"role":"user","content":"<prefixed text>"}}`. Verified 2026-10-04: an outside process's line is delivered to a session in a prompting permission mode (auto, manual); an idle session starts a turn, a busy one reads it between tool calls. A session in `bypassPermissions` mode holds it for approval; Desk cannot see that, so the page says "sent" and the session shows the hold.
3. **Not alive**: run `claude --bg --resume <uuid> "<prefixed text>"` with cwd = the session's cwd. Never resume a live session: `--resume` on a running session starts a copy.
4. **New session**: `claude --bg --name "<name>" "<prefixed text>"` with cwd = the chosen checkout; the new session id is read from the command output and linked to the item when there is one.

The prefix is `Message from Fela via Desk:` for Fela's messages and `Message from <name> via Desk:` for agent messages. It tells the receiver where the text came from; it is not proof (any local process can write to the socket).

States: `queued` → `sent` (socket write completed, or the command exited 0) or `failed` (with the error text). There is no automatic retry: a failed message shows a "retry" button. Deliveries to the same session are serialized by a per-session lock. Messages to the same session within 5 s of each other in `queued` state are sent in order.

## 7. Sweep

The `desk` skill's sweep procedure (run by any Claude session; "Sweep now" in the page starts one):

1. `desk sweep start` (records `started_at`; refuses while another sweep started less than 30 min ago and has not finished).
2. Read `desk get` (items, steps, goals, guidance, unread feedback, live sessions).
3. Collect:
   - sessions: the live list from `desk get`, each job's `needs`/`detail`/timeline, the transcript tail for Fela's last message time (never whole transcripts);
   - GitHub (`gh`): PRs authored by Fela or assigned to him, review requests, CI state, unresolved review threads, bot reviews (IG-11, R2, Codex, CodeRabbit);
   - Linear: notifications and comments mentioning Fela, priorities and due dates;
   - Slack: DMs and mentions without his reply.
4. Upsert items by `key`; set stage, waiting_on, priority, goal, blocks, near_done, pinged_at, touched_at, links, sessions.
5. Readiness: write a step only when Fela's specific input is needed now and the agent work needed to prepare that input is done. When a PR comment, failing check or missing draft can be handled without him, send that work to the item's session once (`desk send --session <uuid> --as sweep "..."`, skipped when the item already got a sweep message in the last 6 h) and mark the item waiting on that agent. When some work stays blocked on him, the step says what remains and why.
6. Write steps in the writing style (ask first; why now; context for someone with no memory of the item; collapsed details; links; a draft where it saves Fela time), and give each a score and reasons per the factors and guidance.
7. Close steps whose need is gone (merged, answered elsewhere): status `done`, `updated_by` the sweep.
8. Mark the feedback it read as read; `desk sweep finish --summary "<one line>"` or `--error "<reason>"`.

Fela's edits win: the sweep never changes pin, nudge, snoozed_until, or a step Fela closed, and never reopens a dismissed step for the same need.

## 8. API

All JSON. `GET /api/state` returns everything the page needs in one response:

```
{ now, me: "fela" | "agent:<name>",
  counts: {waiting_on_fela, agents_working, in_review, waiting_on_others},
  oldest_waiting_minutes,
  queue: [step + item summary + rank + live chips],   // ordered
  items: [...], goals: {this_week: [...], last_week: [...]},
  sessions: [...], unlinked_sessions: [...],
  messages: [last 30], guidance, last_sweep, warnings: [...] }
```

Writes:

- `PUT /api/items` (upsert by `key`), `PATCH /api/items/{id}`
- `POST /api/steps`, `PATCH /api/steps/{id}`, `POST /api/steps/{id}/{done|dismiss|pin|unpin|raise|lower|snooze|move}`
- `PUT /api/goals/{week}` (the full ordered list of texts)
- `PUT /api/guidance`
- `POST /api/messages`, `POST /api/messages/{id}/retry`
- `POST /api/feedback` (browser), `POST /api/feedback/read` (ids)
- `POST /api/sweeps/start`, `POST /api/sweeps/finish`, `POST /api/sweeps/run` (browser: start a sweep session)

Errors are JSON `{detail}` with 400 (bad input), 401, 403, 404, 409 (sweep already running).

## 9. CLI

`desk` talks to `http://127.0.0.1:8790` with the token.

```
desk get [--json]                      # compact text summary by default; --json for agents
desk item put  < item.json             # upsert by key; prints the item id
desk step put  < step.json             # create or update (id in JSON) a step
desk step done|dismiss <id>
desk goal set <week> "goal one" "goal two"
desk guidance                          # print Fela's guidance
desk send (--session <uuid> | --item <id>) [--as <name>] "text"
desk feedback [--mark-read]
desk sweep start | finish (--summary "..." | --error "...")
```

It exits non-zero with the server's `detail` on any error.

## 10. Page

One screen, top to bottom, max width ~1200 px, a side column from 1000 px:

1. **Header**: "Desk", counts with units ("3 waiting on you · oldest 2 d", "5 agents working", "2 in review", "4 waiting on others"), last sweep ("swept 40 min ago" or the red error), a "Sweep now" button, source warnings.
2. **Next up**: one large card: the ask (large), reason chips, why now, the body, collapsed details, links, the draft with a copy button, and actions: Done, Snooze ▾, Pin, ▲/▼, Feedback, and the composer pre-targeted to this item. "Next" moves to the next card.
3. **Queue**: the other steps as one-line rows (ask, item, chips, age); a row expands in place to the full card. Snoozed steps sit in a collapsed "Snoozed (n)" group at the end.
4. **All work**: items grouped by who holds the ball — Waiting on you, Agents working, Review bots, Other people, Shipping (dev/staging/prod), Planning — each row: title, project, stage chip, flags (★ goal, ↑ high, ⚑ blocks <who>), linked session state dot, links. Done items are hidden behind "Done this week (n)".
5. **Side column**: this week's goals (editable, each with its items' count), last week's goals collapsed, guidance (a text box), live sessions (state dot, name, one-line detail; "not on Desk" tag for unlinked ones), recent messages with their states.

Color: one accent (amber) for "waiting on you"; stage chips in quiet tints (gray planning, violet building, amber review, teal dev, blue staging, green prod); red only for failures (sweep error, failed message, failed session). Light and dark themes via `prefers-color-scheme`.

Polling keeps expanded rows, the open composer text and scroll position.

## 11. Agents-view mod (Could, MOD-1)

The mod API has no hook into the `claude agents` list. `claude agents --plugin-dir` loads plugins "for the agent view and dispatched sessions". After the core ships, test whether an `AbovePrompt` band or status entry renders in the agent view; if it does, show "Desk: 3 waiting on you · next: <ask>" there. If not, nothing is built for MOD-1 and the spec says so.

## 12. Tests

pytest with FastAPI's TestClient and a temp SQLite file:

- sign-in: claims checks (wrong email, unverified, wrong aud, expired, wrong hd), cookie signing/expiry, Origin check on writes, token auth, 401/redirect behavior;
- items/steps upsert and the who-can-do-what rules (token cannot create Fela messages or feedback);
- ranking: pin order, nudge clamp, live decay, snooze, raw steps;
- delivery: alive → socket (a temp Unix socket server in the test), not alive → resume command (subprocess runner injected), new session, failures recorded;
- sweep guard (409).

## 13. Deployment steps

1. `uv venv` + `uv pip install -e .` in `~/dev/keeper/desk` (the main checkout after merge; the worktree while building).
2. `~/.config/desk/google-oauth-client.json` copied from your-type's (0600).
3. `~/.config/systemd/user/desk.service` (Restart=on-failure) and `systemctl --user enable --now desk`.
4. Caddy site block appended to `/etc/caddy/Caddyfile`, `sudo caddy validate`, `sudo systemctl reload caddy`.
5. Fela adds the redirect URI in the Cloud console.
