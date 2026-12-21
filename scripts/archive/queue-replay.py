"""Verify a hosted Space directly with X before requesting Mac transcription."""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

os.umask(0o077)
link = sys.argv[1] if len(sys.argv) == 2 else ""
match = re.fullmatch(r"https://(?:x|twitter)\.com/i/spaces/([a-zA-Z0-9]{13,14})(?:\?.*)?", link)
if not match:
    sys.exit("Expected a Space link")
sid = match[1]
root = Path.home() / ".local/state/hosksaid-archive"
key = "xs-" + sid
if key in json.loads((root / "plan.json").read_text())["known"]:
    sys.exit("Already imported")
raw = subprocess.check_output(["yt-dlp", "--ignore-config", "--no-playlist", "-J",
                               "https://x.com/i/spaces/" + sid], timeout=90)
info = json.loads(raw)
if (info.get("id") != sid or info.get("live_status") != "was_live"
        or (info.get("uploader_id") or "").lstrip("@").lower() != "iohk_charles"
        or not info.get("formats")):
    sys.exit("Need a replay hosted by IOHK_Charles")
folder = root / "replays"
folder.mkdir(exist_ok=True)
(folder / key).touch()
print("Queued for Mac", key, info.get("title"))
