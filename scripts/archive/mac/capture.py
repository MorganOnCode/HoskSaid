"""One Mac, no database or provider credentials. Keep a retryable outbox."""

import datetime as dt
from power import Battery, heavy, plugged
import html
import json
import os
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

os.umask(0o077)
HOME = Path.home()
BASE = HOME / "Library/Application Support/HoskCapture"
BASE.mkdir(parents=True, exist_ok=True)
SKILL = Path(__file__).resolve().parent / "skill"
if not SKILL.is_dir():
    SKILL = HOME / ".agents/skills/x-live-transcript/scripts"
SSH = [
    "ssh",
    "-oBatchMode=yes",
    "-oConnectTimeout=12",
    "-oClearAllForwardings=yes",
    "morganic",
    "python3 ~/hosksaid-ingestion/scripts/archive/bridge.py",
]
YT = "UCiJiqEvUZxT6isIaXK7RXTg"
X = "IOHK_Charles"
YTD = [
    "yt-dlp",
    "--ignore-config",
    "--no-playlist",
    "--socket-timeout",
    "20",
    "--retries",
    "2",
]


def run(args, timeout=120, data=None):
    return sp.run(
        args, input=data, capture_output=True, text=True, timeout=timeout, check=True
    ).stdout


def save(path, obj):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj))
    tmp.replace(path)


def captions(raw):
    cues = []
    for ev in raw["events"]:
        text = html.unescape(
            "".join(s.get("utf8", "") for s in ev.get("segs", []))
        ).strip()
        text = " ".join(text.split())
        start, duration = ev.get("tStartMs"), ev.get("dDurationMs")
        if not text or type(start) is not int or type(duration) is not int or start < 0 or duration <= 0:
            continue
        if cues and start == cues[-1]["offset"] and text == cues[-1]["text"]:
            cues[-1]["duration"] = max(duration, cues[-1]["duration"])
            continue
        cues.append(dict(text=text, offset=start, duration=duration))
    return cues


def choose_track(folder, info, seconds):
    choices = []
    for path in sorted(folder.glob("*.json3")):
        try:
            candidate = captions(json.loads(path.read_text()))
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if not complete(candidate, seconds):
            continue
        lang = path.name.split(".")[-2]
        manual = bool((info.get("subtitles") or {}).get(lang))
        letters = sum(len(c["text"]) for c in candidate)
        stops = sum(len(re.findall(r"[.!?](?:\s|$)", c["text"])) for c in candidate)
        score = (manual, min(stops * 150 / letters, 1), lang == "en-orig", letters)
        choices.append((score, candidate))
    return max(choices, key=lambda x:x[0])[1] if choices else []


def complete(cues, seconds):
    if not cues or seconds <= 0:
        return False
    last = -1
    repeated = 0
    prev = ""
    for c in cues:
        text = c["text"].strip()
        if not text or len(text)>4000 or c["offset"] < max(0,last) or c["duration"]<=0 or c["offset"] + c["duration"] > (seconds+30)*1000:
            return False
        repeated = repeated+1 if text == prev else 1
        if repeated >= 8 and len(text) >= 15:
            return False
        prev, last = text, c["offset"]
    if seconds >= 120 and cues[0]["offset"] > max(90000, seconds*150):
        return False
    vocabulary = set(re.findall(r"[a-z]+", " ".join(c["text"] for c in cues).lower()))
    return len(vocabulary) >= min(10, max(2, seconds // 5)) and (
        seconds < 120
        or (
            sum(len(c["text"]) + 1 for c in cues) >= seconds * 5
            and cues[-1]["offset"] + cues[-1]["duration"] >= 850 * seconds
        )
    )


def transcribe(url, folder):
    if sys.platform != "darwin" or shutil.disk_usage(folder).free < 6_000_000_000:
        raise RuntimeError("Apple Silicon and disk space required")
    print("Downloading audio for local Whisper", flush=True)
    audio = heavy(
        YTD
        + [
            "-f",
            "bestaudio/best",
            "--print",
            "after_move:filepath",
            "-o",
            str(folder / "audio.%(ext)s"),
            url,
        ],
        7200,
    ).strip()
    print("Starting MLX Whisper (first run may download model)", flush=True)
    out = folder / "result.json"
    heavy(
        [
            "uv",
            "run",
            "--python",
            "3.12",
            str(SKILL / "transcribe_mac.py"),
            audio,
            str(out),
            "--hotwords",
            "Cardano, Hoskinson, Ouroboros, Midnight, Voltaire, Plutus",
        ],
        14400,
    )
    result = json.loads(out.read_text())
    return [
        dict(
            text=s["text"],
            offset=round(s["start"] * 1000),
            duration=max(1, round((s["end"] - s["start"]) * 1000)),
        )
        for s in result["segments"]
    ], round(result["duration"])


def capture(key, captions_only=False, expected_channel=YT):
    space = key.startswith("xs-") and len(key) in (16, 17)
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}|xs-[A-Za-z0-9]{13,14}", key):
        raise ValueError("bad id")
    url = (
        "https://x.com/i/spaces/" + key[3:]
        if space
        else "https://www.youtube.com/watch?v=" + key
    )
    print("Reading metadata", flush=True)
    info = json.loads(run(YTD + ["-J", url]))
    if info.get("is_live") or info.get("live_status") in (
        "is_live",
        "is_upcoming",
        "post_live",
    ):
        raise RuntimeError("not ready")
    if space and (info.get("id") != key[3:] or info.get("live_status") != "was_live"):
        raise ValueError("unconfirmed replay")
    if not space and (info.get("channel_id") != expected_channel or info["id"] != key):
        raise ValueError("wrong source")
    if (
        space
        and (info.get("uploader_id") or "").lstrip("@").lower() != X.lower()
        and not (BASE / ("verified-" + key)).exists()
    ):
        raise ValueError("unverified speaker")
    stamp = info.get("release_timestamp") or info.get("timestamp")
    published = (
        dt.datetime.fromtimestamp(stamp, dt.timezone.utc).isoformat()
        if stamp
        else dt.datetime.strptime(info["upload_date"], "%Y%m%d").date().isoformat()
    )
    duration = round(info.get("duration") or 0)
    print(info.get("title"), duration, "seconds", flush=True)
    if space:
        # Reuse completed records from the existing x-live-transcript skill.
        for f in (HOME / "x-live" / X).glob("*-" + key[3:] + "/*.segments.json"):
            segments = json.loads(f.read_text())["segments"]
            if segments and duration and complete(segments, duration):
                return dict(
                    id=key,
                    title=info["title"],
                    channel=X,
                    source="whisper",
                    duration=duration,
                    published=published,
                    segments=segments,
                )
    cues = []
    source = "yt-dlp"
    with tempfile.TemporaryDirectory(dir=BASE) as folder:
        folder = Path(folder)
        if not space:
            print("Checking English captions", flush=True)
            try:
                run(
                    YTD
                    + [
                        "--skip-download",
                        "--write-subs",
                        "--write-auto-subs",
                        "--sub-langs",
                        "en,en-orig",
                        "--sub-format",
                        "json3",
                        "-o",
                        str(folder / "cc.%(ext)s"),
                        url,
                    ],
                    180,
                )
            except sp.CalledProcessError as exc:
                if failure(exc) in ("rate limited", "verification needed"):
                    raise
                print("Caption request", failure(exc), flush=True)
            cues = choose_track(folder, info, duration)
            if cues:
                print("Verified English captions", len(cues), "cues", flush=True)
        if not duration or not complete(cues, duration):
            if captions_only:
                raise Battery()
            source = "whisper"
            cues, length = transcribe(url, folder)
            duration = duration or length
    if not complete(cues, duration):
        raise ValueError("partial transcript")
    return dict(
        id=key,
        title=info["title"],
        channel=X if space else expected_channel,
        source=source,
        duration=duration,
        published=published,
        segments=cues,
    )


def send(file):
    run(SSH + ["put"], 90, file.read_text())
    file.rename(BASE / ("sent-" + file.name))
    print("queued", file.stem, flush=True)


def failure(exc):
    if isinstance(exc, sp.TimeoutExpired):
        return "timeout"
    if isinstance(exc, sp.CalledProcessError):
        message = (exc.stderr or "").lower()
        for term, reason in (("429","rate limited"),("confirm you","verification needed"),
                             ("private video","private"),("unavailable","unavailable"),
                             ("403","access denied"),("sign in","sign-in required")):
            if term in message:
                return reason
        return "command failed (exit %d)" % exc.returncode
    if isinstance(exc, (ValueError, RuntimeError)) and str(exc) in (
        "partial transcript","wrong source","not ready","unconfirmed replay","unverified speaker",
        "Apple Silicon and disk space required"):
        return str(exc)
    return type(exc).__name__


def report(state, attempted=0, queued=0):
    data = dict(state=state, power="AC" if plugged() else "battery",
                attempted=attempted, queued=queued)
    try:
        run(SSH + ["report"], 25, json.dumps(data))
    except (OSError, sp.SubprocessError):
        print("Mac check-in unavailable", flush=True)


def main():
    out = BASE / "outbox"
    out.mkdir(exist_ok=True)
    for file in out.glob("*.json"):
        send(file)
    on_ac = plugged()
    checked = BASE / "last-discovery"
    if not on_ac and checked.exists() and 0 <= time.time() - checked.stat().st_mtime < 10800:
        print("Battery — next discovery after three hours")
        return
    plan = json.loads(run(SSH + ["plan"]))
    checked.touch()
    report("started")
    print("AC — full capture" if on_ac else "Battery — new captions only")
    known = set(plan["known"])
    interviews = {key: channel for key, channel in plan.get("interviews", {}).items()
                  if re.fullmatch(r"[a-zA-Z0-9_-]{11}", key)
                  and re.fullmatch(r"UC[a-zA-Z0-9_-]{22}", channel) and key not in known}
    jobs = [p.name[6:] for p in sorted(BASE.glob("queue-xs-*"))]
    manifest = HOME / "x-live" / X / "spaces.json"
    if manifest.exists():
        for sid, s in json.loads(manifest.read_text())["spaces"].items():
            if not re.fullmatch("[a-zA-Z0-9]{13,14}", sid):
                continue
            if s.get("role") in ("host", "speaker", "admin"):
                (BASE / ("verified-xs-" + sid)).touch()
            if s.get("status") == "replay":
                jobs.append("xs-" + sid)
    spaces = [k for k in plan["backfill"] if re.fullmatch(r"xs-[A-Za-z0-9]{13,14}", k)] + jobs
    jobs = []
    for tab in ("videos", "streams", "shorts"):
        try:
            ids = run(
                [
                    "yt-dlp",
                    "--ignore-config",
                    "--flat-playlist",
                    "--playlist-end",
                    "40",
                    "--print",
                    "id",
                    "https://www.youtube.com/channel/" + YT + "/" + tab,
                ]
            ).splitlines()
            jobs.extend(k for k in ids if k not in known)
        except (sp.SubprocessError, OSError) as exc:
            if tab == "shorts" and "does not have a shorts tab" in (getattr(exc, "stderr", "") or ""):
                print("No Shorts tab on this channel, skipping", flush=True)
                continue
            print("discovery failed", tab, failure(exc), flush=True)
            if failure(exc) in ("rate limited","verification needed"):
                raise
    print("New or queued candidates",len(set(jobs)),"Timestamp backlog",len(plan["backfill"]),flush=True)
    if on_ac:
        # Limit long interviews to one attempt per plugged-in run.
        priority = [key for key in spaces if key not in known]
        jobs = priority[:1] + list(interviews) + jobs + priority[1:] + plan["backfill"]
    backlog = set(plan["backfill"]) | set(spaces)
    attempts = sent = waiting = 0
    guest_attempted = False
    for key in dict.fromkeys(jobs):
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}|xs-[A-Za-z0-9]{13,14}", key):
            continue
        if key.startswith("xs-") and len(key) > 11 and key in known:
            continue
        retry = BASE / ("retry-" + key)
        if (BASE / ("sent-" + key + ".json")).exists() or (
            retry.exists() and retry.stat().st_mtime > time.time() - 21600
        ):
            continue
        if sent >= 4 or attempts >= (8 if on_ac else 4):
            break
        if key in interviews and (guest_attempted or not on_ac or not plugged()):
            continue
        if key in backlog and not plugged():
            break
        if key in interviews:
            guest_attempted = True
        attempts += 1
        print("capture", key, flush=True)
        try:
            options = {"expected_channel": interviews[key]} if key in interviews else {}
            save(out / (key + ".json"), capture(key, captions_only=not on_ac, **options))
        except Battery:
            waiting += 1
            print("Waiting for AC", key, flush=True)
            continue
        except Exception as exc:
            reason = failure(exc)
            retry.write_text(reason)
            print("deferred", key, reason, flush=True)
            if reason in ("rate limited","verification needed"):
                print("Stopping this batch to avoid repeated requests", flush=True)
                break
            continue
        send(out / (key + ".json"))
        retry.unlink(missing_ok=True)
        sent += 1
    print("Attempted", attempts, "Queued", sent, "Deferred", attempts-sent, flush=True)
    report("finished", attempts, sent)
    if attempts > waiting and not sent:
        sys.exit(1)


if __name__ == "__main__":
    if len(sys.argv) == 2:
        link = re.fullmatch(
            r"https://(?:x|twitter)\.com/i/spaces/([a-zA-Z0-9]{13,14})(?:\?.*)?",
            sys.argv[1],
        )
        if not link:
            sys.exit("Expected an X Space link")
        (BASE / ("queue-xs-" + link.group(1))).touch()
        print("Queued for the next run")
    elif len(sys.argv) == 1:
        try:
            main()
        except Exception as exc:
            print("Collector stopped", failure(exc), flush=True)
            report("failed")
            sys.exit(1)
    else:
        sys.exit("Expected at most one Space URL")
