"""Official X post discovery on the VPS. Only verified hosted replays enter the Mac plan."""
import datetime as dt
import fcntl
import getpass
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

os.umask(0o077)
ROOT = Path.home() / ".local/state/hosksaid-archive"
CONFIG = Path.home() / ".config/hosksaid"
TOKEN = CONFIG / "x-bearer"
STATE = ROOT / "x-discovery.json"
HERE = Path(__file__).resolve().parent
QUERY = 'from:IOHK_Charles url:"i/spaces"'
PAGE = 10
TOTAL = 100  # 50 cents, never reset automatically
DAILY = 20  # 10 cents UTC
TIMER = "hosk-x.timer"


def atomic(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        out.write(value)
    os.replace(out.name, path)


def save(state):
    atomic(STATE, json.dumps(state))


def stamp(t):
    return dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def search(state, kind, now):
    # Units are half cents. Reserve the entire page even if the request times out.
    day = stamp(now)[:10]
    daily = state.setdefault("daily", {})
    if daily.get(day, 0) + PAGE > DAILY:
        print("Daily discovery limit reached")
        return False
    if state["spent"] + PAGE > min(TOTAL, state["limit"]):
        print("Paused at discovery budget. Run setup to change the cumulative limit.")
        return False
    if kind == "all" and state.get("archive_done"):
        return False
    window = state.get(kind)
    if not window or (kind == "recent" and window["start"] < now - 604700):
        if kind == "all":
            start, end = 1609459200, state["cutover"]
        else:
            start, end = max(now - 604600, state.get("checked", state["cutover"]) - 60), now - 30
        if start >= end:
            return False
        window = state[kind] = {"start": start, "end": end}
    params = {"query": QUERY, "tweet.fields": "entities", "max_results": PAGE,
              "start_time": stamp(window["start"]), "end_time": stamp(window["end"])}
    if window.get("next"):
        params["next_token"] = window["next"]
    url = "https://api.x.com/2/tweets/search/" + kind + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + TOKEN.read_text().strip()})
    daily[day] = daily.get(day, 0) + PAGE
    state["spent"] += PAGE
    save(state)
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=30) as response:
            data = json.load(response)
    except urllib.error.HTTPError as error:
        state["paused"] = "HTTP " + str(error.code)
        save(state)
        print("X discovery paused", state["paused"])
        return False
    except (OSError, ValueError):
        print("X request failed. Kept the page reservation.")
        return False
    posts = data.get("data", [])
    meta = data.get("meta", {})
    if data.get("errors") or meta.get("result_count") != len(posts) or len(posts) > PAGE:
        state["paused"] = "unexpected X response"
        save(state)
        return False
    daily[day] -= PAGE - len(posts)
    state["spent"] -= PAGE - len(posts)
    for post in posts:
        for link in post.get("entities", {}).get("urls", []):
            for field in ("expanded_url", "unwound_url"):
                url = link.get(field) or ""
                match = re.fullmatch(r"https?://(?:www\.)?(?:x|twitter)\.com/i/spaces/([A-Za-z0-9]{13,14})/?(?:[?#].*)?", url)
                if match:
                    state["candidates"].setdefault(match[1], {"added": now})
    if meta.get("next_token"):
        window["next"] = meta["next_token"]
    else:
        del state[kind]
        if kind == "recent":
            state["checked"] = window["end"]
        else:
            state["archive_done"] = True
    save(state)
    print("X", kind, "posts", len(posts), "cumulative reserved USD", format(state["spent"] * .005, ".3f"))
    return True


def verify(state, now):
    known = set(json.loads((ROOT / "plan.json").read_text())["known"])
    attempts = 0
    for sid, item in state["candidates"].items():
        if item.get("done") or item.get("retry", 0) > now:
            continue
        if "xs-" + sid in known or (ROOT / "replays" / ("xs-" + sid)).exists():
            item["done"] = True
        else:
            result = subprocess.run([sys.executable, str(HERE / "queue-replay.py"),
                                     "https://x.com/i/spaces/" + sid], stderr=subprocess.DEVNULL)
            attempts += 1
            if result.returncode == 0:
                item["done"] = True
            else:
                item["retry"] = now + (1800 if now - item["added"] < 86400 else 86400)
                if now - item["added"] > 7 * 86400:
                    item["done"] = "review"
        save(state)
        if attempts >= 3:
            break


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    with open(ROOT / "x-discovery.lock", "a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        run_locked()


def run_locked():
    now = int(time.time())
    state = json.loads(STATE.read_text()) if STATE.exists() else {
        "spent": 0, "limit": 0, "cutover": now - 6 * 86400, "candidates": {}}
    mode = sys.argv[1:] or ["run"]
    if mode == ["setup"]:
        if not sys.stdin.isatty():
            sys.exit("Use an interactive terminal for setup")
        CONFIG.mkdir(mode=0o700, parents=True, exist_ok=True)
        if CONFIG.is_symlink() or CONFIG.stat().st_mode & 0o077:
            sys.exit("Private configuration directory required")
        import warnings
        warnings.simplefilter("error", getpass.GetPassWarning)
        key = getpass.getpass("New X app bearer token (hidden): ").strip()
        if not re.fullmatch(r"[a-zA-Z0-9%._~+/=-]{30,1024}", key):
            sys.exit("Invalid token format")
        cents = input("Cumulative cap in USD cents (5 to 50, default 25): ").strip() or "25"
        if not cents.isdigit() or not 5 <= int(cents) <= TOTAL // 2 or int(cents)*2 < state["spent"] + PAGE:
            sys.exit("Choose 5 to 50 cents with room for one more 5-cent page")
        state["limit"] = int(cents) * 2
        state["history"] = input("Include older posts back to 2021 under the same cap? [y/N] ").lower() == "y"
        state.pop("paused", None)
        atomic(TOKEN, key + "\n")
        save(state)
        if not search(state, "recent", now):
            sys.exit("Verification failed. Check X app access, credit and rate limits before repeating setup.")
        subprocess.run(["systemctl", "--user", "enable", "--now", TIMER], check=True)
        print("Verified X access and enabled automatic discovery.")
    elif mode == ["run"]:
        if not TOKEN.is_file() or state.get("paused"):
            return
        if search(state, "recent", now) and state.get("history") and now >= state.get("next_history", 0):
            state["next_history"] = now + 86400
            save(state)
            search(state, "all", now)
    else:
        sys.exit("Expected setup or run")
    verify(state, now)


if __name__ == "__main__":
    main()
