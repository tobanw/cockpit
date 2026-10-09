# Source this file from ~/.zshrc or ~/.bashrc after setting DEVBOX_PROJECT,
# DEVBOX_ZONE and DEVBOX_NAME. Keep your values in your own local configuration.

_devbox_auth() {
  if [ -z "${DEVBOX_PROJECT:-}" ] || [ -z "${DEVBOX_ZONE:-}" ] || [ -z "${DEVBOX_NAME:-}" ]; then
    printf '%s\n' 'Set DEVBOX_PROJECT, DEVBOX_ZONE and DEVBOX_NAME first.' >&2
    return 1
  fi
  if ! gcloud auth print-access-token >/dev/null 2>&1; then
    printf '%s\n' 'Google Cloud credentials need refreshing; signing in…' >&2
    gcloud auth login >&2 || return 1
  fi
}

_devbox() {
  _devbox_auth || return 1
  gcloud compute "$@" --zone="$DEVBOX_ZONE" --project="$DEVBOX_PROJECT"
}

devstatus() { _devbox instances describe "$DEVBOX_NAME" --format='value(status)'; }
devstart() { _devbox instances start "$DEVBOX_NAME"; }
devstop() { _devbox instances stop "$DEVBOX_NAME"; }

sshdev() {
  local vm_state
  vm_state="$(devstatus)" || return 1
  case "$vm_state" in
    RUNNING) ;;
    TERMINATED)
      printf '%s\n' 'Starting the devbox…'
      devstart || return 1
      ;;
    *)
      printf 'Devbox status is %s; wait for it to finish changing state.\n' "$vm_state" >&2
      return 1
      ;;
  esac
  # Place gcloud flags before any SSH arguments after --.
  gcloud compute ssh "$DEVBOX_NAME" \
    --zone="$DEVBOX_ZONE" --project="$DEVBOX_PROJECT" --tunnel-through-iap "$@"
}

# devpush [--recurse] file [more files...] copies into your home directory on the VM.
# Flags go to `gcloud compute scp`, which takes --recurse for folders (not -r).
devpush() {
  if [ "$#" -eq 0 ]; then
    printf '%s\n' 'Usage: devpush [--recurse] file [more files...]' >&2
    return 1
  fi
  _devbox scp --tunnel-through-iap "$@" "${DEVBOX_NAME}:~/"
}

# devpull remote/path [destination] copies one file back; destination defaults to .
devpull() {
  if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
    printf '%s\n' 'Usage: devpull remote/path [destination]' >&2
    return 1
  fi
  _devbox scp --tunnel-through-iap "${DEVBOX_NAME}:$1" "${2:-.}"
}

# Forward through SSH so servers listening only on the VM's loopback are reachable.
devtunnel() {
  local port="${1:-8000}"
  case "$port" in
    ''|*[!0-9]*) printf '%s\n' 'Use a port number from 1 to 65535.' >&2; return 1 ;;
  esac
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    printf '%s\n' 'Use a port number from 1 to 65535.' >&2
    return 1
  fi
  printf 'http://localhost:%s → devbox localhost:%s (Ctrl-C to stop)\n' "$port" "$port"
  sshdev -- -N -L "127.0.0.1:${port}:127.0.0.1:${port}" -o ExitOnForwardFailure=yes
}
