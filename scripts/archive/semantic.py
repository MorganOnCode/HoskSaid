"""Read-only local MiniLM query service. Only its socket directory is mounted in web."""
import json
import os
import socketserver
from functools import lru_cache

from local import db, embed, np, root, tok

db.execute("pragma query_only=ON")
version = None
passages = []
vectors = None


def refresh():
    global version, passages, vectors
    current = db.execute("pragma data_version").fetchone()[0]
    if current == version:
        return
    rows = db.execute("select id,sec,substr(body,1,285),vec from parts").fetchall()
    if not rows:
        raise ValueError("Empty index")
    vectors = np.frombuffer(b"".join(row[3] for row in rows), "float32").reshape(len(rows), -1)
    passages = [row[:3] for row in rows]
    version = current
    rank.cache_clear()


@lru_cache(maxsize=32)
def rank(query):
    tokens = tok.encode(query, add_special_tokens=False).ids[:224]
    if not tokens:
        return []
    scores = vectors @ embed([tokens])[0]
    found = {}
    for i in np.argsort(-scores):
        if scores[i] < 0.43:
            break
        key, sec, excerpt = passages[i]
        if key not in found:
            found[key] = dict(id=key, sec=sec, excerpt=excerpt)
    return list(found.values())


class Handler(socketserver.StreamRequestHandler):
    timeout = 2

    def handle(self):
        query = json.loads(self.rfile.readline(2048))
        if not isinstance(query, str) or not 1 <= len(query) <= 200:
            return
        refresh()
        self.wfile.write(json.dumps(rank(query.strip()),ensure_ascii=False).encode())


if __name__ == "__main__":
    path = root / "search" / "query.sock"
    path.parent.mkdir(exist_ok=True)
    path.unlink(missing_ok=True)
    refresh()
    with socketserver.UnixStreamServer(str(path), Handler) as server:
        # Parent state directory is private. Web gets just search/ mounted read-only.
        os.chmod(path.parent, 0o711)
        os.chmod(path, 0o622)
        server.serve_forever()
