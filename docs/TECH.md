# Cockpit — technical spec

This spec describes Cockpit as built. It started from [PLAN.md](PLAN.md) and took in the plan reviews (Fable and Codex astra), the spec reviews (an Opus subagent and Codex sol 6.1) and the whole-app review (five Opus reviewers and Codex sol), all on 2026-10-04. The requirements and their evidence are in [SPEC.md](SPEC.md); the reasoning is in [REASONING.md](REASONING.md); review findings and their outcomes are in [REVIEWS.md](REVIEWS.md).

## 1. Shape

- One Python 3.12 process, `cockpit-server`: FastAPI + uvicorn on `127.0.0.1:8790`, run by the systemd user unit `cockpit.service`.
- One SQLite file, `~/.local/share/cockpit/cockpit.db`, in WAL mode. A background thread copies it with SQLite's backup API to `~/.local/share/cockpit/backups/cockpit-<date>.db` at start and every 24 h after, and deletes copies older than 14 days. A second thread, every 30 s, fills free places in Fela's queue and wakes the sweeper when the board changed (section 7).
- Caddy publishes `https://cockpit.34-74-51-185.sslip.io` → `127.0.0.1:8790`, with the same TLS block the your-type site uses.
- The board is three static files: `static/index.html`, `static/app.js` and `static/style.css`. There is no build step and no framework. While the tab is visible it polls `GET /api/state` every 5 s. The spec page is `static/spec.html` and `static/spec.js` with the same stylesheet; it polls `GET /api/spec` every 15 s.
- The server is the only writer of `docs/SPEC.md` in the checkout `config.SPEC_REPO` (the branch Cockpit is built from), and commits each edit on its own (`spec.py`, section 11).
- The CLI `cockpit` is a console script in the same package. It calls the HTTP API on `127.0.0.1:8790` with the agent token.
- The skill `cockpit`, in the canonical skills repo, covers how agents use the CLI and the sweep procedure.
- Paths, the origin and the sweep prompt are constants in `config.py`. Only the agents' token, the cookie key and the OAuth client live in files.

The server delivers messages itself (section 6), so there is no relay session and no delivery mod.

## 2. Access

**Browser.** Google sign-in uses the OpenID Connect code flow with PKCE, copied from the your-type proxy.

- `GET /auth/google` redirects to Google with `state`, `code_challenge`, `hd=keeper.ai` and `login_hint=fela@keeper.ai`. A 10-minute `__Host-cockpit_sign_in` cookie holds `state.verifier`.
- `GET /auth/google/callback`:
  - It checks that `state` matches the cookie, then exchanges the code (client secret + verifier) at Google's token endpoint and decodes the ID token from that TLS response.
  - It admits the caller only when `iss` is Google, `aud` is the client id, `exp` is in the future, `email_verified` is true, `hd` is `keeper.ai` and `email` is `fela@keeper.ai`.
  - Any other account gets a 403 page that names the account. A mismatched or missing state gets a 400 page.
- On success Cockpit sets a 30-day `__Host-cockpit_session` cookie, `<expires>.<hmac>`, with `Path=/; Secure; HttpOnly; SameSite=Lax`. The HMAC key is a random secret in `~/.config/cockpit/cookie-key` (0600), created on first start and read by nothing but the server. It is separate from the agents' token, so a leaked token cannot be turned into a browser cookie. Replacing the file signs every browser out.
- `POST /auth/sign-out` clears the cookie in that browser. The cookie is stateless, so a copy taken from another browser stays valid until it expires or the key file is replaced.
- The OAuth client is the existing "web" client in project keeper-fela-dev, copied to `~/.config/cockpit/google-oauth-client.json` (0600). Fela adds the redirect URI `https://cockpit.34-74-51-185.sslip.io/auth/google/callback` once in the Cloud console.

**Agents.** Agents send `Authorization: Bearer <token>`. The token is in `~/.config/cockpit/token` (0600) and is created on first start. It has the same trust level as the devbox user. Every agent write also needs `X-Cockpit-As: <name>` matching `[a-z0-9-]{1,32}`; Cockpit records the writer as `agent:<name>`. A write without it gets 400.

**Public paths.** `/healthz`, `/auth/google`, `/auth/google/callback`, `/auth/sign-out` and `/static/*` are public. The static files hold no data, and the sign-in pages use the stylesheet. Every other path needs the cookie or the token. Unauthenticated page requests redirect to `/auth/google`; unauthenticated API requests get 401 JSON.

**Writes from the browser.** Every non-GET request without the token, sign-out included, must carry an `Origin` header equal to the configured origin; otherwise it gets 403.

**Who can do what.** Both callers can read everything and write items, steps, goals and sweeps. Both attach images to an item (section 3): Fela removes any image, an agent only one it added. Both dismiss a failed message (section 6). Only the browser (Fela) can:

- create a message authored by Fela, retry any failed message (an agent can retry only its own), and restore a dismissed one;
- write feedback, and add or drop messages on how to prioritize;
- add an item with Add (section 3); agents read it;
- press Update or Full sweep now (anyone can ask for a sweep with `POST /api/sweeps/request`);
- take their step controls: reopen, pin, unpin, move and snooze, and hand a step to an agent. Agents can close a step (done, dismiss), withdraw it, yield its place to a stronger step, or return a step Fela handed them.

Item fields Fela sets on the page (priority, goal, blocks, archived) are recorded in the item's `fela_fields`, and so is the summary of an item Fela added, which holds Fela's text. Agent upserts leave those fields as Fela set them and list them in the response's `kept`.

Agent messages cannot contain a line that looks like Cockpit's sender line (`message from … via cockpit`), so an agent cannot quote a fake "Message from Fela via Cockpit:" into a session.

Every row records `updated_by`, either `fela` or `agent:<name>`.

**Headers.** All responses carry:

- `Content-Security-Policy: default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`, which means no inline scripts or styles;
- `X-Content-Type-Options: nosniff`;
- `Referrer-Policy: no-referrer`.

`/api/*` is `no-store`, except an item image (`GET /api/item-images/{id}`), which is `private, max-age=31536000, immutable`: an image never changes and its id is never reused. The page and `/static/*` are `no-cache`.

**Markdown.** Agent text (step body, details, draft, a session's last message) is rendered on the server with raw HTML escaped and images disabled. The one exception is GitHub's collapsible block, which drafts for PR threads use: a `<details>` line (with `<summary>…</summary>` on it or on the next line) up to its `</details>` line becomes a `details` element whose summary and body are rendered as Markdown; one inside a code fence, or without its closing line, stays text. Links keep only `http`, `https` and `mailto` targets and open in a new tab with `noopener noreferrer`. The page sets every other field as text.

## 3. Data

SQLite tables. JSON columns hold lists, and times are ISO 8601 UTC strings. Migrations are an ordered list of SQL scripts, tracked with `PRAGMA user_version`. `db.migrate` runs the pending ones at startup, each in its own transaction, with foreign keys switched off around them (SQLite ignores that switch inside a transaction), so a migration that rebuilds a table does not cascade the drop of the old table into the rows that point at it. Before each commit it runs `PRAGMA foreign_key_check`; a reference to a missing row rolls that migration back and stops the start with `MigrationError`. Foreign keys are on again afterwards. Each request opens its own connection (`check_same_thread=False`, because FastAPI enters and leaves the connection dependency on different worker threads).

Input checks: a time must carry an offset and is stored as UTC with `Z`; `pinged_at` and `touched_at` more than 5 minutes in the future are refused. An explicit null is refused for every field that holds a list or text; null is accepted only where it means something (stage, goal, a step's session, the two times, a snooze's `until`). A constraint error from SQLite becomes a 400 with its message.

**items**: one piece of work or one thing to answer.

| column | notes |
| --- | --- |
| id | integer pk |
| key | unique stable source key: `gh:Keeper-Dating/algo#1540`, `linear:AI-3508`, `slack:C123/1727.55`, `session:<uuid>` or `note:<slug>`, or `todo-<id>` for an item Fela added with Add. Upserts match on it; only Add makes a `todo-` item |
| title | short (at most 300 characters), required for a new item |
| summary | one line: where it stands. For an item Fela added, Fela's text, kept as Fela wrote it |
| project | repo or area, e.g. `algo` |
| stage | `planning`, `building`, `review`, `dev`, `staging`, `prod`, `done`, or null |
| waiting_on | list of `{kind, who}`, kind ∈ `agent`, `bot`, `person`; who is a session UUID, a bot name (`IG-11`, `Codex`, `CodeRabbit`) or a person's name |
| priority | `urgent`, `high`, `normal`, `low`. Migration 9 adds `urgent`: the values are a CHECK constraint, so it rebuilds `items` (new table, copy, drop, rename) with every id and reference kept |
| goal_id | → goals.id, null when none |
| blocks | whose goal it blocks, in words; empty when none |
| sessions | list of session UUIDs; the first is the primary session |
| links | list of `{label, url}` with http(s) URLs |
| pinged_at | when someone last created it or pinged Fela about it |
| touched_at | when Fela last worked on it |
| created_at, updated_at, updated_by | |
| archived | 0/1; archived items leave all views except "Closed in the last day" |
| fela_fields | list of the fields Fela set on the page (`priority`, `goal_id`, `blocks`, `archived`), plus `summary` on an item Fela added; agent upserts leave these alone |
| todo | 0/1; 1 when Fela added the item with Add. Migration 11 adds the column |

**Items Fela adds** (SPEC CONTROL-8, SESSION-5). Fela, 2026-10-05 09:05: "It should be possible to have items that are only items here and don't need their own session, things that are mainly I need to answer X or review document Y, in some cases the main sweeper can manage them and update them / It should also be easy to add an item here with a very visible button somewhere towards the top / So it can become a todo item, and you decide if it needs a new session or what". Fela's Add (`POST /api/items/add`, section 9) makes an item from Fela's text (at most 2000 characters, stored without surrounding whitespace): key `todo-<id>`, `todo` 1, no sessions, no stage, priority normal, the first line as the title (clipped to 300 characters with "…") and the whole text as the summary. The summary is in the item's `fela_fields`, so Fela's words stay; the title is not, so the sweeper may rename the item to name its component first (SESSION-3). An agent updates the item by its key like any other, but a `PUT` of a `todo-` key that does not exist is refused (404), so only Add makes one. Add records `item.added`, which wakes the sweeper (section 7).

Such an item **waits for the sweeper** while it is not archived and has no sessions, no open step (a snoozed or handed-off step counts as open), an empty `waiting_on`, and no message that started a new session for it without linking it (`store.UNLINKED_NEW`, section 6) (`store.UNTRIAGED`, derived on every read; no column). The state marks it `untriaged`, and `cockpit get` lists it first (section 10). The sweeper then either starts a session for it (`cockpit send --item ID --new-in CHECKOUT`, which links the new session to the item) or manages it itself: puts a step for Fela, sets `waiting_on`, or archives it once done. With no stage its ball is "planning" (section 9), like any item without a stage. Fela ticks it off by archiving it, with the page's Undo, as any item.

Migration 10 added a separate to-do list (`todos`: `id, text, created_at, done_at`) on 2026-10-05; migration 11 copies each open to-do into an item Fela added (key `todo-<item id>`, title its first line, summary its text, `created_at` kept) and drops the table with the done ones.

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
| score | 0–100, set only by the sweeper; default 50 until it scores the step |
| reasons | short labels shown as chips |
| status | `open`, `done`, `dismissed` |
| pin | Fela's pinned order (1 = top); null when not pinned |
| snoozed_until | null when not snoozed |
| withdrawn_at | set when an agent withdrew the step; null otherwise |
| queued_at | when the step took one of Fela's four places; null while it waits as ready next |
| handoff_message_id | the message with which Fela handed the step to an agent; null when it is not handed off |
| prepared_by, prepared_at | the agent that last wrote the step's text, and when; Fela's actions leave them alone |
| checked_at, checked_by, check_note | when an agent last found the step still valid on live state, who, and what it checked (section 7). A put that carries the step's text (`ask`, `why`, `body`, `details`, `draft`) sets them too, with an empty note. Migration 7 adds the columns |
| fela_active_at | when Fela last worked on the step on the page: opened it, wrote in its composer, followed a link in it, copied from it, or sent its session a message (section 4, Fela on it). Migration 8 adds the column |
| created_at, updated_at, updated_by, closed_at | |

Migration 9 drops the `nudge` column, which held Fela's Raise and Lower (±15 a click, up to ±30). Fela replaced them with the item priority `urgent` on 2026-10-05 (SPEC CONTROL-7).

**Places.** Fela's queue has four places (`QUEUE_LIMIT`). After every step write, item write and step action, inside its transaction, `fill_queue` gives each free place to the strongest open, unsnoozed step without one, by rank (section 5), and sets its `queued_at`. Steps without a place are "ready next". An update keeps `queued_at`; withdraw clears it; Fela's pin sets it, so a pinned step can be a fifth. A snoozed step keeps `queued_at` and gets its place back when it wakes. Snoozing, closing, withdrawing or yielding a queued step frees its place. Reopening a step (Fela's Reopen, or Undo after Done or Dismiss) brings it back with its `queued_at`; while that puts the queue over four, the steps that took a place at or after its close wait as ready next again, the newest place first (the higher id first within one second), so Undo shows the queue as it was. Pinned steps and steps Fela is working on keep their places, and a queue over four from Fela's pin alone stays as it is. The server's wake loop (section 7) also fills every 30 s, which covers startup and a ready-next step whose snooze ended while a place was free. Migration 4 kept the places of pinned steps only; the first fill gave the rest to the strongest.

A closed step stays closed. An upsert for a done or dismissed (item, need) changes nothing and returns `skipped` with the reason; the CLI then exits 3. A new ask on the same item needs a new need, so needs that can recur carry a qualifier (`review:<head sha>`, `reply:<ts>`).

**Withdraw.** An agent withdraws an open step that is no longer ready: `withdrawn_at` is set and the step leaves the queue, keeping its id, so a stale click or reply cannot reach a different step. A later upsert of the same (item, need) brings it back as new: fields reset to their defaults plus what was sent, `created_at` now. A step with Fela's pin or snooze cannot be withdrawn (409); the agent updates its text instead. Every other action on a withdrawn step gets 409.

**Yield.** The sweep gives a queued step's place to a stronger ready-next step with `yield` (`cockpit step yield <id>`): `queued_at` is cleared and the step waits as ready next with all its fields, and the fill gives the place to the strongest ready-next step. When that is the yielding step itself (nothing outranks it), the action is refused with 409 and nothing changes. A step without a place, or with Fela's pin or snooze, gets 409 as well. Until 2026-10-05 the sweep swapped by withdrawing the step and putting it again, which reset the step to its defaults plus the score it sent: step 33 lost its why, body, details, draft and session.

**Fela on it** (SPEC NEXT-16). Fela, 2026-10-05 05:37: "Sometimes I am working on a task suggested here, and then I come back to it and it disappeared onother has replaced it, maybe the current one I'm working on should stay or at most have update messages to it if relevant". The page reports the step Fela works on with `POST /api/steps/{id}/active` (Fela only), which sets `fela_active_at` and records no event, so it wakes no sweep. A message from Fela with the step as its context sets it too. For `FELA_ON_IT_MINUTES` (30) after that, the state marks the step `fela_on_it` and the server refuses an agent's `done`, `dismiss`, `withdraw` and `yield` on it with 409: the agent puts its change on the step as an update, and Fela closes it. A step Fela handed to an agent is exempt, because closing it is that agent's job. Puts, checks and Fela's own actions are unaffected. `cockpit get` marks the step "FELA IS ON IT".

**Hand-off** (SPEC CONTROL-3). Fela hands an open step to an agent with a message (`POST /api/steps/{id}/hand-off`). In one transaction the message is queued with the step as its context, `handoff_message_id` points at it, the step loses its place and its pin, and the place goes to the strongest ready-next step. A handed-off step is in neither the queue nor ready next: the state lists it under `with_agents`, in hand-off order, with its message as `handoff` (text, target, delivery state). Puts update it and leave it with the agent, so the sweep can rescore it without bringing it back. It comes back when someone returns it (`return`: the agent when Fela still has to decide something, or Fela with Take back) and waits as ready next. Closing or withdrawing it also ends the hand-off. Its item's ball goes to agents. Its session counts as uncovered again, so when that session stops to ask something, it shows under "Sessions waiting". Migration 5 adds the column.

**goals**: `id, week ('2026-W40'), text, position`. Setting a week's goals sends the full ordered list; a goal sent with its id keeps the id, so its items stay linked when it is reworded.

**messages**: `id, author ('fela' | 'agent:<name>'), item_id, step_id, session_id, new_cwd, new_name, text, state ('queued', 'sending', 'sent', 'failed'), via ('socket', 'resume', 'new'), detail, created_at, sent_at, dismissed_at, dismissed_by, dismiss_reason`. The three `dismiss` columns record who set a failed message aside, when and why (section 6, SPEC MSG-5); they are null otherwise. A dismissal is a note on the failed message rather than a state of its own: `state` keeps saying how delivery ended, a restore clears the note, and the table keeps its CHECK without a rebuild. Migration 13 adds the columns.

**feedback**: `id, step_id, item_id, text, target, quote, created_at, read_at`. `target` is `""`, `spec:<part key>` for a comment on the spec, or `page:<element>`; `quote` is the text Fela saw there.

**guidance**: `id, text, created_at, dropped_at`: Fela's messages to the sweeper on how to prioritize (SPEC CONTROL-6). Each one stays in force until Fela drops it, which sets `dropped_at`; a dropped message stays in the table. Migration 9 adds the table and moves the earlier single guidance text (kv `guidance`), when not empty, into the first message, with the migration's time as `created_at`.

**item_images**: `id, item_id, content_type, size, content (blob), created_at, added_by`: images on an item, e.g. a screenshot Fela attaches of what to answer (SPEC CONTROL-8), or a screenshot or graph a session attaches so its step is quicker to decide (SPEC NEXT-17). `added_by` is `fela` or `agent:<name>`; Fela removes any image, an agent only one it added (403 otherwise). Migration 13 adds `added_by`, and the images from before it are Fela's. The bytes live in the database, so the daily backup covers them. An image is a PNG, JPEG, GIF or WebP (a CHECK on `content_type`, and its first bytes must match that type, so an SVG or a renamed file is refused), at most 10 MB (`IMAGE_MAX_BYTES`), and an item holds at most 10 (`ITEM_IMAGES_MAX`). The id is AUTOINCREMENT, so a removed image's id is never reused and the page can cache an image by its URL for good. Removing the item removes its images (`ON DELETE CASCADE`). Any item takes images, archived ones included. Migration 11 adds the table.

**permission_requests**: `id, kind ('denied' | 'asked'), state ('open', 'allowed', 'denied', 'dismissed', 'answered', 'expired', 'withdrawn'), session_id, cwd, tool_name, tool_input (json), tool_use_id (from the auto-mode denial; empty for a waiting dialog, whose hook input has none), reason, count, created_at, last_at, resolved_at, rule, rule_list, message_id, proposed_sentence, rule_once (0 | 1), rule_expires_at, rule_ended_at`: tool calls Fela's permission hooks report (section 9, SPEC PERM-1). `proposed_sentence` is the auto-mode sentence the session proposed (SPEC PERM-7). `rule_once` is 1 when Fela allowed the call once: `rule` is then a temporary auto-mode sentence, `rule_expires_at` the minute it goes, and `rule_ended_at` when it ended (removed at expiry or by Fela, or made lasting). Migration 6 adds the table; migration 12 rebuilds it for the `withdrawn` state (SPEC PERM-6) and the four new columns.

**events**: `id, at, actor, kind, item_id, step_id, need, data (json)`, an append-only log for tracking (section 8). Kinds: `step.created`, `step.updated`, `step.<action>` for every step action, `step.checked`, `feedback.added`, `item.edited` (Fela's item edits, with the fields), `goals.saved`, `guidance.added`, `guidance.dropped` and `guidance.restored` (with the message's `guidance_id`), `sweep.requested` (with the reason), `message.sent`, `message.failed`, `sweep.started`, `sweep.finished` (with the summary and error), `permission.rule_added` and `permission.rule_removed` (with the list and the rule; an add also says `was_temporary` when it made a temporary sentence lasting, and an allow-once add carries `until`), `permission.requested`, `permission.allowed`, `permission.denied`, `permission.dismissed` and `permission.withdrawn` (with the request's kind and tool; an allow also has the rule, and `until` when it was once), `permission.proposed` (with the kind, the tool and the sentence), `permission.rule_expired` (actor `cockpit`, with the `request_id`, the rule and `removed`, false when the sentence was already gone), `item.added` (Fela's Add, with the item), `item.image_added` and `item.image_removed` (with the item and the `image_id`; the actor is whoever added or removed it). A step event's data holds the item key's source prefix, the score and the minutes the step was open. The events also wake the sweeper (section 7), apart from the quiet kinds listed there, the image and dismissal kinds among them. Events of kinds the server no longer writes stay in the log: `guidance.saved` (the single guidance text, before migration 9) and `step.raise` and `step.lower`.

**kv**: `key, value (json)`:

- `last_sweep`: `{id, by, started_at, finished_at, summary, error}`;
- `sweep_launch`: `{message_id, kind, step_ids}` of the last message to the sweeper: `kind` is `sweep` (Full sweep now, Update on an empty queue, a wake-up) or `check` (Update, an automatic check), and `step_ids` lists the steps a check covers. Migration 7 marks the launch before it a sweep;
- `sweep_seen_event`: the id of the last event the sweeper has seen, set when a sweep starts;
- `fela_seen`: when Fela's page last fetched the board, written at most once a minute.

## 4. Live sessions

Every `/api/state` reads a session listing that is cached for 10 s and shared by all requests. It combines:

- `claude agents --json --all`: id, sessionId, name, state (`working`, `blocked`, `done`, `stopped`, `failed`), status and pid while alive, cwd.
- `~/.claude/jobs/<id>/state.json`: `detail`, `needs`, `intent`, `children` (linked PRs), `updatedAt`.
- For a blocked session, its last assistant message, whole, read from the end (last 1 MB) of its transcript `~/.claude/projects/*/<uuid>.jsonl` (Markdown). The jobs timeline keeps only the last 4,000 characters, which cuts off the opening of long questions.

Claude commands run through `systemd-run --user --scope --collect --quiet --`, so a Claude daemon that one of them starts lives in its own scope rather than in `cockpit.service`'s cgroup, and a Cockpit restart does not stop the sessions.

When a jobs file is malformed, Cockpit uses the agents list alone and shows a source warning in the banner. A missing jobs file is normal (interactive sessions have none) and gives no warning.

**Sessions waiting, not prepared yet.** A blocked session that no open step covers (neither through its item's sessions nor through a step's own `session_id`) is listed in its own section. The section shows what the session needs, its last message (collapsed), its links and a Reply composer. These sessions are not steps and are not ranked; a sweep turns them into steps by creating an item linked to the session. The page lists the sessions that are alive, blocked, or active in the last 24 h. Sessions linked to no item carry a "not on Cockpit" tag. The session named "Cockpit sweep" is marked `is_sweep`: it carries a "sweep" tag instead and is never listed as waiting.

## 5. Ranking

Order of the queue:

1. Pinned steps, by `pin`. Pins are numbered among the visible pinned steps only (open, not snoozed, item not archived), and ↑/↓ swap with the nearest visible pin.
2. All other open, unsnoozed steps by `rank = score + item + live`; ties go to the oldest step.

The ranking runs in the server (`rank.order`). Each step comes back with `rank`, its parts in `rank_parts` (`{score, item, live}`), the chips the server adds in `rank_chips`, and `pin_position` (1, 2, … among the shown pins; null for a snoozed pinned step).

- `score` (0–100) and `reasons` come from the sweeper; the sessions that put steps leave them out. The sweeper applies the ranking factors it judges (SPEC RANK-5 to RANK-11), Fela's messages on how to prioritize (`cockpit guidance`) and their feedback. Fela changes the weighting by sending or dropping such a message, not by setting numbers. A question for Fela gets +20 in the score and a "question for you" reason chip.
- `item` comes from fields Fela controls, so a change on the page reorders the queue at once:
  - priority: urgent +40 (chip "urgent"), high +20 (chip "high priority"), normal 0, low −15 (chip "low priority");
  - goal: this week's +20 (chip "this week's goal"), last week's +10 (chip "last week's goal").
- `live` is computed at request time from the stored times:
  - `touched_at` adds up to +10, falling linearly to 0 at 24 h;
  - `pinged_at` adds up to +10, falling linearly to 0 at 12 h.

  Each adds a chip, e.g. "you touched it 40 min ago" or "pinged 2 h ago". The sweep leaves recency out of `score`. The decay is live, but `touched_at` itself changes only when a sweep reads the transcripts or Fela sends a Cockpit message about the item, so work they typed in a terminal after the last sweep shows only at the next one.

Fela's controls:

- Done and Dismiss, each with Undo (reopen) in the toast and Reopen under "Closed in the last day".
- Snooze to 1 hour, 4 hours, tomorrow 08:00 or next Monday 08:00 (on a Sunday, the Monday after tomorrow), local time computed by the browser; Undo clears it.
- Pin and Unpin; ↑ and ↓ reorder within the pinned group.
- Item priority (urgent, high, normal, low), goal, blocks and archive.
- Feedback on a step, or general feedback.
- Messages on how to prioritize, each kept until Fela drops it.

All of them stay until Fela changes them. The server enforces this: agents cannot take these actions (403), and agent upserts leave pin, snooze, closed steps and Fela's item fields alone.

**Stable order on the page.** The page keeps the order it showed until one of these happens: Fela takes an action that changes the order (done, dismiss, reopen, pin, unpin, move, snooze), the tab becomes visible again, or they click "re-sort". Steps that arrive in between are appended at the end with a "new" chip. When the server's order differs from the shown one, a note says so. "Next up" is the first step in the shown order. The "new" chip marks steps created after the time stored in `localStorage cockpit.seenBefore`, which is written when the tab is hidden or closed.

## 6. Messages

Every step card, item row and session row has a composer. Its target select offers the resolved session (labelled "live", "<state>, Cockpit resumes it", or "not found on this machine" when the session is missing from `claude agents`) and "New session in <dir>" for `~/dev/keeper` itself and each git checkout in it. Without a session, the default is a new session in the checkout named after the item's project, else `~/dev/keeper`. Ctrl+Enter sends. Drafts survive reloads in `localStorage cockpit.drafts`, and each draft remembers the target it was written for: a redraw that changes the default target keeps an unsent draft addressed where Fela wrote it.

The page sends the target it shows: `{item_id, step_id, session_id}` or `{item_id, step_id, new_cwd}`, never a target for the server to resolve again. `create_message` checks that a step belongs to the item. Targets resolve as:

- a step: its `session_id`, or else the item's primary session;
- an item: its primary session;
- a session: itself;
- an item without sessions: an explicit session or a new session.

Delivery runs after the response, under a per-session lock; the message state goes `queued` → `sending` → `sent` or `failed`:

1. Claim the message atomically (`UPDATE … SET state='sending' WHERE id=? AND state='queued'`); a message already claimed is left alone.
2. Look up the session fresh, bypassing the cache.
3. **Alive** (has a pid): connect to `/run/user/<uid>/cc-socks/<pid>.sock` and write one line, `{"type":"user","message":{"role":"user","content":"<text>"}}`. Verified 2026-10-04: an idle session starts a turn, and a busy one reads the line between tool calls.
4. **Not alive**: run `claude --bg --resume <uuid> "<text>"` with cwd set to the session's cwd. The lock is held until the resumed process appears (up to 30 s), so a quick second message goes to its socket instead of resuming again. `--bg` prints `backgrounded · <short id>`; a short id other than the session's own means the session was running after all and Claude started a copy, and the message fails with the copy's id.
5. **New session**: run `claude --bg --model opus --effort xhigh --name "<item title or first line>" "<text>"` in the chosen directory (SPEC SESSION-2). `--bg` prints a short id (it ignores `--session-id`), so Cockpit maps the short id to the UUID through the agents list, looking every 2 s for up to 30 s (`NEW_SESSION_LOOKUP_SECONDS`); a failed lookup counts as not found and is tried again. It then puts the session first in the item's sessions, when there is an item.

Outcomes. Cockpit never retries on its own, and a failure says whether Claude may already have the text:

- Nothing reached Claude (socket connect refused, `claude --bg` exited non-zero, unknown session): `failed` with the reason.
- Claude may have the text (a socket write broke off, `claude --bg` timed out after 60 s or died on a signal, a resumed process never appeared): `failed` with "Delivery uncertain: … Check the session before retrying."
- The text arrived but a later step failed (the new session's UUID was not found in 30 s): `sent`, with a detail naming the short id and the reason, and an error log. Marking it failed would invite a Retry that starts a second session. The item stays unlinked, so it fails loudly instead: while the item is not archived and has no sessions, the state's `warnings` carry "Item N (title) has no session: message M started background session <short id> in <dir>; its UUID was not found within 30 s (<reason>), so it is not linked to the item. Put the session's UUID (from `claude agents`) in the item's sessions, or archive the item." (`store.unlinked_warnings`), which the page shows as a banner and `cockpit get` as a `WARNING:` line. Such an item no longer waits for the sweeper (section 3), so the sweeper does not start a second session for it.
- Any other exception: `failed` with the error, and an error log.
- On restart, messages left `queued` are marked failed ("Cockpit restarted before sending this message") and messages left `sending` get "Delivery uncertain: Cockpit restarted while sending. Check the session before retrying."

Retry moves a message from `failed` to `queued` atomically, so two overlapping retries deliver once. `GET /api/messages/{id}` returns one message, which `cockpit send` polls until it settles. Every failed message that is not dismissed is in `/api/state` (not only the last 30), so each failure keeps its Retry button.

**What failed, in plain words** (SPEC MSG-5). Each failed message in the state carries `failure`, one sentence for Fela next to the raw `detail` (null on the others): its target ("The new session in <checkout name>" or "The message to session "<name>"", else the session's first 8 characters), what went wrong ("could not start" or "was not delivered"), and the reason. `store.FAILURE_REASONS` maps the reasons delivery records: "Workspace not trusted" → "the workspace was not trusted"; "No Claude session" → "Claude has no session with that id on this machine"; an unreachable socket → "the running session did not take the message"; a gone directory → "the session's directory is gone"; a copy → "Claude started a copy of the session with it instead"; a restart before sending → "Cockpit restarted before sending it". "Delivery uncertain" becomes "<target>: Cockpit could not tell whether it started (or arrived); check the session before retrying". Any other detail shows its first line, e.g. "claude --bg --resume exited 2: unknown option".

**Dismiss** (SPEC MSG-5). Fela, 2026-10-05 09:55, on "2 failed" in the header counts: "it's a bit uncear what I can do about this..?" Both were launches that hit "Workspace not trusted" and whose items had working sessions by then. A failed message whose work was done another way, or is no longer needed, is dismissed (`POST /api/messages/{id}/dismiss`, Fela and agents): it stays `failed` and records `dismissed_at`, `dismissed_by` and `dismiss_reason` (section 3). An agent gives a one-line reason, e.g. "the item has a working session since 06:10"; Fela's page sends none. Only a failed message that is not already dismissed can be dismissed (409 otherwise). `counts.failed_messages` and `cockpit get`'s failure list leave dismissed messages out, and the page's failure list does too; `state.messages` carries a dismissed message with the three fields while it is among the 30 newest messages, like any other message. Undo is `POST /api/messages/{id}/restore` (Fela only) and clears them. A dismissed message cannot be retried (409) until Fela restores it, so a retry never overrides a dismissal on its own. Both record a quiet event (`message.dismissed`, `message.restored`, section 7).

The delivered text is the sender line, the message, and, when the message answers a step, a context block: "Cockpit context: this answers step N on item M, <title> (<key>)", the step's ask, and "When the message settles that step, act on it, then close it: `cockpit step done N --as <your name>`". A new session also gets the step's body and the item's links, since it knows nothing about the item. A hand-off message says "Fela hands you step N" instead, and ends with what to do when done: close the step when nothing is left for Fela, or rewrite it as the decision they must make (`cockpit step put`) and return it (`cockpit step return N --as <your name>`).

The sender line is `Message from Fela via Cockpit:` for Fela's messages and `Message from agent <name> via Cockpit (another agent, not Fela):` for agent messages. Agent names cannot produce Fela's line, and agent text with a line like it is refused. The line tells the receiver where the text came from; it is not proof, because any local process can write to the socket.

After a message from Fela about an item or a step is sent, Cockpit sets that item's `touched_at`. Only socket deliveries arrive in the session with origin "peer". Resumed and new sessions get the text as their `claude --bg` prompt, which Claude records with origin "human", the same as a prompt Fela types. So the sweep's `fela_last_active.py` (section 7) skips human-origin entries that start with "Message from agent ".

## 7. Sweep

Fela asked on 2026-10-04 that each point belong to a session that does the work and checks it before saying ready, that only the top sessions be asked to get ready, and that the sweeper decide priority after any change, finished task or agent request (SPEC SESSION-1, SWEEP-2, SWEEP-3). The procedure is in the `cockpit` skill; the server side is `sweeper.py`.

**The sweeper session.** One long-lived session named "Cockpit sweep" in `~/dev/keeper` decides priority. A launch goes to the session the last launch reached (kv `sweep_launch`), while `claude agents` still lists it; otherwise it starts a new session there, on Opus at extra-high effort like every new session (section 6). The session gets sweeps and checks (below). Three things launch a sweep:

- **Full sweep now**, in the menu under the last-sweep status in the page header (`POST /api/sweeps/run`, Fela only), sends the prompt "Use the cockpit skill and run a full sweep: check every source, decide what has priority, and get the top items ready."
- **Update** (`POST /api/update`, Fela only) sends the same prompt when Fela's queue is empty; otherwise it launches a check.
- **A wake-up.** The server's wake loop runs every 30 s, the first time at start-up: it removes the temporary auto-mode sentences whose minute has come (`permissions.expire_once`, section 9), fills free places (section 3), then calls `sweeper.wake_once`, and when no wake-up went out, `sweeper.check_once`. A wake-up is due when there are events after kv `sweep_seen_event` that the last sweep's actor did not write, apart from the quiet kinds (`message.sent`, `message.failed`, `message.dismissed`, `message.restored`, `sweep.started`, `sweep.finished`, `step.updated`, `step.checked`, and the permission kinds: `permission.rule_added`, `permission.rule_removed`, `permission.requested`, `permission.allowed`, `permission.denied`, `permission.dismissed`, `permission.withdrawn`, `permission.proposed`, `permission.rule_expired`, and images on items, from Fela or an agent: `item.image_added`, `item.image_removed`). An `item.image_added` on an item that still waits for the sweeper (`store.UNTRIAGED`, section 3) counts all the same, whoever added it: the test runs when the wake-up is due, so an image counts only while the sweeper has not yet taken its item on. It goes out once the newest of them is 60 s old, and no sooner than 5 minutes after the last sweep finished or a launch failed. Its text, from author `cockpit`, starts "Cockpit wake-up: the board changed after the last sweep started", asks the sweeper to load the cockpit skill again (a sweep session lives for hours, and on 2026-10-05 one kept swapping steps by withdraw and put from a copy of the skill older than `yield`), and lists the last 30 changes in plain words ("13:52 Fela dismissed step 27 ("…", on <item title>)"). A message from Fela on how to prioritize is quoted whole ("07:31 Fela on priorities (message 4): <text>"); dropping one names it with its first 60 characters ("07:40 Fela dropped priority message 3 ("<first 60 characters>…")"), and restoring one quotes it whole again ("07:41 Fela took back the drop of priority message 3, which holds again: <text>"). An item Fela added quotes Fela's text on one line, clipped to 300 characters (`ADDED_QUOTE_CHARS`): `09:12 Fela added item 41 (todo-41) with Add: "<text>". Start a session for it or manage it yourself.`; an image on an item that still waits says `09:13 Fela added image 7 to item 41, which still waits for you (cockpit image get 7 --out FILE)` ("agent <name> added image …" for an agent's). Agents ask for one with `cockpit sweep request --reason "…"`, which records a `sweep.requested` event.

All launches go through `sweeper.launch`, which records `{message_id, kind, step_ids}` in kv `sweep_launch`: the busy test and the launch message are written in one transaction. It refuses (409) while a sweep runs, while the launch message is queued or sending, for 10 minutes after a sweep launch was sent until a sweep starts, and while a check is under way (below). A failed launch does not block the next one. `cockpit sweep start` sets `sweep_seen_event` to the newest event, so the changes a sweep starts from are not sent again.

**Update and checks** (SPEC SWEEP-4, SWEEP-5, SWEEP-6). Fela asked on 2026-10-05 that the button be called Update and that it check whether the top one or two items are still valid, by itself and cheaply. A check covers the first `CHECK_TOP` (2) steps of Fela's queue, in page order (`store.queue_top`). Its message, from author `fela` for Update and `cockpit` otherwise, starts "Cockpit check: <why>. Load the cockpit skill again with the Skill tool, since it changes between sweeps, and check whether these steps at the top of Fela's queue are still valid (section "Check"). Check only these; no sweep." and lists each step with its id, place, ask and item title. The sweeper gives each step a verdict as `sweep`: `cockpit step checked <id> --note "…"` (`POST /api/steps/{id}/checked`, a note of 1–300 characters, 409 on a closed or withdrawn step) records `checked_at`, `checked_by` and `check_note` and a `step.checked` event; or it closes the step, or withdraws it and asks its owning session to fix it. A check starts no sweep and leaves `last_sweep` and `sweep_seen_event` alone; when it finds that the ranking needs redoing, it asks for one with `cockpit sweep request --as check`, because a request written as `sweep` is the sweeper's own write and wakes nothing.

- **When it runs.** Update launches one at once. `sweeper.check_once` launches one by itself when Fela is looking (kv `fela_seen`, which `GET /api/state` from Fela's page sets, is at most `FELA_PRESENT_MINUTES` (5) old), nothing is busy, the last check went out at least `WAKE_GAP_MINUTES` (5) ago, and one of the top steps was never checked or was last checked more than `CHECK_EVERY_MINUTES` (30) ago. It lists only those steps, with the why "Fela has Cockpit open, and these were last checked over 30 minutes ago or never". A wake-up goes first when both are due.
- **Under way.** A check is under way (`sweeper.checking`) until each step it lists has a check later than the launch message's `created_at` or has left Fela's view (closed, withdrawn, handed off), or until `CHECK_MINUTES` (10) after the message was sent, or when it failed. Times have whole seconds, so a check stamped in the launch's own second counts as before it. The state returns it as `checking: {message_id, by, since, step_ids}` (the steps still waiting), or null.

**Full and light.** Full sweep now runs a full sweep, which reads every source. A wake-up runs a light sweep, which leaves out GitHub, Linear and Slack, unless no full sweep ran in the last 3 hours; the sweeper tells from the summaries in `cockpit patterns --days 1`, which start "Full:" or "Light:".

**Running and abandoned.** A sweep is running from `cockpit sweep start` until `cockpit sweep finish`. Its heartbeat is the latest write made by the sweep's actor (an item, a step, a message); after 20 minutes without one it counts as abandoned, the banner says when it stopped writing, the header says "Sweep stopped without finishing", and a new sweep may start.

**Who writes what.** The session that owns an item writes its step, with its `session_id`, once the work is done and checked; it leaves `score` and `reasons` out. Only the sweeper sets them. The sweep:

1. `cockpit sweep start --as sweep` prints the sweep id and nothing else. It refuses (409) while another sweep is running.
2. Reads `cockpit get --json`, `cockpit guidance` (Fela's messages on how to prioritize that are in force), `cockpit feedback --all` and `cockpit patterns --days 14`. Feedback that states a lasting preference keeps applying after it is marked read. Repeats from the patterns become improvement steps on `note:cockpit-improvements`.
3. Re-checks Fela's steps, queued and ready next, against live state; closes those whose need is gone; records `cockpit step checked` on those still valid; withdraws a step that is no longer ready or fails the writing rules, and asks its owning session to fix it. Steps Fela pinned or snoozed stay. Steps Fela handed off (`with_agents`) stay with their agent; when that agent's session went idle without closing or returning one, the sweep asks the session to finish it, or returns it when the session is gone.
4. Collects from sessions, and in a full sweep from GitHub (`gh`), Linear and Slack.
5. Upserts items by `key`, reusing an item whose sessions or links already cover the work (`cockpit item get KEY` shows one item with every step it had). `touched_at` comes from the skill's `scripts/fela_last_active.py`, which returns the time of Fela's last typed prompt in each session transcript.
6. Decides priority: sets `score` and `reasons` on every open step with a put that carries only those. When a ready-next step outranks a queued one by 10 points or more and Fela did not pin or snooze the queued one, it yields the queued step's place (`cockpit step yield`), so the place goes to the stronger step and the yielded step keeps its text.
7. Gets the top items ready: the highest-ranked items without a ready step, enough to fill the four places with one or two to spare, each get a `cockpit send --item ID` to their owning session (or a new one with `--new-in`) that names the task, its links and what ready means, and ends with "put the step yourself … with your session id; leave score and reasons out." Items further down get no message.
8. Closes steps whose need went away during the sweep.
9. `cockpit feedback --mark-read sweep --through <highest id read in step 2>`, then `cockpit sweep finish <id> --as sweep --summary "Full: …"` or `"Light: …"` (or `--error "<reason>"`). Finishing a sweep that a newer one replaced gets 409.

## 8. Tracking

Fela asked for tracking that shows recurring patterns so Cockpit improves fast (SPEC TRACK-1). Every write that says something about how well Cockpit serves Fela appends a row to `events` (section 3), in the same transaction as the write. `GET /api/patterns?days=N` (1–90) summarises a window:

- `repeats`: plain sentences for anything that happened 3 or more times in the window: steps of one kind (the need's prefix, e.g. `review`, `decide`, `reply`) dismissed, withdrawn, reopened after an agent closed them, handed off by Fela (agents could take those without asking Fela); messages failing for the same reason (in the plain words of the Messages list); 3 or more pieces of feedback;
- `by_kind` and `by_source`: per need kind and per item source (`gh`, `linear`, `slack`, `session`, `note`), how many steps were created, done by Fela, closed by agents, dismissed, withdrawn, reopened, pinned, snoozed and handed off;
- `median_minutes_to_done`;
- `messages`: sent, failed, the last 5 failures;
- `feedback`: the last 10 pieces of feedback with the step each was about;
- `sweeps`: the last 10, with duration, steps put, minutes to the first and the third step (NEXT-6), and error.

Three readers use it: the page's collapsed "Patterns · last 14 days" panel, `cockpit patterns --days N`, and the sweep, which turns each repeat into an improvement step on `note:cockpit-improvements` for Fela to accept or dismiss. Review findings about Cockpit itself are logged in [REVIEWS.md](REVIEWS.md), with their own recurring-patterns section.

## 9. API

All JSON. `GET /api/state` returns everything the page and `cockpit get` need in one response:

```
{ now, me: "fela" | "agent", version,   // version: the build the server runs (section 11)
  counts: { waiting_on_fela, sessions_waiting, agents_working,
            you, agents, bots, people, shipping, done, planning, nobody,   // items per ball holder
            ready_next, snoozed, with_agents, failed_messages, blocked },   // failed_messages: failed and not dismissed
  oldest_waiting_minutes,
  queue: [step + item + rank + rank_parts + rank_chips + pin_position + target
          + ask_html/body_html/draft_html],   // the steps holding a place, server order
  ready_next: [...],   // open steps waiting for a place, same shape and order
  snoozed: [...],
  with_agents: [step + item + handoff (the hand-off message)],   // in hand-off order
  closed_recently: { steps: [...], items: [...] },   // closed or archived in the last 24 h, at most 20 each
  waiting_sessions: [session + last_message (Markdown) + last_message_html],
  permission_requests: [request + summary + description + suggested_rule + suggested_sentences],   // open ones, waiting dialogs first
                                       // suggested_sentences start with the request's proposed_sentence, when there is one
  permission_allowed_once: [request + summary],   // calls Fela allowed once whose temporary sentence is in force, soonest end first
  items: [item + open_steps + ball + last_agent_message_at + untriaged + images],   // done items only from the last 7 days
                                       // untriaged: an item Fela added that waits for the sweeper (section 3)
                                       // images: [{id, content_type, size, created_at, added_by}], upload order, no bytes
  goals: { this_week: {week, goals}, last_week: {week, goals} },
  sessions: [session + is_sweep + last_agent_message_at], linked_sessions: [uuid],
  messages: [every failed one not dismissed + the last 30], unread_feedback,
                                       // each message with dismissed_at, dismissed_by, dismiss_reason (null unless dismissed)
                                       // and failure: what failed in plain words, on a failed message only (section 6)
  guidance: [{id, text, created_at}],   // Fela's priority messages in force, oldest first
  usage: { accounts: [...], error },   // Fela's Claude rate limits per account, latest report first (below)
  last_sweep, sweep_running, checking, check_top, check_every_minutes,   // section 7
  checkouts, warnings }
```

`ball` is who holds the ball on an item, first match wins: `you` (it has a step in the queue or ready next; snoozed steps do not count), `agents` (Fela handed one of its steps off, or waiting_on names an agent), `bots`, `people` (from waiting_on), `shipping` (stage dev, staging or prod), `done`, `planning` (stage planning or none), `nobody` (a stage such as building or review with nothing waiting: stuck). An item Fela just added has no stage, so its ball is `planning` until a step, `waiting_on` or a stage moves it; the page and the sweeper treat `planning` as a group like the others, not as "leave alone".

**Claude usage** (SPEC UI-12). Claude Code hands its status line the account's rate limits after each API response. Fela's status line script, `~/.claude/statusline-command.sh` (outside this repo), keeps the latest ones per account in `~/.claude/rate-limits.json` (`Settings.claude_rate_limits`), which every Claude instance on the devbox shares: `{accounts: {<email>: {account, rate_limits, captured_at, session_id, config_dir}}}`, where `account` is the instance's `oauthAccount` and `rate_limits` holds `five_hour` and `seven_day`, each `{used_percentage, resets_at}`. It writes the file to a temp name and renames it. `usage.read` turns the file into `usage.accounts`, one entry per account, `{email, name, plan, organization, extra_usage, captured_at, session_id, windows}`, the account reported most recently first; the first one counts as the account logged in now. `plan` is "Max 20x" from the organization type and rate-limit tier. Each window is `{key, label, name, used, elapsed, pace, resets_at}`: the whole percent used, the whole percent of the window that has passed by the server's clock, and `pace`, which compares the two exactly as the status line colours them: with `f` the share passed and `lead = used − 100·f`, `over` when lead > 20 − 20f, `under` when lead < 2 − 7f, `near` otherwise. A window the file leaves out (Claude Code does so after a reset until the next response) or whose `resets_at` has passed has nulls. No file means no accounts; an unreadable file or one of another shape logs an error and sets `usage.error` to the reason with the path.

Reads besides the state:

- `GET /api/items?key=KEY`: one item with every step it ever had (open, closed, withdrawn), so an agent sees which needs are taken, and its `images` as in the state;
- `GET /api/item-images/{id}`: the image's bytes with its `Content-Type`, cached by the browser for good (section 2); 404 for an unknown id;
- `GET /api/guidance`: Fela's priority messages that are not dropped, oldest first, `[{id, text, created_at}]` (the same list as the state's `guidance`);
- `GET /api/goals/{week}`, `GET /api/messages/{id}`, `GET /api/feedback?unread=true`, `GET /api/patterns?days=N`;
- `GET /api/permissions`: Fela's Claude Code allow lists, `{path, mode, allow, auto, auto_keeps_defaults}` (below);
- `GET /api/permissions/requests/{id}`: one reported tool call, which the waiting hook polls;
- `GET /api/spec`: `{version, text, path, blocks, unplaced_comments}`. `version` is the first 16 hex digits of the file's SHA-256. Each block (heading, paragraph, list item, table row) has `kind, text, key, label, section`, its rendered HTML and its comments (all unread ones and read ones from the last 14 days). Such comments whose part no longer exists are in `unplaced_comments`.

Writes:

- `PUT /api/items` (upsert by `key`; fields left out keep their value; the response lists in `kept` the fields Fela owns that it left alone), `PATCH /api/items/{id}`
- `POST /api/steps` (upsert by `item_id` or `item_key` plus `need`)
- `POST /api/steps/{id}/active` (Fela only): Fela is working on the open step (section 4, Fela on it); 409 when it is closed or withdrawn
- `POST /api/steps/{id}/checked` (`{note}`, 1–300 characters): the step is still valid on live state (section 7); 409 when it is closed or withdrawn
- `POST /api/steps/{id}/{action}`: `done`, `dismiss`, `withdraw`, `yield` (409 without a place, with Fela's controls, or when no ready-next step is stronger), `return` (409 unless handed off) for anyone; `reopen`, `pin`, `unpin`, `move` (`{direction}` required), `snooze` (`{until}` required; null clears it) for Fela only; any other action is 404
- `POST /api/steps/{id}/hand-off` (Fela only): `{text, session_id?, new_cwd?}`; neither target means the step's own session (400 when it has none); 409 when the step is closed, withdrawn or already handed off. Returns the queued message
- `PUT /api/goals/{week}` (`{goals: [{id?, text}]}`, the full ordered list; duplicate ids refused)
- `POST /api/guidance` (Fela only; `{text}`, 400 when empty): adds a message on how to prioritize, stored without surrounding whitespace, and records `guidance.added`, which wakes the sweeper. Returns `{id, text, created_at, dropped_at: null}`
- `POST /api/guidance/{id}/drop` (Fela only): sets the message's `dropped_at` and records `guidance.dropped`, which wakes the sweeper; 404 for an unknown id, 409 when it was already dropped. Returns `{id, text, created_at, dropped_at}`
- `POST /api/guidance/{id}/restore` (Fela only; the page's Undo after a drop): clears `dropped_at`, so the message holds again with its id and time, and records `guidance.restored`, which wakes the sweeper; 404 for an unknown id, 409 when it is not dropped. Returns `{id, text, created_at, dropped_at: null}`
- `POST /api/items/add` (Fela only; `{text}`, 1–2000 characters, 400 when empty after trimming or longer): Fela's Add makes an item Fela added (section 3) and records `item.added`, which wakes the sweeper. Returns the item as the state's `items` shows it (`ball` `planning`, `untriaged` true, `images` empty), so the page shows it at once. Fela ticks it off with `PATCH /api/items/{id}` `{archived: true}`, and Undo sends `{archived: false}`
- Images on an item, from Fela and agents alike (SPEC NEXT-17):
  - `POST /api/items/{id}/images`: the body is the image itself, with its `Content-Type` (`image/png`, `image/jpeg`, `image/gif` or `image/webp`). Returns `{id, item_id, content_type, size, created_at, added_by}`, where `added_by` is `fela` or `agent:<name>`, and records `item.image_added`. 400 for another type or a body whose first bytes do not match it, 413 over 10 MB, 404 for an unknown item, 409 when the item already has 10;
  - `DELETE /api/item-images/{id}`: removes it, returns the same fields and records `item.image_removed`. Fela removes any image, an agent only one it added (`added_by` is `agent:<its name>`); 403 otherwise, 404 for an unknown id
- `POST /api/messages` (`{text, target: {item_id?, step_id?, session_id?, new_cwd?}}`; `session_id` and `new_cwd` exclude each other), `POST /api/messages/{id}/retry` (Fela any, an agent its own; 409 unless failed, and for a dismissed message until Fela restores it)
- `POST /api/messages/{id}/dismiss` (SPEC MSG-5; Fela and agents; `{reason}`): takes a failed message off the failure count and the page's list, keeping its state `failed`. An agent's reason is required, one line of 1–300 characters, stored without surrounding whitespace; Fela's page sends `{reason: null}`. Sets `dismissed_at`, `dismissed_by` and `dismiss_reason` and records `message.dismissed`. 400 for an agent without a reason (or only whitespace), a reason of more than one line or over 300 characters, or a body without `reason`; 409 when the message is not failed or already dismissed; 404 for an unknown id. Returns the message
- `POST /api/messages/{id}/restore` (Fela only; the page's Undo after a dismiss): clears the three fields, so the message counts as failed again, and records `message.restored`; 409 when it is not dismissed, 404 for an unknown id. Returns the message
- `POST /api/feedback` (Fela only; `{text, step_id, item_id, target, quote}`), `POST /api/feedback/read` (`{ids}`)
- `POST /api/spec/part` (`{old, new}`): replaces the one block whose text is exactly `old`; an empty `new` removes it. 409 when `old` is not in the file or appears more than once.
- `PUT /api/spec` (`{version, text}`): replaces the whole file; 409 when `version` is not the current one.
- Both spec writes are open to Fela and agents and return `{version, changed, committed, commit_error}`. A Fela edit stamps the row's Last change and adds a change-log line; the commit message names who edited what. A failed commit keeps the edit, logs an error and returns `committed: false`.
- `POST /api/permissions/rules` and `POST /api/permissions/rules/remove` (Fela only; `{list: "allow" | "auto", rule}`): add or remove one rule and return the lists again; an add also returns `{rule, added}`, with `added: false` when the rule was already there as a lasting rule (adding a temporary sentence makes it lasting and returns `added: true`). Removing a rule that is not there is 404; removing a temporary sentence ends it at once.
- `POST /api/permissions/requests` (`{kind, session_id, cwd, tool_name, tool_input, tool_use_id, reason}`): the hooks report a call (below).
- `POST /api/permissions/requests/{id}/allow` (Fela only; `{rule, list}`, both null or both set, or `{once: true}` for a `denied` call; `once` on an `asked` call is 400), `/deny` and `/dismiss` (Fela only, no body), and `/settle` (`{state: "answered" | "expired"}`, for the waiting hook). An answer to a request that is no longer open is 409.
- `POST /api/permissions/requests/{id}/withdraw` (`{session_id}`) and `POST /api/permissions/requests/{id}/propose` (`{session_id, sentence}`, 10–500 characters, one line), agents only (Fela gets 403): the session that made the call takes it back, or proposes the auto-mode sentence that would allow it (below). 403 when `session_id` is not the request's session, 404 for an unknown id, 409 when the request is no longer open. Both return the request.
- `POST /api/permissions/requests/withdraw-all` (`{session_id}`, agents only): withdraws every open request of the session at once; returns `{withdrawn: [request]}`, oldest first, empty when there were none.
- `POST /api/sweeps/start`, `POST /api/sweeps/finish` (`{sweep_id, summary, error}`), `POST /api/sweeps/request` (`{reason}`, 1–300 characters; wakes the sweeper, section 7), `POST /api/sweeps/run` (Fela only: a full sweep), `POST /api/update` (Fela only: a check of the top of the queue, or a full sweep when the queue is empty). Both launches return the queued message, or 409 while a sweep or check is under way

**Permission rules** (SPEC PERM-2). Claude Code reads two allow lists from `~/.claude/settings.json`, and it reloads the file in running sessions when it changes:

- `permissions.allow` (`allow`): patterns on tool calls, such as `Bash(gh pr view *)`. A matching call runs without asking, and in auto mode without the auto-mode check. A rule is a tool name with an optional pattern in brackets, at most 500 characters. Rules that let a shell run anything (`Bash`, `Bash(*)`, `Bash(:*)`, `Bash(* *)`) are refused.
- `autoMode.allow` (`auto`): sentences the auto-mode check weighs when it judges an action, one line of 10–500 characters. The entry `$defaults` stands for Claude Code's built-in sentences. The page never shows or removes it, and the first sentence added to a missing list comes with it, so the built-in sentences stay in force. `auto_keeps_defaults` is false when the file has a list without it.

The server writes the file in one step (a temp file in the same directory, then a rename) and keeps its mode, so a session never reads half a file. The rest of the file stays as it was. Only Fela changes the rules: an agent loosening its own permissions is what the auto-mode check exists to stop.

**Permission requests** (SPEC PERM-1). Two Claude Code hooks in Fela's `~/.claude/settings.json` report tool calls that need Fela's answer:

- `PermissionDenied` runs `cockpit permission report --as permission-hook` (timeout 10 s) when the auto-mode check blocks a call. It posts a `denied` request and returns. A second denial of the same call (session, tool and input) while the first is open counts up instead of adding a row.
- `PermissionRequest` runs `cockpit permission ask --as permission-hook` (timeout 1800 s) when a session is about to show a permission dialog. The dialog shows while the hook runs, and the first answer wins (verified on Claude Code 2.1.289). The hook posts an `asked` request and then checks every 2 s:
  - When Fela allowed or denied it on Cockpit, the hook prints the decision, `{"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}}` (or `deny` with a message), and the dialog closes.
  - When the transcript shows a `tool_result` for the call, the session answered it; the hook settles the request as `answered` and exits. The hook input carries no `tool_use_id`, so the hook finds the call in the transcript itself: the newest `tool_use` with the same name and input, leaving out the ones that already had a result when the hook started. Claude Code can write the call to the transcript up to a second after the hook starts (seen in the live test), so the hook looks again every round until the call is there.
  - After 1500 s (`ASK_WAIT_SECONDS`) it settles the request as `expired` and leaves the dialog to the session.

  If Cockpit cannot be reached, the hook keeps waiting; if the report itself fails, it exits 1, which Claude Code shows as a hook error while the dialog goes on as usual.

Both hooks clip strings in the tool input to 2000 characters and lists to 50 entries; the server refuses inputs over 20,000 characters as JSON. The state lists open `asked` requests up to 1560 s old and open `denied` ones whose last denial is under 24 h old, each with a one-line `summary` (the command, or the tool and its target), a `suggested_rule` (the first command that is not `cd`, without leading variable assignments, as `Bash(cmd sub *)` or `Bash(cmd *)`; `WebFetch(domain:host)`; `Read(...)`/`Edit(...)` on the directory, `~/` under home and `//` elsewhere; or the tool name; empty when there is nothing to suggest), the `description` the session gave the call (Claude Code's Bash tool takes one; null otherwise), and `suggested_sentences` for the auto-mode list, from this call to the general case: "Sessions may <description>."; for Bash, "Running `<program>` commands in <checkout> is fine." (the first command after `cd`, `export` and variable assignments, left out when a wrapper such as `bash -c` or `timeout` hides it; the checkout is the folder above `.claude/worktrees`, with "and its worktrees"), "Read-only commands (searching, listing, reading logs and status) anywhere in <the folder two levels under home> are fine.", and "Commands that only read and write files in session job folders (~/.claude/jobs) are fine." when the command reaches into them; for other tools, "Using <tool> in <folder> is fine."; and, when the input mentions prod or production, the read-only-production sentence. Each is one line of 10–500 characters.

Fela's answers:

- **Allow** with a rule adds it to the list (as `POST /api/permissions/rules` does) and marks the request allowed. A `denied` call runs again under a rule, or once (below); Cockpit then queues a message from author `cockpit` to the session that names the rule and asks it to retry the call. Running sessions reload the settings file by themselves. An `asked` call can also be allowed once, with no rule: the waiting hook lets the dialog's call through.
- **Allow once** (`{once: true}`, `denied` calls only; `permissions.allow_once`). The auto-mode check reads only the settings file, so Cockpit adds a temporary auto-mode sentence that names the session and the exact call: `Fela allowed session "<name>" to make this one call once, before HH:MM UTC: <call summary>`. `<name>` is the session's name from `claude agents`, else its short id, at most 60 characters; the call summary has its newlines written as `\n` and is clipped with `…` so the sentence fits in 500 characters. HH:MM is now + 15 minutes rounded up to the whole minute (`once_until`), stored as the request's `rule_expires_at`; the request records `state` allowed, `rule` the sentence, `rule_list` `auto` and `rule_once` 1. The message to the session reads: "The call that auto mode blocked in this session at HH:MM UTC is allowed once, until HH:MM UTC: Fela added a temporary auto-mode sentence that names this exact call, and Cockpit removes it then. Your session reloads the rules by itself. Retry the call now, unchanged, if you still need it:" and the call summary after a blank line. The server's wake loop (section 7) removes the sentence once `rule_expires_at` has come, sets `rule_ended_at` and records `permission.rule_expired`; the first pass runs at start-up, so a sentence that expired while the server was down goes then. A sentence Fela adds as a lasting rule meanwhile (`POST /api/permissions/rules` with the same text) stays, and one Fela removes ends at once. When recording the allowance fails, Cockpit takes the sentence out again. The state's `permission_allowed_once` lists the allowances in force, so the page and `cockpit get` can say "allowed once until 09:45".
- **Deny** (asked calls only) makes the waiting hook print a deny decision with the message "Fela denied this call from Cockpit."
- **Dismiss** takes the request off the page and changes nothing else.

A settle from the hook changes the request only while it is open, so an answer Fela gave at the same moment stands.

The session's own say (SPEC PERM-6, PERM-7). The session that made a call finds its open requests with `cockpit permission list --session UUID` (section 10). Every agent holds the same token, so the `session_id` check guards against a mistaken id, not against a forgery.

- **Withdraw**: once the session got past the call another way or no longer needs it, it withdraws the request: state `withdrawn`, `resolved_at` set, event `permission.withdrawn`, and the card leaves the page. Fela still has Dismiss for the same.
- **Propose**: the session writes the auto-mode sentence that would allow its call, saying what the call changes and why that is fine. It is stored as `proposed_sentence` (a later proposal replaces it) and comes first in `suggested_sentences`, without a duplicate; Fela adds it, edits it or ignores it as any suggestion. Event `permission.proposed`.

Errors are JSON `{detail}` with 400 (bad input, null where a value is needed, a constraint error), 401, 403 (an agent taking Fela's action or removing another's image), 404, 409 (conflict: sweep running, step closed or withdrawn, message not failed or already dismissed), 413 (an image over 10 MB) or 503 (database busy).

## 10. CLI

`cockpit` talks to `http://127.0.0.1:8790` with the token. Every write takes `--as <name>`.

```
cockpit get [--json]                              # text summary; --json without the page's HTML and per-step item copies
cockpit item get KEY                              # one item with every step it had, as JSON
cockpit item put --as NAME < item.json            # upsert by key; the printed item lists Fela's fields it left alone in "kept"
                                               # a todo-<id> key updates an item Fela added and never makes one
cockpit image get IMAGE_ID --out PATH             # save an image attached to an item (ids in the item's images); prints its type and size
cockpit image add ITEM --file PATH --as NAME      # attach an image to the item (ITEM is its key or id); prints the new image id
cockpit image remove IMAGE_ID --as NAME           # take back an image you added
cockpit step put --as NAME < step.json            # upsert by (item_id or item_key, need); exits 3 when skipped
cockpit step done|dismiss|withdraw|yield|return STEP_ID --as NAME
cockpit step checked STEP_ID --as NAME --note "..."   # the step still holds on live state; the note says what was checked
cockpit goal set WEEK "goal one" "#12 new text" --as NAME   # "#ID text" rewords goal ID and keeps its items
cockpit guidance                                  # Fela's messages on how to prioritize, oldest first: a block each,
                                               # "Message ID, YYYY-MM-DD HH:MM UTC:" and the text; "(no priority messages from Fela)" when none
cockpit send [--item ID [--step ID]] [--session UUID | --new-in DIR] --as NAME ["text" | - ]
                                               # text from stdin when - or omitted; waits until sent or failed
cockpit message dismiss MESSAGE_ID --reason TEXT --as NAME   # a failed message whose work was done another way
cockpit message retry MESSAGE_ID --as NAME        # send your own failed message again; waits as send does
cockpit feedback [--mark-read NAME (--through ID | --ids ID,ID) | --all]   # unread feedback as JSON; --all includes read
                                               # --through marks every unread entry up to ID; --ids exactly those
cockpit spec get --out PATH                       # write the spec to PATH, print its version
cockpit spec edit --as NAME --old-file A --new-file B   # replace one part; an empty B removes it
cockpit spec put --as NAME --version V PATH       # replace the whole spec; fails if it changed since V
cockpit patterns --days N [--json]                # what keeps happening
cockpit sweep request --as NAME --reason "..."    # ask the sweeper to decide priorities again
cockpit sweep start --as NAME                     # prints only the sweep id
cockpit sweep finish SWEEP_ID --as NAME (--summary "..." | --error "...")
cockpit permission report --as NAME < hook.json   # PermissionDenied hook: record a blocked call
cockpit permission ask --as NAME < hook.json      # PermissionRequest hook: record the call, wait for Fela's answer, print the decision
cockpit permission list --session UUID            # the session's open calls with their request ids, and its calls Fela allowed once
cockpit permission withdraw ID... --session UUID --as NAME   # take back the session's calls; --all in place of IDs for every open one
cockpit permission propose ID --session UUID --as NAME [--sentence TEXT]   # the auto-mode sentence that would allow the call; stdin without --sentence
```

`cockpit get` prints the counts, the last sweep and warnings. Then come the failed messages that are not dismissed (SPEC MSG-5), oldest first, under a head that tells the sweeper to dismiss a failure whose work was done another way (`cockpit message dismiss ID --reason TEXT --as NAME`) and to fix the cause and retry one whose work still needs it (`cockpit message retry ID --as NAME` for its own, else `cockpit send` again). Each is `  message ID by AUTHOR, item ID (TITLE), to session UUID, YYYY-MM-DD HH:MM UTC:` (`no item` without one; `to a new session in DIR` for a launch; `no longer on the board` for an item the state leaves out) and then the delivery detail on one line, indented four spaces and clipped to 300 characters; with none, the block is left out. Then blocked tool calls, each as `  request ID, session UUID, blocked by auto mode ×N: <summary>` (or `waiting for permission`), followed by `    the session proposes: <sentence>` when there is one, then the calls Fela allowed once as `  request ID, session UUID, allowed once until HH:MM UTC: <summary>`. `cockpit permission list` prints the same lines for one session, without the session (`    you proposed: …`), under a head naming the withdraw and propose commands, or "Session UUID has no open calls on Cockpit."; it filters the state, so it shows what the page shows. `withdraw` prints `withdrew request ID: <summary>` per request, or "session UUID has no open calls"; it exits 1 with neither IDs nor `--all`, or with both. `propose` prints `request ID: proposed the auto-mode sentence "<sentence>"`. The sentence is an option rather than a positional because argparse leaves a positional after `ID --session UUID` unparsed. Then, when there are items Fela added that wait for the sweeper (section 3), comes a block headed "Items Fela added, waiting for you to take them on (for each, either start a session for it with `cockpit send --item ID --new-in CHECKOUT`, or manage it yourself: put a step for Fela, set waiting_on, or archive it once done):" with each item, oldest first, as `  item ID KEY:` (with `; images 3, 4` before the colon when it has images) and then Fela's text, each line indented four spaces; with none, the block is left out. Then the queue section (queue, ready next, snoozed, with agents, sessions waiting), the items by ball holder and this week's goals. `cockpit get --json` carries each item's `untriaged` and `images`.

`cockpit image get` writes the image's bytes to PATH and prints `wrote image ID (TYPE, N bytes) to PATH`; an unknown id exits 1 and writes nothing. It was `cockpit image ID --out PATH` before agents could add images; argparse cannot take subcommands and a bare id in the same place. `cockpit image add` reads the file and takes its type from the first bytes, not the name, so a file that is not a PNG, JPEG, GIF or WebP image is refused before anything is sent ("PATH is not a PNG, JPEG, GIF or WebP file, the image types Cockpit keeps"), as is one it cannot read. An ITEM of digits is the item id; anything else is looked up as a key. It prints only the new image id. `cockpit image remove` prints `removed image ID from item ID`.

`cockpit message dismiss` prints `dismissed message ID; it no longer counts as failed`. `cockpit message retry` queues the message again and waits for it as `cockpit send` does.

`cockpit send` polls the message for up to 150 s (a new session can take 60 s to start, 30 s for its UUID and up to 30 s for a last agents listing) and exits 1 with the detail when it failed or did not settle. Every command exits 1 with the server's `detail` on any error, and says so when the server is not reachable.

## 11. Page

One screen, max width 1320 px. Below 1000 px the side column moves under the main column; below 640 px the gutters are 16 px and the header takes two lines: the brand mark, tabs and buttons, then the counts (scrolling sideways when they do not fit, with the minor counts and the oldest age hidden) and the Claude usage pill.

1. **Header** (solid; a hairline sets it off once the page scrolls under it):
   - the tabs Board and Spec;
   - the counts that need Fela or are running now: "N for you · oldest T", "N ready next", "N with agents", "N sessions waiting", "N agents working", "N messages failed" (red; it scrolls to Messages), "N tool calls blocked" (red; it scrolls to Blocked and waiting);
   - the last sweep ("Swept 12 min ago", the summary in a tooltip, red when it failed; "Sweep stopped without finishing" for an abandoned one). It opens a small menu with Full sweep now;
   - Claude usage (SPEC UI-12): one pill with the logged-in account's email and each window as "5h **70%**/16%": the share used, coloured green, orange or red by `pace`, then the share of the window gone; "–" for a window with nothing reported since it reset. When the report is older than 30 minutes the numbers fade and its age follows. Hovering a window gives its use, how much of the window has gone, the pace in words, the reset time and how long until then; hovering the pill gives the account (name, plan, extra usage, organization), when and by which session it was reported, the other accounts seen with their numbers, and what the colours mean. "No usage yet" before the first report; a red "Usage" with the reason in its tooltip when the file is unreadable. Below 1200 px the email is left out of the pill and stays in its tooltip. On phones the pill ends the counts' line, with only the share used per window;
   - Feedback (feedback mode, below), Update (`u`) and Sign out (at the bottom of the page on phones). Update's second line says how fresh the top of the queue is: "checked 12 min ago" (from the oldest check of the top steps), "not checked yet", "checking…", "sweeping…", "starting…", or the last sweep when the queue is empty. Its tooltip lists each top step with who checked it, when, and the note. It is disabled while a sweep or check is under way.
2. **Banner**: source warnings, an abandoned sweep, or "Cockpit could not refresh".
3. **Blocked and waiting** (only when there are open permission requests): a card per tool call, waiting dialogs first. The head says "Waiting for your permission" (amber) or "Blocked by auto mode ×N" (red), with the session, the checkout and the time. Below it: what the call is for (the session's description), the call in monospace, auto mode's reason, and, once Fela opens the rule editor, a list choice (tool rule or auto-mode sentence) with a box prefilled from the first suggestion and kept as a draft per request and list; for the auto-mode list, the suggested sentences sit under the box as options, and a press puts one in it. When the server refuses an answer, the card comes back with the reason on it in red (a toast says it instead when the card is out of view); editing the box clears it. A waiting dialog has Allow once, Allow and add rule, and Deny, with a note that the session's own dialog stays open; a blocked call has Add rule and retry, and Dismiss. After a rule is added, the toast offers Remove rule.
4. **Next up**: one large card with:
   - a context line: the priority tag (below), item title, project, stage, goal, blocks, pin ("Pinned #N"), a bookmark while the server says Fela is on the step (`fela_on_it`), and the check mark: a green check within the check interval, a grey one when older, an empty ring before the first check, a pulsing dot while a check runs; its tooltip says when, by whom and what was checked. Beside it an info mark, whose tooltip says who prepared the step and when, and the rank breakdown (sweep score, item priority and goal, recent activity). The second place's row shows the same marks;
   - the ask (large, inline Markdown so its links work), why now, reason chips (the sweep's reasons plus the server's `rank_chips`, without repeating the goal shown in the context line), the body, collapsed details, the draft with Copy, links. The body's labelled paragraphs ("What it is.", "Your part.", "After." and the like) show the label as an icon in the margin, with the words in its tooltip; "Your part" has an amber icon and a faint amber block. A Markdown `<details>` block in a body or draft starts closed and keeps its open state across redraws;
   - actions: Done, Dismiss, Snooze ▾, Pin/Unpin with ↑↓, Feedback;
   - a composer aimed at the step's session (section 6), named in the box ("Write to <session>"), with Send and Hand off, each with a tooltip saying in detail what it does (SPEC CONTROL-5). Send keeps the step with Fela: the box clears at once, a receipt under it says "Sending to <session>", then "Sent to <session>" or "Did not reach <session>", and a toast names the session. Hand off sends the text and hands the step to that session until it returns it (the toast offers Take back);
   - keyboard: `d` done, `x` dismiss, `z` snooze 1 h, `r` reply, `u` Update, `f` feedback mode. `d`, `x` and `z` are ignored, with a toast, while the step has an unsent reply or feedback draft, and after a redraw removed the field Fela was typing in (until their next click or focus).
5. **Then**: the other steps as two-line rows (ask; item title; first reason, age). A row expands in place to the full card without repeating the ask. Six rows show, then "Show n more" (only pins can make more than four). Below them, "Ready next" (collapsed) lists the open steps waiting for a place, strongest first, with a hint that the strongest moves up when a place frees and that a pin shows one now. Snoozed steps sit in a collapsed group with Unsnooze. "With agents" (collapsed) lists the steps Fela handed off: the ask, the item, which session has it and since when, what Fela wrote (or, when delivery failed, why, with a pointer to Retry under Messages), and Take back. Below them, "Closed in the last day" lists closed steps (with who closed them and Reopen) and archived items (with Unarchive).
6. **Sessions waiting, not prepared yet** (section 4).
7. **All work**: items grouped by ball holder: Waiting on you (collapsed, since the queue shows the same work), With agents, With review bots, With other people, Shipping, No one has the next move, Planning, Done this week (collapsed).
   - Each row has two lines. The first holds the title; the second holds the goal, blocks and waiting chips and the summary. On the right: "N for you", stage, session dots, age.
   - A row carries the item's priority tag. It expands to edit goal, stage and blocks (each kept as a draft until saved), archive with Undo, and a composer.
   - "Add a task…" creates a `note:` item.
8. **Side column**:
   - this week's goals (editable, each with its item count; last week's collapsed);
   - Priorities (SPEC CONTROL-6): a box for a message to the sweeper on what matters now (Send, or Ctrl+Enter), a receipt under it ("Sent to the sweeper"), and the messages that hold, newest first, each with × to drop it (the toast offers Undo, which restores it); then general feedback;
   - Sessions (state dot, name, what it needs or is doing, a "not on Cockpit" or "sweep" tag, the priority tag of its item when it belongs to one (SPEC CONTROL-4; two items on one session show the first's), a composer on click, "Start a new session");
   - Messages (a state mark, the target, and for a failed one a one-line error with Retry);
   - Patterns · last 14 days (collapsed; loads `/api/patterns` when opened; section 8);
   - Permissions (collapsed; loads `/api/permissions` when opened): the tool rules and the auto-mode sentences, each with Remove (the toast offers Undo) and a box to add one (Enter adds a tool rule), and the mode and file path.

**Feedback mode** (SPEC FEEDBACK-2, FEEDBACK-3). The header's Feedback button, the `f` key or "Point at a part (f)" under the side panel's feedback box starts it. A bar at the top says what to do; the part under the pointer gets an amber outline. A click (or a tap) picks the part instead of acting on it: a capture-phase listener stops the click before any button, link or row sees it. The part is the nearest of a fixed list around the element (a button, link, chip, count, heading, paragraph, row, card, section). A box in the bottom right shows where it is and what it says, with Send feedback, Wider (the part around it), Pick again and Close. The feedback goes to `POST /api/feedback` with:

- `target` `page:<area>[/step N | /item N][/session UUID][/<kind>]`, where the area is the nearest element id (`next`, `queue`, `work`, `sessions`, `header`, …), the step, item and session come from the rows' `data-step`, `data-item` and `data-session`, and the kind is the part's first class or tag;
- `quote`, the part's text (at most 2,000 characters);
- `step_id`, or `item_id` when the part is in an item row, so the feedback also shows under that step's patterns.

Escape stops picking, or closes the box. The box is outside the redrawn sections, so polls never replace its text, and its draft (`fb:pick`) survives closing and reloads.

Toasts: Done, Dismiss and Snooze say what happens now (SPEC UI-9): "Done." at once, then "Done. Next up: <the next ask, first words>" or "Done. Nothing else is waiting for you." once the server's state is in; Snooze says until when. The closed step's ask is in the toast's tooltip, and Undo sends the opposite action (reopen, unsnooze). Pin and Unpin show "<verb>: <ask>" with Undo. A priority change shows no toast: the tag shows it in place and a right click steps back.

**Priority tag** (SPEC CONTROL-7, CONTROL-4). Each step, item row and session row of an item carries one tag for the item's priority. A click steps it normal → high → urgent → low → normal; a right click or Shift+Enter steps back; both wrap. It sets the item's `priority` through the item PATCH, the queue reorders at once by rank.py's bonus, and a refusal puts the old level back with a red toast. The levels differ by shape and weight, since red, amber and blue already mean failed, waiting on Fela and agent working: normal is a small grey tag, high rising bars in full text colour with a ring, urgent a solid dark tag with the alert sign, low a muted down chevron.

**Steps Fela is on** (SPEC NEXT-16). The page tells the server when Fela works on a step (opens it, types in it, copies from it, follows a link in it) with `POST /api/steps/{id}/active`, at most once a minute per step and again each minute while it stays open; a 409 is ignored. A step Fela has open or holds an unsent draft for keeps its place when a poll reorders the queue. When an agent closes or moves such a step out of Fela's lists, it stays in view, dimmed, marked "Left your queue", with its draft and Send, until Fela closes the row. Steps Fela closed, snoozed or handed off on the page leave at once.

Color: amber marks what waits on Fela and is the only accent. Stage chips are neutral with a small coloured dot: gray planning, violet building, indigo review, teal dev, blue staging, green prod. Blue also marks an agent at work. Priority is shown by shape and weight, not colour. Goals are teal, blocks pink, and red is only for failures. Text on amber uses `--on-accent` (white in light mode, near-black in dark mode), and faint text keeps at least 4.5:1 contrast. Light and dark themes follow `prefers-color-scheme`.

**Build version** (SPEC UI-13). The state's `version` names the build the server runs: the first 12 hex digits of a SHA-256 over every file of the `cockpit` package (`src/cockpit/**`, `static/` included, `__pycache__` left out), each file's path relative to the package and the hash of its bytes, in path order. `app.build_version` computes it once, when `create_app` builds the app, so a deploy that restarts the server gives a new version and an edit without a restart does not. The page keeps the version of the first state it loaded; when a later state carries another, the page it runs is older than the server's and it offers Reload.

**Redraws.** The page redraws when the state changes, and at least once a minute so relative times stay current.

- A poll skips every section that holds the focused input, textarea or select, and marks the page for a redraw once focus leaves. Text Fela is typing is never replaced, and an open select stays open.
- Fela's own actions and clicks redraw everything, restoring focus and caret by each field's `data-key`.
- Every draft (replies, feedback, guidance, goals, blocks) lives in `ui.drafts` and `localStorage`. A send clears the draft only if it still holds the text that was sent, so text typed while the request was in flight stays.
- A redraw waits while text is selected.
- A redraw waits from a pointer press until its click has landed (up to 3 s of pressing, and 400 ms after the release for a touch screen's click). Pressing a button moves focus out of a box, which lets the redraw that waited for it run; one that ran between press and release would swap the button for a new one and drop the click.
- Open sections, expanded rows and drafts survive redraws.

**Spec page (`/spec`).** The spec part by part, with a table of contents (each section's count of requirements not Live or Dropped) on the left; it hides below 900 px.

- The header holds the tabs, a chip per status (all, Not done, In build, Live, Dropped) that filters the requirements under their section headings, and Edit all.
- A requirement row is a card: ID, the requirement, strength and status chips, origin, the Comments cell, and the other columns folded. The left border is green when Live and violet when In build; Dropped rows are faded.
- Every part has Comment and Edit, shown on hover or focus; on touch screens a tap selects the part and shows them. A part with comments always shows "Comment · N".
- Comment opens a box under the part; the comment goes to `POST /api/feedback` with the part's key and text and shows under the part as "waiting for an agent" until an agent marks it read.
- Edit on a row opens one field per column (selects for Origin, Strength and Status); on other parts, a Markdown textarea where empty removes the part after a confirm. Ctrl+Enter saves, Escape closes.
- Edit all replaces the page with the whole file in a textarea. A conflict keeps the draft and offers "Save over newer changes".
- A poll that finds the file changed while something is open leaves it open and shows a banner; the page catches up when Fela closes it.

## 12. Agents-view mod (Could, MOD-1)

The mod API has no hook into the `claude agents` list. Tested on 2026-10-04 (Claude Code 2.1.289) with a mod that draws an `AbovePrompt` band and sets a status entry, loaded with `--plugin-dir`:

- in a plain interactive session, both the band and the status entry render;
- in `claude agents`, neither renders.

So the agents list cannot show Cockpit. A mod could show "Cockpit: 3 for you · next: <ask>" above the prompt inside each session, loaded through `CLAUDE_CODE_PLUGIN_DIRS`. Nothing is built for MOD-1; that in-session band is a question for Fela.

## 13. Tests

pytest with FastAPI's TestClient and a temp SQLite file; `.venv/bin/python -m pytest -q -p no:warnings`. Lint: `uvx ruff check src tests`.

- Access: the claim rules, cookie signature and expiry, 302 for pages and 401 for the API, the sign-in round trip, mismatched state, another account (403 naming it), the Origin check (sign-out included), `X-Cockpit-As` on agent writes, security headers.
- API: item upsert keeps unsent fields, a new item needs a title, link schemes, step upsert by need, closed steps stay closed, pin/snooze, raise and lower are 404 and steps carry no nudge, done → reopen, goal ids kept on rewording, feedback is Fela-only, priority messages are added, listed oldest first, dropped and restored by Fela only (403 for agents, 400 when empty, 404 unknown, 409 dropped twice or restored while in force, `PUT` gone) and match the state's list, Fela's Add makes an item (key `todo-<id>`, title the first line clipped to 300 characters, Fela's text as a summary agents cannot overwrite while they may rename it, the same shape as the state's item, 400 when empty or over 2000 characters, 403 for agents, `item.added` recorded) that waits for the sweeper until a step, `waiting_on` or a session moves it and again once its only step is done, that agents update by its key while a made-up `todo-` key is 404 and a malformed one 400, and that Fela archives and restores with Undo, item images (each of the four types, the type and first-bytes checks, an SVG refused, 413 just over 10 MB and accepted at it, 409 for the 11th, 404 for an unknown item or image, 401 without credentials, the bytes served with their type and a long cache, ids never reused after a removal, `images` with `added_by` in the state and in `GET /api/items?key=`, events recorded with who did it; an agent's upload passes the same checks, records `agent:<name>`, needs `X-Cockpit-As` (400), and the agent removes its own image but gets 403 on Fela's or another agent's, while Fela removes an agent's), agents cannot take Fela's step actions, Fela's item fields are kept (an `urgent` set by Fela included), priority reorders the queue, withdraw keeps the id, nulls and constraint errors are 400s, times need an offset and cannot be in the future, the sweep start/finish conflicts and heartbeat, Full sweep now after a failed launch, checks (the top steps, the busy rules, the automatic check only while Fela is looking, a put counting as a check, a check's writes waking nothing), waiting sessions vs covered sessions (step `session_id` included), snoozed steps do not make an item "you", pin moves skip hidden steps, failed messages beyond the last 30, closed recently, concurrent requests, Markdown safety.
- Delivery: socket delivery to a temp Unix socket, socket failure (no resume), resume command and cwd, a copy detected by short id (a session named "copy tweaks" is not one), a resume that never shows and a `claude --bg` timeout are "uncertain", a lookup error is a failure, a UUID not found within the lookup window leaves the message sent with a detail, a UUID found on a later lookup (after a failed one) links the item, an unlinked new session's item is a warning in the state and in `cockpit get` until it has a session and no longer waits for the sweeper, retries deliver once, an agent cannot retry another's message, step context in the delivered text, forged sender lines refused, item → primary session, new session links the item, a directory outside `~/dev/keeper` is refused, restart marks interrupted messages.
- Ranking: live bonus decay and chips, item bonus and chips, urgent's +40 and its chip, pins first then rank then oldest, `pin_position`, snoozed split.
- Migrations: migration 13 on a version-12 database keeps every row, makes each existing image Fela's (`added_by` `fela`) and leaves every message undismissed; migration 12 on a version-11 database keeps every permission request with its id and message reference, adds the four columns empty, accepts `withdrawn` (refused before) and refuses a `rule_once` other than 0 or 1; migration 11 on a version-10 database turns each open to-do into an item Fela added (key, title from the first line, text, `created_at`, `fela_fields`) and drops the done ones with the table, gives every other item `todo` 0, keeps every other row, and adds an empty `item_images` that cascades from items and refuses other types; migration 10 on a version-9 database keeps every row of every table and adds an empty `todos`; migration 9 keeps every goal, item, step, message, feedback and event row with its ids and references (and the references still cascade afterwards), moves the guidance text into the first message and skips a blank one, drops `nudge`, and accepts `urgent` while refusing other priorities; a migration that leaves a reference to a missing row is rolled back with foreign keys on again; migration 7 marks the last launch a sweep.
- Places: four places, the strongest ready-next step takes a freed place, a withdrawn and re-put step waits as ready next, a yield hands the place to a stronger step and keeps the text (409 when none is stronger or Fela set the step), a pin gives a fifth place, Undo after Done gives the filled place back while a queue over four from a pin stays, a step Fela is on refuses agents' done, dismiss, withdraw and yield but takes puts (a hand-off exempts it, a message from Fela marks it); migration 4 keeps only pinned steps queued and the next fill takes the strongest.
- Hand-off: the step leaves the queue and loses its pin, the freed place fills, a put keeps it with the agent, `return` sends it to ready next, closing ends the hand-off, Fela-only and the 400/409 guards, the item's ball goes to agents and its session shows as waiting, and the delivered text says how to give the step back.
- Sweeper: changes wake it once quiet and after the gap, the wake-up lists the changes, a failed launch waits the gap and then starts a new session, Fela's item edits and goals count as changes, the sweeper's own writes do not, a priority message wakes it with its whole text, a dropped one with its first 60 characters and a restored one with its whole text again, an item Fela adds wakes it with Fela's text clipped to 300 characters, an image, Fela's or an agent's, wakes it only while its item still waits for the sweeper (not on an item it took on, nor a removal), and names who added it.
- Failed messages (`test_failed_messages.py`, SPEC MSG-5): the `failure` sentence for a launch the trust prompt stopped and for a session Claude does not know, null once the message is sent; each delivery detail mapped to its words, by the session's name or short id, the first line of an unknown detail, and "no reason was recorded" for an empty one; an uncertain launch says to check the session; dismiss by an agent (reason required, trimmed, one line, at most 300 characters, the field required) and by Fela (null), both leaving the failure count while the state keeps them with their dismissal, 409 twice or on a sent message, 404 unknown, a dismissed message's retry 409; restore Fela only (403 for agents), 409 when not dismissed, 404 unknown; the events and their quiet kinds; `cockpit get`'s failed-message block (head, lines, detail, gone once dismissed or when none is left), `message dismiss` (and 409 twice) and `message retry` (403 on another's, waits and reports the failure on its own).
- Build version (`test_version.py`): 12 hex digits, stable for the same files, changed by a static file, a Python file or a rename, not by `__pycache__`; the state carries it and the server computes it only once.
- Tracking: the patterns summary, sweeps carry their summary.
- Claude usage: the pace thresholds at the start, middle and end of a window; used and elapsed shares and the plan name; a missing or reset window has nulls; accounts ordered by latest report; a missing file is empty without an error; a file that is not JSON or has another shape reports its path; the state carries `usage`.
- Permission requests: a repeated denial counts up and waiting dialogs come first; a denied call needs a rule, cannot be denied again, and once allowed adds the rule and queues the retry message to its session (by resume); an auto-mode sentence can allow it too; a waiting dialog can be allowed once or denied; a settle keeps Fela's answer, an expired request cannot be answered and a denied one cannot settle; agents get 403 on answers; old requests drop off; suggested rules for Bash, WebFetch, Read, Grep, Glob, Write and other tools; suggested sentences from the call's description to read-only commands, job folders and production reads. The `ask` hook against a fake transcript prints allow and deny decisions, ends without output when the transcript shows the call's result (also when the call is written after the hook started, or together with its result, and an older identical call already has one), and expires; `report` clips a long input and fails loudly on input without the needed fields.
- The session's say and allow once (`test_permission_answers.py`): a session withdraws its own open call (state, event, off the page, 409 twice, Fela's Dismiss then 409); wrong session 403, Fela 403, unknown 404, bad body 400; withdraw-all takes only the session's open calls; a proposal comes first in the suggestions without a duplicate and a later one replaces it; bad sentences 400, wrong session and Fela 403, unknown 404, closed 409; `once_until` rounding; the once sentence's newline escaping, name clipping and length; allow once through the route writes the sentence, the request fields, the exact retry message (delivered) and `permission_allowed_once`, and is 409 twice; `once` on an asked call, `once: false`, a mixed body and an empty body are 400, an agent 403, unknown 404; with time driven explicitly, the sentence stays a second before its minute and goes at it with a `permission.rule_expired` event; made lasting meanwhile it stays, already lasting it stays, removed by Fela it ends at once, two identical allowances share one sentence; a failure while recording takes the sentence out again; the server's expiry pass on the real clock; the quiet kinds; the CLI's `list`, `withdraw` (ids, `--all`, neither, both, 409) and `propose` (`--sentence` and stdin, 403), and `get`'s request ids, proposals and allowed-once lines.
- Permissions: both lists read, add and remove keep the rest of the file and its mode, an existing rule is not added twice, the first sentence keeps `$defaults`, `$defaults` cannot be removed, bad rules and any-command rules are refused, agents get 403, and the events are recorded and do not wake the sweeper.
- Spec: parsing into parts (an escaped pipe in a cell), comments placed on their part or unplaced, feedback targets, Fela's row edit stamped, logged and committed, a stale part edit is 409, an agent removing a list item, the whole-file version check, an unchanged edit writes nothing, a failed commit keeps the edit.
- CLI: send waits and fails loudly, goal ids kept, skipped puts exit 3, `--through`, `item get`, `spec get`/`edit`/`put`, `guidance` with no messages and with two, `get` lists the items Fela added that wait for the sweeper, with their text and image ids, before the queue section and only when there are some, `image get` writes the bytes and exits 1 for an unknown id, `image add` takes the type from the first bytes (a WebP without an extension, a JPEG named `.png`) by key or id and prints the id, refuses an SVG or an unreadable file before sending anything, and 404s an unknown key, and `image remove` takes back the agent's own image (403 for another agent).

The pages have no unit tests. Smoke scripts drive a headless Chromium against a seeded server and check rendering, focus handling, drafts, toasts and both themes; for feedback mode, `f`, the hover outline, a pick, Wider, Ctrl+Enter storing the target and quote, a link picked rather than followed, Escape, an item row's target, and the phone header and box at 390 px; for the spec page, a comment, a row edit, a part edit while the file changed elsewhere, a refused and then forced whole edit, and tap-to-select on a phone. They live outside the repo.

## 14. Deployment

1. A venv at `~/.local/share/cockpit/venv` with a regular (non-editable) install of the checkout, so the running service does not change when the checkout does: `uv pip install --reinstall-package cockpit --python ~/.local/share/cockpit/venv/bin/python <checkout>`. `~/.local/bin/cockpit` is a symlink to the venv's `bin/cockpit`, and `~/.local/bin/desk` a symlink to `cockpit`, for sessions that learned the name the tool had until 2026-10-04.
2. `~/.config/cockpit/` (0700) holds `google-oauth-client.json`, copied from your-type's (0600), and `token` and `cookie-key`, which the server creates.
3. `~/.config/systemd/user/cockpit.service`: ExecStart `~/.local/share/cockpit/venv/bin/cockpit-server`, `Restart=on-failure`, and `PATH` set to Fela's full login PATH (`~/.local/bin`, `~/.juliaup/bin`, the system directories and `/snap/bin`), because sessions Cockpit starts inherit it. Claude commands run in their own systemd scope (section 4), so restarting Cockpit leaves sessions running. Enabled with `systemctl --user enable --now cockpit`. Lingering is on for the user, so it runs without a login.
4. A Caddy site block in `/etc/caddy/Caddyfile` (the previous file is kept as `Caddyfile.before-desk`): `reverse_proxy 127.0.0.1:8790` with `header_up -Authorization`, so no browser-supplied bearer reaches Cockpit, and the forwarding headers removed, plus the TLS block. A second block redirects the old address, `desk.34-74-51-185.sslip.io`, to the same path on `cockpit.34-74-51-185.sslip.io` (the file before the rename is kept as `Caddyfile.before-cockpit`). Then `sudo caddy validate` and `sudo systemctl restart caddy` (restart, because the admin API is off and reload needs it).
5. Fela adds the redirect URI `https://cockpit.34-74-51-185.sslip.io/auth/google/callback` to the OAuth client in the Cloud console.

To redeploy after a change: the install command from step 1, then `systemctl --user restart cockpit`.
