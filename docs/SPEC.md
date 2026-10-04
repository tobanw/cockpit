# Desk — living spec

What Fela asked for, how strongly, and what is built. A new agent should be able to rebuild the tool from this file alone. The reasoning behind each area lives in [REASONING.md](REASONING.md).

"Desk" is a working name (see NAME-1).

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
| ACCESS-1 | Desk is a web tool Fela opens in his browser. | User | Should | Not done | 2026-10-04 09:33:24 "it should be a web tool I can access locally" | 2026-10-04 created (Claude) | |
| ACCESS-2 | Only fela@keeper.ai can sign in, through Google OAuth. | User | Could | Not done | 2026-10-04 09:33:24 "(maybe just if I login with fela@keeper.ai through oauth seems simplest)" | 2026-10-04 created (Claude) | |
| ACCESS-3 | Reaching Desk needs no Tailscale; it is published the way the your-type app on the devbox is. | User | Should | Not done | 2026-10-04 09:45:04 "tailscale ideally should not be needed you can do it however the your type app is doing it" | 2026-10-04 created (Claude) | The your-type app serves a public HTTPS name through Caddy and checks the Google sign-in itself. |

### Scope

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SCOPE-1 | Desk lets Fela manage all his agent sessions. | User | Should | Not done | 2026-10-04 09:33:24 "I want to create a tool that allows me to manage all the session" | 2026-10-04 created (Claude) | |
| SCOPE-2 | Desk covers tasks beyond agent sessions. | User | Should | Not done | 2026-10-04 09:47:30 "it should include more tasks than that" | 2026-10-04 created (Claude) | |
| SCOPE-3 | Desk includes Slack messages Fela should answer, Linear comments, and similar items. | User | Should | Not done | 2026-10-04 09:45:53 "Oh and it should include things like slack messages I should answer & linear comments and such" | 2026-10-04 created (Claude) | |

### State

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| STATE-1 | Each task or session shows its state: in planning; in dev, staging or prod; in review; waiting for review by other local agents, by IG-11 or a similar bot, or by other people. | User | Should | Not done | 2026-10-04 09:38:27 "state is what the different tasks / sessions are working on categories weather they are still in planning already in dev / staging / prod in review waiting for review by other local agents or by ig-11 etc, or other people" | 2026-10-04 created (Claude) | |
| STATE-2 | Desk shows which tasks are high priority. | User | Should | Not done | 2026-10-04 09:38:27 "also it should include tasks that are high priority" | 2026-10-04 created (Claude) | |
| STATE-3 | Desk shows whether something is Fela's goal. | User | Should | Not done | 2026-10-04 09:38:27 "It should include if something is my goal" | 2026-10-04 created (Claude) | |
| STATE-4 | Desk shows whether something blocks other people's goals. | User | Should | Not done | 2026-10-04 09:38:27 "It should include if something is blocking other peoples goal" | 2026-10-04 created (Claude) | |

### Agent API and sweep

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| API-1 | Agents working in the Claude Code CLI can change Desk's state through an API. | User | Should | Not done | 2026-10-04 09:38:27 "an api so that here in claude code cli you can modify the state" | 2026-10-04 created (Claude) | |
| SWEEP-1 | A skill tells agents how to update Desk: check all sessions and prepare next steps for Fela. | User | Should | Not done | 2026-10-04 09:38:27 "We also want a skill on how to update it: basically it should check through all sessions and prepare next steps fro me" | 2026-10-04 created (Claude) | |

### Next steps

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NEXT-1 | Desk has a next-steps section. | User | Should | Not done | 2026-10-04 09:38:27 "SO it should have a next steps section." | 2026-10-04 created (Claude) | |
| NEXT-2 | A step appears only when it is really ready for Fela's input: all PR comments are answered, except those that cannot be answered without him. | User | Should | Not done | 2026-10-04 09:38:27 "Each step should be there only if it is really ready for my input, all PR comments answered (unless it cannot really without me)" | 2026-10-04 created (Claude) | |
| NEXT-3 | Each step is written in a very good, easy-to-understand style and carries the context it needs. | User | Should | Not done | 2026-10-04 09:38:27 "things written in a very good easy to understand writing style with required context" | 2026-10-04 created (Claude) | |
| NEXT-4 | Each step can have collapsed sections with further context. | User | Should | Not done | 2026-10-04 09:38:27 "optional collapsed sections for further context" | 2026-10-04 created (Claude) | |
| NEXT-5 | Each step links to everything relevant. | User | Should | Not done | 2026-10-04 09:38:27 "links with anything relevant etc." | 2026-10-04 created (Claude) | |

### Ranking

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RANK-1 | Desk decides efficiently which step to show first, trading off the factors in RANK-2 to RANK-11. | User | Should | Not done | 2026-10-04 09:38:27 "IT should be efficient in deciding what to show me as next step with highest priority, it should trade off things like:" | 2026-10-04 created (Claude) | |
| RANK-2 | Factor: the task seems high priority in general. | User | Should | Not done | 2026-10-04 09:38:27 "- seems high priority task in general" | 2026-10-04 created (Claude) | |
| RANK-3 | Factor: it is part of Fela's weekly goal. | User | Should | Not done | 2026-10-04 09:38:27 "- is part of my weekly goal" | 2026-10-04 created (Claude) | |
| RANK-4 | Factor: it was part of his previous weekly goal. | User | Should | Not done | 2026-10-04 09:41:50 "- was part of my previous weekly goal" | 2026-10-04 created (Claude) | |
| RANK-5 | Factor: it is blocked and likely needs only a very quick action from him. | User | Should | Not done | 2026-10-04 09:41:50 "- is quickl and likely just requires a very quick action from me because it's blocked" | 2026-10-04 created (Claude) | |
| RANK-6 | Factor: it is probably a quick decision. | User | Should | Not done | 2026-10-04 09:41:50 "_ probably a quick decision" | 2026-10-04 created (Claude) | |
| RANK-7 | Factor: he worked on it recently, ideally minutes or hours ago, so it is still fresh in his mind. | User | Should | Not done | 2026-10-04 09:41:50 "- I worked on it recently (ideally minutes or hours) so it's still fresh in my mind" | 2026-10-04 created (Claude) | |
| RANK-8 | Factor: it is close to completion, so he can get it out of mind. | User | Should | Not done | 2026-10-04 09:41:50 "- it's close to completion so I can get it out of mind" | 2026-10-04 created (Claude) | |
| RANK-9 | Factor: it blocks others. | User | Should | Not done | 2026-10-04 09:41:50 "- it is blocking others" | 2026-10-04 created (Claude) | |
| RANK-10 | Factor: someone created it or pinged him recently, especially minutes or hours ago. | User | Should | Not done | 2026-10-04 09:41:50 "- they recently created it or pinged me (minutes or hours especially)" | 2026-10-04 created (Claude) | |
| RANK-11 | Factor: other reasons the building agent can think of. | User | Could | Not done | 2026-10-04 09:41:50 " probably other reasons that you can think of" | 2026-10-04 created (Claude) | |

### Focus, control and overview

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FOCUS-1 | Desk reduces friction and helps Fela stay focused on what matters. | User | Must | Not done | 2026-10-04 09:42:30 "The most important things is it should reduce friction help me stay focused on what matters" | 2026-10-04 created (Claude) | Named as the most important thing. |
| CONTROL-1 | Desk is flexible: Fela can give it more feedback. | User | Must | Not done | 2026-10-04 09:42:30 "but also be flexible and I should be able to give it more feedback" | 2026-10-04 created (Claude) | Same sentence as FOCUS-1. |
| CONTROL-2 | Fela can strongly influence what Desk prioritizes. | User | Must | Not done | 2026-10-04 09:42:30 "or influence a lot what it prioritizes" | 2026-10-04 created (Claude) | Same sentence as FOCUS-1. |
| VIEW-1 | Fela can get a good overview of things at any time. | User | Should | Not done | 2026-10-04 09:42:30 "It should be easy for me to get a good overview of things at any time" | 2026-10-04 created (Claude) | |
| UI-1 | The UI looks clean and great. | User | Should | Not done | 2026-10-04 09:38:27 "Take screenshots to make sure UI looks clean and great" | 2026-10-04 created (Claude) | |
| UI-2 | Colors and sections are used wisely. | User | Should | Not done | 2026-10-04 09:38:27 "Use colors and sections wisely" | 2026-10-04 created (Claude) | |

### Messages to agents

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| MSG-1 | Fela can write in Desk directly, and his message soon reaches the correct agent. | User | Should | Not done | 2026-10-04 09:41:50 "I should be able to write there directly and it should be soon send to the correct agent" | 2026-10-04 created (Claude) | |
| MSG-2 | Delivery may run through a mod, or through an agent that listens and forwards, such as an always-on session with its own skill. | User | Could | Not done | 2026-10-04 09:41:50 "(maybe this will be a mod or an agent listening and then sending it to the relevant parts, this could be an always on session that uses a specific skill)" | 2026-10-04 created (Claude) | |
| MOD-1 | Part of Desk may be built into Claude Code's main agents view through a mod. | User | Could | Not done | 2026-10-04 09:44:25 "also check the recent claude mod, maybe we can mod the main agents view to me in part integrated into this system" | 2026-10-04 created (Claude) | |

### Feedback tool

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| FEEDBACK-1 | A tool for feedback, like one another agent built. | User | Could | Not done | 2026-10-04 09:33:24 "And a tool for feedback like also another agent did:" | 2026-10-04 created (Claude) | The message ends there; the example was never given and nothing matching was found on the devbox. Meaning unknown until Fela says more. |

### Name

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NAME-1 | The name reflects that the tool covers more than agent sessions; "session board" does not. | User | Could | Not done | 2026-10-04 09:47:30 "session board is maybe not a good name as it should include more tasks than that"; 2026-10-04 09:48:45 "maybe work board? priority something think of more names" | 2026-10-04 created (Claude) | |

### This spec

| ID | Requirement | Origin | Strength | Status | Evidence | Last change | Comments |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SPEC-1 | The project keeps a living spec of what Fela asked for and how strongly, separate from what agents decided, complete enough that a new agent could rebuild the tool from it. | User | Should | Not done | 2026-10-04 09:33:24 "A spec with what I requested and how important." … "the idea of a spec is it should be able to recreate the highe level requirements for recreating the tool, that a much smarter agent should be able to just use to build exactly what I want." | 2026-10-04 created (Claude) | |
| SPEC-2 | The spec has one row per requirement with ID, one-sentence text, origin, strength, status, evidence, last change and comments, using the legend in "How to read this". | User | Should | Not done | 2026-10-04 09:33:24 "One row per requirement: ID (AREA-n, stable), one-sentence text, Origin, Strength, Status, Evidence, last change note (what changed, who), comments." | 2026-10-04 created (Claude) | |
| SPEC-3 | The spec has the sections "How to read this", "Open pain points" (dated), "Agent-invented things worth questioning" and "Trade-offs" (both sides stated; Fela decides). | User | Should | Not done | 2026-10-04 09:33:24 "Extra sections: "How to read this" (this legend), "Open pain points" (dated), "Agent-invented things worth questioning", "Trade-offs" (where two asks conflict; state both sides, the user decides)." | 2026-10-04 created (Claude) | |
| SPEC-4 | A second, prose document holds the reasoning per area; each statement is tagged firm, soft or idea, agent decisions are marked [my choice], and it pushes back where a requirement conflicts with a better trade-off. | User | Should | Not done | 2026-10-04 09:33:24 "Keep a second, prose document with the reasoning per area. Tag each statement firm / soft / idea, and mark agent decisions as [my choice]. Push back when a requirement conflicts with a better trade-off." | 2026-10-04 created (Claude) | |
| SPEC-5 | The spec follows the rules listed under "How to read this". | User | Should | Not done | 2026-10-04 09:33:24 "Rules: never invent requirements; never inflate strength, pick the lowest the evidence supports; the user's strength changes and comments always win; record every change; retire items as Dropped with a reason instead of deleting them; when a feature ships, update the status and the reasoning together." | 2026-10-04 created (Claude) | |
| SPEC-6 | Requirements describe the product as it should be, never edits to it; a removed feature becomes "there is no X" only when X would otherwise be natural to have; the spec carries no extra ideas from agents. | User | Should | Not done | 2026-10-04 09:33:24 "SHould not include changes, if I say remove x, don't say "x should be removed" if x is quite specific, unless it would be natural to have x, then say "there should be no x", but think of it from a point of view of a new agent that never saw this project." … "So never add extra information, if you can think of it, the agent can think of it as well, so don't add you own idea." | 2026-10-04 created (Claude) | |

## Open pain points

- 2026-10-04 09:47:30: the name "session board" undersells the tool, which covers more than sessions (NAME-1).

## Agent-invented things worth questioning

Filled in as the build makes choices; each also appears in REASONING.md marked [my choice].

## Trade-offs

Filled in as conflicts appear.

## Change log

- 2026-10-04: spec created from Fela's messages of 09:33–09:48 UTC (Claude, background session 648b8b37).
