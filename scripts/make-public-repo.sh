#!/usr/bin/env bash
# Makes a new repository with no history from one branch of the Cockpit repository.
# It makes one local commit. It creates and pushes nothing unless --create-private is given,
# and it never makes anything public: `gh repo edit --visibility public` stays with its owner.
#
# usage: make-public-repo.sh --branch open-source --author "Name <address>" --out DIR \
#          [--create-private OWNER/NAME]
#
# Run it from any checkout of the Cockpit repository, with the branch fetched. It stops if DIR
# already exists or if the scan below finds anything. Nothing here belongs in the public tree:
# the scan's list names what the tree must not hold.
set -euo pipefail

branch="" author="" out="" create=""
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) branch=$2; shift 2 ;;
    --author) author=$2; shift 2 ;;
    --out) out=$2; shift 2 ;;
    --create-private) create=$2; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$branch" ] || [ -z "$author" ] || [ -z "$out" ]; then
  echo "--branch, --author and --out are required" >&2
  exit 2
fi
case "$author" in
  *" <"*">") ;;
  *) echo '--author must read "Name <address>"' >&2; exit 2 ;;
esac
if [ -e "$out" ]; then
  echo "$out already exists" >&2
  exit 1
fi
git rev-parse --verify --quiet "$branch^{commit}" >/dev/null || {
  echo "no branch $branch here; fetch it first" >&2
  exit 1
}

# One export of the branch's files, so no reflog, object or ref of the old repository comes along.
mkdir -p "$out"
git archive --format=tar "$branch" | tar -xf - -C "$out"

# What the tree must not hold, read case-insensitively over every file name and file, binary files included.
# `allowed` names what looks like a hit and is not: a public model name, the fake keys tests use, and the
# credential folder the permission check keeps closed.
denied='keeper|fela|winkelmolen|nimatar|\bcody\b|toban|\btony\b|nameer|\bjake\b|\bwes\b|michał|michal\b|dawid|shafqat|sslip\.io|34[-.]74[-.]51|gcloud|cloudsdk|google-cloud-sdk|secret manager|cloud sql|ig-11|ig11|admin-portal|algo-eval|\balgo\b|matchmak|\bgroom\b|attractiv|attraction|final judge|deep analysis|gestalt|\bastra\b|autoquant|hypergate|kamino|\bai-[0-9]{3,5}\b|devbox|desk-v1|sol-review|daily sol|6 nov\b|\braters?\b|abc93a61346c2031|chromium-1194|ready for prod|skills-sync|libs/scripts|confirmDatabase|assertDatabaseTarget|score-store|not technical|gke_|\bscatter\b|pairs scored|run-script|app-tools|7th of november'
secrets='AKIA[0-9A-Z]{12}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY'
allowed='\.config.gcloud|gpt-6-astra|GPT-6 Astra|sk-or-v1-browser-check-0123456789|sk-or-v1-0123456789abcdef|sk-ant-oat-secret-value'
cd "$out"
found=$( {
  find . -print | grep -iE "$denied" || true
  grep -rainE "$denied" . | sed -E "s/$allowed//g" | grep -aiE "$denied" || true
  grep -ranE "$secrets" . | sed -E "s/$allowed//g" | grep -aE "$secrets" || true
} | cut -c1-200 )
if [ -n "$found" ]; then
  echo "the tree still holds these; fix the branch and run again ($out is left for a look):" >&2
  echo "$found" >&2
  exit 1
fi

# A new repository, whose only commit carries the chosen author and committer.
name=${author% <*}
address=${author##*<}
address=${address%>}
git init -q -b main
git add -A
GIT_AUTHOR_NAME=$name GIT_AUTHOR_EMAIL=$address GIT_COMMITTER_NAME=$name GIT_COMMITTER_EMAIL=$address \
  git -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m "Cockpit"
git log --format='%h %an <%ae> %s'
echo "commits: $(git rev-list --count HEAD), files: $(git ls-files | wc -l)"

if [ -n "$create" ]; then
  gh repo create "$create" --private --source . --push
  gh repo view "$create" --json visibility,url
fi
