#!/bin/sh
# Set up the second Claude account's config folder, ~/.claude-work (SPEC SESSION-17).
#
# The folder gets one symlink per entry the two accounts share, each pointing at the same entry in
# ~/.claude, and nothing else: Claude Code creates the rest (sign-in, .claude.json, daemon, jobs) on
# first use. projects is the exception: it is a bind mount of ~/.claude/projects, written to /etc/fstab,
# because Claude Code asks before every write through a symlink that leads outside a session's folders,
# which stopped every auto-memory write on the work account (SPEC PERM-15). An earlier symlink there, or
# a plain folder a failed run or boot left, is replaced by the mount. Keep the lists the same as
# SHARED_ENTRIES and MOUNTED_ENTRIES in src/cockpit/config.py; Cockpit checks these entries on every
# session listing and shows a broken one on its page.
#
# Running it again changes nothing, and it repairs a mount that failed at boot. It stops, changing
# nothing, when an entry is a real file or folder (for projects: a file, or another mount), a link to
# somewhere else, or when /etc/fstab already mounts something else there: fix that one by hand first.
# The mount needs sudo.
#
# Afterwards sign the work account in: CLAUDE_CONFIG_DIR=~/.claude-work claude, then /login.
set -eu

home_folder="$HOME/.claude"
work_folder="$HOME/.claude-work"
linked="settings.json skills plugins agents statusline-command.sh"
mounted="projects"
# nofail keeps a failed mount from stopping the boot; x-systemd.before keeps nofail from also dropping the
# order, so the mount is done before any user session (and so any Claude session) starts.
mount_options="bind,nofail,x-systemd.before=systemd-user-sessions.service"

for name in $linked $mounted; do
  entry="$work_folder/$name"
  if [ -L "$entry" ]; then
    if [ "$(readlink "$entry")" != "$home_folder/$name" ]; then
      printf '%s\n' "$entry links to $(readlink "$entry"), not $home_folder/$name; fix it by hand" >&2
      exit 1
    fi
  elif [ -e "$entry" ]; then
    case " $mounted " in
      *" $name "*)
        if mountpoint -q "$entry"; then
          if [ "$entry" -ef "$home_folder/$name" ]; then continue; fi
          printf '%s\n' "$entry is a mount of something other than $home_folder/$name; unmount it by hand" >&2
          exit 1
        fi
        if [ -d "$entry" ]; then continue; fi ;;
    esac
    printf '%s\n' "$entry is a real file or folder, not a link to $home_folder/$name; move it aside first" >&2
    exit 1
  fi
done
for name in $mounted; do
  entry="$work_folder/$name"
  other=$(awk -v source="$home_folder/$name" -v dest="$entry" '$2 == dest && $1 != source { print $1 }' /etc/fstab)
  if [ -n "$other" ]; then
    printf '%s\n' "/etc/fstab already mounts $other on $entry; remove that row by hand" >&2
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
  mkdir -p "$target"
  if ! awk -v source="$target" -v dest="$entry" '$1 == source && $2 == dest { found = 1 } END { exit !found }' /etc/fstab; then
    # A last row without its newline would swallow the new one.
    if [ -n "$(tail -c 1 /etc/fstab)" ]; then echo | sudo tee -a /etc/fstab >/dev/null; fi
    printf '%s %s none %s 0 0\n' "$target" "$entry" "$mount_options" | sudo tee -a /etc/fstab >/dev/null
    printf '%s\n' "added the $entry mount to /etc/fstab"
  fi
  if mountpoint -q "$entry"; then
    continue
  fi
  # Sessions write here all the time, so the folder is without its link only between these commands. A write
  # in that gap lands in the plain folder under the mount; the step after mounting moves it across.
  if [ -L "$entry" ]; then rm "$entry"; fi
  mkdir -p "$entry"
  # After the link is gone: systemd resolves links in fstab paths, so a reload before would name the wrong mount.
  sudo systemctl daemon-reload
  sudo mount "$entry"
  if ! mountpoint -q "$entry" || [ ! "$entry" -ef "$target" ]; then
    printf '%s\n' "$entry did not end up as a bind mount of $target; check /etc/fstab and findmnt $entry" >&2
    exit 1
  fi
  printf '%s\n' "mounted $target on $entry"

  # A non-recursive bind of the parent shows the plain folder under the mount, with what sessions wrote there.
  peek=$(mktemp -d)
  sudo mount --bind "$work_folder" "$peek"
  under="$peek/$name"
  if [ "$under" -ef "$target" ]; then
    sudo umount "$peek"
    rmdir "$peek"
    printf '%s\n' "$under shows the mount itself, not the folder under it; not touching it" >&2
    exit 1
  fi
  (cd "$under" && find . -type f) | while IFS= read -r file; do
    file=${file#./}
    mkdir -p "$(dirname "$target/$file")"
    if [ -e "$target/$file" ]; then
      cp -p "$under/$file" "$target/$file.from-mount-swap"
      printf '%s\n' "$target/$file also got writes during the swap: they are in $target/$file.from-mount-swap" >&2
    else
      cp -p "$under/$file" "$target/$file"
      printf '%s\n' "moved $file, written during the swap, into $target"
    fi
  done
  find "$under" -mindepth 1 -delete
  sudo umount "$peek"
  rmdir "$peek"
done
printf '%s\n' "done; sign the work account in: CLAUDE_CONFIG_DIR=$work_folder claude, then /login"
