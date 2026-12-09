"""The model each kind of session starts on when nothing else picks one (SPEC CONTROL-35): new tasks, the sweeper
and reviews. Each is the user's pick of provider, model and effort on the Settings page, or Automatic: no pick,
so the session starts as it did before the setting, on the setup's default provider (the sweeper on Claude, with
its Codex fallback) and that provider's first model and default effort. A pick names what is offered now; one
the setup no longer offers counts as Automatic, so a setup change never leaves a session unable to start."""

from __future__ import annotations

import sqlite3
from typing import Any

from cockpit import config, db

KEY = "model_defaults"
ROLES = ("task", "sweeper", "review")
# The sweeper runs on Claude or Codex only (sweeper.py).
SWEEPER_PROVIDERS = ("claude", "codex")


class Invalid(ValueError):
    pass


def providers(role: str) -> list[str]:
    """The providers a `role` may pick: the enabled ones, and for the sweeper only Claude and Codex."""
    enabled = list(config.setup().providers)
    return [each for each in enabled if each in SWEEPER_PROVIDERS] if role == "sweeper" else enabled


def check(conn: sqlite3.Connection, role: str, provider: str, model: str, effort: str | None) -> None:
    """Refuse a pick the setup does not offer `role`."""
    if role not in ROLES:
        raise Invalid(f"no model default for {role!r}; pick one of {', '.join(ROLES)}")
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
    if role not in ROLES:
        raise Invalid(f"no model default for {role!r}; pick one of {', '.join(ROLES)}")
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


def view(conn: sqlite3.Connection) -> dict[str, Any]:
    """What the Settings page shows: each role's pick (None for Automatic), the providers it may pick, and each
    enabled provider's models and efforts with its default effort."""
    return {
        "picks": {role: get(conn, role) for role in ROLES},
        "providers": {role: providers(role) for role in ROLES},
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


def review_pick(conn: sqlite3.Connection, provider: str | None, model: str | None) -> tuple[str, str, str | None]:
    """The provider, model and effort a new review session starts on: the repository's own provider and model from
    the setup first, then the review default, then the setup's default provider and its first model."""
    default = get(conn, "review")
    runs = provider or (default["provider"] if default else config.setup().default_provider)
    if default is not None and default["provider"] == runs and model in (None, default["model"]):
        return runs, default["model"], default["effort"]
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
