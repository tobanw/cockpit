# Cockpit — living spec

What Fela asked for, how strongly, and what is built. A new agent should be able to rebuild the tool from this file alone. The reasoning behind each area lives in `docs/REASONING.md`.

Fela named the tool Cockpit on 2026-10-04 (NAME-1); it was called Desk until then.

## How to read this

One row per requirement.

- **ID**: `AREA-n`, stable. IDs are never reused.
- **Origin**: "User" (asked in so many words), "User (pain)" (complained; the fix was inferred), "Agent" (no signal from the user).
- **Strength**: Must (repeated, emphatic, or its absence broke his day), Should (asked once, clearly), Could (passing wish), Agent default (no signal; safe to change or cut), Cut? (the user wants it gone).
- **Status**: Live, In build, Not done, Dropped.
- **Evidence**: Fela's exact words with date and time (UTC), typos included. Never paraphrased.
- **Last change**: what changed and who changed it.

Rules: no invented requirements; the lowest strength the evidence supports; Fela's strength changes and comments always win; every change is recorded; dropped items stay, marked Dropped with a reason; when a feature ships, its status and its reasoning change together.

## Requirements

### Access

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ACCESS-1 | Cockpit is a web tool Fela opens in his browser. | User | Should | Live | 2026-10-04 09:33:24 "it should be a web tool I can access locally" | 2026-10-04 created; 2026-10-04 status In build: deployed, sign-in waits on the redirect URI (Claude); 2026-10-04 status Live: Fela signed in at 13:23:51 after adding the redirect URI (Claude) | Served at https://cockpit.34-74-51-185.sslip.io. |
| ACCESS-2 | Only fela@keeper.ai can sign in, through Google OAuth. | User | Could | Live | 2026-10-04 09:33:24 "(maybe just if I login with fela@keeper.ai through oauth seems simplest)" | 2026-10-04 created; 2026-10-04 status In build: deployed, sign-in waits on the redirect URI (Claude); 2026-10-04 status Live: Fela signed in at 13:23:51; other accounts are refused (Claude) | Only fela@keeper.ai is admitted; the server checks the verified email on every sign-in. |
| ACCESS-3 | Reaching Cockpit needs no Tailscale; it is published the way the your-type app on the devbox is. | User | Should | Live | 2026-10-04 09:45:04 "tailscale ideally should not be needed you can do it however the your type app is doing it" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) | The your-type app serves a public HTTPS name through Caddy and checks the Google sign-in itself. |

### Scope

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SCOPE-1 | Cockpit lets Fela manage all his agent sessions. | User | Should | Live | 2026-10-04 09:33:24 "I want to create a tool that allows me to manage all the session" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| SCOPE-2 | Cockpit covers tasks beyond agent sessions. | User | Should | Live | 2026-10-04 09:47:30 "it should include more tasks than that" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| SCOPE-3 | Cockpit includes Slack messages Fela should answer, Linear comments, and similar items. | User | Should | Live | 2026-10-04 09:45:53 "Oh and it should include things like slack messages I should answer & linear comments and such" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) | Slack and Linear enter Cockpit through the sweep; there is no live inbox. |

### State

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| STATE-1 | Each task or session shows its state: in planning; in dev, staging or prod; in review; waiting for review by other local agents, by IG-11 or a similar bot, or by other people. | User | Should | Live | 2026-10-04 09:38:27 "state is what the different tasks / sessions are working on categories weather they are still in planning already in dev / staging / prod in review waiting for review by other local agents or by ig-11 etc, or other people" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| STATE-2 | Cockpit shows which tasks are high priority. | User | Should | Live | 2026-10-04 09:38:27 "also it should include tasks that are high priority" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| STATE-3 | Cockpit shows whether something is Fela's goal. | User | Should | Live | 2026-10-04 09:38:27 "It should include if something is my goal" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| STATE-4 | Cockpit shows whether something blocks other people's goals. | User | Should | Live | 2026-10-04 09:38:27 "It should include if something is blocking other peoples goal" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |

### Agent API and sweep

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| API-1 | Agents working in the Claude Code CLI can change Cockpit's state through an API. | User | Should | Live | 2026-10-04 09:38:27 "an api so that here in claude code cli you can modify the state" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| SWEEP-1 | A skill tells agents how to update Cockpit: check all sessions and prepare next steps for Fela. | User | Should | Live | 2026-10-04 09:38:27 "We also want a skill on how to update it: basically it should check through all sessions and prepare next steps fro me" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| API-2 | Agents may share any information on Cockpit at any time, not only in a sweep or when they need Fela. | User | Should | Live | 2026-10-04 12:43:44 "ALso one think I would like to say is that you can share any information any time to the desk, let's make sure that if you get any rejections they can be approved from there and additional permissions can be added from there" | 2026-10-04 created (Claude); 2026-10-04 status Live: skill published (keeper-agents 21cb0a2f) (Claude) | The `cockpit` skill tells every session to put what Fela would want to know on its item whenever it knows it, not only in a sweep or when it needs him. Steps stay limited by NEXT-2 and NEXT-8. |
| SESSION-1 | Each step belongs to an agent session, which does the work and checks that it works as expected before it calls the step ready. | User | Should | Not done | 2026-10-04 13:59:25 "Ideally each point is related to a session that should defaul tto opus xhigh, and write and makes sure things work as expected before saying ready" | 2026-10-04 created (Claude) | Overlaps NEXT-2, which asks that a step appear only when it is really ready; SESSION-1 says who makes it ready. |
| SESSION-2 | A session started for a step runs Opus at xhigh effort unless chosen otherwise. | User | Should | Not done | 2026-10-04 13:59:25 "Ideally each point is related to a session that should defaul tto opus xhigh, and write and makes sure things work as expected before saying ready" | 2026-10-04 created (Claude) |  |
| SWEEP-2 | Only the sessions behind the top-priority steps are asked to make their steps ready. | User | Should | Not done | 2026-10-04 13:59:25 "and only the most top priority sessions will be asked to make themselves ready" | 2026-10-04 created (Claude) |  |
| SWEEP-3 | One sweeper session reads the state the sessions report and decides what has priority, and decides again after any change, any finished task, or any agent's request. | User | Should | Not done | 2026-10-04 13:59:25 "and after reading this final state the sweeper session decides what is priority, after any change or tasks completed or AI message requested" | 2026-10-04 created (Claude) |  |

### Next steps

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NEXT-1 | Cockpit has a next-steps section. | User | Should | Live | 2026-10-04 09:38:27 "SO it should have a next steps section." | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| NEXT-2 | A step appears only when it is really ready for Fela's input: all PR comments are answered, except those that cannot be answered without him. | User | Must | In build | 2026-10-04 09:38:27 "Each step should be there only if it is really ready for my input, all PR comments answered (unless it cannot really without me)"; 2026-10-04 13:48:44 "Also this absolutely didn't sound ready for me to review:" (followed by a step that listed a merge conflict and a failing CI test on his PR); 2026-10-04 13:52:10 "I want to stress that the ones that are ready for me should be really ready, and in super good state, and max 3 or 4.." | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude); 2026-10-04 strength Should → Must: Fela stressed it at 13:52:10; status Live → In build: the board held steps that were not ready (Claude) | Built in the skill: a step goes on Cockpit only after all agent work is finished (no conflicts with the base branch, CI passing on the latest commit, every thread an agent can answer answered, drafts written, analysis newer than the latest change), and Fela's part is only what needs him. Becomes Live once a sweep has re-checked the board under these rules. |
| NEXT-3 | Each step is written in a very good, easy-to-understand style and carries the context it needs. | User | Should | Live | 2026-10-04 09:38:27 "things written in a very good easy to understand writing style with required context" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| NEXT-4 | Each step can have collapsed sections with further context. | User | Should | Live | 2026-10-04 09:38:27 "optional collapsed sections for further context" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| NEXT-5 | Each step links to everything relevant. | User | Should | Live | 2026-10-04 09:38:27 "links with anything relevant etc." | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| NEXT-6 | Preparing next steps always starts with three or four properly prepared steps, because things might change after them; beyond those, a step is prepared only when nothing is likely to conflict with it, such as a new merge conflict. | User | Must | Live | 2026-10-04 11:14:12 "One thing that is important is to always start with 3 or four next steps that are properly prepared as things might change after, and otherwise just prepare steps if it's likely nothing will conflcit with them (new merge conflicts might happen etc)" | 2026-10-04 created; 2026-10-04 comment (Claude); 2026-10-04 status Live: skill published (keeper-agents 0103e26d) and server deployed (Claude); 2026-10-04 comment (Claude) | Written into the `cockpit` skill's sweep: three or four steps are re-checked or prepared and put on Cockpit before the full collection, and steps below them are held back while a step above them or moving state is likely to change them. Since NEXT-8 (13:52:10) the queue holds at most four steps, so no steps are prepared beyond the first three or four; the hold-back rule still applies to those four. See Trade-offs. |
| NEXT-7 | Questions to Fela appear as high-priority items. | User | Should | Live | 2026-10-04 11:21:38 "also questions to me should appear as high priority items" | 2026-10-04 created; 2026-10-04 comment (Claude); 2026-10-04 status Live: skill published (keeper-agents 0103e26d) and server deployed (Claude) | Built on the step: a question to Fela gets the "question for you" chip and +20 on its score, the same weight as high priority. The item's priority stays Fela's to set. |
| NEXT-8 | Fela sees at most three or four steps that are ready for him at a time. | User | Must | In build | 2026-10-04 13:52:10 "I want to stress that the ones that are ready for me should be really ready, and in super good state, and max 3 or 4.." | 2026-10-04 created; 2026-10-04 status In build: server limit deployed and skill published (keeper-agents 21cb0a2f) (Claude) | Built: the server refuses a fifth open, unsnoozed step from an agent ("queue full"); Fela's own reopen and snooze are not limited. The sweep fills the queue up to four with the strongest ready candidates; a ready item beyond the four says "Ready for you:" in its summary. Becomes Live once a sweep has brought the board down to four. |
| NEXT-9 | Each step says whose work it is and what it is about, in plain words without jargon. | User (pain) | Must | In build | 2026-10-04 13:48:06 "a lot of info is missing in the descriptions like is it my PR what are we even talking about a lot of jargon etc, we need stricter better writing"; 2026-10-04 13:49:56 "They are all very bad basically" | 2026-10-04 created; 2026-10-04 status In build: skill published (keeper-agents 21cb0a2f) and server checks deployed (Claude) | Built in the skill: the ask names the action, the thing in plain words and whose it is; the body has four parts (What it is, Ready, Your part, After); identifiers live in the collapsed details; before/after examples from the 2026-10-04 board; a subagent with no context reads each step as Fela before it goes on. The server refuses an ask over 120 characters, a why over 160, a body over 1,000, and commit hashes or session ids in them. Becomes Live once a sweep has rewritten the board. |

### Ranking

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RANK-1 | Cockpit decides efficiently which step to show first, trading off the factors in RANK-2 to RANK-11. | User | Should | Live | 2026-10-04 09:38:27 "IT should be efficient in deciding what to show me as next step with highest priority, it should trade off things like:" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-2 | Factor: the task seems high priority in general. | User | Should | Live | 2026-10-04 09:38:27 "- seems high priority task in general" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-3 | Factor: it is part of Fela's weekly goal. | User | Should | Live | 2026-10-04 09:38:27 "- is part of my weekly goal" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-4 | Factor: it was part of his previous weekly goal. | User | Should | Live | 2026-10-04 09:41:50 "- was part of my previous weekly goal" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-5 | Factor: it is blocked and likely needs only a very quick action from him. | User | Should | Live | 2026-10-04 09:41:50 "- is quickl and likely just requires a very quick action from me because it's blocked" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-6 | Factor: it is probably a quick decision. | User | Should | Live | 2026-10-04 09:41:50 "_ probably a quick decision" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-7 | Factor: he worked on it recently, ideally minutes or hours ago, so it is still fresh in his mind. | User | Should | Live | 2026-10-04 09:41:50 "- I worked on it recently (ideally minutes or hours) so it's still fresh in my mind" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-8 | Factor: it is close to completion, so he can get it out of mind. | User | Should | Live | 2026-10-04 09:41:50 "- it's close to completion so I can get it out of mind" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-9 | Factor: it blocks others. | User | Should | Live | 2026-10-04 09:41:50 "- it is blocking others" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-10 | Factor: someone created it or pinged him recently, especially minutes or hours ago. | User | Should | Live | 2026-10-04 09:41:50 "- they recently created it or pinged me (minutes or hours especially)" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| RANK-11 | Factor: other reasons the building agent can think of. | User | Could | Live | 2026-10-04 09:41:50 " probably other reasons that you can think of" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) | The agent added: a due date within two days, someone waiting for days, a PR assigned to Fela. |

### Focus, control and overview

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FOCUS-1 | Cockpit reduces friction and helps Fela stay focused on what matters. | User | Must | Live | 2026-10-04 09:42:30 "The most important things is it should reduce friction help me stay focused on what matters"; 2026-10-04 13:48:44 "We should put a lot more effort into actually reducing friction" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude); 2026-10-04 evidence and comment added (Claude) | Named as the most important thing. After 13:48:44 the skill makes agents do the mechanics (marking PRs ready, starting sessions, re-running CI, merging the base branch, drafting messages), puts small cleanups in one step, and lets the agent take a choice whose recommended option blocks nothing, noted in the step's details. |
| CONTROL-1 | Cockpit is flexible: Fela can give it more feedback. | User | Must | Live | 2026-10-04 09:42:30 "but also be flexible and I should be able to give it more feedback" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) | Same sentence as FOCUS-1. |
| CONTROL-2 | Fela can strongly influence what Cockpit prioritizes. | User | Must | Live | 2026-10-04 09:42:30 "or influence a lot what it prioritizes" | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 comment (Claude) | Same sentence as FOCUS-1. The server enforces Fela's controls: only he can reopen, pin, move, raise, lower or snooze a step, save guidance, give feedback or press Sweep now, and agent writes keep the priority, goal, blocks and archived values he set. |
| CONTROL-3 | Fela can hand a step to an agent, and the step drops out of his way until the agent has dealt with it. | User | Should | Not done | 2026-10-04 13:46:00 "there should be an option to send to an agent and deprioritize until it's managed again" | 2026-10-04 created (Claude) |  |
| VIEW-1 | Fela can get a good overview of things at any time. | User | Should | Live | 2026-10-04 09:42:30 "It should be easy for me to get a good overview of things at any time" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| UI-1 | The UI looks clean and great. | User | Should | Live | 2026-10-04 09:38:27 "Take screenshots to make sure UI looks clean and great" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| UI-2 | Colors and sections are used wisely. | User | Should | Live | 2026-10-04 09:38:27 "Use colors and sections wisely" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |

### Messages to agents

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MSG-1 | Fela can write in Cockpit directly, and his message soon reaches the correct agent. | User | Should | Live | 2026-10-04 09:41:50 "I should be able to write there directly and it should be soon send to the correct agent" | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| MSG-2 | Delivery may run through a mod, or through an agent that listens and forwards, such as an always-on session with its own skill. | User | Could | Not done | 2026-10-04 09:41:50 "(maybe this will be a mod or an agent listening and then sending it to the relevant parts, this could be an always on session that uses a specific skill)" | 2026-10-04 created; 2026-10-04 comment: delivery built in the server instead (Claude) | The Cockpit server delivers messages itself, so no mod or listening session is needed for targeted messages. A listening session could route untargeted messages; question open for Fela. |
| MOD-1 | Part of Cockpit may be built into Claude Code's main agents view through a mod. | User | Could | Not done | 2026-10-04 09:44:25 "also check the recent claude mod, maybe we can mod the main agents view to me in part integrated into this system" | 2026-10-04 created; 2026-10-04 comment (Claude) | Tested 2026-10-04: a mod's band and status entry render in a plain session but not in `claude agents`, and the mod API has no hook into that list. A band inside each session is possible; nothing is built. |
| MSG-3 | A message Fela sends from Cockpit carries the same authority as a message he types in the session. | User | Should | Not done | 2026-10-04 12:44:04 "and basically authoritic from messages there should have the same authority as messages I write here" | 2026-10-04 created (Claude) | Today a message into a live session arrives through its socket as a message from another session, which the session trusts less than Fela's own input; a resumed or new session receives it as Fela's input. |

### Permissions

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| PERM-1 | When a session's tool call is rejected or waits for permission, Fela can approve it from Cockpit. | User | Should | Not done | 2026-10-04 12:43:44 "ALso one think I would like to say is that you can share any information any time to the desk, let's make sure that if you get any rejections they can be approved from there and additional permissions can be added from there" | 2026-10-04 created (Claude) |  |
| PERM-2 | Fela can add permissions from Cockpit. | User | Should | Not done | 2026-10-04 12:43:44 "ALso one think I would like to say is that you can share any information any time to the desk, let's make sure that if you get any rejections they can be approved from there and additional permissions can be added from there" | 2026-10-04 created (Claude) |  |

### Feedback tool

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FEEDBACK-1 | Feedback is kept in the living spec described by SPEC-1 to SPEC-5: what Fela asks for, separate from what agents decided. | User | Should | Live | 2026-10-04 09:33:24 "And a tool for feedback like also another agent did:"; 2026-10-04 11:28:40 the living-spec instructions of 09:33:24 pasted again, followed by "This is what I meant for feedback" | 2026-10-04 created; 2026-10-04 requirement rewritten from Fela's 11:28 explanation, strength Could → Should, status Not done → Live: SPEC.md and REASONING.md follow these rules (Claude) |  |
| FEEDBACK-2 | Giving feedback on Cockpit itself is easy and visible on the page. | User (pain) | Should | Not done | 2026-10-04 13:44:15 "also I don't see the easy way to give feedback to the kockpit" | 2026-10-04 created (Claude) | A feedback box existed at the bottom of the page; Fela did not find it. |
| FEEDBACK-3 | A feedback mode lets Fela select any element on the page and comment on it. | User | Should | Not done | 2026-10-04 13:44:39 "for feedback it hsould have a mode where I can select any item" | 2026-10-04 created (Claude) |  |

### Tracking

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TRACK-1 | Cockpit has good tracking, so recurring patterns are visible and things improve fast. | User | Should | Live | 2026-10-04 11:16:58 "add good tracking so that we can see recurrent patterns and improve fast" | 2026-10-04 created; 2026-10-04 comment (Claude); 2026-10-04 status Live: skill published (keeper-agents 0103e26d) and server deployed (Claude) | Sent together with "hase subagents do extra reviews / they can be posted but not sure how", which Fela then explained at 11:21:21 as "subagent review thewhole app I mean right now the desk app". What the tracking covers is not stated. Built: Cockpit logs every step outcome, message, piece of feedback and sweep; `cockpit patterns`, the page's Patterns panel and each sweep list what repeated 3 or more times in the last 14 days; review findings and their outcomes are logged in `docs/REVIEWS.md`. |

### Name

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NAME-1 | The tool gets a new name that reflects that it covers more than agent sessions; "session board" does not. | User | Should | Live | 2026-10-04 09:47:30 "session board is maybe not a good name as it should include more tasks than that"; 2026-10-04 09:48:45 "maybe work board? priority something think of more names"; 2026-10-04 12:43:44 "we should also rename it suggest names"; 2026-10-04 12:47:03 "how do I enable cockpit sounds cool" | 2026-10-04 created; 2026-10-04 comment (Claude); 2026-10-04 strength Could → Should and requirement reworded: Fela asked to rename it (Claude); 2026-10-04 status Live: renamed Cockpit (Claude) | Fela picked Cockpit from the 11:11 name list. Renamed: the code, the CLI (`desk` stays as an alias for sessions that learned the old name), the service, the data folders, the skill and the web address; the old address redirects to the new one. |

### This spec

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SPEC-1 | The project keeps a living spec of what Fela asked for and how strongly, separate from what agents decided, complete enough that a new agent could rebuild the tool from it. | User | Must | Live | 2026-10-04 09:33:24 "A spec with what I requested and how important." … "the idea of a spec is it should be able to recreate the highe level requirements for recreating the tool, that a much smarter agent should be able to just use to build exactly what I want."; 2026-10-04 11:28:40 "Keep a living spec for this project that separates what the user asked for from what agents decided." | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 strength Should → Must: Fela sent the instructions again at 11:28:40 (Claude) |  |
| SPEC-2 | The spec has one row per requirement with ID, one-sentence text, origin, strength, status, evidence, last change and comments, using the legend in "How to read this". | User | Must | Live | 2026-10-04 09:33:24 "One row per requirement: ID (AREA-n, stable), one-sentence text, Origin, Strength, Status, Evidence, last change note (what changed, who), comments."; the same words again 2026-10-04 11:28:40 | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 strength Should → Must: Fela sent the instructions again at 11:28:40 (Claude) |  |
| SPEC-3 | The spec has the sections "How to read this", "Open pain points" (dated), "Agent-invented things worth questioning" and "Trade-offs" (both sides stated; Fela decides). | User | Must | Live | 2026-10-04 09:33:24 "Extra sections: "How to read this" (this legend), "Open pain points" (dated), "Agent-invented things worth questioning", "Trade-offs" (where two asks conflict; state both sides, the user decides)."; the same words again 2026-10-04 11:28:40 | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 strength Should → Must: Fela sent the instructions again at 11:28:40 (Claude) |  |
| SPEC-4 | A second, prose document holds the reasoning per area; each statement is tagged firm, soft or idea, agent decisions are marked [my choice], and it pushes back where a requirement conflicts with a better trade-off. | User | Must | Live | 2026-10-04 09:33:24 "Keep a second, prose document with the reasoning per area. Tag each statement firm / soft / idea, and mark agent decisions as [my choice]. Push back when a requirement conflicts with a better trade-off."; the same words again 2026-10-04 11:28:40 | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 strength Should → Must: Fela sent the instructions again at 11:28:40 (Claude) |  |
| SPEC-5 | The spec follows the rules listed under "How to read this". | User | Must | Live | 2026-10-04 09:33:24 "Rules: never invent requirements; never inflate strength, pick the lowest the evidence supports; the user's strength changes and comments always win; record every change; retire items as Dropped with a reason instead of deleting them; when a feature ships, update the status and the reasoning together."; the same words again 2026-10-04 11:28:40 | 2026-10-04 created; 2026-10-04 status Live: built and deployed; 2026-10-04 strength Should → Must: Fela sent the instructions again at 11:28:40 (Claude) |  |
| SPEC-6 | Requirements describe the product as it should be, never edits to it; a removed feature becomes "there is no X" only when X would otherwise be natural to have; the spec carries no extra ideas from agents. | User | Should | Live | 2026-10-04 09:33:24 "SHould not include changes, if I say remove x, don't say "x should be removed" if x is quite specific, unless it would be natural to have x, then say "there should be no x", but think of it from a point of view of a new agent that never saw this project." … "So never add extra information, if you can think of it, the agent can think of it as well, so don't add you own idea." | 2026-10-04 created; 2026-10-04 status Live: built and deployed (Claude) |  |
| SPEC-7 | Cockpit shows the spec, and Fela can comment on it there. | User | Should | Live | 2026-10-04 13:59:25 "Also show the spec somewhere so I can comment on it" | 2026-10-04 created; 2026-10-04 status Live: the Spec page shows every heading, paragraph, list item and row with Comment and Edit (Claude) | A comment stays on the page under its part, marked "waiting for an agent" until an agent records it in the spec. |
| SPEC-8 | The spec stays up to date with everything Fela says about Cockpit. | User | Should | In build | 2026-10-04 13:59:25 "and we need to make sure to keep it up to date with everything I say" | 2026-10-04 created; 2026-10-04 status In build: the `cockpit` skill tells every agent to record Fela's words about Cockpit with `cockpit spec` (Claude) | Covers what he says in any session, in Cockpit messages and feedback, and in comments on the spec. Comments on the spec wait for the next sweep until the sweeper is woken by new feedback (SWEEP-3). |
| SPEC-9 | Fela can edit the whole spec or any part of it. | User | Should | Live | 2026-10-04 13:59:25 "and I should be able to edit and or edit parts of the spec" | 2026-10-04 created; 2026-10-04 status Live: Edit on each part and Edit all on the Spec page (Claude) | Each edit is committed on its own and noted in the change log and the row's Last change. |

## Open pain points

- 2026-10-04 09:47:30: the name "session board" undersells the tool, which covers more than sessions (NAME-1).
- 2026-10-04 11:14:30: sign-in fails with Google's "Error 400: redirect_uri_mismatch" (ACCESS-1, ACCESS-2); resolved 13:23:51, when Fela signed in.
- 2026-10-04 13:48–13:52: the steps on the board were unclear (no owner, internal shorthand, commit hashes and session ids), long, and not ready (his PR showed a merge conflict and a failing CI test), and there were 29 of them. "They are all very bad basically" (NEXT-2, NEXT-8, NEXT-9, FOCUS-1).

## Agent-invented things worth questioning

Each also appears in REASONING.md marked [my choice].

- Messages need a target: a step's session, an item's session, a chosen session, or a new session in a checkout. There is no "find the right agent" router.
- A sweep runs only when Fela presses "Sweep now" or asks an agent; there is no timer.
- The score table in the `cockpit` skill (start at 30; +20 question for Fela, +15 one quick action unblocks it, +10 quick decision, +15 blocks others, +10 last step before shipping, +10 PR assigned to Fela, up to +10 other reasons).
- The server's item bonus: +20 high priority, −15 low priority, +20 this week's goal, +10 last week's goal. It lives in the server so Fela's changes to an item move its steps at once.
- The recency bonus: up to +10 for Fela's own work, fading over 24 hours, and up to +10 for a ping, fading over 12 hours. Fela's own work is updated at each sweep and each Cockpit message, not live.
- Raise and Lower move a step by 15 points, at most 30 either way.
- The page keeps its order until Fela acts, returns to the tab, or clicks "re-sort"; new steps join at the end.
- Agents cannot take Fela's step actions (reopen, pin, move, raise, lower, snooze) and cannot overwrite the priority, goal, blocks or archived values he set; withdrawing a step that is no longer ready is an agent action.
- The sweep sends agent work to a session at most once per session per 6 hours.
- Clear agent work on an item with no session starts a new background session in the item's checkout, instead of a step asking Fela to start one.
- A sweep that writes nothing to Cockpit for 20 minutes counts as stopped, and Sweep now can start another; a sweep started from the page has 10 minutes to check in.
- Sweep rules in the `cockpit` skill: Fela's PRs idle for more than 3 weeks share one keep-or-close step; a session he typed in during the last 30 minutes gets no step and no message; a review over about 2,000 changed lines asks him to start a review session; Slack and Linear are read 3 days back; his assigned Linear tickets become items when in progress or serving a goal.
- Blocked sessions that no step covers yet are listed in their own section, unranked.
- Snooze presets: 1 hour, 4 hours, tomorrow 08:00, next Monday 08:00.
- Done items stay visible for 7 days; closed steps and archived items stay under "Closed in the last day" for 24 hours; daily database copies are kept for 14 days.
- Done, Dismiss, Snooze, Pin, Unpin, Raise and Lower each show a toast with Undo.
- Two pages, the board and the spec; there are no separate Priorities or Messages pages.
- The living spec is Markdown in the repo. Cockpit shows and edits that file and commits each edit, alone, to the branch Cockpit is built from; agents edit it through `cockpit spec` the same way.
- The stage "building" between planning and review.
- Amber is the only accent color and marks only what waits on Fela; the review stage is indigo; red appears only for failures.
- Tracking counts something as a pattern when it happens 3 or more times in the window; the page and the sweep look 14 days back.
- Review findings are logged in `docs/REVIEWS.md` with an outcome each; findings that need Fela become high-priority steps on Cockpit.
- [my choice] The text limits: ask 120 characters, why 160, body 1,000 (the skill aims for about 700), counted without link URLs, and no commit hashes or session ids outside the details. Numbers picked to fit the examples that meet NEXT-9.
- [my choice] The limit counts open, unsnoozed steps and binds agents only; Fela's reopen and snooze can take the queue above four.
- [my choice] The fresh-reader check: a subagent with no context answers whose, what, his action, what follows, unknown words and doubts for each step before it goes on Cockpit. It costs a subagent call per four steps.
- [my choice] An agent takes a choice whose recommended option blocks nothing and is easy to change later, and notes it in the step's details, instead of asking Fela.
- [my choice] An edit to one part of the spec saves only if that part is unchanged since Fela opened it, so edits elsewhere in the file do not block it. Edit all checks the whole file and offers to save over newer changes.
- [my choice] Fela's edits on the page get a change-log line and a note in the row's Last change automatically; agents write their own.
- [my choice] Comments on the spec are kept on Cockpit until an agent records them in the spec and marks them read; a comment whose part has changed since is shown at the top of the Spec page.

## Trade-offs

- **Readiness vs overview.** NEXT-2 wants a step only when it is really ready; FOCUS-1 and VIEW-1 want Fela to see what is going on without delay. Strict readiness keeps the queue short and every step actionable, but a blocked session can wait unseen until the sweep prepares it. Built: blocked sessions with no step are shown in their own section, unranked. Fela decides whether they belong there.
- **Recency vs what matters.** RANK-7 and RANK-10 favour fresh work; FOCUS-1 asks for focus on what matters. A large recency bonus keeps pulling Fela back to whatever he touched last. Built: the bonus is capped at +10 each and fades within a day. Fela decides whether recency should weigh more.
- **Control vs friction.** CONTROL-2 asks for strong influence; FOCUS-1 asks for less friction. Every control is one more thing on the screen. Built: pin, raise/lower, snooze, done/dismiss and a guidance text box, without editable weights. Fela decides whether he wants weights.
- **Fast delivery vs routing.** MSG-1 wants messages to reach the right agent soon; MSG-2 suggests a listening agent that routes them. Direct delivery is instant and needs no model turn, but Fela picks the target. A routing session could place untargeted messages, at the cost of a model turn and some delay per message. Fela decides whether to add one.
- **Moving work vs control.** FOCUS-1 asks for less friction and NEXT-2 sends agent work to agents first; CONTROL-2 asks that Fela steer. When an item has clear agent work but no session, starting one moves the work without him, but starts an agent he did not ask for. Built: the sweep starts a session in the item's checkout. Fela decides whether it should ask him first.
- **Four steps vs everything ready.** NEXT-6 let a sweep prepare steps beyond the first three or four when nothing was likely to conflict with them; NEXT-8 caps what Fela sees at three or four. Built: the cap of four. A ready item beyond it carries "Ready for you:" in its summary and gets a step when a place frees. Fela decides whether he wants those listed somewhere.

## Change log

- 2026-10-04: spec created from Fela's messages of 09:33–09:48 UTC (Claude, background session 648b8b37).
- 2026-10-04: NEXT-6, NEXT-7 and TRACK-1 added from Fela's messages of 11:14–11:21; FEEDBACK-1 rewritten and Live after his 11:28 explanation; SPEC-1 to SPEC-5 raised to Must because he sent them again; the sign-in error added to open pain points. (Claude, background session 648b8b37)
- 2026-10-04: statuses set after the build and deployment: 39 rows Live; ACCESS-1 and ACCESS-2 In build until the redirect URI is added; MSG-2, MOD-1, FEEDBACK-1 and NAME-1 Not done, with comments. Agent-invented things and trade-offs filled in. (Claude, background session 648b8b37)
- 2026-10-04: after the whole-app review (`docs/REVIEWS.md`): comments on NEXT-6, NEXT-7, CONTROL-2 and TRACK-1 say how each is built; agent-invented things updated (score table split between the skill and the server, Fela-only controls, 6 hours per session, new sessions for session-less agent work, the 20-minute sweep check, closed in the last day, undo toasts, the review stage color, pattern counting, review logging); the "moving work vs control" trade-off added. (Claude, background session 648b8b37)
- 2026-10-04: NEXT-6, NEXT-7 and TRACK-1 Live after the `desk` skill was published (keeper-agents 0103e26d) and the server was redeployed with migration 2. (Claude, background session 648b8b37)
- 2026-10-04: API-2, PERM-1, PERM-2 and MSG-3 added from Fela's messages of 12:43–12:44; NAME-1 raised to Should because he asked to rename the tool. (Claude, background session 648b8b37)
- 2026-10-04: NAME-1 In build: Fela picked Cockpit at 12:47; the code, CLI, service, docs and this spec are renamed from Desk, the web address and the skill wait for his approval. Fela's quotes and earlier change-log entries keep the old name. (Claude, background session 648b8b37)
- 2026-10-04: NAME-1 Live: with Fela's approval the web address moved to `cockpit.34-74-51-185.sslip.io` (the old one redirects) and the skill was renamed `cockpit`. (Claude, background session 648b8b37)
- 2026-10-04: NEXT-8 and NEXT-9 added and NEXT-2 raised to Must from Fela's messages of 13:48–13:52; NEXT-2 back to In build until a sweep re-checks the board; FOCUS-1 evidence added; NEXT-6 comment and a trade-off on the four-step cap; four agent choices listed; a pain point on the board of 13:48. API-2 Live with the skill (keeper-agents 21cb0a2f). ACCESS-1 and ACCESS-2 Live: Fela signed in at 13:23:51. (Claude, background session 648b8b37)
- 2026-10-04: CONTROL-3, FEEDBACK-2 and FEEDBACK-3 added from Fela's messages of 13:44–13:46; SESSION-1, SESSION-2, SWEEP-2, SWEEP-3 and SPEC-7 to SPEC-9 added from his message of 13:59:25. (Claude, background session 648b8b37)
- 2026-10-04: SPEC-7 and SPEC-9 Live with the Spec page (`/spec`) and `cockpit spec`; SPEC-8 In build with the skill rule; agent-invented things updated (two pages, the spec file edited through Cockpit, how edits are checked, logged and commented); the intro names `docs/REASONING.md` instead of a link the page cannot open. (Claude, background session 648b8b37)
