from __future__ import annotations

import base64
import json
import time

from fastapi.testclient import TestClient

from cockpit import auth
from cockpit.app import STATIC_DIR
from tests.conftest import COOKIE_KEY, EMAIL, ORIGIN, TOKEN, World

GOOD_CLAIMS = {
    "iss": "https://accounts.google.com",
    "aud": "client-id",
    "exp": time.time() + 600,
    "email_verified": True,
    "hd": "keeper.ai",
    "email": "fela@keeper.ai",
}


def id_token(claims: dict) -> str:
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b"=").decode()
    return f"header.{payload}.signature"


def test_admitted_only_for_the_setup_account() -> None:
    now = time.time()
    assert auth.admitted(GOOD_CLAIMS, "client-id", now, EMAIL)
    assert auth.admitted(GOOD_CLAIMS | {"email": "Fela@Keeper.ai"}, "client-id", now, EMAIL)
    for change in (
        {"email": "cody@keeper.ai"},
        {"email_verified": False},
        {"aud": "someone-else"},
        {"exp": now - 1},
        {"hd": "gmail.com"},
        {"iss": "https://evil.example"},
    ):
        assert not auth.admitted(GOOD_CLAIMS | change, "client-id", now, EMAIL), change
    workspace_claims_without_hd = {key: value for key, value in GOOD_CLAIMS.items() if key != "hd"}
    assert not auth.admitted(workspace_claims_without_hd, "client-id", now, EMAIL)


def test_a_personal_google_account_signs_in_without_a_workspace_domain() -> None:
    now = time.time()
    personal = {key: value for key, value in GOOD_CLAIMS.items() if key != "hd"} | {"email": "ana@gmail.com"}
    assert auth.admitted(personal, "client-id", now, "ana@gmail.com")
    assert not auth.admitted(personal | {"hd": "gmail.com"}, "client-id", now, "ana@gmail.com")
    assert not auth.admitted(personal, "client-id", now, EMAIL)
    start = auth.start_sign_in(auth.GoogleClient("client-id", "s" * 24), ORIGIN, "ana@gmail.com")
    assert "hd=" not in start.redirect_url and "login_hint=ana%40gmail.com" in start.redirect_url
    workspace = auth.start_sign_in(auth.GoogleClient("client-id", "s" * 24), ORIGIN, EMAIL)
    assert "hd=keeper.ai" in workspace.redirect_url


def test_session_cookie_signature_and_expiry() -> None:
    key = COOKIE_KEY
    value = auth.session_cookie_value(key, EMAIL, 2_000_000_000)
    assert auth.session_cookie_valid(value, key, EMAIL, 1_999_999_999)
    assert not auth.session_cookie_valid(value, key, EMAIL, 2_000_000_001)
    assert not auth.session_cookie_valid(value, b"x" * 32, EMAIL, 1_999_999_999)
    assert not auth.session_cookie_valid(value[:-1] + "0", key, EMAIL, 1_999_999_999)
    # A new account in the setup file signs the old one out.
    assert not auth.session_cookie_valid(value, key, "ana@gmail.com", 1_999_999_999)


def test_unauthenticated_page_redirects_and_api_401(anonymous: TestClient) -> None:
    assert anonymous.get("/").status_code == 302
    assert anonymous.get("/").headers["location"] == auth.SIGN_IN_PATH
    response = anonymous.get("/api/state")
    assert response.status_code == 401
    assert response.json() == {"detail": "sign in first"}
    assert anonymous.get("/healthz").json() == {"ok": True}


def test_overview_preview_is_a_signed_in_page(anonymous: TestClient, world: World) -> None:
    assert anonymous.get("/preview/overview").headers["location"] == auth.SIGN_IN_PATH
    page = world.client.get("/preview/overview")
    assert page.status_code == 200
    assert '<script src="/static/preview-overview.js" defer></script>' in page.text
    # The page follows the look Fela picked (UI-29).
    assert '<script src="/static/look.js"></script>' in page.text


def test_every_page_follows_the_look() -> None:
    # A page without these two shows the game look whatever Fela picked (UI-29).
    pages = sorted(STATIC_DIR.glob("*.html"))
    assert pages
    for page in pages:
        text = page.read_text()
        assert '<link rel="stylesheet" href="/static/classic.css">' in text, page.name
        assert '<script src="/static/look.js"></script>' in text, page.name


def test_sign_in_round_trip(anonymous: TestClient, world: World) -> None:
    start = anonymous.get(auth.SIGN_IN_PATH)
    assert start.status_code == 302
    assert start.headers["location"].startswith(auth.GOOGLE_AUTHORIZATION_ENDPOINT)
    cookie = start.cookies[auth.SIGN_IN_COOKIE]
    state = cookie.split(".")[0]
    world.exchange_result.update({"id_token": id_token(GOOD_CLAIMS)})
    anonymous.cookies.set(auth.SIGN_IN_COOKIE, cookie)
    done = anonymous.get(auth.CALLBACK_PATH, params={"state": state, "code": "c"})
    assert done.status_code == 302
    assert auth.SESSION_COOKIE in done.headers["set-cookie"]


def test_callback_rejects_mismatched_state(anonymous: TestClient, world: World) -> None:
    start = anonymous.get(auth.SIGN_IN_PATH)
    anonymous.cookies.set(auth.SIGN_IN_COOKIE, start.cookies[auth.SIGN_IN_COOKIE])
    world.exchange_result.update({"id_token": id_token(GOOD_CLAIMS)})
    response = anonymous.get(auth.CALLBACK_PATH, params={"state": "forged", "code": "c"})
    assert response.status_code == 400
    # The error page follows the look Fela picked (UI-29).
    assert "<script src='/static/look.js'></script>" in response.text
    assert auth.SESSION_COOKIE not in response.headers.get("set-cookie", "").split("=")[0]


def test_callback_rejects_other_account(anonymous: TestClient, world: World) -> None:
    start = anonymous.get(auth.SIGN_IN_PATH)
    cookie = start.cookies[auth.SIGN_IN_COOKIE]
    anonymous.cookies.set(auth.SIGN_IN_COOKIE, cookie)
    world.exchange_result.update({"id_token": id_token(GOOD_CLAIMS | {"email": "x@keeper.ai"})})
    response = anonymous.get(auth.CALLBACK_PATH, params={"state": cookie.split(".")[0], "code": "c"})
    assert response.status_code == 403
    assert "x@keeper.ai" in response.text


def test_browser_writes_need_cockpit_origin(world: World) -> None:
    body = {"key": "note:a", "title": "A"}
    assert world.client.put("/api/items", json=body).status_code == 403
    assert world.client.put("/api/items", json=body, headers={"origin": "https://evil.sslip.io"}).status_code == 403
    assert world.client.put("/api/items", json=body, headers=world.fela()).status_code == 200
    assert world.client.post("/auth/sign-out").status_code == 403


def test_agent_writes_need_a_name(world: World) -> None:
    client = TestClient(world.client.app, base_url=ORIGIN)
    body = {"key": "note:a", "title": "A"}
    headers = {"authorization": f"Bearer {TOKEN}"}
    response = client.put("/api/items", json=body, headers=headers)
    assert response.status_code == 400
    response = client.put("/api/items", json=body, headers=world.agent("sweep"))
    assert response.status_code == 200
    assert response.json()["updated_by"] == "agent:sweep"
    assert client.put("/api/items", json=body, headers=world.agent("Fela Bot")).status_code == 400


def test_security_headers(world: World) -> None:
    response = world.client.get("/api/state")
    assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
    assert response.headers["cache-control"] == "no-store"
