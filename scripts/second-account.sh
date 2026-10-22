#!/bin/sh
# Set up the second Claude account's config folder, ~/.claude-work (SPEC SESSION-17).
#
# The folder gets one symlink per entry the two accounts share, each pointing at the same entry in
# ~/.claude, and nothing else: Claude Code creates the rest (sign-in, .claude.json, daemon, jobs) on
# first use. Keep the list the same as SHARED_ENTRIES in src/cockpit/config.py; Cockpit checks these
# links on every session listing and shows a broken one on its page.
#
# Running it again changes nothing. It stops, changing nothing, when an entry is already a real file or
# folder, or a link to somewhere else: move that one aside by hand first.
#
# Afterwards sign the work account in: CLAUDE_CONFIG_DIR=~/.claude-work claude, then /login.
set -eu

home_folder="$HOME/.claude"
work_folder="$HOME/.claude-work"
shared="projects settings.json skills plugins agents statusline-command.sh"

for name in $shared; do
  entry="$work_folder/$name"
  if [ -L "$entry" ]; then
    if [ "$(readlink "$entry")" != "$home_folder/$name" ]; then
      printf '%s\n' "$entry links to $(readlink "$entry"), not $home_folder/$name; fix it by hand" >&2
      exit 1
    fi
  elif [ -e "$entry" ]; then
    printf '%s\n' "$entry is a real file or folder, not a link to $home_folder/$name; move it aside first" >&2
    exit 1
  fi
done

mkdir -p "$work_folder"
chmod 700 "$work_folder"
for name in $shared; do
  entry="$work_folder/$name"
  if [ ! -L "$entry" ]; then
    ln -s "$home_folder/$name" "$entry"
    printf '%s\n' "linked $entry -> $home_folder/$name"
  fi
  if [ ! -e "$home_folder/$name" ]; then
    printf '%s\n' "note: $home_folder/$name does not exist yet; the link waits for it"
  fi
done
printf '%s\n' "done; sign the work account in: CLAUDE_CONFIG_DIR=$work_folder claude, then /login"
