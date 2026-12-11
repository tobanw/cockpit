"""The model each kind of session starts on (SPEC CONTROL-35): new tasks, the sweeper, reviews, the briefing and
digest, and each scheduled prompt. Each is the user's pick of provider, model and effort on the Settings page, or
Automatic: no pick, so the session starts on what would run without the page. A pick wins over a model named
elsewhere (a repository's review settings in the setup, a schedule's own). A pick names what is offered now; one the
setup no longer offers counts as Automatic, so a setup change never leaves a session unable to start."""

from __future__ import annotations

import sqlite3
from typing import Any

from cockpit import config, db

KEY = "model_defaults"
ROLES = ("task", "sweeper", "review", "briefing")
# Each scheduled prompt has a pick of its own, kept under this and its name.
SCHEDULE = "schedule:"
# The sweeper runs on Claude or Codex only (sweeper.py).
SWEEPER_PROVIDERS = ("claude", "codex")


class Invalid(ValueError):
    pass


def providers(role: str) -> list[str]:
    """The providers a `role` may pick: the enabled ones, and for the sweeper only Claude and Codex."""
    enabled = list(config.setup().providers)
    return [each for each in enabled if each in SWEEPER_PROVIDERS] if role == "sweeper" else enabled


def _schedules(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    return conn.execute("SELECT name, title, provider, model FROM schedules ORDER BY name").fetchall()


def _known(conn: sqlite3.Connection, role: str) -> None:
    if role in ROLES or role in [SCHEDULE + row["name"] for row in _schedules(conn)]:
        return
    raise Invalid(f"no model default for {role!r}; pick one of {', '.join(ROLES)}, or a scheduled prompt")


def check(conn: sqlite3.Connection, role: str, provider: str, model: str, effort: str | None) -> None:
    """Refuse a pick the setup does not offer `role`."""
    _known(conn, role)
    if provider not in providers(role):
        raise Invalid(f"{provider} is not a provider {role} sessions can run on here")
    if model not in [name for name, _ in db.session_models(conn, provider)]:
        raise Invalid(f"{provider} offers no model {model}")
    efforts = config.SESSION_OPTIONS[provider]["efforts"]
    if efforts and effort not in efforts:
        raise Invalid(f"{provider} offers no effort {effort}; pick one of {', '.join(efforts)}")
    if not efforts and effort is not None:
        raise Invalid(f"{provider} picks no effort")


def get(conn: sqlite3.Connection, role: str) -> dict[str, Any] | None:
    """The user's pick for `role` as {provider, model, effort}, or None for Automatic, also when the setup no longer
    offers the pick."""
    chosen = (db.kv_get(conn, KEY) or {}).get(role)
    if not chosen:
        return None
    try:
        check(conn, role, chosen["provider"], chosen["model"], chosen.get("effort"))
    except (Invalid, KeyError):
        return None
    return {"provider": chosen["provider"], "model": chosen["model"], "effort": chosen.get("effort")}


def put(conn: sqlite3.Connection, role: str, provider: str | None, model: str | None,
        effort: str | None) -> dict[str, Any] | None:
    """Set the pick for `role`; no provider sets Automatic. Returns what `get` then answers."""
    _known(conn, role)
    if provider is not None:
        if model is None:
            raise Invalid("a model default names its model")
        check(conn, role, provider, model, effort)
    with db.transaction(conn):
        kept = dict(db.kv_get(conn, KEY) or {})
        if provider is None:
            kept.pop(role, None)
        else:
            kept[role] = {"provider": provider, "model": model, "effort": effort}
        db.kv_set(conn, KEY, kept)
    return get(conn, role)


def forget(conn: sqlite3.Connection, role: str) -> None:
    """Drop `role`'s pick, inside the caller's transaction."""
    kept = dict(db.kv_get(conn, KEY) or {})
    if kept.pop(role, None) is not None:
        db.kv_set(conn, KEY, kept)


def label(conn: sqlite3.Connection, provider: str | None, model: str | None) -> str:
    """What the page calls a session on `provider` and `model`, each left open meaning the setup's default provider
    and that provider's first model; an agent's own default model goes by the agent's name."""
    runs = provider or config.setup().default_provider
    models = db.session_models(conn, runs)
    chosen = model or models[0][0]
    return config.PROVIDER_NAMES[runs] if chosen == "default" else dict(models).get(chosen, chosen)


def automatic(conn: sqlite3.Connection) -> dict[str, str]:
    """For each role, the model Automatic starts now, as the page names it."""
    setup = config.setup()
    sweeper = "claude" if "claude" in setup.providers else setup.default_provider
    reviews = [label(conn, repo.provider, repo.model) for repo in setup.review_sweep] or [label(conn, None, None)]
    shown = {
        "task": label(conn, None, None),
        "sweeper": label(conn, sweeper, None),
        "review": ", ".join(dict.fromkeys(reviews)),
        "briefing": label(conn, None, None),
    }
    for row in _schedules(conn):
        # A run names the schedule's own provider and model, and the task default fills what they leave open.
        provider, filled = task_start(conn, row["provider"], {"model": row["model"]})
        shown[SCHEDULE + row["name"]] = label(conn, provider, filled["model"])
    return shown


def view(conn: sqlite3.Connection) -> dict[str, Any]:
    """What the Settings page shows: each role's pick (None for Automatic), what Automatic starts, the providers it
    may pick, the scheduled prompts, and each enabled provider's models and efforts with its default effort."""
    scheduled = _schedules(conn)
    roles = [*ROLES, *(SCHEDULE + row["name"] for row in scheduled)]
    return {
        "picks": {role: get(conn, role) for role in roles},
        "automatic": automatic(conn),
        "providers": {role: providers(role) for role in roles},
        "schedules": [{"name": row["name"], "title": row["title"]} for row in scheduled],
        "options": {
            provider: {
                "name": config.PROVIDER_NAMES[provider],
                "models": [[name, label] for name, label in db.session_models(conn, provider)],
                "efforts": config.SESSION_OPTIONS[provider]["efforts"],
                "effort": config.SESSION_OPTIONS[provider]["effort"],
            }
            for provider in config.setup().providers
        },
    }


def task_start(conn: sqlite3.Connection, provider: str | None,
               chosen: dict[str, str | None]) -> tuple[str | None, dict[str, str | None]]:
    """A new task session's picks with the task default filled in where they leave it open: the provider when none
    is picked, and the model and effort when the session runs on the default's provider."""
    default = get(conn, "task")
    if default is None or (provider is not None and provider != default["provider"]):
        return provider, chosen
    filled = dict(chosen)
    if filled.get("model") is None:
        filled["model"] = default["model"]
    if filled.get("effort") is None:
        filled["effort"] = default["effort"]
    return default["provider"], filled


def task_provider(conn: sqlite3.Connection) -> str:
    """The provider a new task session starts on when it picks none."""
    default = get(conn, "task")
    return default["provider"] if default else config.setup().default_provider


def sweeper_pick(conn: sqlite3.Connection, provider: str) -> tuple[str, str | None]:
    """The model and effort a sweeper session on `provider` starts on: the sweeper default when it names that
    provider, else the provider's first model and default effort."""
    default = get(conn, "sweeper")
    if default is not None and default["provider"] == provider:
        return default["model"], default["effort"]
    offered = config.SESSION_OPTIONS[provider]
    return offered["models"][0][0], offered["effort"]


def briefing_start(conn: sqlite3.Connection) -> tuple[str | None, dict[str, str | None] | None]:
    """The provider, and the model and effort, the briefing and digest start on: their own default, else both left
    to the setup. The task default does not reach them: they read Linear and Slack, which its agent may not."""
    default = get(conn, "briefing")
    if default is None:
        return None, None
    return default["provider"], {"model": default["model"], "effort": default["effort"]}


def schedule_start(conn: sqlite3.Connection, name: str, provider: str | None, model: str | None) -> dict[str, Any]:
    """The picks a scheduled prompt's run names: the user's for this schedule, else the schedule's own."""
    return get(conn, SCHEDULE + name) or {"provider": provider, "model": model}


def review_pick(conn: sqlite3.Connection, provider: str | None, model: str | None) -> tuple[str, str, str | None]:
    """The provider, model and effort a new review session starts on: the review default first, then the
    repository's own provider and model from the setup, then the setup's default provider and its first model."""
    default = get(conn, "review")
    if default is not None:
        return default["provider"], default["model"], default["effort"]
    runs = provider or config.setup().default_provider
    # Named in full, so the task default (task_start) leaves a review alone.
    return runs, model or db.session_models(conn, runs)[0][0], config.SESSION_OPTIONS[runs]["effort"]


def task_models(conn: sqlite3.Connection, provider: str) -> list[tuple[str, str]]:
    """`provider`'s models as db.session_models lists them, the task default's model first when it is on
    `provider`: the page's pickers start on the first."""
    models = db.session_models(conn, provider)
    default = get(conn, "task")
    if default is None or default["provider"] != provider:
        return models
    return sorted(models, key=lambda each: each[0] != default["model"])


def task_effort(conn: sqlite3.Connection, provider: str) -> str | None:
    """The effort a new task on `provider` starts at: the task default's when it is on `provider`."""
    default = get(conn, "task")
    if default is not None and default["provider"] == provider:
        return default["effort"]
    return config.SESSION_OPTIONS[provider]["effort"]
