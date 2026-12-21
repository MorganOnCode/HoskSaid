"""SSH entry point for Mac. Never pass a source URL or title as a shell argument."""

import json, os, re, sys, tempfile
from pathlib import Path

os.umask(0o077)
root = Path.home() / ".local/state/hosksaid-archive"
root.mkdir(parents=True, exist_ok=True)
if sys.argv[1:] == ["plan"]:
    plan = json.loads((root / "plan.json").read_text())
    known = set(plan["known"])
    requested = [p.name for p in (root / "replays").glob("xs-*")
                 if re.fullmatch(r"xs-[a-zA-Z0-9]{13,14}", p.name) and p.name not in known]
    plan["backfill"] = sorted(requested) + plan["backfill"]
    episodes = json.loads((Path(__file__).resolve().parents[2] / "src/lib/guest-episodes.json").read_text())
    plan["interviews"] = {key: value["channel"] for key, value in episodes.items()
                          if value.get("fullEpisode") is True and key not in known and not any((root / folder / (key+".json")).exists()
                                                         for folder in ("inbox", "review"))}
    if (root / "hold-guests").exists():
        plan["interviews"] = {}
    print(json.dumps(plan))
elif sys.argv[1:] == ["report"]:
    data = json.loads(sys.stdin.buffer.read(512))
    if (set(data) != {"state","power","attempted","queued"}
        or data["state"] not in ("started","failed","finished")
        or data["power"] not in ("AC","battery")
        or any(type(data[k]) is not int for k in ("attempted","queued"))
        or not 0 <= data["queued"] <= data["attempted"] <= 8):
        sys.exit("invalid capture report")
    with tempfile.NamedTemporaryFile(mode="w",dir=root,delete=False) as f:
        json.dump(data,f)
    os.replace(f.name, root / "mac-report.json")
elif sys.argv[1:] == ["put"]:
    raw = sys.stdin.buffer.read(8_000_001)
    if len(raw) > 8_000_000:
        sys.exit("oversized")
    key = json.loads(raw)["id"]
    if not re.fullmatch(r"[\w-]{11}|xs-[A-Za-z0-9]{13,14}", key, re.ASCII):
        sys.exit("invalid id")
    folder = root / "inbox"
    folder.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as f:
        f.write(raw)
    os.replace(f.name, folder / (key + ".json"))
    print("queued", key)
elif sys.argv[1:] == ["jobs"]:
    jobs = []
    import random, time

    manifest = root / "active-drafts.json"
    active = set(json.loads(manifest.read_text())) if manifest.exists() else None
    (root / "claims").mkdir(exist_ok=True)

    files = list((root / "drafts").glob("*.json"))
    random.shuffle(files)
    for f in files:
        if active is not None and f.stem not in active:
            continue
        data = json.loads(f.read_text())
        if not (data["markers"] or data["extracts"]):
            continue
        rev = data["revision"]
        if any((root / folder / (rev + ".json")).exists() for folder in ("notes", "server-notes")):
            continue
        claim = root / "claims" / rev
        try:
            if time.time() - claim.stat().st_mtime < 3600:
                continue
            claim.unlink()
        except FileNotFoundError:
            pass
        try:
            with claim.open("x") as f:
                f.write("mac")
        except FileExistsError:
            continue
        jobs.append(data)
        if len(jobs) == 4:
            break
    print(json.dumps(jobs))
elif sys.argv[1:] == ["notes"]:
    info = json.loads(sys.stdin.buffer.read(20000))
    key = info["id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}|xs-[A-Za-z0-9]{13,14}", key):
        sys.exit("bad key")
    source = json.loads((root / "drafts" / (key + ".json")).read_text())
    if source["revision"] != info["revision"]:
        sys.exit("stale notes")
    if (
        not isinstance(info["points"], list)
        or not 1 <= len(info["points"]) <= 6
        or not all(
            isinstance(s, str) and 0 < len(s.strip()) <= 500 for s in info["points"]
        )
    ):
        sys.exit("invalid notes")
    last = -1
    chapters = []
    if not isinstance(info["chapters"], list) or len(info["chapters"]) > 12:
        sys.exit("invalid chapters")
    for ch in info["chapters"]:
        idx = ch["index"]
        if (
            type(idx) != int
            or not last < idx < len(source["evidence"])
            or not isinstance(ch["title"], str)
            or not 0 < len(ch["title"].strip()) <= 120
        ):
            sys.exit("invalid chapter")
        sec = source["evidence"][idx]["sec"]
        if sec is None:
            sys.exit("untimed")
        chapters.append(dict(t_seconds=sec, title=ch["title"]))
        last = idx
    notes = root / "notes"
    notes.mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=notes, delete=False) as f:
        json.dump(
            dict(
                id=key,
                points=info["points"],
                chapters=chapters,
                revision=source["revision"],
            ),
            f,
            indent=2,
        )
    os.replace(f.name, notes / (source["revision"] + ".json"))
else:
    sys.exit("expected plan, report, put, jobs or notes")
