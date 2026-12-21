"""Publish explicitly reviewed entries only. Validate every seek position against real cues."""
import hashlib
import json
import os
from pathlib import Path
import sys
import psycopg
from dotenv import dotenv_values
from psycopg.types.json import Jsonb

os.umask(0o077)
ROOT = Path.home() / ".local/state/hosksaid-archive"


def validate(entry, text, cues, duration):
    revision = hashlib.sha256(json.dumps([text, cues]).encode()).hexdigest()
    if revision != entry["revision"]:
        raise ValueError("Transcript changed")
    seconds = {cue["offset"] // 1000 for cue in cues or []}
    points = entry.get("points", [])
    chapters = entry.get("chapters", [])
    if not points and not chapters:
        raise ValueError("Empty review")
    for group, limit, length in ((points, 6, 480), (chapters, 14, 100)):
        if not group:
            continue
        if not 2 <= len(group) <= limit or len({title.casefold() for _, title in group}) != len(group):
            raise ValueError("Invalid group")
        last = -1
        for sec, title in group:
            if not 5 <= len(title.strip()) <= length or any(x in title for x in ("\n", "<", ">", "http")):
                raise ValueError("Invalid text")
            if group is points and not seconds and sec is None:
                continue
            if type(sec) is not int or sec not in seconds or sec <= last or (duration and sec >= duration):
                raise ValueError(f"Unverified cue {sec}")
            last = sec
    return revision


def apply(conn, entry):
    key = entry["id"]
    row = conn.execute("""select v.id,v.duration_seconds,v.chapters,t.summary,
        case when length(t.cleaned_text)<length(t.raw_text)*.8 then t.raw_text
        else coalesce(nullif(t.cleaned_text,''),t.raw_text) end,t.segments
        from videos v join transcripts t on v.id=t.video_id
        where v.status='completed' and v.youtube_id=%s for update of v,t""",(key,)).fetchone()
    if not row:
        raise ValueError("Unknown recording")
    video, duration, existing, summary, text, cues = row
    rev = validate(entry, text, cues, duration)
    log = {"revision":rev}
    if not (summary or "").strip() and entry.get("points"):
        value = "\n".join("• "+s for _,s in entry["points"])
        conn.execute("update transcripts set summary=%s where video_id=%s",(value,video))
        log.update(summary=value,starts=[t for t,_ in entry["points"]],previous_summary=summary)
    if existing is None and entry.get("chapters"):
        chapters = [dict(t_seconds=t,title=s) for t,s in entry["chapters"]]
        conn.execute("update videos set chapters=%s where id=%s",(Jsonb(chapters),video))
        log.update(chapters=chapters)
    if len(log)>1:
        conn.execute("""insert into ingestion_logs(video_id,step,status,details)
            values(%s,'reviewed_notes','completed',%s)""",(video,Jsonb(log)))
    print(key,"summary" if "summary" in log else "-",len(log.get("chapters",[])),"chapters")


if __name__ == "__main__":
    if sys.argv[1:] not in (["check"],["publish"]):
        sys.exit("Use check or publish")
    with psycopg.connect(dotenv_values("/opt/hosksaid/.env")["DATABASE_URL"]) as conn:
        conn.execute("set local lock_timeout='3s'")
        for entry in json.loads((ROOT / "reviewed.json").read_text()):
            apply(conn,entry)
        if sys.argv[1]=="check":
            conn.rollback()
            print("Rolled back test transaction")
