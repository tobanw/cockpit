"""`desk`: the command agents use to read and change Desk.

It talks to the server on 127.0.0.1 with the token in ~/.config/desk/token.
Every write names the agent with --as; Desk records it on the rows it changes.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from datetime import UTC, datetime
from typing import Any

from desk import config, rank
from desk.auth import read_or_create_secret


class DeskError(Exception):
    pass


ITEM_FIELDS = """\
JSON fields (left-out fields keep their value; lists are replaced whole):
  key         required: gh:Keeper-Dating/<repo>#<n>, linear:AI-1, slack:<channel>/<ts>, session:<uuid>, note:<slug>
  title       required for a new item
  summary     one line: where it stands
  project     repo or area
  stage       planning | building | review | dev | staging | prod | done
  waiting_on  [{"kind": "agent" | "bot" | "person", "who": "<session uuid, bot or name>"}]
  priority    high | normal | low
  goal_id     a goal id from `desk get --json` .goals
  blocks      whose goal it blocks, in words
  sessions    [session uuid, ...], primary first
  links       [{"label": "...", "url": "https://..."}]
  pinged_at, touched_at   ISO UTC times, e.g. 2026-10-04T09:30:00Z
  archived    true | false"""

STEP_FIELDS = """\
JSON fields (left-out fields keep their value; a done or dismissed step stays closed):
  item_id or item_key   required: the item
  need        required: stable name for the ask, unique per item, e.g. merge, decide:fallback
  ask         required for a new step: one line, the action
  why         one line: why now
  body        Markdown context
  details     [{"title": "...", "body": "<Markdown>"}], shown collapsed
  draft       Markdown text to post
  score       0-100
  reasons     ["chip label", ...], up to 60 characters each
  session_id  the session that gets Fela's answer, when not the item's primary session"""


def call(method: str, path: str, body: Any, agent: str | None) -> Any:
    headers = {"Authorization": f"Bearer {read_or_create_secret(config.TOKEN_PATH)}", "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if agent is not None:
        headers["X-Desk-As"] = agent
    request = urllib.request.Request(config.API_BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read()).get("detail", "")
        except ValueError:
            detail = ""
        raise DeskError(f"{method} {path}: HTTP {exc.code}: {detail}") from exc
    except OSError as exc:
        raise DeskError(f"Desk is not reachable at {config.API_BASE} ({exc}); is desk.service running?") from exc


def _stdin_json() -> Any:
    try:
        return json.load(sys.stdin)
    except ValueError as exc:
        raise DeskError(f"stdin is not valid JSON: {exc}") from exc


def _ago(iso: str | None, now: datetime) -> str:
    moment = rank.parse_time(iso)
    return rank.age_words((now - moment).total_seconds()) if moment else "never"


def summary(state: dict[str, Any]) -> str:
    now = datetime.now(UTC)
    counts = state["counts"]
    lines = []
    oldest = state["oldest_waiting_minutes"]
    head = f"{counts['waiting_on_fela']} steps waiting on Fela"
    if oldest is not None:
        head += f" (oldest {rank.age_words(oldest * 60).removesuffix(' ago')})"
    head += (
        f" · {counts['sessions_waiting']} sessions waiting, not prepared"
        f" · {counts['agents_working']} sessions working · {counts['snoozed']} snoozed"
    )
    lines.append(head)
    sweep = state["last_sweep"]
    if sweep is None:
        lines.append("Last sweep: never")
    elif not sweep["finished_at"]:
        lines.append(f"Sweep {sweep['id']} running since {_ago(sweep['started_at'], now)} (by {sweep['by']})")
    else:
        outcome = f"ERROR {sweep['error']}" if sweep["error"] else sweep["summary"]
        lines.append(f"Last sweep: {_ago(sweep['finished_at'], now)} — {outcome}")
    if state["unread_feedback"]:
        lines.append(f"Unread feedback from Fela: {state['unread_feedback']} (desk feedback)")
    for warning in state["warnings"]:
        lines.append(f"WARNING: {warning}")
    if counts["failed_messages"]:
        lines.append(f"Failed messages: {counts['failed_messages']}")
    lines.append("")
    lines.append("Queue (Fela's order):")
    for position, step in enumerate(state["queue"], start=1):
        pin = f" pin {step['pin']}" if step["pin"] is not None else ""
        lines.append(
            f"  {position}. step {step['id']}{pin} rank {step['rank']}: {step['ask']}"
            f"  [item {step['item_id']} {step['item']['key']}, need {step['need']}]"
        )
    if not state["queue"]:
        lines.append("  (empty)")
    if state["snoozed"]:
        lines.append("Snoozed:")
        for step in state["snoozed"]:
            lines.append(f"  step {step['id']} until {step['snoozed_until']}: {step['ask']}")
    if state["waiting_sessions"]:
        lines.append("Sessions waiting, not prepared:")
        for session in state["waiting_sessions"]:
            lines.append(
                f"  {session['id']} {session['name'] or '(unnamed)'} [{session['session_id']}]: "
                f"{session['needs'] or session['detail']}"
            )
    lines.append("")
    lines.append("Items by who holds the ball:")
    for ball in ("you", "agents", "bots", "people", "shipping", "planning", "done"):
        items = [item for item in state["items"] if item["ball"] == ball]
        if items:
            lines.append(f"  {ball}: " + "; ".join(f"{item['id']} {item['title']}" for item in items))
    goals = state["goals"]["this_week"]
    lines.append("")
    lines.append(f"Goals {goals['week']}: " + ("; ".join(goal["text"] for goal in goals["goals"]) or "(none)"))
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    agent = argparse.ArgumentParser(add_help=False)
    agent.add_argument("--as", dest="agent", required=True, metavar="NAME", help="who is writing, e.g. sweep")
    raw = argparse.RawTextHelpFormatter
    parser = argparse.ArgumentParser(prog="desk", description=__doc__, formatter_class=raw)
    commands = parser.add_subparsers(dest="command", required=True)

    get = commands.add_parser("get", help="what is on Desk now")
    get.add_argument("--json", action="store_true", help="the full state as JSON")

    item = commands.add_parser("item", help="create or update an item")
    item_commands = item.add_subparsers(dest="action", required=True)
    item_commands.add_parser(
        "put", parents=[agent], help="upsert by key; JSON on stdin", epilog=ITEM_FIELDS, formatter_class=raw
    )

    step = commands.add_parser("step", help="create, update or close a step")
    step_commands = step.add_subparsers(dest="action", required=True)
    step_commands.add_parser(
        "put", parents=[agent], help="upsert by (item, need); JSON on stdin", epilog=STEP_FIELDS, formatter_class=raw
    )
    closers = {
        "done": "the need is gone; the (item, need) stays closed",
        "dismiss": "drop it; the (item, need) stays closed",
        "withdraw": "take it out of the queue until it is ready again; a later put recreates it",
    }
    for action, help_text in closers.items():
        closer = step_commands.add_parser(action, parents=[agent], help=help_text)
        closer.add_argument("step_id", type=int)

    goal = commands.add_parser("goal", help="set a week's goals")
    goal_commands = goal.add_subparsers(dest="action", required=True)
    goal_set = goal_commands.add_parser("set", parents=[agent])
    goal_set.add_argument("week", help="e.g. 2026-W40")
    goal_set.add_argument("goals", nargs="*")

    commands.add_parser("guidance", help="print Fela's guidance")

    send = commands.add_parser("send", parents=[agent], help="send a message to a session")
    where = send.add_mutually_exclusive_group(required=True)
    where.add_argument("--session", help="session UUID")
    where.add_argument("--item", type=int, help="item id: goes to the step's or item's session")
    where.add_argument("--new-in", help="start a new session in this checkout")
    send.add_argument("--step", type=int, help="with --item: the step whose target session to use")
    send.add_argument("text")

    feedback = commands.add_parser("feedback", help="Fela's unread feedback")
    feedback_mode = feedback.add_mutually_exclusive_group()
    feedback_mode.add_argument("--mark-read", metavar="NAME", help="mark it read, writing as NAME")
    feedback_mode.add_argument("--all", action="store_true", help="all feedback, read and unread, oldest first")

    sweep = commands.add_parser("sweep", help="start or finish a sweep")
    sweep_commands = sweep.add_subparsers(dest="action", required=True)
    sweep_commands.add_parser("start", parents=[agent])
    finish = sweep_commands.add_parser("finish", parents=[agent])
    finish.add_argument("sweep_id")
    outcome = finish.add_mutually_exclusive_group(required=True)
    outcome.add_argument("--summary")
    outcome.add_argument("--error")

    args = parser.parse_args(argv)
    try:
        output = run(args)
    except DeskError as exc:
        print(f"desk: {exc}", file=sys.stderr)
        return 1
    if output is not None:
        print(output if isinstance(output, str) else json.dumps(output, indent=2))
    return 0


def run(args: argparse.Namespace) -> Any:
    if args.command == "get":
        state = call("GET", "/api/state", None, None)
        return state if args.json else summary(state)
    if args.command == "item":
        return call("PUT", "/api/items", _stdin_json(), args.agent)
    if args.command == "step":
        if args.action == "put":
            return call("POST", "/api/steps", _stdin_json(), args.agent)
        return call("POST", f"/api/steps/{args.step_id}/{args.action}", {}, args.agent)
    if args.command == "goal":
        current = call("GET", "/api/state", None, None)["goals"]
        known = {
            goal["text"]: goal["id"]
            for week in current.values()
            if week["week"] == args.week
            for goal in week["goals"]
        }
        goals = [{"id": known.get(text), "text": text} for text in args.goals]
        return call("PUT", f"/api/goals/{args.week}", {"goals": goals}, args.agent)
    if args.command == "guidance":
        return call("GET", "/api/guidance", None, None)["text"] or "(no guidance yet)"
    if args.command == "send":
        if args.step is not None and args.item is None:
            raise DeskError("--step needs --item")
        target = {"session_id": args.session, "item_id": args.item, "step_id": args.step, "new_cwd": args.new_in}
        return call("POST", "/api/messages", {"text": args.text, "target": target}, args.agent)
    if args.command == "feedback":
        entries = call("GET", f"/api/feedback?unread={'false' if args.all else 'true'}", None, None)
        if args.mark_read and entries:
            call("POST", "/api/feedback/read", {"ids": [entry["id"] for entry in entries]}, args.mark_read)
        return entries
    if args.command == "sweep":
        if args.action == "start":
            return call("POST", "/api/sweeps/start", {}, args.agent)
        body = {"sweep_id": args.sweep_id, "summary": args.summary or "", "error": args.error or ""}
        return call("POST", "/api/sweeps/finish", body, args.agent)
    raise DeskError(f"unknown command {args.command}")


if __name__ == "__main__":
    sys.exit(main())
