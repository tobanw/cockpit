from __future__ import annotations

import json
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

from cockpit.attribution import LINEAR_COMMENT, refusal

SIGNED = "**[Claude Code]** _written and posted by Claude Code on Sam's behalf_\n\nCI is green on 4f2a1c0."
UNSIGNED = "CI is green on 4f2a1c0.\n\n**[Claude Code]**"


def bash(command: str) -> dict:
    return {"tool_name": "Bash", "tool_input": {"command": command}}


def linear(body: str) -> dict:
    return {"tool_name": LINEAR_COMMENT, "tool_input": {"issueId": "AI-3508", "body": body}}


def test_linear_comment_needs_the_attribution_first() -> None:
    assert refusal(linear(SIGNED)) is None
    assert "first line" in refusal(linear(UNSIGNED))
    assert "no text" in refusal({"tool_name": LINEAR_COMMENT, "tool_input": {"issueId": "AI-3508"}})


@pytest.mark.parametrize("command", [
    "gh pr comment 12 --repo Keeper-Dating/algo --body {text}",
    "gh issue comment 7 -b {text}",
    "cd ~/dev/keeper/algo && gh pr comment 12 --body={text}",
    "GH_REPO=Keeper-Dating/algo gh pr review 12 --approve --body {text}",
])
def test_quoted_body(command: str) -> None:
    assert refusal(bash(command.format(text=shlex.quote(SIGNED)))) is None
    assert "first line" in refusal(bash(command.format(text=shlex.quote(UNSIGNED))))


def test_body_from_a_cat_heredoc() -> None:
    template = "gh pr comment 12 --body \"$(cat <<'EOF'\n{text}\nEOF\n)\""
    assert refusal(bash(template.format(text=SIGNED))) is None
    assert "first line" in refusal(bash(template.format(text=UNSIGNED)))


def test_body_file_from_stdin_heredoc() -> None:
    template = "gh pr comment 12 --body-file - <<'EOF'\n{text}\nEOF"
    assert refusal(bash(template.format(text=SIGNED))) is None
    assert "first line" in refusal(bash(template.format(text=UNSIGNED)))


def test_body_file(tmp_path: Path) -> None:
    signed, unsigned = tmp_path / "signed.md", tmp_path / "unsigned.md"
    signed.write_text(SIGNED)
    unsigned.write_text(UNSIGNED)
    assert refusal(bash(f"gh pr comment 12 --body-file {signed}")) is None
    assert refusal(bash(f"gh pr comment 12 -F '{signed}'")) is None
    assert refusal(bash(f"gh pr comment 12 --body-file - < {signed}")) is None
    assert "first line" in refusal(bash(f"gh pr comment 12 --body-file {unsigned}"))
    assert "no text" in refusal(bash(f"gh pr comment 12 --body-file {tmp_path / 'missing.md'}"))


def test_every_post_in_a_command_is_checked() -> None:
    signed = shlex.quote(f"{SIGNED}\n\nFirst.")
    assert "first line" in refusal(bash(f"gh pr comment 1 --body {signed} && gh pr comment 2 --body hi"))
    assert "first line" in refusal(bash("gh pr comment 1 --delete-last --yes; gh issue comment 2 --body hi"))
    assert refusal(bash(f"gh pr comment 1 --body {signed} && gh pr comment 2 --body {signed}")) is None


def test_a_post_that_gives_its_text_twice_is_refused() -> None:
    # CODEX-92: gh posts the last --body, and the hook reads the first.
    signed = shlex.quote(SIGNED)
    for command in (
        f"gh pr comment 1 --repo Keeper-Dating/algo --body {signed} --body Unsigned",
        f"gh pr comment 1 -b {signed} -bUnsigned",
        f"gh pr review 1 --comment --body={signed} --body-file notes.md",
        f"gh pr review 1 -cb {signed} -F notes.md",
    ):
        assert "gh posts only the last" in refusal(bash(command)), command
    # A second post's text, after the first ends, is that post's own.
    assert refusal(bash(f"gh pr comment 1 --body {signed}; echo --body x")) is None
    # Bash reads the rest of a heredoc's declaration line as the command's words, and joins a line ending in a
    # backslash to the next, within a word too.
    for command in (
        f"gh pr comment 1 --body-file - <<'EOF' --body Unsigned\n{SIGNED}\nEOF",
        f"gh pr comment 1 --body {signed} --bo\\\ndy Unsigned",
    ):
        assert "gh posts only the last" in refusal(bash(command)), command


def test_the_text_comes_from_the_posts_own_options(tmp_path: Path) -> None:
    # From the fix review of CODEX-92: the text a body option carries, or a later command, names no file of the post's.
    signed = tmp_path / "signed.md"
    signed.write_text(SIGNED)
    for command in (
        f"gh pr comment 1 --body 'Example: --body-file {signed} shows it'",
        f"gh pr comment 1 --body Unsigned; echo --body-file {signed}",
    ):
        assert "first line" in refusal(bash(command)), command
    assert refusal(bash(f"gh pr comment 1 --body-file {signed}")) is None
    assert refusal(bash(f"gh pr comment 1 --body-file - < {signed}")) is None
    assert refusal(bash(f"gh pr comment 1 --body-file - <{signed} && echo done")) is None
    assert "first line" in refusal(bash("gh pr comment 1 --body $'Unsigned\\n**[Claude Code]**'"))


def test_the_call_is_read_as_bash_reads_it(tmp_path: Path) -> None:
    # From the second fix review of CODEX-92. Single quotes keep a backslash-newline, a continuation can split the
    # command's own words, a comment ends at its line's end, a `$(...)` body takes only its own heredoc, and gh reads
    # the last of several stdin redirections.
    signed = tmp_path / "signed.md"
    signed.write_text(SIGNED)
    for command, reason in (
        ("gh pr comment 1 --body 'Unsigned\\\n**[Claude Code]** by Claude'", "first line"),
        ("gh pr \\\n  comment 1 --body Unsigned", "first line"),
        (f"gh pr comment 1 --body \"$(printf Unsigned)\"; cat <<'EOF'\n{SIGNED}\nEOF", "a `$` or a backtick"),
        ("gh pr comment 1 --body \"Unsigned$(printf '\\n')**[Claude Code]**\"", "a `$` or a backtick"),
        (f"gh pr comment 1 --body-file - <<EOF\n$(printf 'x\\n'){SIGNED}\nEOF", "cannot split"),
    ):
        assert reason in refusal(bash(command)), command
    assert refusal(bash(f"gh pr comment 1 --body-file - <<'EOF'\n$(printf 'x\\n'){SIGNED}\nEOF")) is None
    for command in (
        f"gh pr comment 1 --body-file - <<'A' <<'B'\n{SIGNED}\nA\nUnsigned\nB",
        f"gh pr comment 1 --body-file - <<'EOF' < /dev/null\n{SIGNED}\nEOF",
    ):
        assert "redirects its stdin 2 times" in refusal(bash(command)), command
    assert refusal(bash(f"gh pr comment 1 --body {shlex.quote(SIGNED)} # done\necho --body x")) is None
    assert refusal(bash(f"gh pr comment 1 \\\n  --body-file - <<'EOF' # the text\n{SIGNED}\nEOF\necho done")) is None
    assert refusal(bash(f"gh pr comment 1 --body-file - <<< {shlex.quote(SIGNED)}")) is None
    assert refusal(bash(f"gh pr comment 1 --body \"$(cat <<'EOF'\n{SIGNED}\nIt's \"green\"\nEOF\n)\" && echo ok")) is None


def test_a_relative_body_file_is_read_where_bash_opens_it(tmp_path: Path) -> None:
    # From the second fix review of CODEX-92: after a `cd`, a relative --body-file names a file in the new folder.
    (tmp_path / "base").mkdir()
    (tmp_path / "other").mkdir()
    (tmp_path / "base" / "body.md").write_text(SIGNED)
    (tmp_path / "other" / "body.md").write_text(UNSIGNED)
    (tmp_path / "other" / "signed.md").write_text(SIGNED)

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(tmp_path / "base")}

    assert refusal(call("gh pr comment 1 --body-file body.md")) is None
    assert "first line" in refusal(call("cd ../other && gh pr comment 1 --body-file body.md"))
    assert refusal(call(f"cd {tmp_path}/other && gh pr comment 1 -F signed.md")) is None
    # A `cd` the hook cannot follow leaves a relative path unread.
    assert "no text" in refusal(call("cd \"$(mktemp -d)\" && gh pr comment 1 --body-file body.md"))
    assert "no text" in refusal(call("(cd ../other); gh pr comment 1 --body-file body.md"))
    assert "no text" in refusal(bash("gh pr comment 1 --body-file body.md"))


def test_a_body_file_the_call_writes_is_read_as_it_wrote_it(tmp_path: Path) -> None:
    # From the third fix review of CODEX-92: the file on disk is not what the post reads when the call writes it first.
    (tmp_path / "body.md").write_text(SIGNED)

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(tmp_path)}

    unsigned = f"cat > body.md <<'EOF'\n{UNSIGNED}\nEOF\ngh pr comment 1 --body-file body.md"
    assert "first line" in refusal(call(unsigned))
    assert refusal(call(f"cat > new.md <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file new.md")) is None
    assert refusal(call(f"cat <<'EOF' > new.md\n{SIGNED}\nEOF\ngh pr comment 1 --body-file - < new.md")) is None
    # Any other command that names the file may change it; so may one that writes it only when another fails.
    for command in (
        "printf x > body.md; gh pr comment 1 --body-file body.md",
        f"cat > body.md <<'EOF'\n{SIGNED}\nEOF\nsed -i s/Claude/x/ body.md; gh pr comment 1 --body-file body.md",
        f"false && cat > new.md <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file new.md",
        f"cat > new.md <<'EOF' || true\n{SIGNED}\nEOF\ngh pr comment 1 --body-file new.md",
    ):
        assert "no text" in refusal(call(command)), command
    assert refusal(call(f"git status && cat > new.md <<'EOF' && gh pr comment 1 -F new.md\n{SIGNED}\nEOF")) is None


def test_a_post_bash_runs_inside_another_word_is_checked(tmp_path: Path) -> None:
    # From the third fix review of CODEX-92: a quoted `$(...)` or a backtick runs its commands too, and a post can
    # follow a keyword or another program.
    for command in (
        f"gh pr comment 1 --body {shlex.quote(SIGNED)}; url=\"$(gh pr comment 2 --body Unsigned)\"",
        "echo `gh pr comment 2 --body Unsigned`",
        "echo \"`gh pr comment 2 --body Unsigned`\"",
        "if true; then gh pr comment 2 --body Unsigned; fi",
    ):
        assert "first line" in refusal(bash(command)), command
    assert "xargs" in refusal(bash("echo 2 | xargs -I{} gh pr comment {} --body Unsigned"))
    # From the fix review of CODEX-92: xargs puts its input into a shell's script too.
    under_xargs = "printf 'CI passed\\nChecks green\\0' | xargs -0 -I{} bash -c 'gh pr comment 123 --body \"{} [Claude Code]\"'"
    assert "xargs" in refusal(bash(under_xargs))
    # A substitution's post cannot read a file the call may have written.
    (tmp_path / "signed.md").write_text(SIGNED)
    assert "no text" in refusal(bash(f"x=\"$(gh pr comment 2 -F {tmp_path}/signed.md)\""))
    assert refusal(bash(f"gh pr comment 1 --body \"$(cat <<'EOF'\n{SIGNED}\nEOF\n)\"")) is None


def test_the_folder_is_the_one_bash_surely_moved_to(tmp_path: Path) -> None:
    # From the third fix review of CODEX-92: a `cd` bash may skip, or one in a pipe or the background, leaves the
    # folder unknown, and cd's options are no folder.
    (tmp_path / "base").mkdir()
    (tmp_path / "other").mkdir()
    (tmp_path / "base" / "body.md").write_text(UNSIGNED)
    (tmp_path / "other" / "body.md").write_text(SIGNED)

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(tmp_path / "base")}

    for command in (
        "false && cd ../other; gh pr comment 1 --body-file body.md",
        "true || cd ../other && gh pr comment 1 --body-file body.md",
        "cd ../other | cat; gh pr comment 1 --body-file body.md",
        "cd ../other & gh pr comment 1 --body-file body.md",
        "if cd ../other; then gh pr comment 1 --body-file body.md; fi",
    ):
        assert "no text" in refusal(call(command)), command
    for command in (
        "cd -- ../other && gh pr comment 1 --body-file body.md",
        "cd -P ../other; gh pr comment 1 --body-file body.md",
        "cd .. && cd other && gh pr comment 1 --body-file body.md",
    ):
        assert refusal(call(command)) is None, command


def test_a_shape_the_hook_cannot_follow_is_refused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # From the fourth fix review of CODEX-92.
    (tmp_path / "base").mkdir()
    (tmp_path / "other").mkdir()
    base, other = tmp_path / "base", tmp_path / "other"
    (base / "body.md").write_text(UNSIGNED)
    (other / "body.md").write_text(SIGNED)
    (base / "signed.md").write_text(SIGNED)
    (base / "alias.md").symlink_to(base / "signed.md")

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(base)}

    # A heredoc bash expands runs its `$(...)`; an unreadable call is refused whatever stands before `gh`.
    for command in (
        f"gh pr comment 2 --body-file - <<EOF\n{SIGNED}\n$(gh pr comment 1 --body Unsigned)\nEOF",
        "if true; then gh pr comment 1 --body $'Unsigned\\x0a[Claude Code]'; fi",
        "g\"h\" pr comment 1 --body $'Unsigned\\x0a[Claude Code]'",
    ):
        assert "cannot split" in refusal(call(command)), command
    # A post's output, a write through a link, a changed variable, or any other command before the post may change
    # the file; cd with two folders stays where it is.
    monkeypatch.setenv("ATTRIBUTION_TEST_DIR", str(other))
    for command in (
        f"gh pr comment 1 --body {shlex.quote(SIGNED)} > signed.md; gh pr comment 2 --body-file signed.md",
        f"cat > alias.md <<'EOF'\n{UNSIGNED}\nEOF\ngh pr comment 2 --body-file signed.md",
        f"export ATTRIBUTION_TEST_DIR={base}; cd \"$ATTRIBUTION_TEST_DIR\" && gh pr comment 2 --body-file body.md",
        "cd ../other ignored; gh pr comment 2 --body-file body.md",
        "cd ../other && gh pr comment 2 --body-file \"$PWD/body.md\"",
    ):
        assert refusal(call(command)) is not None, command
    # An unquoted pattern in the text is what bash expands it to.
    assert "unquoted" in refusal(call("gh pr comment 1 --body [Claude\\ Code]"))
    # A written file named with a variable, and an absolute cd after a command the hook cannot follow, read as bash does.
    job = f"cat > \"$ATTRIBUTION_TEST_DIR/new.md\" <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file \"$ATTRIBUTION_TEST_DIR/new.md\""
    assert refusal(call(job)) is None
    assert refusal(call(f"source /dev/null; cd {other} && cat > new2.md <<'EOF' && gh pr comment 1 -F new2.md\n{SIGNED}\nEOF")) is None
    assert refusal(call(f"cd {other} && gh pr comment 1 --body-file body.md")) is None


def test_a_post_another_program_runs_or_a_side_effect_changes_is_checked(tmp_path: Path) -> None:
    # From the fifth fix review of CODEX-92.
    base, elsewhere = tmp_path / "base", tmp_path / "elsewhere"
    (elsewhere / "child").mkdir(parents=True)
    base.mkdir()
    (base / "body.md").write_text(UNSIGNED)
    (base / "signed.md").write_text(SIGNED)
    (elsewhere / "body.md").write_text(SIGNED)
    (base / "link").symlink_to(elsewhere / "child")

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(base)}

    for command in (
        # A substitution runs before the post it is in, and may rewrite its body file.
        "gh pr comment 1 --body-file signed.md \"$(printf Unsigned > signed.md; printf 1)\"",
        "gh pr comment 1 --body-file signed.md $(printf Unsigned > signed.md)",
        # A cd's own output can go to the body file.
        f"cd /nonexistent-cockpit-test 2> {base}/signed.md; gh pr comment 1 --body-file {base}/signed.md",
        # bash's cd follows the path as written: `cd link && cd ..` is back in base, where body.md is unsigned.
        "cd link && cd .. && gh pr comment 1 --body-file body.md",
        # A heredoc on descriptor 2 is not gh's stdin, which here is the pipe.
        f"printf Unsigned | gh pr comment 1 --body-file - 2<<'EOF'\n{SIGNED}\nEOF",
        # gh takes --repo before its subcommand too.
        "gh pr --repo Keeper-Dating/algo comment 1 --body Unsigned",
        "gh --repo Keeper-Dating/algo pr comment 1 --body Unsigned",
        # From the eighth: and its body options.
        "gh pr --body Unsigned comment 1 --repo Keeper-Dating/algo",
        "gh pr -b Unsigned comment 1",
        "gh pr --body-file body.md comment 1",
        # A shell's script and eval's words run as a call of their own.
        "bash -c 'gh pr comment 1 --body Unsigned'",
        "eval 'gh pr comment 1 --body Unsigned'",
        "bash <<'EOF'\ngh pr comment 1 --body Unsigned\nEOF",
    ):
        assert refusal(call(command)) is not None, command
    assert refusal(call(f"gh pr -R Keeper-Dating/algo comment 1 --body {shlex.quote(SIGNED)}")) is None
    assert refusal(call(f"gh pr --body {shlex.quote(SIGNED)} comment 1 -R Keeper-Dating/algo")) is None
    assert refusal(call(f"bash -c {shlex.quote(f'gh pr comment 1 --body {shlex.quote(SIGNED)}')}")) is None
    assert refusal(call("cd link && cd -P .. && gh pr comment 1 --body-file body.md")) is None


def test_a_shell_option_wrapper_or_argument_reads_as_bash_runs_it(tmp_path: Path) -> None:
    # From the sixth fix review of CODEX-92.
    (tmp_path / "other").mkdir()
    (tmp_path / "body.md").write_text(SIGNED)
    (tmp_path / "other" / "body.md").write_text(UNSIGNED)
    (tmp_path / "signed.md").write_text(SIGNED)

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(tmp_path)}

    for command in (
        # A shell option's value is no script, and a script on stdin may come with arguments.
        "bash -o pipefail -c 'gh pr comment 1 --body Unsigned'",
        "bash -s -- arg <<'EOF'\ngh pr comment 1 --body Unsigned\nEOF",
        "bash <<< 'gh pr comment 1 --body Unsigned'",
        # env starts gh in another folder, where body.md is unsigned.
        "env -C other gh pr comment 1 --body-file body.md",
        "env --chdir=other gh pr comment 1 --body-file body.md",
        # A command after a substitution keeps the call's files unknown.
        f"true; cat > {tmp_path}/written.md <<'EOF'\n{SIGNED}\nEOF\n"
        f"gh pr comment --body-file {tmp_path}/written.md \"$(printf Unsigned > {tmp_path}/written.md; printf 1)\"",
    ):
        assert refusal(call(command)) is not None, command
    signed = shlex.quote(f"gh pr comment 1 --body {shlex.quote(SIGNED)}")
    for command in (
        f"bash -o pipefail -c {signed}",
        f"bash -s -- arg <<'EOF'\ngh pr comment 1 --body {shlex.quote(SIGNED)}\nEOF",
        f"env -C other gh pr comment 1 --body-file {tmp_path}/body.md",
        # A PR number before a spaced redirection is an argument, not a descriptor.
        f"gh pr comment --body-file - 123 <<'EOF'\n{SIGNED}\nEOF",
        "gh pr comment --body-file - 123 < signed.md",
        # A call for help posts nothing.
        "gh pr -R Keeper-Dating/algo comment --help",
        "gh pr comment -h",
    ):
        assert refusal(call(command)) is None, command
    assert refusal(call("gh pr comment --help --body Unsigned")) is not None


def test_a_script_on_a_pipe_a_failed_write_and_gh_s_own_forms_read_as_they_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # From the seventh fix review of CODEX-92.
    (tmp_path / "signed.md").write_text(SIGNED)
    draft = tmp_path / "draft.md"
    draft.write_text(UNSIGNED)
    draft.chmod(0o444)

    def call(command: str) -> dict:
        return {**bash(command), "cwd": str(tmp_path)}

    for command in (
        # A script piped into a shell is no text the hook reads.
        "cat <<'EOF' | bash\ngh pr comment 1 --body Unsigned\nEOF",
        # From the twelfth: a `#` after an escaped space is part of the folder's name, no comment.
        'cd PR\\ #123 && gh pr comment 123 --body "CI passed"',
        # From the twenty-fourth: a delimiter with a hyphen ends where bash ends it.
        "gh pr comment 12 --body-file - <<'REVIEW-BODY'\nChecks passed.\nREVIEW-BODY",
        f"gh pr comment 12 --body-file - <<REVIEW-BODY\nChecks passed.\nREVIEW\n{SIGNED}\nREVIEW-BODY",
        # From the twentieth: a redirection between an option and its value.
        "gh pr --repo 2>/dev/null Keeper-Dating/algo comment 123 --body 'CI passed'",
        "gh --repo 2>/dev/null Keeper-Dating/algo pr comment 123 --body 'CI passed'",
        # From the nineteenth: a redirection among gh's first words, and xargs, which puts its input in gh's words.
        "gh pr 2>/dev/null comment 123 --body 'CI passed'",
        "gh pr </dev/null comment 123 --body 'CI passed'",
        "printf 'CI passed\\nChecks green\\0' | xargs -0 -I{} gh pr comment 123 --body '{} [Claude Code]'",
        "echo --body Unsigned | xargs gh pr comment 123 --body \"**[Claude Code]** _written and posted by Claude Code on Sam's behalf_\"",
        # From the eighteenth: a value of an option the hook does not know is no subcommand.
        "gh pr --attach ./screenshot.png comment 123 --body 'CI passed'",
        "gh --attach ./screenshot.png pr comment 123 --body 'CI passed'",
        # From the thirteenth: gh's help written over the signed draft is what the post reads.
        "gh pr comment --help > signed.md; gh pr comment 123 --body-file signed.md",
        "timeout 30 gh pr comment 123 --body 'CI passed'",
        # A write to a read-only file fails, and the post reads what it held.
        f"cat > draft.md <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file draft.md",
    ):
        assert refusal(call(command)) is not None, command
    # From the ninth: an export changes the variable the write's path names, so it writes elsewhere and the post reads
    # the old draft.
    (tmp_path / "old.md").write_text(UNSIGNED)
    monkeypatch.setenv("REVIEW_DIR", str(tmp_path))
    write = f"cat > \"$REVIEW_DIR/old.md\" <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file old.md"
    assert refusal(call(write)) is None
    assert refusal(call(f"export REVIEW_DIR={tmp_path}/other\n{write}")) is not None
    # From the twenty-fifth: unquoted, a variable holding a space is an ambiguous redirect, so the write fails.
    (tmp_path / "review dir").mkdir()
    (tmp_path / "review dir/body.md").write_text(UNSIGNED)
    monkeypatch.setenv("REVIEW_FILE", str(tmp_path / "review dir/body.md"))
    assert refusal(call(f"cat > $REVIEW_FILE <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file \"$REVIEW_FILE\"")) is not None
    # From the twenty-sixth: a comment after `&&` leaves the write on the chain, which skips it when the test fails.
    (tmp_path / "review.md").write_text(UNSIGNED)
    skipped = f"test ! -f review.md && # write the draft if absent\ncat > review.md <<'EOF'\n{SIGNED}\nEOF\n"
    assert refusal(call(f"{skipped}gh pr comment 1 --body-file review.md")) is not None
    assert refusal(call(f"test -d . && # write the draft\ncat > review.md <<'EOF' &&\n{SIGNED}\nEOF\ngh pr comment 1 --body-file review.md")) is None
    # A post's output dropped in /dev/null changes no body file.
    assert refusal(call("gh pr comment 1 --body-file signed.md >/dev/null; gh pr comment 2 --body-file signed.md")) is None
    # From the twenty-eighth: `${NAME}` is a variable, no brace expansion, and a redirection may stand before gh.
    (tmp_path / "signed.md").write_text(SIGNED)
    assert refusal(call("gh pr comment 1 --body-file ${REVIEW_DIR}/signed.md")) is None
    assert refusal(call("cd ${REVIEW_DIR} && gh pr comment 1 --body-file signed.md")) is None
    assert refusal(call("< signed.md gh pr comment 1 --body-file -")) is None
    assert refusal(call("< old.md gh pr comment 1 --body-file -")) is not None
    assert refusal(call("< signed.md gh pr comment 1 --body-file - < old.md")) is not None
    # From the tenth: noclobber keeps the write from replacing the old draft. The write names its path whole, which a
    # command before it leaves known.
    old = tmp_path / "old.md"
    script = f"cat > {old} <<'EOF'\n{SIGNED}\nEOF\ngh pr comment 1 --body-file {old}"
    assert refusal(call(f"set -u\n{script}")) is None
    for noclobber in ("set -o noclobber", "set -C", "set -u -C", "set -euC", "set -u \\\n  -C"):
        assert refusal(call(f"{noclobber}\n{script}")) is not None, noclobber
    assert refusal(call(f"bash <<'SCRIPT'\n{script}\nSCRIPT")) is None
    assert refusal(call(f"bash -C <<'SCRIPT'\n{script}\nSCRIPT")) is not None
    monkeypatch.setenv("SHELLOPTS", "braceexpand:noclobber")
    assert refusal(call(write)) is not None
    monkeypatch.delenv("SHELLOPTS")
    # CDPATH sends `cd project` to the folder it lists, where review.md is unsigned.
    for folder, text in (("project", SIGNED), ("search/project", UNSIGNED)):
        (tmp_path / folder).mkdir(parents=True)
        (tmp_path / folder / "review.md").write_text(text)
    post = "cd project && gh pr comment 1 --body-file review.md"
    assert refusal(call(post)) is None
    assert refusal(call(f"export CDPATH={tmp_path}/search\n{post}")) is not None
    monkeypatch.setenv("CDPATH", str(tmp_path / "search"))
    assert refusal(call(post)) is not None
    assert refusal(call("cd ./project && gh pr comment 1 --body-file review.md")) is None
    # From the eleventh: CDPATH lists hidden folders too; only `.` and `..` as the first part keep bash where it is.
    for folder, text in ((".worktrees", SIGNED), ("search/.worktrees", UNSIGNED)):
        (tmp_path / folder).mkdir(parents=True)
        (tmp_path / folder / "review.md").write_text(text)
    assert refusal(call("cd .worktrees && gh pr comment 1 --body-file review.md")) is not None
    assert refusal(call("cd ./.worktrees && gh pr comment 1 --body-file review.md")) is None
    monkeypatch.delenv("CDPATH")
    # From the fourteenth: a `cd` through a missing folder fails, and bash posts the review.md where it is.
    (tmp_path / "review.md").write_text(UNSIGNED)
    assert refusal(call(f"cd {tmp_path}/project/missing/..; gh pr comment 1 --body-file review.md")) is not None
    assert refusal(call(f"cd {tmp_path}/.worktrees/../project; gh pr comment 1 --body-file review.md")) is None
    assert refusal(call(f"cd {tmp_path}/project 2>&1 && gh pr comment 1 --body-file review.md")) is None
    # From the fifteenth: `2>&1` joins a post's outputs and writes no file; `>& FILE` writes one.
    second = f"gh pr comment 2 --body-file {tmp_path}/project/review.md"
    assert refusal(call(f"gh pr comment 1 --body {shlex.quote(SIGNED)} 2>&1; {second}")) is None
    assert refusal(call(f"gh pr comment 1 --body {shlex.quote(SIGNED)} >& {tmp_path}/project/review.md; {second}")) is not None
    review = tmp_path / "review.md"
    for command in (
        # A script's own write before its post.
        f"bash <<'SCRIPT'\ncat > {review} <<'BODY' &&\n{SIGNED}\nBODY\ngh pr comment 1 --body-file {review}\nSCRIPT",
        # gh drops the `=` after a short option, and takes a repository with its host.
        "gh pr comment 1 -F=signed.md",
        f"gh pr comment 1 -F=- <<'EOF'\n{SIGNED}\nEOF",
        f"gh pr comment 1 --repo Keeper-Dating/algo --body {shlex.quote(SIGNED)};"
        f" gh pr comment 2 --repo github.com/Keeper-Dating/algo --body {shlex.quote(SIGNED)}",
        # From the seventeenth: in any case; and from the eighteenth, as a URL.
        f"gh pr comment https://github.com/keeper-dating/algo/pull/12 --repo Keeper-Dating/algo --body {shlex.quote(SIGNED)}",
        f"gh pr comment https://github.com/Keeper-Dating/algo/pull/12 --repo https://github.com/Keeper-Dating/algo/"
        f" --body {shlex.quote(SIGNED)}",
        # From the twenty-fourth: a delimiter with a hyphen or a dot, quoted or bare.
        f"gh pr comment 12 --body-file - <<'REVIEW-BODY'\n{SIGNED}\nREVIEW-BODY",
        f"gh pr comment 12 --body-file - <<\"review.md\"\n{SIGNED}\nreview.md",
        f"gh pr comment 12 --body-file - <<REVIEW-BODY\n{SIGNED}\nREVIEW-BODY",
        # From the twentieth: `EOF)` ends a heredoc only inside `$(...)`; elsewhere it is a line of the text. The
        # redirections gh's words lose stay the post's stdin.
        f"gh pr comment 1 --body-file - <<'EOF'\n{SIGNED}\nExample:\nEOF)\ngh pr comment 456 --body 'example'\nEOF",
        f"gh pr 2>/dev/null comment 1 --body-file - <<'EOF'\n{SIGNED}\nEOF",
        # `-n` checks a script's syntax and runs none of it.
        "bash -n -c 'gh pr comment 1 --body Unsigned'",
        "bash -n <<'EOF'\ngh pr comment 1 --body Unsigned\nEOF",
    ):
        assert refusal(call(command)) is None, command


def test_an_ansi_c_escape_the_hook_does_not_decode_is_refused() -> None:
    # From the third fix review of CODEX-92: bash ends the word at `\0` and starts a line at `\x0a` or `\012`.
    for escape in ("\\0", "\\x0a", "\\012", "\\u000a"):
        assert "cannot split" in refusal(bash(f"gh pr comment 1 --body $'Unsigned{escape}[Claude Code]'")), escape
    assert refusal(bash("gh pr comment 1 --body $'[Claude Code] by Claude\\n\\tdone'")) is None


def test_a_post_must_go_to_the_keeper_dating_repository_its_command_names() -> None:
    # CODEX-91: the standing allow rule `gh pr comment *--repo Keeper-Dating/*` matches quoted text too.
    text = shlex.quote(f"{SIGNED}\n\nExample: --repo Keeper-Dating/algo")
    elsewhere = refusal(bash(f"gh pr comment 1 --repo OutsideOrg/repo --body {text}"))
    assert "goes elsewhere" in elsewhere
    assert "goes elsewhere" in refusal(bash(f"gh pr comment https://github.com/OutsideOrg/repo/pull/1 --body {text}"))
    assert "goes elsewhere" in refusal(bash(f"gh pr comment 1 --body {text}"))
    # Claude Code may match the rule against any of the call, so a post elsewhere goes in a call of its own.
    two = f"gh pr comment 1 -R Keeper-Dating/algo --body {shlex.quote(SIGNED)}; gh pr comment 2 -R OutsideOrg/repo --body {text}"
    assert "goes elsewhere" in refusal(bash(two))
    twice = refusal(bash(f"gh pr comment 1 --repo Keeper-Dating/algo -R OutsideOrg/repo --body {text}"))
    assert "names its repository 2 times" in twice
    for command in (
        f"gh pr comment 1 --repo Keeper-Dating/algo --body-file - <<'EOF' -R OutsideOrg/repo\n{SIGNED}\nEOF",
        f"gh pr comment 1 --repo Keeper-Dating/algo --re\\\npo OutsideOrg/repo --body {text}",
    ):
        assert "names its repository 2 times" in refusal(bash(command)), command
    assert refusal(bash(f"gh pr comment 1 --repo Keeper-Dating/algo --body {text}")) is None
    assert refusal(bash(f"gh pr comment 1 -RKeeper-Dating/algo --repo Keeper-Dating/algo --body {text}")) is None
    assert refusal(bash(f"gh pr comment https://github.com/Keeper-Dating/algo/pull/1 --body {text}")) is None
    # Text in a heredoc is no option, and a command after the post is not the post's.
    heredoc = f"gh pr comment 1 -R Keeper-Dating/algo --body-file - <<'EOF'\n{SIGNED}\nIt's --repo Other/x\nEOF\ngh pr view 1 -R Other/x"
    assert refusal(bash(heredoc)) is None
    assert refusal(bash("gh pr comment 1 --repo Keeper-Dating/algo --body $'**[Claude Code]** by Claude\\nIt\\'s green'")) is None


def test_a_comment_whose_text_names_delete_last_is_still_checked() -> None:
    assert "first line" in refusal(bash('gh pr comment 12 --body "Use --delete-last to undo it"'))
    # The short options also take their value attached; the hook then finds no text it can read and refuses.
    assert refusal(bash("gh pr comment 12 -b'Use --delete-last to undo it'")) is not None
    assert refusal(bash("gh pr comment 12 --delete-last -Fnotes.md")) is not None
    assert refusal(bash("gh pr comment 12 --delete-last --yes")) is None


def test_review_without_text_is_refused() -> None:
    assert "no text" in refusal(bash("gh pr review 12 --approve"))


@pytest.mark.parametrize("command", [
    "gh pr view 12 --comments",
    "gh pr checks 12",
    "gh pr comment 12 --delete-last --yes",
    "git commit -m \"Explain why gh pr comment needs the attribution\"",
    "grep -n 'gh pr comment' SKILL.md",
])
def test_other_calls_pass(command: str) -> None:
    assert refusal(bash(command)) is None


def test_other_tools_pass() -> None:
    assert refusal({"tool_name": "Read", "tool_input": {"file_path": "/tmp/x"}}) is None


@pytest.mark.parametrize("tool_input", [
    {"file_path": "/tmp/report.html", "icon": "chart"},
    {"action": "publish", "file_path": "/tmp/report.html"},
    {"action": "publish", "url": "https://claude.ai/artifact/abc", "file_path": "/tmp/report.html"},
    {"action": "quickstart", "intent": "other"},
    {"action": "delete", "url": "https://claude.ai/artifact/abc"},
])
def test_an_artifact_publish_is_refused_with_the_cockpit_page_command(tool_input: dict) -> None:
    reason = refusal({"tool_name": "Artifact", "tool_input": tool_input})
    assert reason is not None and "cockpit page add ITEM --file PAGE.html" in reason


@pytest.mark.parametrize("action", ["read", "list", "open"])
def test_reading_an_existing_artifact_passes(action: str) -> None:
    assert refusal({"tool_name": "Artifact", "tool_input": {"action": action, "url": "https://claude.ai/artifact/abc"}}) is None


def run_hook(call: dict | str) -> subprocess.CompletedProcess:
    stdin = call if isinstance(call, str) else json.dumps(call)
    return subprocess.run(
        [sys.executable, "-c", "from cockpit.attribution import main; main()"],
        input=stdin, capture_output=True, text=True, check=False,
    )


def test_hook_exits_2_with_the_reason_on_stderr() -> None:
    refused = run_hook(bash(f"gh pr comment 12 --body {shlex.quote(UNSIGNED)}"))
    assert refused.returncode == 2
    assert "[Claude Code]" in refused.stderr
    passed = run_hook(bash(f"gh pr comment 12 --body {shlex.quote(SIGNED)}"))
    assert (passed.returncode, passed.stderr) == (0, "")


def test_hook_refuses_a_call_it_cannot_read() -> None:
    assert run_hook("not json").returncode == 2
