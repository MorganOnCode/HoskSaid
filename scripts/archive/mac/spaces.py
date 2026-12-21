"""Discover linked Spaces and record live ones. Only complete replays go to the archive."""

import datetime as dt
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from capture import BASE, HOME, SKILL, X, save

sys.path.insert(0, str(SKILL))
from find_spaces import Client, role_in, space_ids

creds = HOME / ".config/twitterapi/credentials.env"
if (
    not creds.exists()
    or not (BASE / "search-enabled").exists()
    or (BASE / "search-paused").exists()
):
    sys.exit(0)
if os.getenv("TWITTERAPI_BASE"):
    sys.exit("unexpected API override")
lock = open(BASE / "search.lock", "a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
ledger = BASE / "search-usage.json"
day = dt.datetime.now(dt.timezone.utc).date().isoformat()
usage = json.loads(ledger.read_text()) if ledger.exists() else {}
usage.setdefault(day, 0)
budget = BASE / "search-budget"
if not budget.exists():
    sys.exit("Set the discovery credit limit first")
ceiling = int(budget.read_text())



class Search(Client):
    def get(self, path, params, cost_fn):
        # Reserve a full page before sending. Keep the reservation on any error.
        import urllib.request, urllib.parse, urllib.error

        reserve = 30 if path == "/twitter/spaces/detail" else 300
        if usage[day] + reserve > 3000:
            sys.exit("daily discovery cap")
        if sum(usage.values()) + reserve > ceiling:
            sys.exit("discovery credit limit reached")
        usage[day] += reserve
        save(ledger, usage)
        time.sleep(max(0, 5.2 - (time.time() - self.last)))
        self.last = time.time()
        req = urllib.request.Request(
            "https://api.twitterapi.io" + path + "?" + urllib.parse.urlencode(params),
            headers={"X-API-Key": self.key},
        )
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                body = json.load(r)
        except urllib.error.HTTPError as err:
            if err.code in (401, 402, 403, 429):
                (BASE / "search-paused").touch()
            if err.code == 404:
                return None
            sys.exit("provider HTTP " + str(err.code))
        if body.get("status") == "error" or (reserve == 300 and not isinstance(body.get("tweets"), list)):
            (BASE / "search-paused").touch()
            sys.exit("Unexpected discovery response")
        usage[day] += cost_fn(body) - reserve
        save(ledger, usage)
        return body


client = Search(0.03, 5.2)
path = BASE / "discovery.json"
found = json.loads(path.read_text()) if path.exists() else {}
progress = BASE / "discovery-progress.json"
now = int(time.time())
cursor = json.loads(progress.read_text()) if progress.exists() else {"before": now}
query = f'(from:{X} OR {X} OR "Hoskinson") ("i/spaces" OR url:spaces)'


def page(q, token="", historical=False):
    data = client.get("/twitter/tweet/advanced_search",
                      {"query": q, "queryType": "Latest", "cursor": token},
                      lambda d: 15 * max(1, len(d["tweets"])))
    if data is None:
        sys.exit("Search unavailable")
    for post in data["tweets"]:
        for sid in space_ids(post):
            if re.fullmatch("[A-Za-z0-9]{13,14}", sid):
                found.setdefault(sid, {"history": historical})
    save(path, found)
    return data.get("next_cursor") if data.get("has_next_page") else None


# Keep the time bounds fixed while paginating, including across sleep or restart.
cursor.setdefault("start", cursor.get("checked", now - 3 * 86400) - 600)
cursor.setdefault("end", now)
token = page(f'{query} since_time:{cursor["start"]} until_time:{cursor["end"]}', cursor.get("recent", ""))
if token:
    cursor["recent"] = token
else:
    cursor["checked"] = cursor.pop("end")
    cursor.pop("start")
    cursor.pop("recent", None)
save(progress, cursor)
for sid, item in sorted(found.items(), key=lambda pair: bool(pair[1].get("history"))):
    if item.get("ended") or not re.fullmatch("[A-Za-z0-9]{13,14}", sid):
        continue
    info = client.space(sid)
    if not info:
        item["misses"] = item.get("misses", 0) + 1
        if item["misses"] >= 6:
            item["ended"] = True
        save(path, found)
        continue
    item["misses"] = 0
    role = role_in(info, X.lower())
    if role in ("host", "admin", "speaker"):
        (BASE / ("verified-xs-" + sid)).touch()
        item["role"] = role
    state = info.get("state")
    if state == "Ended":
        if item.get("role"):
            (BASE / ("queue-xs-" + sid)).touch()
            print("Queued replay", sid, item["role"], flush=True)
        item["ended"] = True
    if state == "Running" and item.get("role"):
        try:
            os.kill(item["pid"], 0)
        except (KeyError, ProcessLookupError):
            target = BASE / (sid + "-" + str(int(time.time())) + ".m4a")
            p = subprocess.Popen(
                [
                    "yt-dlp",
                    "--ignore-config",
                    "--no-part",
                    "-o",
                    str(target),
                    "https://x.com/i/spaces/" + sid,
                ],
                start_new_session=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            item["pid"] = p.pid
    save(path, found)

# Spend spare credits on one historical page per hour, newest first.
end = cursor["before"]
floor = 1609459200  # January 2021
if end > floor and now >= cursor.get("next_history", 0) and usage[day] <= 2400:
    start = max(floor, end - 30 * 86400)
    token = page(f"{query} since_time:{start} until_time:{end}", cursor.get("older", ""), True)
    if token:
        cursor["older"] = token
    else:
        cursor.pop("older", None)
        cursor["before"] = start
    cursor["next_history"] = now + 3600
    save(progress, cursor)
print(day, len(found), "Spaces found,", usage[day], "credits counted today", flush=True)
