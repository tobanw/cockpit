# Cockpit — reasoning

Why Cockpit is built the way it is, per area. [SPEC.md](SPEC.md) holds the requirements and Fela's words; [TECH.md](TECH.md) holds the design as built.

Tags: **firm** (Fela said it clearly, or the code depends on it), **soft** (a reasonable reading that Fela may correct), **idea** (not built; worth asking about). **[my choice]** marks a decision an agent made without a signal from Fela.

## Access

- firm: Cockpit is a web page Fela opens from their laptop, behind Google sign-in that admits only fela@keeper.ai, reached without Tailscale (ACCESS-1, ACCESS-2, ACCESS-3).
- firm: It copies the your-type app: Caddy serves a public `*.sslip.io` HTTPS name and the app checks the Google sign-in itself, because Fela pointed at that app as the model.
- soft [my choice]: A 30-day session cookie, so Fela signs in about once a month. Shorter cookies add friction (FOCUS-1); the cookie is bound to one account and one browser.
- firm [my choice]: Agents use a bearer token that works on 127.0.0.1 only. Caddy strips `Authorization`, so the token is useless from the internet even if it leaks into a browser.
- firm [my choice]: Only the signed-in browser can write a message or feedback as Fela. An agent cannot put words in Fela's mouth, and every agent write names its author with `--as`. Agent text with a line like "Message from … via Cockpit" is refused, so an agent cannot dress its words up as Fela's.
- soft [my choice]: Sign out clears the cookie in that browser only; a copied cookie stays valid until it expires. Revoking single cookies needs a server-side session list, which one user on one laptop does not justify. Replacing `~/.config/cockpit/cookie-key` signs out every browser at once.
- firm: Sign-in works since Fela added the redirect URI to the OAuth client on 2026-10-04 (13:23:51); Google offers no command-line way to add it.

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
- firm [my choice]: The server enforces Fela's controls (CONTROL-2). Reopen, pin, move, raise, lower and snooze are Fela's alone, and so are guidance, feedback and Sweep now. An agent's item write keeps the priority, goal, blocks and archived values Fela set and lists them under `kept`. A closed step stays closed, so a sweep cannot bring back what Fela dismissed. The first version enforced most of this in the CLI only, so an agent calling the API directly could undo Fela's choices; the review found it in six places.
- firm: The sweeper decides priority after any change, finished task or agent request (SWEEP-3). Fela, 2026-10-04 13:59: "after reading this final state the sweeper session decides what is priority, after any change or tasks completed or AI message requested". This replaced the first rule, a sweep only when Fela pressed Sweep now or asked an agent.
- soft [my choice]: What counts as a change: any step put, closed, withdrawn, reopened, pinned, moved, raised, lowered or snoozed, Fela's feedback, goals, guidance and item edits, and `cockpit sweep request`. An agent rewording its own step (`step.updated`), message delivery and the sweeper's own writes do not count; otherwise each sweep would wake the next.
- soft [my choice]: A wake-up waits until the changes have been quiet for a minute and comes no sooner than 5 minutes after the last sweep. Fela often acts on several steps in a row; one sweep after the burst costs one session turn instead of one per click, and the queue does not reshuffle under Fela while they work.
- soft [my choice]: A wake-up runs a light sweep (sessions and the board, no GitHub, Linear or Slack) unless no full sweep ran in 3 hours. A change on the board rarely needs the outside sources re-read, and the full read is most of a sweep's time and tokens. Sweep now always runs a full sweep.
- soft [my choice]: The sweeper is one long-lived session that each run goes to while it exists, so it keeps its context between runs; a new one starts when it is gone. Only one sweep runs at a time. Every write the sweep makes counts as a sign of life; a sweep that writes nothing for 20 minutes counts as abandoned, and another can start. A launch waits up to 10 minutes for the session to check in, so a double press or a wake-up right after Sweep now does not start two.
- firm: Each item belongs to a session (SESSION-1), and an item with no session gets a new one in the item's checkout. Fela's 13:59 message ("Ideally each point is related to a session") answered the earlier open question about starting sessions without asking Fela.
- firm: New sessions run on Opus at extra-high effort (SESSION-2): "should defaul tto opus xhigh".
- firm: The first sweep ran on 2026-10-04 with sends to sessions switched off. It took about 20 minutes and put 25 steps across 39 items on Cockpit. Its list of gaps became rules in the skill.
- soft [my choice]: Rules added from that report: Fela's PRs idle for more than 3 weeks share one keep-or-close step; a session Fela typed in during the last 30 minutes gets no step and no message, because Fela is in it; a review over about 2,000 changed lines asks Fela to start a review session; Slack and Linear are read 3 days back; Fela's assigned Linear tickets become items when they are in progress or serve a goal.

## Next steps

- firm: A next-steps section, with only steps that are really ready for Fela; written plainly with the context needed; optional collapsed sections; links to everything relevant (NEXT-1 to NEXT-5).
- firm: "Ready" means Fela's own input is needed now and the agent work that prepares it is done. The session that owns the item does that work, checks that it works, and only then puts the step itself (SWEEP-2): "write and makes sure things work as expected before saying ready". The sweep asks it and marks the item as waiting on that session. This is how "all PR comments answered (unless it cannot really without me)" is kept.
- firm: Only the top items' sessions are asked to get ready (SWEEP-2): "only the most top priority sessions will be asked to make themselves ready". Items further down keep a summary and are asked when they reach the top.
- soft [my choice]: The sweep asks enough sessions to fill Fela's four places with one or two to spare, usually two to four. Asking more spends sessions on work whose priority may change before Fela gets to it; asking fewer leaves a place empty when a session's work turns out not ready.
- soft [my choice]: Only the sweeper sets a step's score and reasons; the owning session puts the step without them. One ranker keeps the scores comparable across items, and a session cannot raise its own work above the rest.
- soft [my choice]: The sweep sends each session at most one message per 6 hours, counted from the session's last message from an agent, so a slow session is not flooded by repeated sweeps. Items that share a session share the limit; the session gets one message covering them.
- firm [my choice]: `cockpit send` waits until the message is delivered or failed. A failed send leaves the item not waiting on that agent, so the sweep does not mark work as handed off when it never arrived.
- firm: Fela found the steps of 2026-10-04 unclear and not ready: no word on whose PR it was, internal shorthand, commit hashes and session ids in the text, a PR with a merge conflict and failing CI offered to Fela, and 29 steps in all (NEXT-2 Must, NEXT-8, NEXT-9). "They are all very bad basically."
- firm: Each step tells Fela whose work it is, what it is about, what they do and what happens after (NEXT-9). The skill fixes the shape: the ask names the action, the thing in plain words and whose it is; the body has four labelled parts (What it is, Ready, Your part, After); everything else goes in the collapsed details. A step for a reply carries a draft.
- soft [my choice]: A subagent with no context reads each step as Fela before it goes on Cockpit and answers whose, what, Fela's action, what follows, which words it cannot explain, and what makes it hesitate. Rules alone did not stop the 2026-10-04 board; a reader that has to answer those questions catches what the writer cannot see. It costs one subagent call per four steps.
- firm [my choice]: The server refuses an ask over 120 characters, a why over 160, a body over 1,000 (link URLs do not count), and commit hashes or session ids in any of them. The limits are where a skill rule turns into a check that fails loudly; the numbers fit the examples that meet NEXT-9 and are worth adjusting.
- firm [my choice]: The sweep drafts Slack replies, Linear comments and reviews and never posts them as Fela. Posting under Fela's name is a hard rail in their global instructions.
- firm: Preparing always starts with three or four properly prepared steps, because Fela's answers change what comes after (NEXT-6, Must).
- firm: Fela sees at most three or four ready steps (NEXT-8, Must). The server holds the limit: Fela's queue has four places, and any further step waits as "ready next" until a place frees, so it holds even when a session forgets the skill.
- soft [my choice]: A place is kept until the step is closed, withdrawn or snoozed; a stronger step that arrives later waits rather than pushing a step out of the queue. The sweeper swaps only for a gap of 10 points or more, by withdrawing and re-putting the weaker step. Fela works through a queue that stays put, at the cost of the order sometimes lagging the scores. Fela's pin gives a step a place beyond the four; their reopen and snooze are their choices about their queue.
- soft [my choice]: Migration 4 kept a place only for steps Fela had pinned, and the server's next fill gave the rest to the strongest. Keeping every open step's place would have left the 26 steps of the morning on Fela's queue.
- firm: "Ready" is strict (NEXT-2, Must): all agent work is finished before the step exists: no conflicts with the base branch, CI passing on the latest commit, every thread an agent can answer answered, drafts written, analysis newer than the latest change. Fela's part is the judgement; agents do the mechanics (marking PRs ready, starting sessions, re-running CI, drafting messages), and a permission an agent lacks becomes the ask itself.
- soft [my choice]: Small cleanups (stale PRs, superseded tickets, "may I close this?") share one step, and an agent takes a choice whose recommended option blocks nothing and is easy to change later, noting it in the details. Both cut the number of things Fela has to answer (FOCUS-1: "a lot more effort into actually reducing friction").
- soft [my choice]: The sweep re-checks Fela's steps against live state first, then decides priority, then asks the top sessions to get ready. Each session puts its step as soon as its work is checked, so Fela can start within minutes of the first one instead of after the whole round.
- soft [my choice]: "Likely to conflict" means acting on a step above it is likely to change it (a PR touching the same files as a PR above it, a stacked PR, a choice that depends on a decision above it), or its state is still moving (CI running, a review in progress, a session still working, a thread with a reply in the last hour). A held-back item keeps no step; its summary says what it waits for.
- firm [my choice]: Agents can **withdraw** a step: it leaves the queue, and a later put on the same need brings it back with the same id and history. "Done" and "dismiss" close the (item, need) for good, which is right for a need that is gone and wrong for a step that is only not ready yet. A step with Fela's pin, raise/lower or snooze cannot be withdrawn; the sweep updates its text instead.
- firm: Questions to Fela appear as high-priority items (NEXT-7).
- soft [my choice]: A question is a blocked session asking Fela something, a decision a session has prepared, or a person asking Fela in Slack, Linear or GitHub. The step gets a "question for you" chip and +20 in its score, the weight of high priority. Questions are never held back by the NEXT-6 rule, since an asking session is already blocked.
- firm [my choice]: The +20 sits on the step, not on the item's priority. An earlier version set the item to high priority, which overwrote a field Fela controls and kept the item high after the question was answered.
- soft [my choice]: Blocked sessions that no step covers yet are listed under "Sessions waiting, not prepared yet", so Fela sees them before a sweep turns them into steps. This trades a little of NEXT-2's strictness for VIEW-1: these are shown, not ranked.

## Ranking

- firm: The queue trades off the factors Fela named: high priority, this week's goal, last week's goal, a quick action that unblocks, a quick decision, recent work, close to completion, blocks others, recently created or pinged, and other reasons (RANK-1 to RANK-11).
- firm [my choice]: Three parts. The sweep judges a `score` (0–100) and `reasons` from the factors, Fela's guidance and their feedback. At request time the server adds the item's priority and goal, and a recency bonus from `touched_at` and `pinged_at`. Priority and goal are fields Fela edits on the page, so they live in the server: a change moves the item's steps at once instead of at the next sweep.
- soft [my choice]: The score table in the skill: start at 30; question for Fela +20, one quick action unblocks it +15, quick decision +10, blocks others +15, last step before shipping +10, PR assigned to Fela +10, other reasons up to +10. The server's item part: high priority +20, low priority −15, this week's goal +20, last week's goal +10. The numbers are a starting point; Fela's guidance overrides them.
- soft [my choice]: Recency adds at most +10 for Fela's own work (falling to 0 over 24 hours) and +10 for a ping (over 12 hours). Fela said "ideally minutes or hours", so the bonus fades within a day, and it is capped so a fresh item cannot outrank a weekly goal on recency alone.
- soft [my choice]: `touched_at` is the latest of Fela's typed prompts in the item's sessions and Fela's Cockpit messages about the item. The sweep reads the prompts from the transcripts, so a prompt Fela types between sweeps counts only at the next sweep; the bonus fades live, but its input is as fresh as the last sweep or Cockpit message. Reading the transcripts on every page load would make "fresh in my mind" live; it is not built.
- soft [my choice]: "Other reasons" (RANK-11) are a due date within two days, someone waiting for days, and an assigned PR. Each shows as a reason chip, so Fela can see and correct it.
- firm: Every factor that raised a step shows as a chip, and the rank breakdown is in a tooltip, so Fela can tell why a step is where it is.

## Focus, control and overview

- firm: Reducing friction and keeping Fela focused is the most important requirement (FOCUS-1). The page opens on one large "Next up" card, and the header shows only what needs Fela or is running now.
- firm: Fela can give feedback and strongly steer the ranking (CONTROL-1, CONTROL-2). They have: pin and reorder pins, raise and lower, snooze, done and dismiss, feedback on any step, general feedback, a free-text guidance box that every sweep reads, and item priority, goal and blocks.
- soft [my choice]: Every step action shows a toast with Undo, and "Closed in the last day" lists closed steps and archived items with Reopen and Unarchive. A misclick costs one click to repair, so the controls can stay one click each without confirmations.
- firm [my choice]: The page never replaces text Fela is typing. A refresh skips the section that holds their cursor, every draft is kept until it is sent, and the keyboard shortcuts for done, dismiss and snooze are ignored while the step has an unsent draft. The review found several ways a refresh wiped a half-written reply or let a shortcut close a step Fela was answering.
- firm: Fela can hand a step to an agent, and it stays out of their way until the agent has dealt with it (CONTROL-3): "there should be an option to send to an agent and deprioritize until it's managed again". Each step's composer has "Send and hand off" next to Send. The step leaves Fela's four places, the strongest ready-next step takes its place, and the step waits under "With agents" with what Fela wrote and Take back.
- soft [my choice]: A handed-off step comes back when the agent returns it or Fela takes it back, and the agent closes it when nothing is left for Fela. Only the agent knows when the step is "managed again"; a timer would bring back steps still being worked on. The sweep leaves handed-off steps alone, except one whose session went idle without closing or returning it: that session is asked to finish it, and a step whose session is gone is returned.
- soft [my choice]: An agent that still needs Fela rewrites the step as the decision they must make before it returns it, so the step they get back meets the writing rules (NEXT-9) instead of repeating their own instruction.
- soft: The page feedback of 13:45:04 ("there should be a way so I can link specific items to you") asks the same for items. Only steps can be handed off, because only steps sit in Fela's queue. An item reaches an agent through the item's composer under All work, or through feedback mode pointed at the item.
- soft [my choice]: Guidance is free text rather than editable weights. Fela writes "this week Groom work beats reviews" instead of tuning numbers, and the sweep applies it. Weights would be more precise and less natural to use.
- soft [my choice]: The page keeps the order it showed until Fela acts, the tab comes back into view, or they click "re-sort". New steps join at the end with a "new" chip. A list that reorders while they read breaks focus.
- firm: An overview at any time: all work by ball holder, the live sessions, this week's goals and recent messages, on one page (VIEW-1).
- firm: The UI was checked in screenshots at desktop and phone widths and polished until rows were clean and nothing was clipped (UI-1).
- soft [my choice]: One accent color, amber, marks what waits on Fela. Stages use quiet tints, goals teal, blocks pink, and red only for failures (UI-2). The review stage is indigo: an amber review chip read as waiting on Fela when most reviews wait on bots or people.

## Messages to agents

- firm: Fela writes in Cockpit and the message reaches the right agent within seconds (MSG-1).
- firm [my choice]: The server delivers messages itself instead of through a relay session or a mod (MSG-2 offered both). A live session gets the message on its socket; a stopped one is resumed with `claude --bg --resume`; a new session starts with `claude --bg`. This needs no model turn per message and has no relay that can be down. It was verified on the devbox on 2026-10-04.
- soft [my choice]: Every composer has a target chosen before sending: the step's session, the item's session, a session, or a new session in a checkout. There is no "find the right agent for me" router. A router session could take untargeted messages, at the cost of a model turn each. Open question.
- firm [my choice]: Cockpit never retries a failed message on its own; a retry could deliver twice. Fela sees the error and a Retry button. Cockpit claims a message before sending it, so two clicks on Retry deliver once.
- firm [my choice]: When Cockpit cannot tell whether a message arrived (a resumed session that never shows up, a `claude --bg` that timed out), it marks the message failed with "Delivery uncertain: … Check the session before retrying." A plain "failed" would invite a retry that delivers twice; "sent" would hide a lost message.
- firm: Each message starts with "Message from Fela via Cockpit:" so the receiving agent knows where it came from. An agent's message starts with "Message from agent <name> via Cockpit (another agent, not Fela):".
- soft [my choice]: A message about a step ends with a short block naming the step, its item and what the step asked, so the receiving session knows which question the answer is for. A new session also gets the step's body and the item's links, since it knows nothing about the item.

## Permissions

- firm: Fela approves blocked tool calls and adds permissions from Cockpit (PERM-1, PERM-2), asked at 12:43:44 together with API-2.
- firm: Two Claude Code hooks report the calls. `PermissionDenied` fires when the auto-mode check blocks a call; the hook posts it and returns. `PermissionRequest` fires when a session is about to show a permission dialog; the dialog shows while the hook runs, the hook waits for Fela's answer on Cockpit, and the first answer counts, from the terminal or from Cockpit. Verified with real dialogs on Claude Code 2.1.289 on 2026-10-04: an allow on Cockpit closed the dialog and the command ran; an answer in the terminal settled the request within 2 seconds.
- firm: Cockpit cannot re-run a call the auto-mode check blocked; only the session can call again. So allowing a blocked call means adding a rule that covers it, and Cockpit then messages the session to retry. The card suggests the narrowest rule it can derive (the first command and its subcommand, a domain, a directory), and Fela can edit it before allowing.
- soft [my choice]: A waiting dialog can be allowed once without a rule. A blocked call always needs a tool rule or an auto-mode sentence, because nothing else lets it run again.
- soft [my choice]: The hook for a waiting dialog gives up after 25 minutes and leaves the dialog to the session, and the request leaves the page. Its timeout in the settings is 30 minutes, after which Claude Code would stop it.
- firm: Rules go into `~/.claude/settings.json`. Running sessions reload that file on their own, so a rule added on Cockpit applies at once.
- firm: MSG-3 (a Cockpit message carries the same authority as Fela typing in the session). A resumed or new session gets the message as Fela's own prompt, so it already does. A live session gets it on its socket, and Claude Code treats socket messages as another session's words, never as Fela's consent; no setting changes that (checked on 2.1.289). Two ways remain for a live session: rules added through PERM-1 and PERM-2, which work now, or stopping the session and resuming it with the message as its prompt, which ends whatever the session was doing. Nothing is built for the second; Fela decides.

## Tracking

- firm: Cockpit tracks what happens so recurring patterns show and Cockpit improves fast (TRACK-1).
- soft: Fela did not say what the tracking covers. It was asked in the same message as "subagents do extra reviews / they can be posted but not sure how", so it covers two things: how well Cockpit serves Fela day to day, and what reviews of Cockpit find.
- soft [my choice]: Cockpit logs an event for every step outcome (created, done, dismissed, withdrawn, reopened, raised, lowered, pinned, snoozed), every message sent or failed, every piece of feedback and every sweep, in the same transaction as the write. A pattern is anything that happens 3 or more times in the window, such as three `review` steps dismissed in a week or three messages failing with the same error. Three is the smallest count that is more than a coincidence.
- soft [my choice]: Three readers use the summary: the page's Patterns panel (14 days), `cockpit patterns`, and the sweep, which turns each repeat into an improvement step on `note:cockpit-improvements`. Repeats reach Fela as steps they can act on, not as a dashboard they have to visit.
- soft [my choice]: Review findings are logged in `docs/REVIEWS.md`: one row per finding with the reviewer, area, category, severity and outcome (fixed in a commit, declined with a reason, or open as a Cockpit step), and a list of the categories that recur. Findings that need Fela's decision are posted as high-priority steps on Cockpit. This is the reading of "they can be posted but not sure how".
- firm: The first whole-app review ran on 2026-10-04: five Claude reviewers (security, core logic, page, delivery, fit with the spec and skill) and Codex. They reported 86 findings; several bugs were found by two or three reviewers on their own, such as the Retry race.

## Agents-view mod

- firm: MOD-1 asks whether part of Cockpit can live in Claude Code's agents view. It cannot: the mod API has no hook into the `claude agents` list, and a test on 2026-10-04 showed that a mod's band and status entry render in a plain session but not in `claude agents`.
- idea: A mod could show a one-line Cockpit band above the prompt inside every session ("Cockpit: 3 for you · next: …"). Nothing is built; it is a question for Fela.

## Feedback tool

- firm: The feedback tool is the living spec: what Fela asks for, with their exact words and the lowest strength they support, kept apart from what agents decided (FEEDBACK-1, explained by Fela on 2026-10-04 11:28). SPEC.md and REASONING.md are that tool for Cockpit.
- firm: Feedback on Cockpit takes one click and works on any part of the page (FEEDBACK-2, FEEDBACK-3). Fela did not find the box at the bottom of the page ("also I don't see the easy way to give feedback to the kockpit", 13:44:15) and asked for "a mode where I can select any item" (13:44:39). The header's Feedback button (or `f`) starts feedback mode: the part under the pointer is outlined, a click picks it instead of acting on it, and the comment is stored with where the part is and what it says.
- soft [my choice]: A pick is one of a fixed list of parts (a button, link, chip, count, heading, paragraph, row, card or section), with Wider for the part around it. Free rectangles or pixel positions would carry no meaning for the agent that reads the feedback; a named part with its text does.
- soft [my choice]: Feedback Fela writes on the page about Cockpit itself (what it shows, how it ranks, how steps read) is a requirement. The sweep applies it at once and records it in SPEC.md, with Fela's words as Evidence, and in this document. Feedback about one step stays with that step.

## Name

- firm: The tool is called Cockpit (NAME-1). Fela picked it from the name list at 12:47 ("how do I enable cockpit sounds cool"). Until then it was called Desk, for everything on Fela's desk, not only sessions.

## This spec

- firm: SPEC.md keeps what Fela asked for, with their exact words and the lowest strength the words support, separate from what agents decided. This document holds the reasoning (SPEC-1 to SPEC-6).
- soft [my choice]: The spec is Markdown in the repo rather than stored inside Cockpit, as the plan first proposed. A file is versioned with the code and any agent can read it.
- firm: Cockpit shows the spec on its own page, `/spec`, linked from the board's header, where Fela comments on any part, edits any part, or edits the whole file (SPEC-7, SPEC-9). A separate page keeps the board about Fela's work; the spec is about the tool.
- firm [my choice]: The Cockpit server is the only writer of the spec file. Fela's edits and agents' edits (`cockpit spec edit` and `cockpit spec put`) go through it, one at a time, and each is committed on its own to the branch Cockpit is built from. One writer stops two editors from overwriting each other, and one commit per edit keeps every change visible in `git log`. A failed commit keeps the edit, says so on the page, and logs an error.
- soft [my choice]: A part is a heading, a paragraph, a list item or a table row, the units Fela reads. An edit to a part sends the part's text as they saw it and saves only if that text appears exactly once, unchanged, so an agent editing another part meanwhile does not block Fela. Edit all checks the whole file's version, keeps their draft on a conflict, and offers to save over the newer changes.
- soft [my choice]: Fela's edits on the page are logged automatically: a change-log line naming what changed and a note in the row's Last change. They should not have to keep the log themselves (SPEC-5 asks that every change is recorded). Agents keep writing their own lines, which say why.
- soft [my choice]: Comments are stored as Cockpit feedback that points at the part (`spec:<ID>` for a row) and keeps the text Fela commented on. They show under their part until an agent records them in the spec and marks them read. A comment whose part has since changed or gone is listed at the top of the page instead of being lost.
- soft: SPEC-8 depends on agents. The `cockpit` skill tells every agent that hears Fela say something about Cockpit to record Fela's words with `cockpit spec`, and the sweep folds in comments from the page. Feedback and spec comments wake the sweeper within minutes (SWEEP-3).
