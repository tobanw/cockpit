# Desk — technical spec

This spec describes Desk as built. It started from [PLAN.md](PLAN.md) and took in the plan reviews (Fable and Codex astra) and the spec reviews (an Opus subagent and Codex sol 6.1), all on 2026-10-04. The requirements and their evidence are in [SPEC.md](SPEC.md); the reasoning is in [REASONING.md](REASONING.md).

## 1. Shape

- One Python 3.12 process, `desk-server`: FastAPI + uvicorn on `127.0.0.1:8790`, run by the systemd user unit `desk.service`.
- One SQLite file, `~/.local/share/desk/desk.db`, in WAL mode. A background thread copies it with SQLite's backup API to `~/.local/share/desk/backups/desk-<date>.db` at start and every 24 h after, and deletes copies older than 14 days.
- Caddy publishes `https://desk.34-74-51-185.sslip.io` → `127.0.0.1:8790`, with the same TLS block the your-type site uses.
- The page is three static files: `static/index.html`, `static/app.js` and `static/style.css`. There is no build step and no framework. While the tab is visible it polls `GET /api/state` every 5 s.
- The CLI `desk` is a console script in the same package. It calls the HTTP API on `127.0.0.1:8790` with the agent token.
- The skill `desk`, in the canonical skills repo, covers how agents use the CLI and the sweep procedure.
- Paths, the origin and the sweep prompt are constants in `config.py`. Only the token and the OAuth client live in files.

The server delivers messages itself (section 6), so there is no relay session and no delivery mod.

## 2. Access

**Browser.** Google sign-in uses the OpenID Connect code flow with PKCE, copied from the your-type proxy.

- `GET /auth/google` redirects to Google with `state`, `code_challenge`, `hd=keeper.ai` and `login_hint=fela@keeper.ai`. A 10-minute `__Host-desk_sign_in` cookie holds `state.verifier`.
- `GET /auth/google/callback`:
  - It checks that `state` matches the cookie, then exchanges the code (client secret + verifier) at Google's token endpoint and decodes the ID token from that TLS response.
  - It admits the caller only when `iss` is Google, `aud` is the client id, `exp` is in the future, `email_verified` is true, `hd` is `keeper.ai` and `email` is `fela@keeper.ai`.
  - Any other account gets a 403 page that names the account. A mismatched or missing state gets a 400 page.
- On success Desk sets a 30-day `__Host-desk_session` cookie, `<expires>.<hmac>`, with `Path=/; Secure; HttpOnly; SameSite=Lax`. The HMAC key is HMAC(Desk's token, "desk-cookie-key"). Rotating the token signs everyone out.
- `POST /auth/sign-out` clears the cookie.
- The OAuth client is the existing "web" client in project keeper-fela-dev, copied to `~/.config/desk/google-oauth-client.json` (0600). Fela adds the redirect URI `https://desk.34-74-51-185.sslip.io/auth/google/callback` once in the Cloud console.

**Agents.** Agents send `Authorization: Bearer <token>`. The token is in `~/.config/desk/token` (0600) and is created on first start. It has the same trust level as the devbox user. Every agent write also needs `X-Desk-As: <name>` matching `[a-z0-9-]{1,32}`; Desk records the writer as `agent:<name>`. A write without it gets 400.

**Public paths.** `/healthz`, `/auth/google`, `/auth/google/callback`, `/auth/sign-out` and `/static/*` are public. The static files hold no data, and the sign-in pages use the stylesheet. Every other path needs the cookie or the token. Unauthenticated page requests redirect to `/auth/google`; unauthenticated API requests get 401 JSON.

**Writes from the browser.** Every non-GET request without the token, sign-out included, must carry an `Origin` header equal to the configured origin; otherwise it gets 403.

**Who can do what.** Both callers can read and write items, steps, goals, guidance and sweeps. Only the browser can:

- create a message authored by Fela;
- write feedback;
- start a sweep session from the page.

Every row records `updated_by`, either `fela` or `agent:<name>`.

**Headers.** All responses carry:

- `Content-Security-Policy: default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`, which means no inline scripts or styles;
- `X-Content-Type-Options: nosniff`;
- `Referrer-Policy: no-referrer`.

`/api/*` is `no-store`, and the page and `/static/*` are `no-cache`.

**Markdown.** Agent text (step body, details, draft, a session's last message) is rendered on the server with raw HTML escaped and images disabled. Links keep only `http`, `https` and `mailto` targets and open in a new tab with `noopener noreferrer`. The page sets every other field as text.

## 3. Data

SQLite tables. JSON columns hold lists, and times are ISO 8601 UTC strings. Migrations are an ordered list of SQL scripts, tracked with `PRAGMA user_version`.

**items**: one piece of work or one thing to answer.

| column | notes |
| --- | --- |
| id | integer pk |
| key | unique stable source key: `gh:Keeper-Dating/algo#1540`, `linear:AI-3508`, `slack:C123/1727.55`, `session:<uuid>` or `note:<slug>`. Upserts match on it. |
| title | short, required for a new item |
| summary | one line: where it stands |
| project | repo or area, e.g. `algo` |
| stage | `planning`, `building`, `review`, `dev`, `staging`, `prod`, `done`, or null |
| waiting_on | list of `{kind, who}`, kind ∈ `agent`, `bot`, `person`; who is a session UUID, a bot name (`IG-11`, `R2`, `Codex`, `CodeRabbit`) or a person's name |
| priority | `high`, `normal`, `low` |
| goal_id | → goals.id, null when none |
| blocks | whose goal it blocks, in words; empty when none |
| sessions | list of session UUIDs; the first is the primary session |
| links | list of `{label, url}` with http(s) URLs |
| pinged_at | when someone last created it or pinged Fela about it |
| touched_at | when Fela last worked on it |
| created_at, updated_at, updated_by | |
| archived | 0/1; archived items leave all views |

**steps**: what Fela needs to do now on an item.

| column | notes |
| --- | --- |
| id | integer pk |
| item_id | → items.id |
| need | stable name for what is needed, e.g. `decide:no-row-fallback`, `reply:1727.55`; unique per item. Upserts match on (item, need). |
| session_id | the session that should get Fela's answer, when it differs from the item's primary session |
| ask | one line, the action, required for a new step |
| why | one line: why now |
| body | Markdown context for someone with no memory of the item |
| details | list of `{title, body}` collapsed sections (Markdown) |
| draft | Markdown draft reply or review comment; empty when none |
| score | 0–100 from the sweep, default 50 |
| reasons | short labels shown as chips |
| status | `open`, `done`, `dismissed` |
| pin | Fela's pinned order (1 = top); null when not pinned |
| nudge | Fela's adjustment, −30…+30 in steps of 15 |
| snoozed_until | null when not snoozed |
| created_at, updated_at, updated_by, closed_at | |

A closed step stays closed. An upsert for a done or dismissed (item, need) changes nothing and returns `skipped` with the reason. A new ask on the same item needs a new need.

**goals**: `id, week ('2026-W40'), text, position`. Setting a week's goals sends the full ordered list; a goal sent with its id keeps the id, so its items stay linked when it is reworded.

**messages**: `id, author ('fela' | 'agent:<name>'), item_id, session_id, new_cwd, new_name, text, state ('queued', 'sending', 'sent', 'failed'), via ('socket', 'resume', 'new'), detail, created_at, sent_at`.

**feedback**: `id, step_id, item_id, text, created_at, read_at`.

**kv**: `key, value (json)`:

- `guidance`: Fela's free text;
- `last_sweep`: `{id, by, started_at, finished_at, summary, error}`;
- `sweep_requested_at`: when the page last started a sweep session.

## 4. Live sessions

Every `/api/state` reads a session listing that is cached for 10 s and shared by all requests. It combines:

- `claude agents --json --all`: id, sessionId, name, state (`working`, `blocked`, `done`, `stopped`, `failed`), status and pid while alive, cwd.
- `~/.claude/jobs/<id>/state.json`: `detail`, `needs`, `intent`, `children` (linked PRs), `updatedAt`.
- For a blocked session, the last message in `~/.claude/jobs/<id>/timeline.jsonl` (Markdown).

When a jobs file is missing or malformed, Desk uses the agents list alone and shows a source warning in the banner.

**Sessions waiting, not prepared yet.** A blocked session that is not linked to any item with an open step is listed in its own section. The section shows what the session needs, its last message (collapsed), its links and a Reply composer. These sessions are not steps and are not ranked; a sweep turns them into steps by creating an item linked to the session. The page lists the sessions that are alive, blocked, or active in the last 24 h. Sessions linked to no item carry a "not on Desk" tag.

## 5. Ranking

Order of the queue:

1. Pinned steps, by `pin`.
2. All other open, unsnoozed steps by `rank = score + nudge + live`; ties go to the oldest step.

- `score` (0–100) and `reasons` come from the sweep. The sweep applies Fela's ranking factors (SPEC RANK-*), his guidance text and his feedback. Fela changes the weighting by editing guidance, not numbers.
- `live` is computed by the server at request time, so the recency factors stay current between sweeps:
  - `touched_at` adds up to +10, falling linearly to 0 at 24 h;
  - `pinged_at` adds up to +10, falling linearly to 0 at 12 h.

  Each adds a chip, e.g. "you touched it 40 min ago" or "pinged 2 h ago". The sweep leaves recency out of `score`.
- `nudge`: Raise adds 15 and Lower subtracts 15, clamped to ±30. It shows as a chip ("you raised this").

Fela's controls:

- Done and Dismiss, each with Undo (reopen).
- Snooze to 1 hour, 4 hours, tomorrow 08:00 or next Monday 08:00, local time computed by the browser; Undo clears it.
- Pin and Unpin; ↑ and ↓ reorder within the pinned group.
- Raise and Lower.
- Feedback on a step, or general feedback.
- Guidance text.

All of them stay until Fela changes them. No sweep write touches pin, nudge, snooze or a closed step.

**Stable order on the page.** The page keeps the order it showed until one of these happens: Fela takes an action that changes the order (done, dismiss, reopen, pin, unpin, move, raise, lower, snooze), the tab becomes visible again, or he clicks "re-sort". Steps that arrive in between are appended at the end with a "new" chip. When the server's order differs from the shown one, a note says so. "Next up" is the first step in the shown order. The "new" chip marks steps created after the time stored in `localStorage desk.seenBefore`, which is written when the tab is hidden or closed.

## 6. Messages

Every step card, item row and session row has a composer. Its target select starts at the resolved session, labelled "live" or "<state>, Desk resumes it", and also offers "New session in <checkout>" for each git checkout under `~/dev/keeper`. Ctrl+Enter sends. Drafts survive reloads in `localStorage desk.drafts`.

Resolving the target:

- A step's target is its `session_id`, or else the item's primary session.
- An item's target is its primary session.
- A session is itself.
- An item without sessions needs an explicit session or a new session.

Delivery runs after the response, under a per-session lock; the message state goes `queued` → `sending` → `sent` or `failed`:

1. Look up the session fresh, bypassing the cache.
2. **Alive** (has a pid): connect to `/run/user/<uid>/cc-socks/<pid>.sock` and write one line, `{"type":"user","message":{"role":"user","content":"<prefixed text>"}}`. Verified 2026-10-04: an idle session starts a turn, and a busy one reads the line between tool calls.
3. **Not alive**: run `claude --bg --resume <uuid> "<prefixed text>"` with cwd set to the session's cwd. The lock is held until the resumed process appears (up to 30 s), so a quick second message goes to its socket instead of resuming again. Output that mentions a copy means the session was running after all and Claude started a copy; the message is marked failed with that explanation.
4. **New session**: run `claude --bg --name "<item title or first line>" "<prefixed text>"` in the chosen checkout. `--bg` prints a short id (it ignores `--session-id`), so Desk maps the short id to the UUID through the agents list. It then puts the session first in the item's sessions, when there is an item.

After a message from Fela about an item or a step is sent, Desk sets that item's `touched_at`. Messages Desk delivers arrive in the session with origin "peer"; prompts Fela types in a terminal have origin "human", which is what the sweep reads for `touched_at` (section 7).

The prefix is `Message from Fela via Desk:` for Fela's messages and `Message from agent <name> via Desk:` for agent messages. Agent names cannot produce Fela's prefix. The prefix tells the receiver where the text came from; it is not proof, because any local process can write to the socket.

Desk never retries on its own: a failed message shows its error and a Retry button. When Desk restarts, messages left `queued` are marked failed ("Desk restarted before sending this message"). Messages left `sending` are marked failed with "Delivery uncertain: Desk restarted while sending. Check the session before retrying."

## 7. Sweep

The sweep procedure is in the `desk` skill, and any Claude session can run it. "Sweep now" on the page starts a new background session in `~/dev/keeper` named "Desk sweep", with the prompt "Use the desk skill and run a sweep: update Desk and prepare Fela's next steps." The page refuses a second start while a sweep runs, and for 10 minutes after a start until that session checks in.

1. `desk sweep start --as sweep` prints the sweep id. It refuses (409) while another sweep that started less than 30 min ago has not finished. An older unfinished sweep counts as abandoned and shows a banner warning.
2. Read `desk get --json`, `desk guidance` and `desk feedback --all`. Feedback that states a lasting preference keeps applying after it is marked read.
3. Collect from sessions, GitHub (`gh`), Linear and Slack.
4. Upsert items by `key`, reusing an item whose sessions or links already cover the work. `touched_at` comes from the skill's `scripts/fela_last_active.py`, which returns the time of Fela's last typed prompt in each session transcript.
5. Readiness: write a step only when Fela's own input is needed now and the agent work that prepares it is done. Work an agent can do (a PR comment, a failing check, a missing draft) goes to the item's session with `desk send`, at most once per item per 6 h. The item is then marked as waiting on that agent.
6. Write steps in the writing style, with a score and reasons.
7. Close steps whose need is gone with `desk step done <id> --as sweep`.
8. `desk feedback --mark-read sweep`, then `desk sweep finish <id> --as sweep --summary "<one line>"` (or `--error "<reason>"`). Finishing a sweep that a newer one replaced gets 409.

## 8. API

All JSON. `GET /api/state` returns everything the page and `desk get` need in one response:

```
{ now, me: "fela" | "agent",
  counts: { waiting_on_fela, sessions_waiting, agents_working,
            you, agents, bots, people, shipping, done, planning,   // items per ball holder
            snoozed, failed_messages },
  oldest_waiting_minutes,
  queue: [step + item + rank + live_chips + target + body_html/draft_html],   // server order
  snoozed: [...],
  waiting_sessions: [session + last_message_html],
  items: [item + open_steps + ball],          // done items only from the last 7 days
  goals: { this_week: {week, goals}, last_week: {week, goals} },
  sessions: [...], linked_sessions: [uuid],
  messages: [last 30], unread_feedback, guidance,
  last_sweep, sweep_running, checkouts, warnings }
```

`ball` is who holds the ball on an item, first match wins: `you` (it has an open step), `agents`, `bots`, `people` (from waiting_on), `shipping` (stage dev, staging or prod), `done`, `planning`.

Writes:

- `PUT /api/items` (upsert by `key`; fields left out keep their value), `PATCH /api/items/{id}`
- `POST /api/steps` (upsert by `item_id` or `item_key` plus `need`)
- `POST /api/steps/{id}/{done|dismiss|reopen|pin|unpin|move|raise|lower|snooze}` (`move` takes `{direction}`; `snooze` takes `{until}`, and null clears it)
- `PUT /api/goals/{week}` (`{goals: [{id?, text}]}`, the full ordered list)
- `GET /api/guidance`, `PUT /api/guidance`
- `POST /api/messages` (`{text, target: {item_id?, step_id?, session_id?, new_cwd?}}`), `POST /api/messages/{id}/retry`
- `GET /api/feedback?unread=true`, `POST /api/feedback` (browser only), `POST /api/feedback/read` (`{ids}`)
- `POST /api/sweeps/start`, `POST /api/sweeps/finish` (`{sweep_id, summary, error}`), `POST /api/sweeps/run` (browser only)

Errors are JSON `{detail}` with 400 (bad input), 401, 403, 404, 409 (conflict: sweep running, step closed, message not failed) or 503 (database busy).

## 9. CLI

`desk` talks to `http://127.0.0.1:8790` with the token. Every write takes `--as <name>`.

```
desk get [--json]                              # text summary; --json for the full state
desk item put --as NAME < item.json            # upsert by key
desk step put --as NAME < step.json            # upsert by (item_id or item_key, need)
desk step done|dismiss STEP_ID --as NAME
desk goal set WEEK "goal one" "goal two" --as NAME   # keeps ids of unchanged texts
desk guidance                                  # print Fela's guidance
desk send (--session UUID | --item ID [--step ID] | --new-in CHECKOUT) --as NAME "text"
desk feedback [--mark-read NAME | --all]       # unread feedback as JSON; --all includes read feedback
desk sweep start --as NAME                     # prints the sweep id
desk sweep finish SWEEP_ID --as NAME (--summary "..." | --error "...")
```

It exits 1 with the server's `detail` on any error, and says so when the server is not reachable.

## 10. Page

One screen, max width 1320 px. Below 1000 px the side column moves under the main column; below 640 px the gutters are 16 px and the header compacts.

1. **Header**:
   - the counts that need Fela or are running now: "N for you · oldest T", "N sessions waiting", "N agents working", "N messages failed" (red; it scrolls to Messages);
   - the last sweep ("Swept 12 min ago", the summary in a tooltip, red when it failed);
   - Sweep now and Sign out.
2. **Banner**: source warnings, an abandoned sweep, or "Desk could not refresh".
3. **Next up**: one large card with:
   - a context line: priority, item title, project, stage, goal, blocks, pin;
   - the ask (large), why now, reason chips, the body, collapsed details, the draft with Copy, links;
   - actions: Done, Dismiss, Snooze ▾, Pin/Unpin with ↑↓, Raise, Lower, Feedback;
   - a composer aimed at the step's session;
   - "Prepared by X · rank N" with the rank breakdown in a tooltip;
   - keyboard: `d` done, `x` dismiss, `z` snooze 1 h, `r` reply.
4. **Then**: the other steps as two-line rows (ask; item title; first reason, age). A row expands in place to the full card without repeating the ask. Six rows show, then "Show n more". Snoozed steps sit in a collapsed group with Unsnooze.
5. **Sessions waiting, not prepared yet** (section 4).
6. **All work**: items grouped by ball holder: Waiting on you, With agents, With review bots, With other people, Shipping, Planning, Done this week (collapsed).
   - Each row has two lines. The first holds the title; the second holds the goal, blocks and waiting chips and the summary. On the right: "N for you", stage, session dots, age.
   - A row expands to edit priority, goal, stage and blocks, archive with Undo, and a composer.
   - "Add a task…" creates a `note:` item.
7. **Side column**:
   - this week's goals (editable, each with its item count; last week's collapsed);
   - How to prioritise (guidance, with Save and a "Not saved" marker) and general feedback;
   - Sessions (state dot, name, what it needs or is doing, "not on Desk" tag, a composer on click, "Start a new session");
   - Messages (state, target, Retry for failed ones).

Color: amber marks what waits on Fela and is the only accent. Stage chips use quiet tints: gray planning, violet building, amber review, teal dev, blue staging, green prod. Goals are teal, blocks pink, and red is only for failures. Light and dark themes follow `prefers-color-scheme`.

Re-renders keep focus and caret, open sections, expanded rows and drafts. A re-render waits while text is selected. The page re-renders when the state changes, and at least once a minute so relative times stay current.

## 11. Agents-view mod (Could, MOD-1)

The mod API has no hook into the `claude agents` list. Tested on 2026-10-04 (Claude Code 2.1.289) with a mod that draws an `AbovePrompt` band and sets a status entry, loaded with `--plugin-dir`:

- in a plain interactive session, both the band and the status entry render;
- in `claude agents`, neither renders.

So the agents list cannot show Desk. A mod could show "Desk: 3 for you · next: <ask>" above the prompt inside each session, loaded through `CLAUDE_CODE_PLUGIN_DIRS`. Nothing is built for MOD-1; that in-session band is a question for Fela.

## 12. Tests

pytest with FastAPI's TestClient and a temp SQLite file; `.venv/bin/python -m pytest`.

- Access: the claim rules, cookie signature and expiry, 302 for pages and 401 for the API, the sign-in round trip, mismatched state, another account (403 naming it), the Origin check (sign-out included), `X-Desk-As` on agent writes, security headers.
- API: item upsert keeps unsent fields, a new item needs a title, link schemes, step upsert by need, closed steps stay closed, pin/snooze/nudge, done → reopen, goal ids kept on rewording, feedback is Fela-only, the sweep start and finish conflicts, waiting sessions vs covered sessions, Markdown safety.
- Delivery: socket delivery to a temp Unix socket, socket failure (no resume), resume command and cwd, "copy" output fails, item → primary session, new session links the item, a checkout outside `~/dev/keeper` is refused, the agent prefix, restart marks interrupted messages.
- Ranking: live bonus decay and chips, pins first then rank then oldest, nudge clamp, snoozed split.

## 13. Deployment

1. A venv at `~/.local/share/desk/venv` with a regular (non-editable) install of the checkout, so the running service does not change when the checkout does: `uv pip install --reinstall-package desk --python ~/.local/share/desk/venv/bin/python <checkout>`. `~/.local/bin/desk` is a symlink to the venv's `bin/desk`.
2. `~/.config/desk/` (0700) holds `google-oauth-client.json`, copied from your-type's (0600), and `token`, which the server creates.
3. `~/.config/systemd/user/desk.service`: ExecStart `~/.local/share/desk/venv/bin/desk-server`, `Restart=on-failure`, and `PATH` including `~/.local/bin` so Desk can run `claude`. Enabled with `systemctl --user enable --now desk`. Lingering is on for the user, so it runs without a login.
4. A Caddy site block in `/etc/caddy/Caddyfile` (the previous file is kept as `Caddyfile.before-desk`): `reverse_proxy 127.0.0.1:8790` with `header_up -Authorization`, so no browser-supplied bearer reaches Desk, and the forwarding headers removed, plus the TLS block. Then `sudo caddy validate` and `sudo systemctl restart caddy` (restart, because the admin API is off and reload needs it).
5. Fela adds the redirect URI in the Cloud console.

To redeploy after a change: the install command from step 1, then `systemctl --user restart desk`.
