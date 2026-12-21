"""Generate private extractive summaries and timestamped topic markers. No provider calls."""

import collections
import html
import hashlib
import json
import math
import os
from pathlib import Path
import re
import psycopg
from dotenv import dotenv_values

os.umask(0o077)
dest = Path.home() / ".local/state/hosksaid-archive/drafts"
dest.mkdir(exist_ok=True, parents=True)
stop = set(
    "about above after again against also always another because before being believe better between both build building called can charles comes could course different doing each else enough every everything first from going going gonna good great have having hello here hoskinson into just kind know like little long look looking many more most much need never other over people really right said same should some something start still such take talk talking tell than that their them then there these they thing things think this those through time very want well what when where which while will with work working would year years your actually gonna pretty quite today guys everybody everybody makes make been only even able understand around whole under world things maybe problem stuff sort cannot trying point getting last question nothing little okay right".split()
)


def tokens(text):
    return [w for w in re.findall("[a-z][a-z0-9]{3,}", text.lower()) if w not in stop]


def summarize(text):
    text = " ".join(html.unescape(html.unescape(text)).split())
    freq = collections.Counter(tokens(text))
    spans = [s.strip() for s in re.split(r"(?<=[.!?])\s+", text) if 65 <= len(s) <= 330]
    if not spans:
        words = text.split()
        spans = [
            "…" + " ".join(words[i : i + 38]) + "…" for i in range(0, len(words), 38)
        ]
    selected = []
    used = set()
    for _ in range(min(4, len(spans))):

        def score(i):
            words = set(tokens(spans[i]))
            return sum(math.log1p(freq[w]) for w in words - used) / math.sqrt(
                1 + len(words)
            )

        pos = max(range(len(spans)), key=score)
        if not score(pos):
            break
        selected.append(pos)
        used.update(tokens(spans[pos]))
    return [spans[i] for i in sorted(selected)]


def markers(cues):
    if not isinstance(cues, list) or not cues:
        return []
    width = max(300000, math.ceil(cues[-1]["offset"] / 10))
    groups = {}
    for c in cues:
        groups.setdefault(c["offset"] // width, []).append(c)
    counts = [
        collections.Counter(tokens(" ".join(c["text"] for c in g)))
        for g in groups.values()
    ]
    common = collections.Counter(w for d in counts for w in d)
    chapters = []
    for group, freq in zip(groups.values(), counts):
        terms = sorted(freq, key=lambda w: freq[w] / common[w], reverse=True)[:3]
        if terms:
            chapters.append(dict(t_seconds=group[0]["offset"] // 1000, keywords=terms))
    return chapters


if __name__ == "__main__":
    with psycopg.connect(
        dotenv_values("/opt/hosksaid/.env")["DATABASE_URL"],
        options="-c default_transaction_read_only=on",
    ) as conn:
        with conn.cursor("drafts") as cursor:
            cursor.itersize = 10
            cursor.execute("""select youtube_id,title,case when length(cleaned_text)<length(raw_text)*.8 then raw_text else coalesce(nullif(cleaned_text,''),raw_text) end,segments,
                nullif(trim(summary),'') is null from videos v join transcripts t on v.id=t.video_id
                where v.status='completed' and (nullif(trim(summary),'') is null or (segments is not null and chapters is null))""")
            active = []
            for key, title, text, cues, missing in cursor:
                if not re.fullmatch("[a-zA-Z0-9_-]+", key):
                    continue
                data = dict(
                    id=key,
                    title=title,
                    extracts=summarize(text) if missing else [],
                    markers=markers(cues),
                )
                data["revision"] = hashlib.sha256(
                    json.dumps([text, cues]).encode()
                ).hexdigest()
                # Spread evidence across the recording, retaining source timestamps.
                if cues:
                    stride = max(1, math.ceil(len(cues) / 32))
                    data["evidence"] = [
                        dict(
                            sec=cues[i]["offset"] // 1000,
                            text=" ".join(s["text"] for s in cues[i : i + stride])[
                                :640
                            ],
                        )
                        for i in range(0, len(cues), stride)
                    ]
                else:
                    stride = max(640, math.ceil(len(text) / 32))
                    data["evidence"] = [
                        dict(sec=None, text=text[i : i + 640])
                        for i in range(0, len(text), stride)
                    ]
                tmp = dest / (key + ".tmp")
                tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2))
                tmp.replace(dest / (key + ".json"))
                if len(text.strip()) >= 400 and (missing or (cues and cues[-1]["offset"] >= 120000)):
                    active.append(key)
            manifest = dest.parent / "active-drafts.json"
            tmp = manifest.with_suffix(".tmp")
            tmp.write_text(json.dumps(active))
            tmp.replace(manifest)
            print("drafts",len(active))
