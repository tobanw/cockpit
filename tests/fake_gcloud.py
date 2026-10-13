"""A stand-in for gcloud's sign-in commands: `fake_gcloud.py STATE_FILE <gcloud arguments>`.

STATE_FILE holds "ok" (or is missing), "lapsed", or "no-link". The code that signs in is GOOD_CODE;
a successful sign-in writes "ok" to STATE_FILE, as a real one makes the token refresh work again.
"""

import sys
from pathlib import Path

GOOD_CODE = "4/0good-code"
LINK = "https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=x&state=s"


def main() -> None:
    state_file = Path(sys.argv[1])
    args = sys.argv[2:]
    state = state_file.read_text().strip() if state_file.exists() else "ok"

    if args[:2] == ["config", "config-helper"]:
        if state == "lapsed":
            print(
                "ERROR: (gcloud.config.config-helper) There was a problem refreshing your current auth tokens: "
                "Reauthentication failed. cannot prompt during non-interactive execution.\nPlease run:\n\n"
                "  $ gcloud auth login\n",
                file=sys.stderr,
            )
            sys.exit(1)
        sys.exit(0)

    if args[:2] == ["auth", "login"]:
        if state == "no-link":
            print("ERROR: (gcloud.auth.login) There was a problem with web authentication.", file=sys.stderr)
            sys.exit(1)
        print(f"Go to the following link in your browser, and complete the sign-in prompts:\n\n    {LINK}\n", file=sys.stderr, flush=True)
        print("Once finished, enter the verification code provided in your browser: ", end="", flush=True)
        code = sys.stdin.readline().strip()
        if code != GOOD_CODE:
            print(f"ERROR: (gcloud.auth.login) Malformed auth code: {code}", file=sys.stderr)
            print("ERROR: (gcloud.auth.login) invalid_grant: Bad Request", file=sys.stderr)
            sys.exit(1)
        state_file.write_text("ok")
        print("\nYou are now logged in as [sam@example.com].\nYour current project is [example-dev-project].", file=sys.stderr)
        sys.exit(0)

    sys.exit(f"fake_gcloud.py does not know {args}")


if __name__ == "__main__":
    main()
