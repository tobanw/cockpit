# Sweep

1. Read `cockpit get --json` and `cockpit sweep --help`. Register the start with
   `cockpit sweep start --help`, then use its documented command.
2. Check current items, linked sessions, failed messages and open steps. Inspect live
   GitHub, Linear or Slack state only through tools you actually have. Do not send
   messages to other people without the user's authorization. Read the user's Notion
   work queue and bring the board in line with it (section "Notion work queue").
3. Update work that has changed. Ask the owning session to prepare missing evidence
   using `cockpit send`. Avoid repeatedly messaging a session already working on it.
4. Rank actionable steps by the user's priorities, urgency and what can move forward.
   Preserve the user's pinned order, edits and active timer. Prepare short, concrete
   steps with evidence and recommendations. Do not invent work to fill the queue.
5. Handle unread feedback (section "Feedback").
6. Finish using `cockpit sweep finish --help` and its documented command. Say which
   sources were checked and which were unavailable. Record failures rather than success
   when you could not complete the sweep. If feedback produced a commit, run
   `cockpit deploy` after finishing, as the last command of your turn.

# Feedback

`cockpit feedback` lists the user's unread comments on Cockpit itself. `target` names
the part they picked (`page:<area>/…`, `spec:<block>`, `skill:<name>:<part>`) and
`quote` the text it held. The user expects to stay on Cockpit: send feedback, then
press Reload when the change is live. They never have to try a change by hand.

Cockpit's code is `spec_repo` in `~/.config/cockpit/setup.toml`, on `deploy_branch`
(the user's own long-lived branch, e.g. `<name>-main`). `skill:` feedback edits the
skill under `skills_repo`/`skills_folder`.

1. Feedback you can carry out without a choice from the user: make the change in that
   checkout. First check that it is on `deploy_branch`; if it is not, or it holds
   changes that are not yours, do not touch it and make a step for the user instead.
   Keep the change small and in the code's existing style. Record a lasting request
   in `docs/SPEC.md` as its rows do.
2. Test it: `uv run --extra test pytest -q -p no:warnings --basetemp=/tmp/cockpit-tests`,
   `uvx ruff check` on changed Python, and `uvx ty@0.0.89 check`, which must pass. Fix
   type errors you introduce; add a `# ty: ignore[rule]` only for a value that is
   Optional by type but always set there. For a change to the page, check it in a
   browser if you have one. If tests fail and you cannot fix them, revert your change
   and make a step that explains what you tried.
3. Commit only your files to `deploy_branch`, naming the feedback id in the message.
   Never commit to or push another branch, and never force-push.
4. Feedback that needs the user's choice: make a step with the options, your
   recommendation and screenshots or quotes of the part concerned.
5. Mark each handled entry read: `cockpit feedback --mark-read sweep --ids N[,M]`.
6. After the sweep is finished, run `cockpit deploy` once for all commits. It installs
   the branch's last commit, pushes the branch and restarts Cockpit a few seconds
   later; open pages then show Reload. The restart ends your turn, so do not run
   anything after it. If deploy refuses the commit, fix it or revert, and say so on a step.

# Notion work queue

The user keeps their own to-do list in Notion so they can add, sort and tick things
off from their phone: https://app.notion.com/p/keeperdating/My-work-queue-20d121a9468e809382a7d246f782b366
Read it with the Notion connector (`notion_fetch`) on every sweep and fill. Without a
Notion tool, say so in the sweep result and leave the board as it is. The page has
headed sections of to-do checkboxes, most important first in each:

- **Now**: what the user works on now. Each unchecked entry has an item on the board,
  keyed `note:notion-<the entry's block id>`, with the page as a link, a short title
  and a prepared step, ranked by the entry's place in Now. Each checkbox nested under
  a bullet (such as "PR reviews") is its own entry. An entry about a PR or ticket goes
  on that PR's or ticket's own item (`gh:`, `linear:`) instead, with the Notion link
  added, so it has one item.
- **Next**: what comes after, in order. Bring the top entries in the same way only
  when the queue holds little else for the user to do (as in "Fill").
- **Backlog**: never brought onto the board; read it only to recognise work that
  already has an entry.
- **Done**: the user's record.

Notion is the user's: never add, reword, move or delete entries, and edit no other
page. Two things keep the two in step. When an item backed by an entry is done in
Cockpit (completed, or its last step done, not dismissed, snoozed or archived), tick
that entry's checkbox with the connector, and say in the sweep result which you
ticked; without a tool that can, say so instead. When the user ticked or removed an
entry in Notion, close its item with the note "done in Notion".

# Fill

The user's queue is empty and they have Cockpit open. Register and finish as in
"Sweep", but stop at the first few things you can make ready at once: the top of
the Notion work queue's Now, then Next, that is not on the board yet; reviews
requested of the user, PRs assigned to them with no obvious next step, fairly urgent
tickets of theirs with nothing happening. Put one or two short, prepared steps and
finish; do not run a full sweep or invent work.

# Check

Check only the specified steps against live state and mark them with `cockpit step
checked --help`. Revise or withdraw stale steps, preserving the user's work and edits.

# Pause

Check the specified top steps, leave a useful next action for the returning user, and
finish. Do not schedule your own polling loop; Cockpit manages wake-ups.
