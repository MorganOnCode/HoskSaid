"""Private operations view via SSH StreamLocal forwarding only."""
import datetime as dt
import json
import os
import socketserver
import sqlite3
import subprocess
from html import escape
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import psycopg
from dotenv import dotenv_values

ROOT = Path.home() / ".local/state/hosksaid-archive"
SOCKET = ROOT / "admin.sock"
SITE = "https://thehosksaid.com/video/"


def read(path):
    return json.loads(path.read_text())


def dashboard(page):
    with psycopg.connect(dotenv_values("/opt/hosksaid/.env")["DATABASE_URL"],
                         options="-c default_transaction_read_only=on -c statement_timeout=5000") as conn:
        rows = conn.execute("""select youtube_id,title, nullif(trim(summary),'') is not null,
            coalesce(jsonb_array_length(segments),0)>0,coalesce(jsonb_array_length(chapters),0),
            video_type from videos v join transcripts t on v.id=t.video_id
            where v.status='completed'""").fetchall()
        recent = conn.execute("""select v.youtube_id,v.title,l.created_at at time zone 'UTC'
            from ingestion_logs l join videos v on v.id=l.video_id
            where l.step='mac_capture' and l.status='completed' order by l.created_at desc limit 6""").fetchall()
    with sqlite3.connect(f"file:{ROOT}/local.sqlite?mode=ro", uri=True) as db:
        indexed = dict(db.execute("select id,count(*) from parts group by id"))
    titles = {r[0]:r[1] for r in rows}
    total = len(rows)
    timed = sum(r[3] for r in rows)
    summaries = sum(r[2] for r in rows)
    chapters = sum(bool(r[4]) for r in rows)
    spaces = sum(r[0].startswith("xs-") for r in rows)
    coverage = len(titles.keys() & indexed.keys())
    queue = []
    failed = 0
    active = read(ROOT / "active-drafts.json")
    for key in active:
        rev = read(ROOT / "drafts" / (key+".json"))["revision"]
        for folder, origin in [("notes","Mac"),("server-notes","VPS")]:
            f = ROOT / folder / (rev+".json")
            if f.exists():
                queue.append((f.stat().st_mtime, key, origin, f))
                break
        else:
            failed += (ROOT / "failed-notes" / (rev+".json")).exists()
    queue.sort(reverse=True)
    capture = len(list((ROOT/"inbox").glob("*.json")))
    held = len(list((ROOT/"review").glob("*.json")))
    x = read(ROOT/"x-discovery.json")
    now = dt.datetime.now(dt.timezone.utc).strftime("%d %b %Y · %H:%M UTC")
    html = Path(__file__).with_name("dashboard.html").read_text()
    html += f'<header><b>HoskSaid <i>/</i> Admin</b><a href="/">Refresh ↻</a></header><main><small>PRIVATE · {now}</small><h1>Archive overview</h1>'
    html += f'<p>{total:,} recordings · {total-spaces} YouTube · {spaces} X Spaces · {sum(r[5]=="Interview" for r in rows)} interviews</p><div class="grid">'
    for name,value,detail in [
        ("Semantic search",coverage,f"{sum(indexed.get(k,0) for k in titles):,} passages"),
        ("Timestamps",timed,f"{total-timed} waiting for cues"),
        ("Summaries",summaries,f"{total-summaries} missing"),
        ("Chapters",chapters,f"{sum(r[4] for r in rows)} chapter starts")]:
        html += f'<article>{name}<strong>{value} <small>/ {total}</small></strong><progress max="{total or 1}" value="{value}"></progress><p>{detail}</p></article>'
    html += '</div><div class="split"><section><h2>Background jobs</h2>'
    for unit,label in [('receive','Mac imports'),('notes','Summary drafts'),('index','Passage indexing'),('x','X discovery'),('semantic','Search service')]:
        def status(ext):
            return subprocess.check_output(['systemctl','--user','show','hosk-'+unit+'.'+ext,'-p','ActiveState','--value'],text=True,timeout=3).strip()
        state = status('service')
        if state=='activating':
            state='running'
        elif unit!='semantic' and state=='inactive':
            state='scheduled' if status('timer')=='active' else 'stopped'
        css = 'ok' if state in ('active','running','scheduled') else 'warn'
        html += f'<div class="line">{label}<b class="{css}">{escape(state)}</b></div>'
    html += f'<p>X discovery reserved ${x["spent"]*.005:.3f} of ${x["limit"]*.005:.2f} local cap</p></section>'
    html += f'<section><h2>Latest Mac imports</h2><p>{capture} awaiting import · {held} held for review</p>'
    report = ROOT / "mac-report.json"
    if report.exists():
        info = read(report)
        stamp = dt.datetime.fromtimestamp(report.stat().st_mtime, dt.timezone.utc)
        html += f'<p>Last Mac check-in · {stamp:%d %b %H:%M} UTC · {escape(info["power"])} · {escape(info["state"])}</p>'
        if info["state"] == "finished":
            html += f'<p>{info["attempted"]} attempted · {info["queued"]} uploaded this batch</p>'
    else:
        html += '<p>Waiting for the updated Mac collector to check in.</p>'
    for key,title,stamp in recent:
        html += f'<div class="line"><a href="{SITE}{escape(key)}">{escape(title)}</a><small>{stamp:%d %b %H:%M}</small></div>'
    html += '</section></div>'
    html += f'<h2>Drafts awaiting review · {len(queue)}</h2><p>{len(active)} eligible recordings · {len(active)-len(queue)-failed} still to draft · {failed} failed on VPS</p>'
    for _,key,origin,f in queue[page*12:(page+1)*12]:
        note = read(f)
        html += f'<details><summary>{escape(titles.get(key,key))} <small> · {origin}</small></summary><ul>'
        html += ''.join('<li>'+escape(point)+'</li>' for point in note['points'])
        html += '</ul>'
        for c in note['chapters']:
            sec=int(c["t_seconds"])
            html += f'<p><a href="{SITE}{escape(key)}?t={sec}">{sec//60}:{sec%60:02}</a> {escape(c["title"])}</p>'
        html += f'<a href="{SITE}{escape(key)}">Check transcript ↗</a></details>'
    html += '<nav>'
    if page:
        html += f'<a href="/?page={page-1}">← Newer</a>'
    if len(queue)>(page+1)*12:
        html += f'<a href="/?page={page+1}">Older →</a>'
    return (html+'</nav><p>Read-only · Drafts require review before publication · All times UTC</p></main>').encode()


class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        if self.headers.get("Host","").split(":")[0] not in ("localhost","127.0.0.1") or url.path!="/":
            return self.send_error(404)
        page = parse_qs(url.query).get("page",["0"])[0]
        if not page.isdecimal() or len(page)>4:
            return self.send_error(400)
        try:
            body = dashboard(int(page))
        except Exception as exc:
            print("Dashboard unavailable",type(exc).__name__,flush=True)
            return self.send_error(503)
        self.send_response(200)
        self.send_header("Content-Type","text/html; charset=utf-8")
        self.send_header("Cache-Control","private, no-store")
        self.send_header("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__=="__main__":
    os.umask(0o177)
    SOCKET.unlink(missing_ok=True)
    with socketserver.UnixStreamServer(str(SOCKET),Handler) as server:
        server.serve_forever()
