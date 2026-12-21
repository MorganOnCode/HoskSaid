#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
file="$HOME/.config/twitterapi/credentials.env"
mkdir -p "$(dirname "$file")"
if [[ ! -s "$file" ]]; then
  read -rsp 'TwitterAPI.io key (hidden): ' key
  echo
  [[ -n "$key" ]] || exit 1
  printf 'TWITTERAPI_KEY=%s\n' "$key" > "$file"
  unset key
fi
chmod 600 "$file"
grep -Eq '^TWITTERAPI_KEY=.+' "$file" || { echo "Check $file"; exit 1; }
base="$HOME/Library/Application Support/HoskCapture"
if [[ ! -s "$base/search-budget" ]]; then
  read -rp 'Total discovery credit limit below your available balance (minimum 300): ' limit
  [[ "$limit" =~ ^[1-9][0-9]{2,8}$ && "$limit" -ge 300 ]] || exit 1
  printf '%s\n' "$limit" > "$base/search-budget"
fi
touch "$base/search-enabled"
launchctl kickstart "gui/$UID/com.morganic.hosk.spaces"
