#!/bin/sh
# Set up the second Claude account's config folder, ~/.claude-work (SPEC SESSION-17).
#
# The folder gets one symlink per entry the two accounts share, each pointing at the same entry in
# ~/.claude, and nothing else: Claude Code creates the rest (sign-in, .claude.json, daemon, jobs) on
# first use. projects is the exception: it is a bind mount of ~/.claude/projects, written to /etc/fstab,
# because Claude Code asks before every write through a symlink that leads outside a session's folders,
# which stopped every auto-memory write on the work account (SPEC PERM-15). An earlier symlink there is
# replaced by the mount. Keep the lists the same as SHARED_ENTRIES and MOUNTED_ENTRIES in
# src/cockpit/config.py; Cockpit checks these entries on every session listing and shows a broken one on
# its page.
#
# Running it again changes nothing. It stops, changing nothing, when an entry is already a real file or
# folder, or a link to somewhere else: move that one aside by hand first. The mount needs sudo.
#
# Afterwards sign the work account in: CLAUDE_CONFIG_DIR=~/.claude-work claude, then /login.
set -eu

home_folder="$HOME/.claude"
work_folder="$HOME/.claude-work"
linked="settings.json skills plugins agents statusline-command.sh"
mounted="projects"

for name in $linked $mounted; do
  entry="$work_folder/$name"
  if [ -L "$entry" ]; then
    if [ "$(readlink "$entry")" != "$home_folder/$name" ]; then
      printf '%s\n' "$entry links to $(readlink "$entry"), not $home_folder/$name; fix it by hand" >&2
      exit 1
    fi
  elif [ -e "$entry" ]; then
    case " $mounted " in
      *" $name "*) if mountpoint -q "$entry" && [ "$entry" -ef "$home_folder/$name" ]; then continue; fi ;;
    esac
    printf '%s\n' "$entry is a real file or folder, not a link to $home_folder/$name; move it aside first" >&2
    exit 1
  fi
done

mkdir -p "$work_folder"
chmod 700 "$work_folder"
for name in $linked; do
  entry="$work_folder/$name"
  if [ ! -L "$entry" ]; then
    ln -s "$home_folder/$name" "$entry"
    printf '%s\n' "linked $entry -> $home_folder/$name"
  fi
  if [ ! -e "$home_folder/$name" ]; then
    printf '%s\n' "note: $home_folder/$name does not exist yet; the link waits for it"
  fi
done
for name in $mounted; do
  entry="$work_folder/$name"
  target="$home_folder/$name"
  if mountpoint -q "$entry" 2>/dev/null; then
    continue
  fi
  mkdir -p "$target"
  if ! grep -qs "^$target $entry " /etc/fstab; then
    printf '%s none bind,nofail 0 0\n' "$target $entry" | sudo tee -a /etc/fstab >/dev/null
    sudo systemctl daemon-reload
  fi
  # Sessions write here all the time, so the folder is without its link only between these three commands.
  if [ -L "$entry" ]; then rm "$entry"; fi
  mkdir "$entry"
  sudo mount "$entry"
  printf '%s\n' "mounted $target on $entry"
done
printf '%s\n' "done; sign the work account in: CLAUDE_CONFIG_DIR=$work_folder claude, then /login"
