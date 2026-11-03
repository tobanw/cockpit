from __future__ import annotations

import sys
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from cockpit import db, gcloud, store
from tests.conftest import FAKE_GCLOUD, World
from tests.fake_gcloud import GOOD_CODE, LINK

NOW = datetime(2026, 10, 6, 5, 15, tzinfo=UTC)


def fake(tmp_path: Path, state: str) -> list[str]:
    state_file = tmp_path / "gcloud-state"
    state_file.write_text(state)
    return [sys.executable, str(FAKE_GCLOUD), str(state_file)]


def test_check_is_empty_when_the_token_refreshes(tmp_path: Path) -> None:
    assert gcloud.check(fake(tmp_path, "ok")) == ""


def test_check_says_what_gcloud_said_when_the_sign_in_lapsed(tmp_path: Path) -> None:
    assert gcloud.check(fake(tmp_path, "lapsed")) == (
        "There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during"
        " non-interactive execution."
    )


def test_a_lapse_and_a_sign_in_made_elsewhere_are_recorded_with_their_times(world: World) -> None:
    conn = db.connect(world.db_path)
    assert gcloud.status(conn) is None
    # The first check after a start: signed in, but when is unknown.
    gcloud.record_check(conn, "", NOW, NOW)
    first = gcloud.status(conn)
    assert first is not None
    assert (first["ok"], first["since"], first["signed_in_at"], first["lapses_at"]) == (True, "2026-10-06T05:15:00Z", None, None)
    gcloud.record_check(conn, "Reauthentication failed.", NOW + timedelta(minutes=10), NOW + timedelta(minutes=10))
    gcloud.record_check(conn, "Reauthentication failed.", NOW + timedelta(minutes=20), NOW + timedelta(minutes=20))
    lapsed = gcloud.status(conn)
    assert lapsed is not None
    assert (lapsed["ok"], lapsed["error"], lapsed["since"], lapsed["checked_at"], lapsed["lapses_at"]) == (
        False, "Reauthentication failed.", "2026-10-06T05:25:00Z", "2026-10-06T05:35:00Z", None,
    )
    # Signed in at a terminal: the next check finds it, and counts from then.
    gcloud.record_check(conn, "", NOW + timedelta(minutes=30), NOW + timedelta(minutes=30))
    gcloud.record_check(conn, "", NOW + timedelta(minutes=40), NOW + timedelta(minutes=40))
    back = gcloud.status(conn)
    assert back is not None
    assert (back["since"], back["signed_in_at"], back["lapses_at"]) == (
        "2026-10-06T05:45:00Z", "2026-10-06T05:45:00Z", "2026-10-06T20:45:00Z",
    )


def test_a_check_that_began_before_a_sign_in_leaves_the_sign_in(world: World) -> None:
    conn = db.connect(world.db_path)
    gcloud.record_check(conn, "Reauthentication failed.", NOW, NOW)
    # The user signs in from the page while the next check still runs with the old token.
    gcloud.record_sign_in(conn, NOW + timedelta(minutes=10, seconds=5))
    gcloud.record_check(conn, "Reauthentication failed.", NOW + timedelta(minutes=10), NOW + timedelta(minutes=10, seconds=20))
    record = gcloud.status(conn)
    assert record is not None
    assert (record["ok"], record["signed_in_at"]) == (True, "2026-10-06T05:25:05Z")
    # Within one second: the sign-in is stored as 05:35:00, the check began at 05:35:00.1.
    gcloud.record_sign_in(conn, NOW + timedelta(minutes=20, microseconds=200_000))
    gcloud.record_check(conn, "Reauthentication failed.", NOW + timedelta(minutes=20, microseconds=100_000), NOW + timedelta(minutes=20, seconds=9))
    assert gcloud.status(conn)["ok"] is True  # ty: ignore[not-subscriptable]


def test_user_signs_in_from_the_page_with_the_code_google_shows(world: World, tmp_path: Path) -> None:
    (tmp_path / "gcloud-state").write_text("lapsed")
    started = world.client.post("/api/gcloud/sign-in", headers=world.user())
    assert started.status_code == 200, started.text
    assert started.json() == {"url": LINK}
    finished = world.client.post("/api/gcloud/code", json={"code": f"  {GOOD_CODE}\n"}, headers=world.user())
    assert finished.status_code == 200, finished.text
    assert finished.json()["account"] == "sam@example.com"
    status = world.client.get("/api/state").json()["gcloud"]
    assert status["ok"] is True
    signed_in = datetime.fromisoformat(status["signed_in_at"])
    assert abs(signed_in - datetime.now(UTC)) < timedelta(minutes=1)
    assert datetime.fromisoformat(status["lapses_at"]) == signed_in + gcloud.LAPSE_AFTER


def test_a_wrong_code_ends_the_sign_in_and_is_not_repeated(world: World) -> None:
    assert world.client.post("/api/gcloud/sign-in", headers=world.user()).status_code == 200
    wrong = world.client.post("/api/gcloud/code", json={"code": "4/0wrong"}, headers=world.user())
    assert wrong.status_code == 400
    assert wrong.json()["detail"] == (
        "gcloud did not sign in: invalid_grant: Bad Request. Press Sign in to gcloud to try again"
    )
    again = world.client.post("/api/gcloud/code", json={"code": GOOD_CODE}, headers=world.user())
    assert again.status_code == 400
    assert "no gcloud sign-in is waiting for a code" in again.json()["detail"]
    assert world.client.get("/api/state").json()["gcloud"] is None


def test_a_new_sign_in_replaces_the_one_waiting(world: World) -> None:
    for _ in range(2):
        assert world.client.post("/api/gcloud/sign-in", headers=world.user()).status_code == 200
    finished = world.client.post("/api/gcloud/code", json={"code": GOOD_CODE}, headers=world.user())
    assert finished.status_code == 200, finished.text


def test_gcloud_without_a_link_fails_loudly(world: World, tmp_path: Path) -> None:
    (tmp_path / "gcloud-state").write_text("no-link")
    response = world.client.post("/api/gcloud/sign-in", headers=world.user())
    assert response.status_code == 400
    assert response.json()["detail"] == (
        "gcloud gave no sign-in link: There was a problem with web authentication."
    )


@pytest.mark.parametrize("code", ["", "two words"])
def test_the_code_is_one_word(world: World, code: str) -> None:
    response = world.client.post("/api/gcloud/code", json={"code": code}, headers=world.user())
    assert response.status_code == 400


def test_only_user_signs_in_to_gcloud(world: World) -> None:
    assert world.client.post("/api/gcloud/sign-in", headers=world.agent()).status_code == 403
    assert world.client.post("/api/gcloud/code", json={"code": GOOD_CODE}, headers=world.agent()).status_code == 403


def test_a_sign_in_nobody_finished_ends(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gcloud, "WAIT_FOR_CODE_SECONDS", 0.2)
    sign_in = gcloud.SignIn(fake(tmp_path, "ok"))
    assert sign_in.start() == LINK
    for _ in range(50):
        if sign_in._process is None:
            break
        time.sleep(0.05)
    with pytest.raises(store.Invalid, match="no gcloud sign-in is waiting"):
        sign_in.finish(GOOD_CODE)
