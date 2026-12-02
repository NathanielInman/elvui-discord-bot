#!/usr/bin/env bash
# Is the bot working? Prints its /status and exits 1 with an `error:` line when it isn't.
# Usage: check-status.sh [url]
url=${1:-https://theoestudio.com/status}
body=$(mktemp) && trap 'rm -f "$body"' EXIT
code=$(curl -sS -m 30 -o "$body" -w '%{http_code}' "$url") || { echo "error: $url could not be reached" >&2; exit 1; }
first=$(head -n 1 "$body" | tr -d '\r')
if [ "$code" = 403 ] && grep -qi 'just a moment\|challenge-platform' "$body"; then
  # Cloudflare's Under Attack mode: that is a state of the domain, not of the bot.
  echo 'not checked: the domain is behind a browser check'
elif [ "$code" = 200 ] && [ "$first" = Online ]; then
  cat "$body"
  ! grep '^problem: ' "$body" >&2 || { echo 'error: the last check had a problem' >&2; exit 1; }
else
  case $first in Online|Failing|Waiting) cat "$body" ;; esac
  echo "error: $url answered $code ${first:0:60}" >&2
  exit 1
fi
