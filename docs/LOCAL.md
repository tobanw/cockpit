# Local hosting and Codex

See the README for installation commands. These additions preserve Google/HTTPS mode
and the existing Claude delivery path for setups without new configuration keys.

## Local authentication

`auth_mode = "local"` accepts only `http://127.0.0.1:8790` or `http://localhost:8790`.
The server still binds IPv4 loopback and disables proxy header handling. Each request
checks the socket peer and the exact Host, including its port, before authentication.
Browser writes require the configured Origin, including sign-in and sign-out. There
is no CORS allowance for other origins. Do not put a forwarding proxy in front of
local mode: use Google/HTTPS mode for remote access.

`cockpit login` sends the mode-0600 `local-login-token` to `/auth/local/code` in an
Authorization header over a proxy-free loopback connection. The server returns an
in-memory code that works once and expires after two minutes. The CLI opens
`/auth/local#<code>`. A same-origin script removes the fragment from history and
POSTs the code to `/auth/local`, which issues a signed `cockpit_local_session` cookie
with HttpOnly, SameSite=Strict and Path=/. Local cookies cannot use the HTTPS-only
`__Host-` prefix. Google mode continues to use its existing Secure cookies. Neither
mode accepts the agents' bearer token as a browser sign-in credential.

Delete the local login token and restart Cockpit to rotate it. Replacing `cookie-key`
invalidates existing browser sessions. No credentials belong in the repository.

## Platform and providers

`local.py` generates a launchd plist whose program arguments are an absolute Python
path and `-m cockpit.server`; the installed venv supplies the code. No shell parses
those arguments. PATH is captured at installation so provider tools remain available
after login. On Linux, Claude commands retain their separate systemd scope; on macOS
they run directly. `claude_sockets_dir` can override the platform default.

`cockpit deploy` (`local.deploy`) builds from `git archive` of `deploy_branch`'s last
commit, never the working tree. It installs that tree into a scratch venv and imports
`cockpit.server` there first, then reinstalls it into the LaunchAgent's Python (read from
the plist) and pushes the branch to `origin` (a failed push is reported, not fatal). The
restart is `launchctl kickstart -k`, started in a new session after a short delay so it
outlives the command, which may be run by a Codex agent inside the server being
restarted. The new package changes `build_version`, so open pages show Reload (UI-13).

`providers` enables Claude, Codex, or both; `default_provider` chooses new sessions
unless the request explicitly selects one. Existing sessions keep their provider.
`messages.provider` persists explicit selection across retries. `codex_threads`
records the identity, working directory, name, latest reply and outcome of conversations
created by Cockpit. UUIDs remain compatible with the existing item/step contracts.

`codex_agent.py` multiplexes newline-delimited JSON over a private stdio child process.
It initializes once, correlates request IDs, handles notifications on a dedicated
reader, and routes server requests to user-only HTTP endpoints. It does not open a
network listener. Codex runs with workspace-write and on-request approvals, while
retaining the CLI's model/login and managed restrictions. The child PATH includes
the installed venv so its agents can find `cockpit`.

Command/file approvals accept or decline only the current call; permission requests
grant at most the exact requested permissions for the turn. Structured question
answers return against their original request ID. Unknown interactive request types
receive a protocol error rather than being auto-approved or left waiting silently.
Turn completion, server resolution and disconnects clear stale prompts. Completed
replies enter the existing `session_turns` history table, ended to the millisecond
(`db.now_iso_ms`, as is a thread's `updated_at`), so two turns in one second both stay and a
turn that ends in the second Cockpit's archive message went counts as ending after it; an item's history
(`history.item_history`) reads a turn's times in whole seconds, as it compares every other time. Natural-language questions
can become steps through the existing question synchronizer.

Cockpit only resumes threads in its own registry. It does not attempt to steer active
desktop/terminal threads, whose process ownership cannot be established by reading
stored logs. Shutdown interrupts the app-server; persistent thread IDs survive for a
later resume. Disconnects and timeouts are recorded as failures/uncertain delivery.

The provider tests use an isolated fake stdio process and fake app-server requests;
they do not consume model usage. A live smoke check should use a disposable thread,
send a tool-free short prompt, verify completion, then archive that thread.
