# Sweep

1. Read `cockpit get --json` and `cockpit sweep --help`. Register the start with
   `cockpit sweep start --help`, then use its documented command.
2. Check current items, linked sessions, failed messages and open steps. Inspect live
   GitHub, Linear or Slack state only through tools you actually have. Do not send
   messages to other people without the user's authorization.
3. Update work that has changed. Ask the owning session to prepare missing evidence
   using `cockpit send`. Avoid repeatedly messaging a session already working on it.
4. Rank actionable steps by the user's priorities, urgency and what can move forward.
   Preserve the user's pinned order, edits and active timer. Prepare short, concrete
   steps with evidence and recommendations. Do not invent work to fill the queue.
5. Finish using `cockpit sweep finish --help` and its documented command. Say which
   sources were checked and which were unavailable. Record failures rather than success
   when you could not complete the sweep.

# Check

Check only the specified steps against live state and mark them with `cockpit step
checked --help`. Revise or withdraw stale steps, preserving the user's work and edits.

# Pause

Check the specified top steps, leave a useful next action for the returning user, and
finish. Do not schedule your own polling loop; Cockpit manages wake-ups.
