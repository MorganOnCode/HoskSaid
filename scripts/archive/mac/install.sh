#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
[[ $(uname -m) == arm64 && $(uname) == Darwin ]] || exit 1
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
for bin in uv ffmpeg yt-dlp deno; do
  command -v "$bin" >/dev/null || brew install "$bin"
done
ssh -o BatchMode=yes -o ClearAllForwardings=yes -o ConnectTimeout=12 morganic 'python3 ~/hosksaid-ingestion/scripts/archive/bridge.py plan' >/dev/null
base="$HOME/Library/Application Support/HoskCapture"
mkdir -p "$base" "$HOME/Library/LaunchAgents"
uv python install 3.12
py=$(uv python find 3.12)
if [[ " $* " == *" --notes "* ]]; then
  touch "$base/local-notes"
fi
if [[ " $* " == *" --search "* ]]; then
  test -s "$HOME/.config/twitterapi/credentials.env" || { echo "Set up TwitterAPI.io credentials first"; exit 1; }
  test -s "$base/search-budget" || { echo "Use enable-spaces.sh after installation to set the budget"; exit 1; }
  touch "$base/search-enabled"
fi
if [[ " $* " == *" --once "* ]]; then
  exec /bin/bash "$PWD/collect.sh" "$py"
fi
for name in capture spaces; do
  label="com.morganic.hosk.$name"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  "$py" - "$label" "$plist" "$PWD/$name.py" "$base" <<'PY'
import os,plistlib,sys
label,path,script,base=sys.argv[1:]
with open(path,'wb') as f:
    plistlib.dump(dict(Label=label,ProgramArguments=(['/bin/bash',os.path.join(os.path.dirname(script),'collect.sh'),sys.executable] if label.endswith('capture') else [sys.executable,'-u',script]),
        EnvironmentVariables={'PATH':os.environ['PATH']},RunAtLoad=True,
        StartInterval=600 if label.endswith('spaces') else 3600,AbandonProcessGroup=True,
        StandardOutPath=base+'/'+label+'.log',StandardErrorPath=base+'/'+label+'.log'),f)
PY
  launchctl bootout "gui/$UID/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$UID" "$plist"
done
echo "Mac capture installed. Logs in $base"
