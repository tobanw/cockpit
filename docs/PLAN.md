# Desk — plan (for review)

Desk was renamed Cockpit on 2026-10-04; this original plan keeps the old name.

> [TECH.md](TECH.md) supersedes this plan and describes Desk as built. This file records the plan that Fable and Codex astra reviewed on 2026-10-04. The main differences in the build:
>
> - The server delivers messages itself, through the session's socket or `claude --bg --resume`. There is no relay session and no `desk-relay` skill.
> - The living spec is Markdown in this repo ([SPEC.md](SPEC.md), [REASONING.md](REASONING.md)), not stored in Desk; there is no `desk spec`.
> - One page. There are no separate Specs, Priorities or Messages pages.
> - The sweep sets each step's score; the server adds the recency bonus. The user steers with guidance text, feedback, pins, raise/lower and snooze, not with editable weights. Steps have no effort or kind field.
> - The redirect URI is `/auth/google/callback`.

Working name: **Desk** — everything on the user's desk in one place: agent sessions, PRs, Slack threads, Linear comments.

## The problem

The user leads a small engineering team and runs many AI coding sessions at once. On 2026-10-04 there were 10 live Claude Code background sessions on the user's devbox (a cloud VM they work on), plus PR reviews, Slack messages and Linear comments that wait on the user. The user loses track of which session does what, what is ready for them, and what matters most. Reaching the right agent means finding its terminal first.

The user asked for a web tool that fixes this. In their own order of importance:

1. Reduce friction and keep the user focused on what matters.
2. Give a good overview at any time.
3. Be flexible: let the user strongly influence what is prioritized, and give feedback that the system acts on.
4. Show a "next steps" queue: only things truly ready for the user's input, ranked well, each written so they understand it in one read, with optional collapsed detail and links. It includes Slack messages and Linear comments they should answer, not only agent work.
5. Offer an API that agents in Claude Code use to update the state.
6. Let the user write a message in the tool and have it reach the right agent soon.
7. Keep a living spec per project: what the user asked for and how strongly, kept apart from what agents decided.
8. Provide a skill that sweeps all sessions (and Slack, Linear, GitHub) and prepares the user's next steps.
9. Possibly show part of this inside Claude Code itself through a mod.

Access: a web page the user opens from their laptop, protected by Google sign-in that admits only the user's Google account. No Tailscale. Same approach as the existing your-type demo on this devbox: Caddy serves a public `*.sslip.io` HTTPS name and the app itself checks the Google sign-in.

## What exists today (and what we reuse)

- `claude agents --json --all` lists every Claude Code session on the machine with id, name, state (`working`, `blocked`, `done`), and a pid when the process is alive.
- `~/.claude/jobs/<id>/state.json` holds each background session's starting prompt, its current one-line activity and a timeline of state changes. Transcripts in `~/.claude/projects/<dir>/<session-id>.jsonl` timestamp every message.
- `claude --bg --resume <session-id> "<text>"` continues a stopped session with a new prompt. A running session can be reached with the SendMessage tool from another Claude session, or from a Claude Code mod.
- Claude Code mods (plugins with hooks, hot-reloadable) can poll HTTP on a timer, draw a band above the prompt or a side pane inside a session, show a status-line entry, register a slash command, send a message to another running session (`$.session.send`), and start a turn in their own idle session (`$.prompt.submit`). The mod API has no hook into the `claude agents` list screen itself; that needs a test before we rely on anything there.
- An earlier "Agent Work Board" (Codex-built, branch `codex/project-management-board` in keeper-agents) had stages, an activity tag and agent changes that waited for approval. Its approval flow is not part of this request.
- The your-type proxy already implements Google sign-in (code flow with PKCE, `hd=example.com`, claim checks). Desk copies that approach.

## The pieces

1. **Desk server**: a Python (FastAPI) app with one SQLite file, listening on `127.0.0.1:8790`. Caddy publishes it at `https://desk.34-74-51-185.sslip.io`.
2. **Web page**: one page, plain HTML/CSS/JS, no build step. It refreshes itself every few seconds.
3. **CLI `desk`**: a small command agents run to read and change the state. It authenticates with a token file that only the devbox user can read.
4. **Skill `desk`**: how agents use the CLI, and the sweep procedure ("update the desk").
5. **Message delivery**: see the options section; the first version is an always-on relay session with its own skill, `desk-relay`.
6. **A mod (second phase)**: a band inside each Claude Code session that shows the session's Desk item and who it waits on, and a `/desk` pane listing the next steps.

## What Desk holds

**Item** — one piece of work or one thing to answer: a PR, a ticket, a Slack thread, a Linear comment. Fields:

- title, a one-line summary of where it stands, project or repo, links (PR, ticket, Slack, docs)
- **stage** (work items only): planning → building → in review → dev → staging → prod → done
- **waiting on**: the user, an agent (which session), a review bot (IG-11, R2, Codex, CodeRabbit), a person (name), or nobody
- **priority**: high, normal, low
- **goal**: linked to one of this week's goals, or to last week's
- **blocks**: whose goal it blocks, in words ("Cody's photo backfill run")
- linked Claude sessions, with their live state read from `claude agents`
- due date when a ticket has one

**Next step** — what the user needs to do on an item. It exists only when the item waits on the user and every part an agent can do is done (comments answered, CI green, draft written). Fields: a one-line ask, why it matters now, context in plain prose, optional collapsed sections, links, a draft (review comment, Slack reply) when relevant, an effort estimate in minutes, a kind (decision, review, reply, approve, test, unblock), and the ranking signals below.

**Weekly goals** — the user's goals per week, edited by the user.

**Messages** — text the user writes in Desk, addressed to an item, a session, or "find the right agent". Each shows its delivery state: waiting, delivered to which session and when, or failed with the reason.

**Feedback** — the user's reactions to a step or to the ranking ("not now", "too long", "missing context", "this matters more than you think", free text). The sweep reads all new feedback. Feedback on a step also goes to the session that prepared it.

**Guidance** — the user's standing instructions for prioritizing, in free text ("this week Groom work beats reviews"), plus the ranking weights.

**Specs** — one living spec per project (rules below).

**Change log** — every change, who made it (The user, or which agent session) and when.

## Ranking next steps

The server computes a score for each open step at request time, so time-based signals stay current between sweeps. Score = sum of weight × signal, each signal between 0 and 1. The page shows the top three reasons as small labels on each step ("weekly goal", "blocks Cody", "2 min", "touched 40 min ago").

Signals the user named:

| Signal | Source |
| --- | --- |
| High priority in general | item priority |
| Part of this week's goal | item goal |
| Part of last week's goal | item goal |
| Quick action that unblocks something | step effort + item blocked on the user |
| Probably a quick decision | step kind = decision + effort |
| Worked on recently (minutes or hours) | time of the user's last message in a linked session or thread; fades over about a day |
| Close to completion | the sweep marks it (last approval, final merge, release) |
| Blocks someone else | item "blocks" field |
| Someone created it or pinged the user recently | time of the ping; fades over hours |

Signals I added [my choice]: due date close, waiting a long time (so items do not rot), and an agent adjustment with a written reason for anything else.

The user's controls, strongest first: pin to top; move up or down; snooze until a time; "not now" (hide until the next sweep); edit the weights; write guidance text the sweep follows; give feedback. Pinned steps come first, then by score.

## The page

One screen, top to bottom, built so the first glance answers "what do I do now":

1. **Header**: counts by who holds the ball ("4 waiting on you · 6 agents working · 3 in review · 2 waiting on others"), when the last sweep ran, and a "Write" box.
2. **Next up**: the highest-ranked step as a large card: the ask, the reason labels, the context, collapsed sections, links, the draft, and buttons for Done, Snooze, Not now, Reply to agent, and feedback.
3. **Queue**: the other steps as compact rows that expand in place.
4. **All work**: every item grouped by who holds the ball (The user, agents, review bots, other people, shipping), with a colored stage label and flags for goal, high priority and blocks-others. A stage bar on top shows counts per stage and filters on click.
5. **Side column**: this week's goals with their items, last week's goals collapsed, and live sessions with their state. Sessions not linked to any item are flagged.

Separate pages: Specs, Priorities (weights, guidance, feedback history), Messages (history and delivery states).

Color use [my choice]: one accent for "waiting on you", calm colors for everything else. Stage colors go from gray (planning) through violet (building), amber (review), teal (dev), blue (staging) to green (prod). Review bots amber, people pink, agents purple. Red only for blocked or failed.

## Message delivery — options

**A. Relay session (first version).** One always-on background Claude session named `desk relay` runs the `desk-relay` skill. A monitor command (`desk inbox wait`) wakes it when a message arrives. For each message it:

- delivers to the item's session with SendMessage when that session is running;
- resumes the session with `claude --bg --resume <id> "<message>"` when it is stopped;
- for a message without a target, picks the right item or session from Desk, or starts a new background session in the right repo and adds an item for it;
- marks the message delivered with the target, or asks the user back with a next step when it cannot tell where it belongs.

Pros: one place, flexible routing, can start new work. Cons: costs a model turn per message; if the relay session is down, messages wait (the page shows the relay as offline).

**B. A mod in every session.** Each session's mod polls Desk for its own messages and starts a turn with `$.prompt.submit`. No model turn for addressed messages, lower delay. Messages without a target and messages for stopped sessions still need A. It needs the mod installed in every session through `CLAUDE_CODE_PLUGIN_DIRS`, and mods are new.

**C. A first, then B for addressed messages** once mods prove stable.

Every message is prefixed "Message from the user via Desk:" so the receiving agent knows the source. Only a signed-in browser can create a message from the user. The agent token cannot, so an agent cannot put words in the user's mouth.

## The sweep (skill `desk`, "update the desk")

1. Read Desk, the user's guidance and all feedback since the last sweep.
2. Collect: Claude sessions (list, job state, transcripts for the user's last message time); GitHub (PRs assigned to the user, review requests, the user's own PRs with CI, unresolved threads and bot reviews from IG-11, R2 and Codex); Linear (notifications, comments mentioning the user, priorities and due dates); Slack (direct messages and mentions without the user's reply).
3. Create or update items: stage, waiting on, links, signals.
4. Readiness check before a step appears: the item truly waits on the user, and agent work is done (PR comments answered unless they need the user, CI green, conflicts resolved, draft written). When agent work is missing, the sweep sends that work to the item's session and marks the item "waiting on agent"; it does not do the PR work itself.
5. Write steps following the writing-style skill: the ask first, then why now, context for someone with no memory of the item, collapsed detail, links, a draft where useful.
6. Close steps that are no longer needed (merged, answered elsewhere).
7. Record the sweep time and a one-line summary.

It runs when the user or an agent asks. Whether it should also run on a timer is an open question.

## Living specs

One spec per project, stored in Desk and edited through `desk spec`. It follows the rules the user gave:

- One row per requirement: stable id (AREA-n), one-sentence text, origin (User, User (pain), Agent), strength (Must, Should, Could, Agent default, Cut?), status (Live, In build, Not done, Dropped), evidence (The user's exact words with date and time, typos kept), last change (what, who), comments.
- Sections: How to read this; Open pain points (dated); Agent-invented things worth questioning; Trade-offs (both sides, the user decides).
- A second, prose document with the reasoning per area; each statement tagged firm, soft or idea; agent decisions marked [my choice].
- Rules: no invented requirements; lowest strength the evidence supports; the user's strength changes and comments win; every change recorded; dropped items stay with a reason; status and reasoning change together when a feature ships.
- Requirements state what the product is, not edits to it. A removal request becomes "there is no X" only when X would otherwise be natural to have.

The page shows each spec as a table with filters, and the user can change strength or comment in place. `desk spec export <project>` prints the whole spec as Markdown for a new agent to read. Desk's own spec is the first one.

## Security

- Browser: Google sign-in, only the user's Google account, with a verified email; 30-day session cookie, `SameSite=Lax`; write requests must come from Desk's own origin.
- Agents: bearer token from `~/.config/desk/token` (mode 0600).
- Markdown from agents is rendered with raw HTML switched off, and links are limited to http, https and mailto.
- One step the user has to do once: add the redirect URI `https://desk.34-74-51-185.sslip.io/auth/callback` to the existing Google OAuth client in project example-dev-project (Cloud console, about a minute). Google offers no command-line way to do this.

## Deployment

A systemd user service runs the server. Caddy gets one more site block. The SQLite file lives in `~/.local/share/desk/` with a daily copy kept for 14 days [my choice]. The code lives in a new local repo, `~/dev/keeper/desk`.

## Open questions for the user (after review)

1. Message delivery: A first, B, or C?
2. Should the sweep also run on a timer, and how often?
3. Should Slack replies and Linear comments be drafted by the sweep for the user to send, or should the user answer them themselves?
