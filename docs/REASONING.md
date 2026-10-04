# Desk — reasoning

Why Desk is built the way it is, per area. [SPEC.md](SPEC.md) holds the requirements and Fela's words; [TECH.md](TECH.md) holds the design as built.

Tags: **firm** (Fela said it clearly, or the code depends on it), **soft** (a reasonable reading that Fela may correct), **idea** (not built; worth asking about). **[my choice]** marks a decision an agent made without a signal from Fela.

## Access

- firm: Desk is a web page Fela opens from his laptop, behind Google sign-in that admits only fela@keeper.ai, reached without Tailscale (ACCESS-1, ACCESS-2, ACCESS-3).
- firm: It copies the your-type app: Caddy serves a public `*.sslip.io` HTTPS name and the app checks the Google sign-in itself, because Fela pointed at that app as the model.
- soft [my choice]: A 30-day session cookie, so Fela signs in about once a month. Shorter cookies add friction (FOCUS-1); the cookie is bound to one account and one browser.
- firm [my choice]: Agents use a bearer token that works on 127.0.0.1 only. Caddy strips `Authorization`, so the token is useless from the internet even if it leaks into a browser.
- firm [my choice]: Only the signed-in browser can write a message or feedback as Fela. An agent cannot put words in his mouth, and every agent write names its author with `--as`.
- Pending: sign-in completes only after Fela adds the redirect URI to the OAuth client; Google offers no command-line way to do it.

## Scope

- firm: Desk covers all agent sessions, other work, and Slack messages and Linear comments Fela should answer (SCOPE-1 to SCOPE-3).
- firm [my choice]: One model for all of it: an **item** is one piece of work or one thing to answer, keyed by its source (`gh:`, `linear:`, `slack:`, `session:`, `note:`), and a **step** is what Fela needs to do now on an item. A PR, a ticket, a thread and a session all fit, so the page has one queue instead of one per source.
- soft [my choice]: Slack and Linear enter Desk only through the sweep (the sweep reads them with the MCP tools). There is no live inbox; a Slack message waits until the next sweep.

## State

- firm: Each item shows its stage (planning, building, review, dev, staging, prod, done), who it waits on (an agent session, a review bot such as IG-11, or a person), its priority, its goal and whom it blocks (STATE-1 to STATE-4).
- soft [my choice]: "Building" is a stage between planning and review, because many sessions write code before a PR exists. Fela listed planning, dev, staging, prod and review.
- firm [my choice]: The page groups items by **who holds the ball**: Fela, agents, review bots, other people, shipping, planning, done. That answers "what is on me, what is moving without me" at a glance (VIEW-1).

## Agent API and sweep

- firm: Agents change Desk through the `desk` CLI, which calls the HTTP API (API-1).
- firm: The `desk` skill tells agents how to update Desk and how to run a sweep that checks all sessions and prepares Fela's next steps (SWEEP-1). It lives in the canonical skills repo so Claude Code and Codex both load it.
- firm [my choice]: The sweep leaves Fela's controls alone: no agent write changes a pin, a raise/lower, a snooze or a closed step. A closed step stays closed, so a sweep cannot bring back what Fela dismissed (CONTROL-2).
- soft [my choice]: A sweep runs when Fela presses "Sweep now" or asks an agent. It does not run on a timer. A timer keeps Desk fresh but spends a session's tokens every time, and Fela has not said how fresh he wants it. Open question.
- soft [my choice]: Only one sweep runs at a time; a sweep that has not finished after 30 minutes counts as abandoned.
- firm: The first sweep ran on 2026-10-04 with sends to sessions switched off. It took about 20 minutes and put 25 steps across 39 items on Desk. Its list of gaps became rules in the skill.
- soft [my choice]: Rules added from that report: Fela's PRs idle for more than 3 weeks share one keep-or-close step; a session Fela typed in during the last 30 minutes gets no step and no message, because he is in it; a review over about 2,000 changed lines asks Fela to start a review session; Slack and Linear are read 3 days back; Fela's assigned Linear tickets become items when they are in progress or serve a goal.

## Next steps

- firm: A next-steps section, with only steps that are really ready for Fela; written plainly with the context needed; optional collapsed sections; links to everything relevant (NEXT-1 to NEXT-5).
- firm: "Ready" means Fela's own input is needed now and the agent work that prepares it is done. When agent work is missing (an unanswered review thread, failing CI, a missing draft), the sweep sends it to the item's session and marks the item as waiting on that agent. This is how "all PR comments answered (unless it cannot really without me)" is kept.
- soft [my choice]: The sweep sends each item at most one message per 6 hours, so a slow session is not flooded by repeated sweeps.
- soft [my choice]: Steps follow the `writing-style` skill: the ask first, then why now, then a body written for someone with no memory of the item, with a recommendation when it is a decision. A step for a reply carries a draft.
- firm [my choice]: The sweep drafts Slack replies, Linear comments and reviews and never posts them as Fela. Posting under his name is a hard rail in his global instructions.
- soft [my choice]: Blocked sessions that no step covers yet are listed under "Sessions waiting, not prepared yet", so Fela sees them before a sweep turns them into steps. This trades a little of NEXT-2's strictness for VIEW-1: these are shown, not ranked.

## Ranking

- firm: The queue trades off the factors Fela named: high priority, this week's goal, last week's goal, a quick action that unblocks, a quick decision, recent work, close to completion, blocks others, recently created or pinged, and other reasons (RANK-1 to RANK-11).
- firm [my choice]: Two parts. The sweep judges a `score` (0–100) and `reasons` from the factors, Fela's guidance and his feedback. The server adds a recency bonus at request time, from `touched_at` and `pinged_at`, so "fresh in my mind" stays current between sweeps.
- soft [my choice]: The score table in the skill: start at 30; high priority +20, this week's goal +20, last week's goal +10, one quick action unblocks it +15, quick decision +10, blocks others +15, last step before shipping +10, PR assigned to Fela +10, other reasons up to +10, low priority −15. The numbers are a starting point; Fela's guidance overrides them.
- soft [my choice]: Recency adds at most +10 for Fela's own work (falling to 0 over 24 hours) and +10 for a ping (over 12 hours). Fela said "ideally minutes or hours", so the bonus fades within a day, and it is capped so a fresh item cannot outrank a weekly goal on recency alone.
- soft [my choice]: `touched_at` is the latest of Fela's typed prompts in the item's sessions (read from the transcripts) and his Desk messages about the item.
- soft [my choice]: "Other reasons" (RANK-11) are a due date within two days, someone waiting for days, and an assigned PR. Each shows as a reason chip, so Fela can see and correct it.
- firm: Every factor that raised a step shows as a chip, and the rank breakdown is in a tooltip, so Fela can tell why a step is where it is.

## Focus, control and overview

- firm: Reducing friction and keeping Fela focused is the most important requirement (FOCUS-1). The page opens on one large "Next up" card, and the header shows only what needs him or is running now.
- firm: Fela can give feedback and strongly steer the ranking (CONTROL-1, CONTROL-2). He has: pin and reorder pins, raise and lower, snooze, done and dismiss with undo, feedback on any step, general feedback, and a free-text guidance box that every sweep reads.
- soft [my choice]: Guidance is free text rather than editable weights. Fela writes "this week Groom work beats reviews" instead of tuning numbers, and the sweep applies it. Weights would be more precise and less natural to use.
- soft [my choice]: The page keeps the order it showed until Fela acts, the tab comes back into view, or he clicks "re-sort". New steps join at the end with a "new" chip. A list that reorders while he reads breaks focus.
- firm: An overview at any time: all work by ball holder, the live sessions, this week's goals and recent messages, on one page (VIEW-1).
- firm: The UI was checked in screenshots at desktop and phone widths and polished until rows were clean and nothing was clipped (UI-1).
- soft [my choice]: One accent color, amber, marks what waits on Fela. Stages use quiet tints, goals teal, blocks pink, and red only for failures (UI-2).

## Messages to agents

- firm: Fela writes in Desk and the message reaches the right agent within seconds (MSG-1).
- firm [my choice]: The server delivers messages itself instead of through a relay session or a mod (MSG-2 offered both). A live session gets the message on its socket; a stopped one is resumed with `claude --bg --resume`; a new session starts with `claude --bg`. This needs no model turn per message and has no relay that can be down. It was verified on the devbox on 2026-10-04.
- soft [my choice]: Every composer has a target chosen before sending: the step's session, the item's session, a session, or a new session in a checkout. There is no "find the right agent for me" router. A router session could take untargeted messages, at the cost of a model turn each. Open question.
- firm [my choice]: Desk never retries a failed message on its own; a retry could deliver twice. Fela sees the error and a Retry button.
- firm: Each message starts with "Message from Fela via Desk:" so the receiving agent knows where it came from.

## Agents-view mod

- firm: MOD-1 asks whether part of Desk can live in Claude Code's agents view. It cannot: the mod API has no hook into the `claude agents` list, and a test on 2026-10-04 showed that a mod's band and status entry render in a plain session but not in `claude agents`.
- idea: A mod could show a one-line Desk band above the prompt inside every session ("Desk: 3 for you · next: …"). Nothing is built; it is a question for Fela.

## Feedback tool

- idea: FEEDBACK-1 refers to a feedback tool "like also another agent did", but the example was never given and nothing matching was found on the devbox. Desk's own feedback (per step and general, read by every sweep) may or may not be what Fela meant. Open question.

## Name

- soft [my choice]: "Desk" is the working name: everything on Fela's desk, not only sessions (NAME-1). Other candidates are in the report to Fela; he decides.

## This spec

- firm: SPEC.md keeps what Fela asked for, with his exact words and the lowest strength the words support, separate from what agents decided. This document holds the reasoning (SPEC-1 to SPEC-6).
- soft [my choice]: The spec is Markdown in the repo rather than stored inside Desk, as the plan first proposed. A file is versioned with the code, any agent can read it, and it needs no extra pages in Desk.
