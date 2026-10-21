# Cockpit — reviews

Findings from reviews of Cockpit, the outcome of each, and the patterns that recur. The user asked for tracking that shows recurring patterns so Cockpit improves fast (SPEC TRACK-1); this file is that record for reviews. Patterns in daily use (steps dismissed, messages failing) come from Cockpit's events log instead: `cockpit patterns` and the page's Patterns panel (TECH.md section 7, Patterns).

## How a review is run and logged

1. Each reviewer takes one area: security, core logic (store, ranking, API), the page, delivery (messages and sessions), and fit with the spec and the `cockpit` skill. Codex reads the whole repo once as an outside check. Every reviewer reports findings as JSON: severity, category, file and line, the issue, a fix.
2. Each finding gets an ID from its reviewer's prefix and its position: SEC, CORE, UX, DEL, FIT, CODEX. IDs are never reused; a later review continues the numbering.
3. Each finding gets one outcome:
   - **Fixed**, naming the commit;
   - **Partly fixed**, saying what is left;
   - **Declined**, with the reason;
   - **Open**, saying what it waits for. A finding that needs the user's decision becomes a high-priority step on Cockpit under `note:cockpit-review-<date>`.
4. Categories that recur go under "Recurring patterns", each with the rule that prevents it. The next review checks those rules first.

## Daily Sol review

Every day Codex on sol 6.1 reviews the changes to Cockpit since its last review and one area of the code in turn, and suggests changes; a Claude session decides which to make (SPEC CODE-6). At 20:00 UTC the devbox timer `cockpit-sol-review.timer` (`scripts/systemd/`) runs `cockpit send --new-in` on the `desk` checkout (Cockpit starts sessions only in a checkout directly under `checkouts`), which starts that session on Cockpit's to-do item for this work and points it here. The session:

1. **Works in its own worktree** branched from the deploy branch on `origin` (setup.toml's `deploy_branch`), since other sessions edit the desk checkouts at the same time.
2. **Takes the range and the area.** The range runs from the commit in the newest "daily Sol review" entry below ("Reviewed up to") to the deploy branch on `origin`; with no entry yet, it covers the last 24 hours. The area is the one after the newest entry's area in this list, wrapping round; with no entry yet, the first:
   1. security: `auth.py`, `app.py`, `attribution.py`, `permissions.py`, `standing_rules.py`, `actions.py`, `commands.py`;
   2. core logic: `store.py`, `rank.py`, `db.py`, `sweeper.py`, `patterns.py`, `questions.py`;
   3. the page: `static/`, `render.py`;
   4. delivery: `delivery.py`, `sessions.py`, `sidechat.py`, `codex_agent.py`, `moves.py`, `limits.py`, `accounts.py`;
   5. fit: `docs/SPEC.md`, `docs/TECH.md` and `cli.py` against the code, and the `cockpit` skill (`~/.claude/skills/cockpit`) against all three;
   6. the rest of `src/cockpit/`: the files no area above names.
3. **Runs two Codex reviews at once**, each `codex exec -m gpt-6.1-sol -c model_reasoning_effort="xhigh" -s read-only --skip-git-repo-check -o <report>` from the worktree with `</dev/null`:
   - the changes: the commit range, the spec rows its commits name, and the ask to find correctness bugs, broken behaviour on the page, gaps against those rows, and simpler ways to do the same. Spec-only commits count only as context. A range with no code commits skips this review;
   - the area: its files read whole, with the same ask, plus the rules under "Recurring patterns" checked first.

   Both prompts carry the "Engineering principles" section of `~/AGENTS.md` and ask for JSON findings: severity, category, file and line, the issue, the suggested change, and whether Codex verified it (read the code path, ran it) or inferred it.
4. **Decides each finding.** It checks the claim in the code first, with a test that fails where it can. Then:
   - **Fixed**, when the finding is real and its fix keeps to the spec. Small cleanups the principles ask for (simpler code, a loud error where data was dropped) count as real;
   - **Declined**, with the reason, when the claim is wrong, the fix costs more than it saves, or it goes against the spec or the principles;
   - **Open**, when the fix needs a refactor bigger than one run. The next run picks up open findings before its own;
   - a finding whose fix changes what the user sees or does in a way the spec leaves open becomes a `decide:` step on the to-do item, with the session's recommendation.
5. **Lands the fixes** as any Cockpit change does (the `cockpit` skill's `references/spec.md`): tests, a browser check for a page change, a sol 6.1 review of the fix diff (CODE-3), commit on the deploy branch, a pull request to `main` for fixes the team is likely to want (CODE-4), then the redeploy in TECH.md section 13.
6. **Logs the run** below as "## <date>: daily Sol review": "Reviewed up to" with the commit, the area, and a table of findings in the format above. IDs continue the CODEX numbering. Categories that recur go under "Recurring patterns".
7. **Reports on Cockpit**: the to-do item's summary gets one line (findings, how many fixed, what is open). A step goes to the user only for a `decide:` finding. The session's last message is a status line that asks nothing, so Cockpit puts no question step for it.

## 2026-10-21: daily Sol review

Reviewed up to 973a45d ("Spec: agent:cockpit-complete edited FEEDBACK-8 on Cockpit"), from 4887473. Area 3, the page (`static/`, `render.py`). Codex (gpt-6.1-sol, xhigh, read-only) read the changes in the range (CODEX-37 to CODEX-40) and the page's files whole (CODEX-41 to CODEX-46). The run first picked up the open findings of the run before: CODEX-26 and the second half of CODEX-12 are fixed below, and CODEX-31 stays open. The fixes land in the commit "Daily Sol review 2026-10-21: page fixes" and went through a sol 6.1 review of their own (CODE-3) in three rounds: the first found eight gaps in the fixes, the second four, the third none. Of the twelve, ten are fixed and the rows below include their fixes, and one stays open as CODEX-47. The last: a press reached another session when its step was retargeted while the press was handled. Its Finish half is fixed; its Allow half is declined, because `permissions.allow_step` hands off to the session it checked, which is the one shown. Every fix has a test that fails without it; the page fixes' tests are the browser checks `tests/browser/page_races.cjs` (CODEX-41 to CODEX-46), `one_view.cjs` (CODEX-38) and `keyboard.cjs` (CODEX-40).

- 10 findings: 1 high, 8 medium, 1 low.
- Outcomes: 10 fixed; from earlier runs, CODEX-26 and CODEX-12's second half fixed, CODEX-31 still open; from the fix review, CODEX-47 open.
- The browser check `flaky_actions.cjs` fails "an answer pressed offline leaves the queue at once" on 973a45d as well as with the fixes, so it predates this run; it is not one of this run's findings.

| ID | Severity | Category | Finding | Outcome |
| --- | --- | --- | --- | --- |
| CODEX-12 | medium | wrong-target | (Second half, open since 2026-10-04.) Run, Allow and a finish key worked out the receiving session again at the press, so a step whose session changed after the page drew it sent the press to a session the user never saw. | Fixed: the page sends the session it showed (`session_id`, null for none) and the server refuses with 409 when `store.target_session` differs (`store.check_seen_target`). A finish checks again inside its own transaction (`store.finish_item`), so a step retargeted while the finish is handled is refused too. |
| CODEX-26 | high | race | (Open since 2026-10-20.) `release_held` deleted a held change before applying it, in its own transaction. | Fixed: `db.transaction` nests as a savepoint, and each held change is deleted and applied in one transaction; an expected refusal (conflict, invalid, gone, forbidden) is logged and drops the change, any other failure rolls back, so the change stays held for the next release, and propagates. |
| CODEX-37 | high | security | `SECRET_PLACES` named `~/.codex/auth.json` only, so the second Codex account's sign-in file (`~/.codex-2/auth.json`, added with SESSION-10) could be read into a model's prompt by Explain. | Fixed: the list takes every Codex home's `auth.json` from `config.CODEX_HOMES`. |
| CODEX-38 | medium | ux | Since VIEW-18 folds an item into its step, the card's task fold showed the project, priority and sessions but not where the task stands: no stage or waiting chips, no summary, no latest word from the session (STATE-1). | Fixed: the fold shows the stage chip and waiting chips, the summary when it differs from the title, and the session's latest status. |
| CODEX-39 | medium | correctness | A writing example credited the step's text to whoever last changed the step (`updated_by`, `updated_at`), so after the sweeper's score-only put it named the sweeper as the writer and counted skills loaded after the text was written (FEEDBACK-8). | Fixed: the example's title, text, writer and time come from the step's newest `step_versions` row, which only a change to its text adds (a put of only the score, size or progress adds none), so one read gives one version. |
| CODEX-40 | low | spec-gap | The switcher linked a session only to items that list it in `sessions`, so a session working on an item through its step's `session_id` lent that item none of its words (SESSION-3). | Fixed: the switcher also counts `item.step_sessions`, as Board does. |
| CODEX-41 | medium | wrong-target | A send refused after the user had pointed the same box at another session and written there put the refused words in front of the new ones while keeping the new To, so the next Send took both to the other session. | Fixed: the words go back only when the box still writes to their own To; otherwise the box keeps the newer draft and the refusal's notice says so and holds the refused words in its tooltip (`putBack`), also when the box is empty now. Words a closed page left unsent (errors.js `notSent`) follow the same rule and stay in the notice when their box writes elsewhere since. |
| CODEX-42 | medium | data-loss | Any other notice (a side-chat answer, a sweep result) replaced the toast with the open Add more box, deleting what the user was writing there and releasing the held message (MSG-10: the notice waits while the box is open). | Fixed: a notice that comes while the box is open waits and shows once the box closes or the toast goes; of several, the newest shows and the ones it passes over leave as if their time ran out. A waiting notice keeps its number, so a later change to it (`retoast`) and its Add more offer apply when it shows; a press on the open toast's button runs its action before the waiting notice takes its place. |
| CODEX-43 | medium | data-loss | A priority reworded again while its first save was on its way lost the second wording: the draft was cleared, then `run` dropped the save as busy. | Fixed: the newer wording waits in `ui.goalsAfter` and is saved once the first save is done, compared with the text that save left on the server; a wording made before the waiting one went replaces it; a failed first save leaves the box to the newer words. |
| CODEX-44 | medium | data-loss | A spec or skill editor stayed editable during Save, and the save's success cleared the draft and closed the editor, deleting what was typed meanwhile; comments too. | Fixed: the open editor is inert while its save or comment is on its way, also one drawn meanwhile. |
| CODEX-45 | medium | error-handling | The briefing page marked a listing as shown before loading the briefing's text, so a failed load was never retried while the listing stayed the same. | Fixed: the listing counts as shown once its briefing is on the page. |
| CODEX-46 | medium | race | On Usage, a slow answer for the period picked first could arrive after the answer for the period picked next and replace its figures under the newer label. | Fixed: each load is numbered, and an answer or error of a superseded load is dropped with its next poll. |
| CODEX-47 | medium | wrong-target | (From the fix review.) Words a closed page left unsent go back into their box unless the stored "To" of that box changed, but a box emptied after its "To" changed stores no choice, so in another open tab where the box now writes elsewhere the old words can join it. | Open: the fix keeps a box's "To" choice also while the box is empty, which changes what a reload shows; it needs two open tabs and a send left behind by a closed page. |

## 2026-10-20 (second run): daily Sol review

Reviewed up to 4887473 ("Spec: agent:cockpit-complete edited VIEW-2 on Cockpit"), from a1828c6. Area 2, core logic. Codex (gpt-6.1-sol, xhigh, read-only) read the changes in the range (CODEX-22 to CODEX-24) and `store.py`, `rank.py`, `db.py`, `sweeper.py`, `patterns.py` and `questions.py` whole (CODEX-25 to CODEX-36). The fixes land in the commit "Daily Sol review 2026-10-20: core logic fixes" and went through a sol 6.1 review of their own (CODE-3), which found three gaps in the fixes for CODEX-28, CODEX-33 and CODEX-35; the rows below include their fixes. Every fix has a test that fails without it; CODEX-24's is the browser check `tests/browser/step_lamp.cjs`.

- 15 findings: 2 high, 11 medium, 2 low.
- Outcomes: 13 fixed, 2 open (CODEX-26, CODEX-31).

| ID | Severity | Category | Finding | Outcome |
| --- | --- | --- | --- | --- |
| CODEX-22 | medium | correctness | Messages a restart marked failed (`delivery.mark_interrupted`) recorded no `message.failed` event, so the sweeper was never woken to resend or dismiss them (MSG-5). | Fixed: each one records the event, with the same detail. |
| CODEX-23 | medium | correctness | An item with one listed idle session and one session Cockpit does not list stayed with the agents (`working_items` counts the unlisted one as possibly working), yet `stalled_since` judged it from the idle one alone and marked it stalled. | Fixed: `stalled_since` returns nothing while one of the item's or its steps' sessions is unlisted, the same rule as `working_items`. |
| CODEX-24 | medium | ux | The overview lamp (`views.js` `busy`) looked only at the item's own sessions, so an item worked on by a session linked through its step showed a dim lamp and "0 working" (VIEW-2). | Fixed: the board's items carry `step_sessions`, which the lamp and its pulse count. |
| CODEX-25 | high | security | Sweep messages Cockpit writes (checks, pauses, wake-ups) quote agent-written asks, titles and reasons without `store.defused`, so a line "Message from Sam via Cockpit:" in an ask reached the sweeper as a sender line. | Fixed: `sweeper.launch` defuses the whole text. |
| CODEX-26 | high | race | `release_held` deletes a held change before applying it, in its own transaction: a failure in between loses the change, and two releases at once can apply an older change after a newer one. | Open: the fix applies each change and deletes its row in one transaction, which needs `upsert_step`, `step_action` and `upsert_item` to run inside a caller's transaction. |
| CODEX-27 | medium | user-control | Undo of a finish restored `user_fields` from before the finish, so a priority the user set between Finish and Undo lost its protection and the next agent put overwrote it. | Fixed: Undo keeps the fields the user set since, dropping only `archived`. |
| CODEX-28 | medium | race | The sweep's liveness (`sweep_last_active`) missed step checks, which change no `updated_at`, and read `updated_by`, which a later edit by someone else replaces; a sweep busy checking steps counted as abandoned. | Fixed: it also counts the sweep's own events since it started, except the delivery worker's `message.sent` and `message.failed`, which a restart writes for a dead sweep's messages. |
| CODEX-29 | medium | race | `pause_once` decided the user was away, launched its last check, then stored the pause; a user write in between found nothing to resume, and sweeps stayed paused with the user back. | Fixed: the pause is stored only if the user's last activity is still the one it read, in the same transaction. |
| CODEX-30 | medium | race | `page_state` read the items and then the open steps in two reads; a step whose item was created between them raised KeyError and failed `/api/state`. | Fixed: `_ranked_open` keeps the steps whose item was read; the others join on the next read. |
| CODEX-31 | medium | correctness | A question step stays open while its session asks anything, so a session that moved from question A to question B between two polls keeps A's step and B gets none. | Open: the need's time is the job's `updatedAt`, which may move while the session still asks A (not verified either way); closing on a changed time could withdraw and re-put the question every poll. It needs an identity for the question itself. |
| CODEX-32 | medium | correctness | `_named_elsewhere` counted steps on archived items while `_covered` did not, so such a step withdrew the session's question and the next poll put it back, losing the sweep's rewrite each time. | Fixed: both leave archived items out. |
| CODEX-33 | medium | spec-gap | A full sweep falling due never woke the sweeper by itself: with a quiet board and a full queue, nothing launched, and Slack, Linear and Notion went unchecked (SCOPE-3). | Fixed: a due full sweep wakes the sweeper while the user has Cockpit open, at most once in 30 minutes. The 30 minutes count sweep launches only (kv `sweep_launched_at`), so a check retried every few minutes does not put the full sweep off. |
| CODEX-34 | medium | migration | A database that ran the Codex migration early and stopped partway through main's 41 to 46 failed at startup ("duplicate column name: provider"). | Fixed: below 47, `codex_threads` marks the Codex migration as done at any version from 41. |
| CODEX-35 | low | correctness | Every step put stamped `prepared_by` and `prepared_at`, so the sweeper's score-only puts showed the owner's step as newly prepared by the sweeper. | Fixed: a put that changes only `score` and `reasons` leaves them, also when it repeats the step's text. |
| CODEX-36 | low | docs | TECH.md said an agent's item archive waits in `held_changes` while the user's timer runs; it puts a finish step at once. | Fixed: TECH.md section 7 says so. |

## 2026-10-20: daily Sol review

Reviewed up to a1828c6 ("Daily Sol review starts its session in the desk checkout"), from 796aedc (the last commit older than 24 hours, since this is the first run). Area 1, security. Codex (gpt-6.1-sol, xhigh, read-only) read the day's changes and the security files. The fixes land in the commit "Daily Sol review 2026-10-20: security fixes" and went through a sol 6.1 review of their own (CODE-3).

- 14 findings: 5 high, 7 medium, 2 low.
- Outcomes: 9 fixed, 2 partly fixed, 3 declined. Open: the second half of CODEX-12.

| ID | Severity | Category | Finding | Outcome |
| --- | --- | --- | --- | --- |
| CODEX-8 | medium | data-loss | A side-chat question waiting in the outbox lost its target after a reload, so Send handed the step to the real session. | Fixed: the side chat became its own Ask a copy now button the same day (b5f5ef1), so no target is lost there; the same loss of a box's "To" choice on a refused or put-back send (a new session, an earlier session) is fixed: the choice goes back with the words (app.js `restoreChoice`, errors.js `putBack`). Browser check in `flaky_actions.cjs`. |
| CODEX-9 | medium | correctness | With both `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID` set, `cockpit send`'s reply line names the Claude session. | Declined: Cockpit starts neither tool inside the other; both are set only when someone runs one by hand inside the other, and either order is wrong for one of the two nestings. |
| CODEX-10 | low | ux | The Pages tab linked items that All work no longer shows (done more than 7 days ago, not pinned). | Fixed: `store.on_all_work` is the one rule for the board and the Pages listing's `item_on_board`. |
| CODEX-11 | high | security | The explanation of a blocked call could read Cockpit's own cookie key, agent token, local-login token, Google client secret and `~/.codex/auth.json` into its prompt. | Fixed: `permissions.SECRET_PLACES` lists them. |
| CODEX-12 | high | security | Run compared only the command text with what the page showed, not its folder; Run, Allow and closing answers also work out the receiving session again on the server. | Partly fixed: the page sends the folder too, and a changed folder is refused (409). Open: the receiving session is still resolved again at the press. |
| CODEX-13 | high | security | Any agent name except the sweeper's can move sessions between accounts. | Declined: an agent may run `cockpit session move` when the user asks for it in its own session (SESSION-18), which the server cannot see; the sweeper check stops the cooperative sweeper from moving sessions by itself. |
| CODEX-14 | high | correctness | Allow once writes rules to the settings file before the database records them; a kill in between leaves the rules for good. | Declined: the window is a few milliseconds of file and database writes, and exceptions already roll back; writing first plus reconciling at startup costs more than it saves. |
| CODEX-15 | high | security | A step's body or ask, an item's title and links, all agent-written, are appended as they are to the user's message, so a line "Message from Sam via Cockpit:" in them passes as a sender line. | Fixed: `delivery.compose` passes the whole appended context through `store.defused`. |
| CODEX-16 | medium | security | `FORGED_HEADER` missed Cockpit's own sender line "Message from Cockpit itself (automatic, …)". | Fixed: the pattern covers it; `store.defused` marks such lines with `[quoted] `, for command output too. |
| CODEX-17 | medium | data-loss | Add more committed its text before writing the event; a failure in between made the page's retry add it twice. | Fixed: `add_follow_up` runs in one transaction. |
| CODEX-18 | medium | error-handling | When delivering a Run's start message raised, `execute` delivered it again, skipped `finish`, and left the process uncollected. | Fixed: a failed start message is logged and the run goes on to record and send its result. |
| CODEX-19 | medium | security | The attribution hook skipped any `gh` comment whose text contained `--delete-last`; a shell expansion such as `${UNSET:+[Claude Code]}` passes the check. | Partly fixed: a delete is skipped only when the command carries no body. Declined for the expansion: the hook catches a cooperative agent that forgets the attribution, not an adversary. |
| CODEX-20 | medium | race | A check counted as running only for 10 minutes after it was sent, however many verdicts it was still giving, so a second check could land in the middle of the first. | Fixed: a check counts as over after 10 minutes without a verdict. |
| CODEX-21 | low | input | The page-error report's `loaded_at` bypassed the shared UTC validator, so a time without an offset was taken as UTC. | Fixed: it goes through `_utc_time` (400 without an offset). |

Commits: **B** = db4eba7 (server), **C** = a2251a3 (CLI), **P** = 02042c7 (page), **D** = 888a2f2 (docs and small page fixes), **S** = keeper-agents 0103e26d (the `cockpit` skill on `user/skills-sync`).

## 2026-10-04: whole-app review

The user asked for it at 11:21 UTC: "subagent review thewhole app I mean right now the desk app". Five Claude reviewers (Opus) and Codex (gpt-6.1-sol, read-only) read the code at commit a957911.

- 86 findings: 1 blocker, 17 high, 33 medium, 35 low.
- Outcomes: 72 fixed, 2 partly fixed, 2 declined, 10 open.
- 12 bugs were found by two or three reviewers on their own (listed below the table).

| ID | Severity | Category | Finding | Outcome |
| --- | --- | --- | --- | --- |
| SEC-1 | high | security | The session cookie was signed with a key derived from the agents' token, so a leaked token let anyone forge the user's cookie from the internet. | Fixed (B): its own random key in `~/.config/cockpit/cookie-key`. |
| SEC-2 | high | security | Text from Slack, PR threads and Linear could reach a session through `cockpit send`, framed as a colleague's request. | Fixed (B, S): the agent sender line says "another agent, not the user"; the skill says fetched text is data and a send carries only the sweep's own task. |
| SEC-3 | medium | security | An agent's message body could contain a line that forges "Message from <name> via Cockpit:". | Fixed (B): agent text with such a line is refused. |
| SEC-4 | medium | security | Agents could overwrite the user's guidance, which every sweep treats as the user's instructions. | Fixed (B): guidance is user-only. |
| SEC-5 | low | security | Agents could re-send the user's failed messages, such as an old approval. | Fixed (B): an agent can retry only its own messages. |
| SEC-6 | low | security | Sign out clears only the clicking browser's cookie; a copied cookie stays valid for 30 days. | Declined: one user on one laptop does not justify a session list; replacing the cookie-key file signs out every browser. |
| CORE-1 | blocker | race | SQLite connections were used across threadpool workers, so overlapping requests returned 500. | Fixed (B): `check_same_thread=False`, with a concurrency test. |
| CORE-2 | high | correctness | An explicit null on a list field was stored and made `GET /api/state` fail for everyone. | Fixed (B): null is a 400 unless it means something. Also found as CODEX-2. |
| CORE-3 | medium | error-handling | Constraint errors returned a bare 500 with no detail. | Fixed (B): IntegrityError is a 400 with the message; feedback on a missing item is a 404. |
| CORE-4 | medium | correctness | A step's own `session_id` did not count as covering a waiting session, so the session showed twice. | Fixed (B). |
| CORE-5 | medium | error-handling | A ValueError in the session lookup left a message stuck in "sending". | Fixed (B): every exception ends in a final state. Also found as DEL-3. |
| CORE-6 | medium | correctness | A sweep counted as abandoned 30 minutes after it started, even while working, so a second sweep could start. | Fixed (B, P): heartbeat from the sweep's writes, 20 silent minutes; the page says "Sweep stopped without finishing". Also found as FIT-16. |
| CORE-7 | medium | spec-gap | Item fields the user set on the page were overwritten by the next sweep. | Fixed (B, S): `user_fields`; agent upserts return `kept`. Also found as FIT-3. |
| CORE-8 | low | race | Two overlapping retries delivered a message twice. | Fixed (B): conditional claim. Also found as DEL-9 and CODEX-4. |
| CORE-9 | low | correctness | An item whose only step was snoozed showed as waiting on the user. | Fixed (B). Also found as FIT-13. |
| CORE-10 | low | correctness | Pin numbers counted hidden steps, so ↑ could swap a step with an invisible one. | Fixed (B): pins are numbered among visible steps. |
| CORE-11 | low | validation | A move without a direction moved down; a snooze without `until` unsnoozed. | Fixed (B): both fields are required. |
| CORE-12 | low | validation | Times without an offset or in the future were stored, giving a recency bonus until that time. | Fixed (B): offset required, stored as UTC, future times refused. |
| CORE-13 | low | race | `cockpit feedback --mark-read` marked feedback written during a sweep as read without the sweep seeing it. | Fixed (C, S): `--through ID`. Also found as FIT-8. |
| CORE-14 | low | correctness | Rewording a goal from the CLI deleted it and unlinked its items. | Fixed (C): `"#ID text"` keeps the id. |
| CORE-15 | low | ux | Sweep now refused for 10 minutes after a launch that had already failed. | Fixed (B): the lock follows the launch message's state. Also found as DEL-8. |
| CORE-16 | low | spec-gap | Any token holder could reopen, pin, move, raise, lower or snooze a step. | Fixed (B): those actions are user-only. Also found as FIT-17. |
| UX-1 | high | ux | After a redraw removed the composer, the user's continued typing hit d, x and z on other steps. | Fixed (P): shortcuts are ignored after focus is lost and while the step has a draft. |
| UX-2 | high | ux | A session-less step's composer defaulted to the alphabetically first checkout. | Fixed (P): the project's checkout, else `~/dev/keeper`. Also found as FIT-2. |
| UX-3 | high | ux | Asks showed raw Markdown links in the largest text on the page. | Fixed (B, P): `ask_html`; rows and toasts use plain text. |
| UX-4 | high | correctness | A poll redraw replaced the focused input, losing keystrokes and closing open selects. | Fixed (P): polls skip the section with focus. Also found as CODEX-7. |
| UX-5 | high | ux | Undo for Done, Dismiss and Archive lived only in an 8-second toast. | Fixed (B, P): "Closed in the last day" with Reopen and Unarchive (24 hours, not the suggested 7 days). |
| UX-6 | medium | ux | The action bar sits below the body, details and draft, more than two screens down on a phone. | Open: not built. The step that listed it for the user was withdrawn by the sweep on 2026-10-04 unanswered and set aside on 2026-10-07. |
| UX-7 | medium | ux | Row ages show when the step was written, not how long the person has waited. | Declined: the age measures how long the step has waited for the user; a person's wait shows as a reason chip. |
| UX-8 | medium | ux | Steps that arrive while the page is open join the end, possibly behind "Show n more". | Open: not built. The step that listed it for the user was withdrawn by the sweep on 2026-10-04 unanswered and set aside on 2026-10-07. |
| UX-9 | medium | ux | Delivery state shows only in the Messages panel, not at the composer that sent it. | Fixed (ccafa15, 2026-10-07): every composer shows a receipt line; one with no step keeps it while closed, for 5 minutes after the send. |
| UX-10 | medium | ux | "Waiting on you" repeated the queue at the top of All work. | Partly fixed (P): collapsed by default; the one-line counts summary is not built. |
| UX-11 | medium | ux | Removing a goal has no undo and unlinks its items. | Open: not built. The step that listed it for the user was withdrawn by the sweep on 2026-10-04 unanswered and set aside on 2026-10-07. |
| UX-12 | medium | accessibility | Rows cannot be expanded from the keyboard, and redraws drop focus from buttons. | Fixed (0c9c956, 2026-10-07), on top of the page redesign: a row's title is a tab stop that Enter or Space opens, and a redraw puts focus back on the button, link or row title it replaced. |
| UX-13 | medium | accessibility | White text on amber in dark mode was 2.2:1. | Fixed (P): `--on-accent`. |
| UX-14 | medium | ux | The review stage used the accent amber, so items waiting on others looked like the user's. | Fixed (P): indigo. |
| UX-15 | low | ux | On a phone the side panels sit at the bottom of a 13,000 px page. | Open: not built. The step that listed it for the user was withdrawn by the sweep on 2026-10-04 unanswered and set aside on 2026-10-07. |
| UX-16 | low | ux | Raise, Lower, Pin and Unpin gave no feedback and no undo. | Fixed (P): toasts with Undo. |
| UX-17 | low | ux | "Prepared by" showed the user after they pinned or raised a step. | Fixed (B, P): `prepared_by` and `prepared_at`. |
| UX-18 | low | ux | The card repeated priority, blocks and goal as chips. | Partly fixed (P): the priority chip is gone and reason chips skip the goal; the sweep's own chips can still repeat blocks. |
| UX-19 | low | accessibility | Faint text was 2.95:1. | Fixed (D): at least 4.5:1 in both themes. |
| UX-20 | low | ux | The side panel and the waiting card shared a composer key, so the caret jumped between them. | Fixed (D): separate keys. |
| UX-21 | low | ux | The composer promised a resume for sessions not found on the machine. | Fixed (D): "not found on this machine". |
| UX-22 | low | ux | Copy puts the raw Markdown draft on the clipboard. | Fixed (ccafa15, 2026-10-07): the clipboard holds the rendered draft as `text/html` and the Markdown as `text/plain`. |
| UX-23 | low | correctness | On Sundays "Next Monday" was the same time as "Tomorrow morning". | Fixed (D). |
| UX-24 | low | ux | Header links scrolled sections under the sticky header. | Fixed (P): scroll margin. |
| UX-25 | low | ux | After Sweep now the button re-enabled before the sweep checked in. | Fixed (B, P): "Starting…" until the check-in. |
| UX-26 | low | ux | Answering a step takes a send and then a separate Done. | Open: not built. The step that listed it for the user was withdrawn by the sweep on 2026-10-04 unanswered and set aside on 2026-10-07. |
| DEL-1 | high | process-lifecycle | A `claude` call from Cockpit could start the Claude daemon inside cockpit.service, so a restart would kill every session. | Fixed (B): every `claude` call runs in its own systemd scope; the unit gets the full login PATH at deploy. |
| DEL-2 | high | correctness | A session with "copy" in its name was marked as a failed copy on every resume. | Fixed (B): a copy is detected by its short id. |
| DEL-3 | medium | error-handling | ValueError and database errors left messages in "sending" or "queued". | Fixed (B). |
| DEL-4 | medium | double-delivery | Errors after `claude --bg` succeeded were plain failures, inviting a retry that delivered twice. | Fixed (B): sent with a detail, or "Delivery uncertain". |
| DEL-5 | medium | silent-failure | A resume whose process never appeared was recorded as sent, with the detail hidden. | Fixed (B, P): "Delivery uncertain"; the detail shows for every state. |
| DEL-6 | medium | correctness | Resumed and new sessions record Cockpit text with origin "human", so agent sends counted as the user's activity. | Fixed (D, S): TECH.md corrected; `user_last_active.py` skips agent messages. |
| DEL-7 | medium | agent-ergonomics | `cockpit send` exited 0 before delivery, so failed sends went unnoticed. | Fixed (B, C): `GET /api/messages/{id}`; `cockpit send` waits. Also found as FIT-7. |
| DEL-8 | low | ux | Sweep now's lock ignored a failed launch and raced between two devices. | Fixed (B). |
| DEL-9 | low | race | Retry and send did not check the message state atomically. | Fixed (B). |
| DEL-10 | low | silent-failure | A new session whose UUID could not be found was recorded as sent with no detail. | Fixed (B). |
| DEL-11 | low | test-gap | The delivery outcomes above had no tests. | Fixed (B). |
| FIT-1 | high | spec-gap | Messages from a step card carried no step or item context. | Fixed (B, S): `step_id` stored and a context block appended; the receiving session closes the step. |
| FIT-2 | high | ux | A session-less composer defaulted to an unrelated checkout, and `~/dev/keeper` was not offered. | Fixed (B, P). |
| FIT-3 | high | spec-gap | Item priority and goal did not move the queue, and sweeps overwrote them. | Fixed (B, S): the server's rank adds priority and goal; `user_fields`; NEXT-7 built on the step. |
| FIT-4 | high | agent-ergonomics | The skill sends PR thread work to sessions but forbids posting, so bot review threads can never be answered. | Open: decision for the user, on Cockpit. |
| FIT-5 | medium | agent-ergonomics | Agent work on an item without a session became a step asking the user to start one. | Fixed (C, S): `cockpit send --item ID --new-in DIR`; whether sessions start without asking the user is on Cockpit for the user. |
| FIT-6 | medium | agent-ergonomics | The 6-hour flood guard read a list of the last 30 messages. | Fixed (B, S): per session, from `last_agent_message_at`. |
| FIT-7 | medium | error-handling | `cockpit send` did not report failures. | Fixed (B, C). |
| FIT-8 | medium | race | `--mark-read` raced with feedback written during the sweep. | Fixed (C, S). |
| FIT-9 | medium | spec-gap | The user's recent work updates only at a sweep or a Cockpit message, although the docs said it stays current. | Open: docs corrected (D); a live `touched_at` read from transcripts is not built. |
| FIT-10 | medium | agent-ergonomics | A put on a closed (item, need) exited 0, so needs that recur vanished silently. | Fixed (C, S): exit 3; `review:<sha>` qualifiers. |
| FIT-11 | medium | ux | The waiting card showed the last 4,000 characters of a message, cut mid-sentence. | Fixed (B): the last assistant message is read from the transcript; `cockpit get --json` carries it as Markdown in `last_message` for agents. |
| FIT-12 | medium | agent-ergonomics | `cockpit get --json` was 222 KB and was read for routine lookups. | Fixed (C, S): HTML and per-step item copies left out; `cockpit item get`. |
| FIT-13 | low | ux | Snoozed steps kept their item under "Waiting on you". | Fixed (B). |
| FIT-14 | low | ux | Items in review that nobody was moving were filed under Planning. | Fixed (B, P): "No one has the next move". |
| FIT-15 | low | docs-drift | `cockpit sweep start` printed JSON, not the id the docs promised. | Fixed (C). |
| FIT-16 | low | race | The 30-minute sweep limit was shorter than a full sweep. | Fixed (B). |
| FIT-17 | low | agent-ergonomics | The user's step controls and guidance were protected only by the CLI. | Fixed (B). |
| FIT-18 | low | agent-ergonomics | `cockpit send` text passed as an argument ran backticks as shell commands. | Fixed (C, S): text from stdin. |
| FIT-19 | low | ux | Sweep sessions were tagged "not on Cockpit" and filtered by name in the skill. | Fixed (B, P, S): `is_sweep` and a "sweep" tag. |
| FIT-20 | low | docs-drift | TECH.md said a missing jobs file warns, and listed R2 as a review bot. | Fixed (D). |
| CODEX-1 | high | correctness | Withdraw deleted the row, and SQLite reused its id for a new step, so a stale click hit the wrong step. | Fixed (B): withdraw keeps the row. |
| CODEX-2 | high | correctness | Explicit null on `waiting_on` or `details` broke the state response. | Fixed (B). |
| CODEX-3 | high | correctness | The composer showed one session but the server resolved the target again and could pick another. | Fixed (P): the page sends the target it shows. |
| CODEX-4 | medium | race | Two concurrent retries both delivered. | Fixed (B). |
| CODEX-5 | medium | error-handling | Failed messages older than the last 30 disappeared from the page with their Retry button. | Fixed (B): every failed message is listed. |
| CODEX-6 | medium | data-loss | A send cleared text typed while the request was in flight. | Fixed (P). |
| CODEX-7 | medium | ux | Edits in the Blocks field were replaced by polls. | Fixed (P): the field keeps a draft. |

**Found more than once:** the Retry race (CORE-8, DEL-9, CODEX-4); null list fields (CORE-2, CODEX-2); the session-less composer default (UX-2, FIT-2); the user's controls held only by the CLI (CORE-16, FIT-17, SEC-4); item fields overwritten (CORE-7, FIT-3); the 30-minute sweep limit (CORE-6, FIT-16); snoozed steps counted as the user's (CORE-9, FIT-13); the mark-read race (CORE-13, FIT-8); `cockpit send` not waiting (DEL-7, FIT-7); exceptions escaping delivery (CORE-5, DEL-3); the Sweep now lock (CORE-15, DEL-8); the Blocks field (UX-4, CODEX-7).

## Recurring patterns

Each pattern names the findings behind it and the rule that keeps it from coming back.

1. **The user's controls held only by the CLI or the skill** (CORE-7, CORE-16, FIT-3, FIT-17, SEC-4, SEC-5, CODEX-13, CODEX-27). Rule: every control the user owns is enforced by the server (`user_only`, `user_fields`), with a test that an agent's call is refused or kept.
2. **Double delivery and unknown outcomes** (CORE-5, CORE-8, DEL-2, DEL-3, DEL-4, DEL-5, DEL-9, CODEX-4, CODEX-17, CODEX-18). Rule: a message changes state only by a conditional update from a known state; every exception ends in a final state; when the side effect may have happened, the state says "Delivery uncertain".
3. **Redraws destroying input** (UX-1, UX-4, UX-20, CODEX-6, CODEX-7, CODEX-42, CODEX-43, CODEX-44). Rule: a poll leaves alone the section the user is typing in; every editable field keeps a draft; a draft clears only if it still holds the text that was sent, or the field takes no input while its save is on its way; a save that comes while the field's earlier save is on its way goes after it, never dropped as busy, and a newer one replaces it while it waits; a notice never replaces one the user is writing in.
4. **Sweep timing** (CORE-6, FIT-16, CORE-15, DEL-8, CORE-13, FIT-8, CODEX-20, CODEX-28, CODEX-29). Rule: liveness comes from a heartbeat, not a fixed duration; a read and a later mark that span a sweep use ids or cutoffs taken at the read.
5. **Nulls and loose input** (CORE-2, CODEX-2, CORE-3, CORE-11, CORE-12, CODEX-21). Rule: null is invalid unless it means something; action fields are required; times carry an offset and are stored as UTC.
6. **Capped lists hiding data** (CODEX-5, FIT-6, FIT-12). Rule: a count or a rule reads its own field computed over all rows, never a capped list of recent rows.
7. **Composer target guessing** (UX-2, FIT-2, CODEX-3, UX-21, CODEX-8, CODEX-12, CODEX-41). Rule: the target shown is the target sent; with no session, the default is a named checkout, never the first entry of a list. A button acts on what the page showed (a Run's command and folder, the session it goes to) and refuses when it changed; words put back keep their target, and never join a box that now writes to another one.
8. **Third-party and agent text trusted** (SEC-2, SEC-3, CODEX-15, CODEX-16, CODEX-25). Rule: text from Slack, GitHub, Linear and transcripts is data; agent messages carry the agent sender line; a sender line inside an agent's message is refused, and every agent-written text Cockpit itself forwards inside a message (step and item fields, command output, the sweep messages it writes) goes through `store.defused`.
9. **Docs drifting from the code** (FIT-9, FIT-15, FIT-20, DEL-6, CODEX-36). Rule: a change in behaviour updates TECH.md and the skill in the same change; the fit reviewer checks both against the code.
10. **Secrets read into prompts** (CODEX-11, CODEX-37). Rule: a file Cockpit puts into a model's prompt passes `permissions.showable`, and `SECRET_PLACES` lists every credential file, Cockpit's own included; a new secret file goes on the list in the change that adds it, and a credential that can exist once per account (a Codex home) is listed from the same config list that adds the account.
11. **One rule computed in two places** (CODEX-23, CODEX-24, CODEX-32, CODEX-40). Rule: a question such as "does a session work on this item" or "does a step cover this session" is answered by one function over one list of inputs; where the page answers it too, the server sends the inputs it used (as `step_sessions`).
12. **A decision read in one transaction and acted on in another** (CODEX-26, CODEX-29, CODEX-30). Rule: the read a write depends on happens in the write's transaction, or the write checks it again there; reads that are joined come from one snapshot or tolerate rows that arrived in between.
13. **A page's loads trusting their own order** (CODEX-45, CODEX-46). Rule: a load records what it showed only once it showed it, so a failed load is asked again; a load the user superseded (another period, another page) drops its answer and its next poll.

## Open

- FIT-4, the rule for posting replies on bot review threads: a decision for the user, posted on Cockpit.
- FIT-5, whether the sweep starts sessions for agent work without asking: built as starting them; the user confirms on Cockpit.
- FIT-9, a live "fresh in my mind": not built; the docs say what the bonus reflects today.
- UX-6, UX-8, UX-11, UX-15, UX-26: page improvements the user did not pick from the list on Cockpit; not built.
- CODEX-47: words a closed page left unsent can join, in another open tab, a box emptied after its "To" changed; it needs the box's choice kept while the box is empty.
- CODEX-31: a session's new question can hide behind its old question's step; it needs an identity for the question that stays put while the session waits.
