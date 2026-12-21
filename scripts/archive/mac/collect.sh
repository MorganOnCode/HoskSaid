#!/bin/bash
set -u
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
if [[ ${1:-} != --locked ]]; then
  py=${1:-$(uv python find 3.12)}
  exec "$py" - "$PWD/collect.sh" <<'PYLOCK'
import fcntl, os, sys
from pathlib import Path
base = Path.home() / 'Library/Application Support/HoskCapture'
base.mkdir(parents=True,exist_ok=True)
lock = open(base/'collector.lock','a')
try:
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit('HoskSaid capture is already running')
os.set_inheritable(lock.fileno(),True)
os.execv('/bin/bash',['bash',sys.argv[1],'--locked',sys.executable])
PYLOCK
fi
shift
"$1" -u capture.py
status=$?
if test -f "$HOME/Library/Application Support/HoskCapture/local-notes"; then
  "$1" -u power.py || exit 1
fi
exit "$status"
