# Cockpit — reasoning

Why Cockpit is built the way it is, per area. [SPEC.md](SPEC.md) holds the requirements and Fela's words; [TECH.md](TECH.md) holds the design as built.

Tags: **firm** (Fela said it clearly, or the code depends on it), **soft** (a reasonable reading that Fela may correct), **idea** (not built; worth asking about). **[my choice]** marks a decision an agent made without a signal from Fela.

## Access

- firm: Cockpit is a web page Fela opens from his laptop, behind Google sign-in that admits only fela@keeper.ai, reached without Tailscale (ACCESS-1, ACCESS-2, ACCESS-3).
- firm: It copies the your-type app: Caddy serves a public `*.sslip.io` HTTPS name and the app checks the Google sign-in itself, because Fela pointed at that app as the model.
- soft [my choice]: A 30-day session cookie, so Fela signs in about once a month. Shorter cookies add friction (FOCUS-1); the cookie is bound to one account and one browser.
- firm [my choice]: Agents use a bearer token that works on 127.0.0.1 only. Caddy strips `Authorization`, so the token is useless from the internet even if it leaks into a browser.
- firm [my choice]: Only the signed-in browser can write a message or feedback as Fela. An agent cannot put words in his mouth, and every agent write names its author with `--as`. Agent text with a line like "Message from … via Cockpit" is refused, so an agent cannot dress its words up as Fela's.
- soft [my choice]: Sign out clears the cookie in that browser only; a copied cookie stays valid until it expires. Revoking single cookies needs a server-side session list, which one user on one laptop does not justify. Replacing `~/.config/cockpit/cookie-key` signs out every browser at once.
- Pending: sign-in completes only after Fela adds the redirect URI to the OAuth client; Google offers no command-line way to do it.

## Scope

- firm: Cockpit covers all agent sessions, other work, and Slack messages and Linear comments Fela should answer (SCOPE-1 to SCOPE-3).
- firm [my choice]: One model for all of it: an **item** is one piece of work or one thing to answer, keyed by its source (`gh:`, `linear:`, `slack:`, `session:`, `note:`), and a **step** is what Fela needs to do now on an item. A PR, a ticket, a thread and a session all fit, so the page has one queue instead of one per source.
- soft [my choice]: Slack and Linear enter Cockpit only through the sweep (the sweep reads them with the MCP tools). There is no live inbox; a Slack message waits until the next sweep.

## State

- firm: Each item shows its stage (planning, building, review, dev, staging, prod, done), who it waits on (an agent session, a review bot such as IG-11, or a person), its priority, its goal and whom it blocks (STATE-1 to STATE-4).
- soft [my choice]: "Building" is a stage between planning and review, because many sessions write code before a PR exists. Fela listed planning, dev, staging, prod and review.
- firm [my choice]: The page groups items by **who holds the ball**: Fela, agents, review bots, other people, shipping, planning, done. That answers "what is on me, what is moving without me" at a glance (VIEW-1).

## Agent API and sweep

- firm: Agents change Cockpit through the `cockpit` CLI, which calls the HTTP API (API-1).
- firm: The `cockpit` skill tells agents how to update Cockpit and how to run a sweep that checks all sessions and prepares Fela's next steps (SWEEP-1). It lives in the canonical skills repo so Claude Code and Codex both load it.
- firm [my choice]: The server enforces Fela's controls (CONTROL-2). Reopen, pin, move, raise, lower and snooze are his alone, and so are guidance, feedback and Sweep now. An agent's item write keeps the priority, goal, blocks and archived values he set and lists them under `kept`. A closed step stays closed, so a sweep cannot bring back what Fela dismissed. The first version enforced most of this in the CLI only, so an agent calling the API directly could undo his choices; the review found it in six places.
- soft [my choice]: A sweep runs when Fela presses "Sweep now" or asks an agent. It does not run on a timer. A timer keeps Cockpit fresh but spends a session's tokens every time, and Fela has not said how fresh he wants it. Open question.
- soft [my choice]: Only one sweep runs at a time. Every write the sweep makes counts as a sign of life; a sweep that writes nothing for 20 minutes counts as abandoned, and Sweep now can start another. A long sweep that keeps working is never cut off, and a crashed one frees the button within 20 minutes. Sweep now also waits up to 10 minutes for the session it started to check in, so a double press does not start two.
- soft [my choice]: Clear agent work on an item with no session starts a new background session in the item's checkout. Asking Fela to start the session himself added a step for work that does not need him. Fela decides whether he wants that step back; the question is on Cockpit.
- firm: The first sweep ran on 2026-10-04 with sends to sessions switched off. It took about 20 minutes and put 25 steps across 39 items on Cockpit. Its list of gaps became rules in the skill.
- soft [my choice]: Rules added from that report: Fela's PRs idle for more than 3 weeks share one keep-or-close step; a session Fela typed in during the last 30 minutes gets no step and no message, because he is in it; a review over about 2,000 changed lines asks Fela to start a review session; Slack and Linear are read 3 days back; Fela's assigned Linear tickets become items when they are in progress or serve a goal.

## Next steps

- firm: A next-steps section, with only steps that are really ready for Fela; written plainly with the context needed; optional collapsed sections; links to everything relevant (NEXT-1 to NEXT-5).
- firm: "Ready" means Fela's own input is needed now and the agent work that prepares it is done. When agent work is missing (an unanswered review thread, failing CI, a missing draft), the sweep sends it to the item's session and marks the item as waiting on that agent. This is how "all PR comments answered (unless it cannot really without me)" is kept.
- soft [my choice]: The sweep sends each session at most one message per 6 hours, counted from the session's last message from an agent, so a slow session is not flooded by repeated sweeps. Items that share a session share the limit; the session gets one message covering them.
- firm [my choice]: `cockpit send` waits until the message is delivered or failed. A failed send leaves the item not waiting on that agent, so the sweep does not mark work as handed off when it never arrived.
- soft [my choice]: Steps follow the `writing-style` skill: the ask first, then why now, then a body written for someone with no memory of the item, with a recommendation when it is a decision. A step for a reply carries a draft.
- firm [my choice]: The sweep drafts Slack replies, Linear comments and reviews and never posts them as Fela. Posting under his name is a hard rail in his global instructions.
- firm: Preparing always starts with three or four properly prepared steps, because Fela's answers change what comes after; beyond those, a step is prepared only when nothing is likely to conflict with it (NEXT-6, Must).
- soft [my choice]: The sweep re-checks pinned steps and the top four against live state first, then prepares the strongest candidates until three or four are ready, and puts each on Cockpit as soon as it is ready. Fela can start working within minutes instead of after a 20-minute sweep.
- soft [my choice]: "Likely to conflict" means acting on a step above it is likely to change it (a PR touching the same files as a PR above it, a stacked PR, a choice that depends on a decision above it), or its state is still moving (CI running, a review in progress, a session still working, a thread with a reply in the last hour). A held-back item keeps no step; its summary says what it waits for.
- firm [my choice]: Agents can **withdraw** a step: it leaves the queue, and a later put on the same need brings it back with the same id and history. "Done" and "dismiss" close the (item, need) for good, which is right for a need that is gone and wrong for a step that is only not ready yet. A step with Fela's pin, raise/lower or snooze cannot be withdrawn; the sweep updates its text instead.
- firm: Questions to Fela appear as high-priority items (NEXT-7).
- soft [my choice]: A question is a blocked session asking him something, a decision a session has prepared, or a person asking him in Slack, Linear or GitHub. The step gets a "question for you" chip and +20 in its score, the weight of high priority. Questions are never held back by the NEXT-6 rule, since an asking session is already blocked.
- firm [my choice]: The +20 sits on the step, not on the item's priority. An earlier version set the item to high priority, which overwrote a field Fela controls and kept the item high after the question was answered.
- soft [my choice]: Blocked sessions that no step covers yet are listed under "Sessions waiting, not prepared yet", so Fela sees them before a sweep turns them into steps. This trades a little of NEXT-2's strictness for VIEW-1: these are shown, not ranked.

## Ranking

- firm: The queue trades off the factors Fela named: high priority, this week's goal, last week's goal, a quick action that unblocks, a quick decision, recent work, close to completion, blocks others, recently created or pinged, and other reasons (RANK-1 to RANK-11).
- firm [my choice]: Three parts. The sweep judges a `score` (0–100) and `reasons` from the factors, Fela's guidance and his feedback. At request time the server adds the item's priority and goal, and a recency bonus from `touched_at` and `pinged_at`. Priority and goal are fields Fela edits on the page, so they live in the server: a change moves the item's steps at once instead of at the next sweep.
- soft [my choice]: The score table in the skill: start at 30; question for Fela +20, one quick action unblocks it +15, quick decision +10, blocks others +15, last step before shipping +10, PR assigned to Fela +10, other reasons up to +10. The server's item part: high priority +20, low priority −15, this week's goal +20, last week's goal +10. The numbers are a starting point; Fela's guidance overrides them.
- soft [my choice]: Recency adds at most +10 for Fela's own work (falling to 0 over 24 hours) and +10 for a ping (over 12 hours). Fela said "ideally minutes or hours", so the bonus fades within a day, and it is capped so a fresh item cannot outrank a weekly goal on recency alone.
- soft [my choice]: `touched_at` is the latest of Fela's typed prompts in the item's sessions and his Cockpit messages about the item. The sweep reads the prompts from the transcripts, so a prompt he types between sweeps counts only at the next sweep; the bonus fades live, but its input is as fresh as the last sweep or Cockpit message. Reading the transcripts on every page load would make "fresh in my mind" live; it is not built.
- soft [my choice]: "Other reasons" (RANK-11) are a due date within two days, someone waiting for days, and an assigned PR. Each shows as a reason chip, so Fela can see and correct it.
- firm: Every factor that raised a step shows as a chip, and the rank breakdown is in a tooltip, so Fela can tell why a step is where it is.

## Focus, control and overview

- firm: Reducing friction and keeping Fela focused is the most important requirement (FOCUS-1). The page opens on one large "Next up" card, and the header shows only what needs him or is running now.
- firm: Fela can give feedback and strongly steer the ranking (CONTROL-1, CONTROL-2). He has: pin and reorder pins, raise and lower, snooze, done and dismiss, feedback on any step, general feedback, a free-text guidance box that every sweep reads, and item priority, goal and blocks.
- soft [my choice]: Every step action shows a toast with Undo, and "Closed in the last day" lists closed steps and archived items with Reopen and Unarchive. A misclick costs one click to repair, so the controls can stay one click each without confirmations.
- firm [my choice]: The page never replaces text Fela is typing. A refresh skips the section that holds his cursor, every draft is kept until it is sent, and the keyboard shortcuts for done, dismiss and snooze are ignored while the step has an unsent draft. The review found several ways a refresh wiped a half-written reply or let a shortcut close a step he was answering.
- soft [my choice]: Guidance is free text rather than editable weights. Fela writes "this week Groom work beats reviews" instead of tuning numbers, and the sweep applies it. Weights would be more precise and less natural to use.
- soft [my choice]: The page keeps the order it showed until Fela acts, the tab comes back into view, or he clicks "re-sort". New steps join at the end with a "new" chip. A list that reorders while he reads breaks focus.
- firm: An overview at any time: all work by ball holder, the live sessions, this week's goals and recent messages, on one page (VIEW-1).
- firm: The UI was checked in screenshots at cockpittop and phone widths and polished until rows were clean and nothing was clipped (UI-1).
- soft [my choice]: One accent color, amber, marks what waits on Fela. Stages use quiet tints, goals teal, blocks pink, and red only for failures (UI-2). The review stage is indigo: an amber review chip read as waiting on Fela when most reviews wait on bots or people.

## Messages to agents

- firm: Fela writes in Cockpit and the message reaches the right agent within seconds (MSG-1).
- firm [my choice]: The server delivers messages itself instead of through a relay session or a mod (MSG-2 offered both). A live session gets the message on its socket; a stopped one is resumed with `claude --bg --resume`; a new session starts with `claude --bg`. This needs no model turn per message and has no relay that can be down. It was verified on the devbox on 2026-10-04.
- soft [my choice]: Every composer has a target chosen before sending: the step's session, the item's session, a session, or a new session in a checkout. There is no "find the right agent for me" router. A router session could take untargeted messages, at the cost of a model turn each. Open question.
- firm [my choice]: Cockpit never retries a failed message on its own; a retry could deliver twice. Fela sees the error and a Retry button. Cockpit claims a message before sending it, so two clicks on Retry deliver once.
- firm [my choice]: When Cockpit cannot tell whether a message arrived (a resumed session that never shows up, a `claude --bg` that timed out), it marks the message failed with "Delivery uncertain: … Check the session before retrying." A plain "failed" would invite a retry that delivers twice; "sent" would hide a lost message.
- firm: Each message starts with "Message from Fela via Cockpit:" so the receiving agent knows where it came from. An agent's message starts with "Message from agent <name> via Cockpit (another agent, not Fela):".
- soft [my choice]: A message about a step ends with a short block naming the step, its item and what the step asked, so the receiving session knows which question the answer is for. A new session also gets the step's body and the item's links, since it knows nothing about the item.

## Tracking

- firm: Cockpit tracks what happens so recurring patterns show and Cockpit improves fast (TRACK-1).
- soft: Fela did not say what the tracking covers. It was asked in the same message as "subagents do extra reviews / they can be posted but not sure how", so it covers two things: how well Cockpit serves him day to day, and what reviews of Cockpit find.
- soft [my choice]: Cockpit logs an event for every step outcome (created, done, dismissed, withdrawn, reopened, raised, lowered, pinned, snoozed), every message sent or failed, every piece of feedback and every sweep, in the same transaction as the write. A pattern is anything that happens 3 or more times in the window, such as three `review` steps dismissed in a week or three messages failing with the same error. Three is the smallest count that is more than a coincidence.
- soft [my choice]: Three readers use the summary: the page's Patterns panel (14 days), `cockpit patterns`, and the sweep, which turns each repeat into an improvement step on `note:cockpit-improvements`. Repeats reach Fela as steps he can act on, not as a dashboard he has to visit.
- soft [my choice]: Review findings are logged in `docs/REVIEWS.md`: one row per finding with the reviewer, area, category, severity and outcome (fixed in a commit, declined with a reason, or open as a Cockpit step), and a list of the categories that recur. Findings that need Fela's decision are posted as high-priority steps on Cockpit. This is the reading of "they can be posted but not sure how".
- firm: The first whole-app review ran on 2026-10-04: five Claude reviewers (security, core logic, page, delivery, fit with the spec and skill) and Codex. They reported 86 findings; several bugs were found by two or three reviewers on their own, such as the Retry race.

## Agents-view mod

- firm: MOD-1 asks whether part of Cockpit can live in Claude Code's agents view. It cannot: the mod API has no hook into the `claude agents` list, and a test on 2026-10-04 showed that a mod's band and status entry render in a plain session but not in `claude agents`.
- idea: A mod could show a one-line Cockpit band above the prompt inside every session ("Cockpit: 3 for you · next: …"). Nothing is built; it is a question for Fela.

## Feedback tool

- firm: The feedback tool is the living spec: what Fela asks for, with his exact words and the lowest strength they support, kept apart from what agents decided (FEEDBACK-1, explained by Fela on 2026-10-04 11:28). SPEC.md and REASONING.md are that tool for Cockpit.
- soft [my choice]: Feedback Fela writes on the page about Cockpit itself (what it shows, how it ranks, how steps read) is a requirement. The sweep applies it at once and records it in SPEC.md, with his words as Evidence, and in this document. Feedback about one step stays with that step.

## Name

- firm: The tool is called Cockpit (NAME-1). Fela picked it from the name list at 12:47 ("how do I enable cockpit sounds cool"). Until then it was called Desk, for everything on Fela's desk, not only sessions.

## This spec

- firm: SPEC.md keeps what Fela asked for, with his exact words and the lowest strength the words support, separate from what agents decided. This document holds the reasoning (SPEC-1 to SPEC-6).
- soft [my choice]: The spec is Markdown in the repo rather than stored inside Cockpit, as the plan first proposed. A file is versioned with the code, any agent can read it, and it needs no extra pages in Cockpit.
