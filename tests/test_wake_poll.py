"""The wake poll (server.wake_sweeper_forever) sends what it found due even when a later part of the poll fails."""

from __future__ import annotations

from typing import Any

import pytest

from cockpit import config, delivery, server, store
from tests.conftest import World


class Stop(BaseException):
    """Ends the poll's endless loop after one round."""


class Recorder:
    def __init__(self) -> None:
        self.sent: list[int] = []

    def send(self, message_id: int) -> None:
        self.sent.append(message_id)

    def lookup(self, session_id: str) -> None:
        return None


class AtOnce:
    """A thread that runs its target when started, so the test sees what the poll dispatched."""

    def __init__(self, target: Any, args: tuple[Any, ...], daemon: bool) -> None:
        self.target, self.args = target, args

    def start(self) -> None:
        self.target(*self.args)


def test_messages_found_due_go_out_when_a_later_part_of_the_poll_fails(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A Take back wait that ended is cleared in its own commit; were its send dropped with the poll, nothing would
    send the message again until a restart failed it."""
    monkeypatch.setattr(config, "DB_PATH", world.db_path)
    monkeypatch.setattr(server, "expire_permissions_once", lambda: None)
    monkeypatch.setattr(server, "launch_briefing_once", lambda deliverer: None)
    monkeypatch.setattr(delivery, "take_back_due", lambda conn, now: [42])

    def broken(conn: Any) -> None:
        raise RuntimeError("release failed")

    def sleep(seconds: float) -> None:
        raise Stop

    monkeypatch.setattr(store, "release_held", broken)
    monkeypatch.setattr(server.time, "sleep", sleep)
    monkeypatch.setattr(server.threading, "Thread", AtOnce)
    recorder = Recorder()
    with pytest.raises(Stop):
        server.wake_sweeper_forever(recorder, world.cache)  # ty: ignore[invalid-argument-type]
    assert recorder.sent == [42]
