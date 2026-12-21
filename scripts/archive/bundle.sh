#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
mkdir -p "$HOME/.local/share/hosksaid-archive"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/hosk-mac/skill"
cp mac/*.sh mac/*.py "$dir/hosk-mac/"
cp "$HOME"/.agents/skills/x-live-transcript/scripts/{find_spaces,transcribe_mac}.py "$dir/hosk-mac/skill/"
tar -C "$dir" -czf "$HOME/.local/share/hosksaid-archive/hosk-mac.tgz.tmp" hosk-mac
mv "$HOME/.local/share/hosksaid-archive/hosk-mac.tgz.tmp" "$HOME/.local/share/hosksaid-archive/hosk-mac.tgz"
