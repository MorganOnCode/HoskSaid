"""Read-only Mac diagnostics. Never print command arguments or credential contents."""
import datetime
import os
import re
import subprocess
import sys
from pathlib import Path

home = Path.home()
base = home / "Library/Application Support/HoskCapture"


def read(*cmd):
    result = subprocess.run(cmd, text=True, capture_output=True)
    return result.stdout if result.returncode == 0 else ""


def status():
    if sys.platform != "darwin":
        sys.exit("Run this on the Mac.")
    power = read("/usr/bin/pmset", "-g", "batt")
    source = re.search(r"Now drawing from '([^']+)'", power)
    level = re.search(r"\b\d+%", power)
    print("Power", source[1] if source else "unknown", level[0] if level else "")
    print("Battery safeguards", "installed" if (base / "runtime/power.py").is_file() else "not installed")
    target = "gui/%d/com.morganic.hosk.capture" % os.getuid()
    capture = read("launchctl", "print", target)
    current = re.search(r"^\s*state = (.+)$", capture, re.M)
    print("Capture right now —", current[1] if current else "status unavailable")
    for path in (home / "hosk-mac", home / "Documents/CODE/HoskSaid/tools/mac", base / "runtime"):
        if (path / "collect.sh").is_file():
            print("Scripts found in", path)
    for name in ("local-notes", "search-enabled"):
        print({"local-notes": "Local summary drafts", "search-enabled": "Mac TwitterAPI.io watcher"}[name],
              "enabled" if (base / name).exists() else "off")
    print("Uploads awaiting SSH", len(list((base / "outbox").glob("*.json"))))
    print("Space transcripts sent", len(list(base.glob("sent-xs-*.json"))))
    processes = read("ps", "-axww", "-o", "pid=,ppid=,etime=,pcpu=,command=").splitlines()
    for name in ("capture", "spaces"):
        label = "com.morganic.hosk." + name
        info = capture if name == "capture" else read("launchctl", "print", "gui/%d/%s" % (os.getuid(), label))
        print("\n" + label, "" if info else "not loaded")
        main_state = re.search(r"^\s*state = (.+)$", info, re.M)
        if main_state:
            print("  state =", main_state[1])
        for line in info.splitlines():
            if re.match(r"^\s*(pid|runs|last exit code|run interval) = ", line) or line.strip().endswith(("/collect.sh", "/spaces.py")):
                print(" ", line.strip())
        pid = re.search(r"^\s*pid = (\d+)", info, re.M)
        if pid:
            tree = {pid[1]}
            rows = [line.split(None, 4) for line in processes]
            for _ in range(12):
                tree.update(row[0] for row in rows if len(row) == 5 and row[1] in tree)
            for row in rows:
                if len(row) != 5 or row[0] not in tree:
                    continue
                command = row[4]
                task = next((part for part in ("transcribe_mac.py", "notes.py", "yt-dlp", "ffmpeg", "capture.py", "spaces.py", "collect.sh", "ssh") if part in command), "helper")
                print(" ", task, "PID", row[0], "elapsed", row[2], "CPU", row[3]+"%")
        log = base / (label + ".log")
        if log.is_file() and log.stat().st_size:
            recent = read("tail", "-n", "500", str(log))
            for reason in ("Operation not permitted", "Permission denied", "No such file or directory"):
                if any("/HoskSaid/tools/mac/" in line and reason in line for line in recent.splitlines()):
                    print("Previous project launch error —", reason)
            print("Log updated", datetime.datetime.fromtimestamp(log.stat().st_mtime).isoformat(timespec="seconds"))
            for line in read("tail", "-n", "16", str(log)).splitlines():
                if not re.search(r"(?i)bearer|api.key|token|password|authorization|https?://", line):
                    print(" ", "".join(c for c in line if c.isprintable())[:180])


if __name__ == "__main__":
    status()
