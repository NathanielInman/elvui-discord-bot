#!/usr/bin/env bash
# Is the bot working? Prints its /status and exits 1 with an `error:` line when it isn't.
# Usage: check-status.sh [url]
set -u
url=${1:-https://theoestudio.com/status}
body=$(mktemp)
hdr=$(mktemp)
trap 'rm -f "$body" "$hdr"' EXIT
code=$(curl -sS -m 30 --retry 1 --retry-delay 3 --max-filesize 131072 -D "$hdr" -o "$body" -w '%{http_code}' "$url") || { echo "error: $url could not be reached" >&2; exit 1; }
clean() { head -c 4096 "$body" | tr -cd '\11\12\40-\176'; }
first=$(head -n 1 "$body" | tr -cd '\40-\176')
if [ "$code" = 403 ] && grep -qi '^cf-mitigated:[[:space:]]*challenge' "$hdr"; then
  # Cloudflare's Under Attack mode: that is a state of the domain, not of the bot.
  echo 'not checked: the domain is behind a browser check'
elif [ "$code" = 200 ] && [ "$first" = Online ]; then
  clean
else
  case $first in Online|Failing|Waiting) clean ;; esac
  echo "error: $url answered $code ${first:0:60}" >&2
  exit 1
fi
