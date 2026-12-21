"""Private, rebuildable CPU index. Production PostgreSQL is read-only here."""

import bisect
import fcntl
import hashlib
import html
import json
import os
import sqlite3
import sys
from pathlib import Path

os.umask(0o077)
os.environ.update(OPENBLAS_NUM_THREADS="1", TOKENIZERS_PARALLELISM="false")
import numpy as np
import onnxruntime as rt
from tokenizers import Tokenizer
from dotenv import dotenv_values
import psycopg

root = Path.home() / ".local/state/hosksaid-archive"
model = Path.home() / ".local/share/hosk-minilm"
db = sqlite3.connect(root / "local.sqlite", timeout=30)
db.executescript("""pragma journal_mode=wal;
create table if not exists items(id text primary key,title text,stamp text,digest text);
create table if not exists parts(id text,sec integer,body text,vec blob);
create index if not exists by_id on parts(id);""")
tok = Tokenizer.from_file(str(model / "tokenizer.json"))
tok.no_truncation()
tok.no_padding()
session = rt.SessionOptions()
session.intra_op_num_threads = 2
session.inter_op_num_threads = 1
session.log_severity_level = 3
net = rt.InferenceSession(
    str(model / "onnx/model_quantized.onnx"),
    session,
    providers=["CPUExecutionProvider"],
)


def embed(windows):
    size = max(map(len, windows)) + 2
    inputs = np.zeros((len(windows), size), dtype=np.int64)
    mask = np.zeros_like(inputs)
    for i, words in enumerate(windows):
        seq = [101, *words, 102]
        inputs[i, : len(seq)] = seq
        mask[i, : len(seq)] = 1
    hidden = net.run(
        None,
        dict(input_ids=inputs, attention_mask=mask, token_type_ids=np.zeros_like(mask)),
    )[0]
    vectors = (hidden * mask[:, :, None]).sum(axis=1)
    return (
        vectors / np.linalg.norm(vectors, axis=1, keepdims=True).clip(min=1e-8)
    ).astype("float32")


def build():
    lock = open(root / "local.lock", "a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    url = dotenv_values("/opt/hosksaid/.env")["DATABASE_URL"]
    active = set()
    with psycopg.connect(
        url, options="-c default_transaction_read_only=on", autocommit=True
    ) as conn:
        ids = conn.execute("""select youtube_id from videos where status='completed'
            order by exists(select 1 from transcript_chunks c where c.video_id=videos.id),published_at desc""").fetchall()
        changed = 0
        for (key,) in ids:
            row = conn.execute(
                """select title,published_at,case when length(cleaned_text)<length(raw_text)*.8 then raw_text else coalesce(nullif(cleaned_text,''),raw_text) end,segments
              from transcripts t join videos v on v.id=t.video_id where youtube_id=%s and status='completed'""",
                (key,),
            ).fetchone()
            if not row:
                continue
            title, stamp, text, cues = row
            active.add(key)
            digest = hashlib.sha256(repr(row).encode()).hexdigest()
            if db.execute(
                "select 1 from items where id=? and digest=?", (key, digest)
            ).fetchone():
                continue
            starts = []
            if isinstance(cues, list) and cues:
                strings = []
                pos = 0
                for c in cues:
                    starts.append(pos)
                    strings.append(html.unescape(html.unescape(c["text"])))
                    pos += len(strings[-1]) + 1
                text = " ".join(strings)
            else:
                text = html.unescape(html.unescape(text or ""))
            encoding = tok.encode(text, add_special_tokens=False)
            tokens, offsets = encoding.ids, encoding.offsets
            parts = []
            for i in range(0, len(tokens), 192):
                left = offsets[i][0]
                right = offsets[min(i + 224, len(tokens)) - 1][1]
                sec = (
                    cues[bisect.bisect_right(starts, left) - 1]["offset"] // 1000
                    if starts
                    else None
                )
                parts.append((sec, text[left:right], tokens[i : i + 224]))
                if i + 224 >= len(tokens):
                    break
            if not parts:
                continue
            rows = []
            for i in range(0, len(parts), 8):
                batch = parts[i : i + 8]
                vectors = embed([p[2] for p in batch])
                rows.extend(
                    (key, p[0], p[1], v.tobytes()) for p, v in zip(batch, vectors)
                )
            with db:
                db.execute("delete from parts where id=?", (key,))
                db.executemany("insert into parts values(?,?,?,?)", rows)
                db.execute(
                    "insert or replace into items values(?,?,?,?)",
                    (key, title, str(stamp), digest),
                )
            changed += 1
            if changed % 25 == 0:
                print("indexed", changed, flush=True)
    with db:
        for (key,) in db.execute("select id from items").fetchall():
            if key not in active:
                db.execute("delete from parts where id=?", (key,))
                db.execute("delete from items where id=?", (key,))
    print("updated", changed, "videos, total", len(active))


def search(query):
    if not query.strip():
        sys.exit("empty query")
    vector = embed([tok.encode(query, add_special_tokens=False).ids[:224]])[0]
    best = {}
    for key, sec, body, vec in db.execute("select * from parts"):
        score = float(vector @ np.frombuffer(vec, "float32"))
        if key not in best or score > best[key][0]:
            best[key] = (score, sec, body)
    for key, (score, sec, body) in sorted(best.items(), key=lambda x: -x[1][0])[:6]:
        title, stamp = db.execute(
            "select title,stamp from items where id=?", (key,)
        ).fetchone()
        link = (
            "https://thehosksaid.com/video/"
            + key
            + ("" if sec is None else "?t=" + str(sec))
        )
        print(
            json.dumps(
                dict(
                    score=round(score, 3),
                    date=stamp[:10],
                    title=title,
                    url=link,
                    excerpt=body,
                ),
                ensure_ascii=False,
            )
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["build"]:
        build()
    elif sys.argv[1:2] == ["search"]:
        search(" ".join(sys.argv[2:]))
    else:
        sys.exit("expected build or search QUERY")
