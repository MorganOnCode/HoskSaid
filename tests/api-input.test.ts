/** Public routes must answer odd but possible input with a result or a 4xx, never a 500. */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { NextRequest } from "next/server";
import { SKIP_DB, createTestDb, near, randomUnit, seedVideo, type TestDb } from "./helpers/db";
import { startFakeOpenAI, type FakeOpenAI } from "./helpers/fake-openai";

const q = randomUnit(77);
const get = (path: string) => new NextRequest(`http://localhost${path}`);

describe("public API input", { skip: SKIP_DB }, () => {
  let db: TestDb;
  let fake: FakeOpenAI;
  let search: typeof import("../src/app/api/search/route");
  let ask: typeof import("../src/app/api/ask/route");
  let videos: typeof import("../src/app/api/videos/route");
  let video: typeof import("../src/app/api/videos/[id]/route");
  let mcp: typeof import("../src/app/mcp/route");

  before(async () => {
    db = await createTestDb();
    // 40 videos that tie on every sort key except their id.
    for (let i = 0; i < 40; i++) {
      await seedVideo(db.sql, {
        youtube_id: `tie${String(i).padStart(8, "0")}`,
        published_at: "2026-06-01T12:00:00Z",
        chunks: i < 3 ? [{ content: `Segment ${i} about governance.`, start: 5, embedding: near(q, 0.02, i + 1) }] : [],
      });
    }
    fake = await startFakeOpenAI({ embeddingFor: () => q });
    search = await import("../src/app/api/search/route");
    ask = await import("../src/app/api/ask/route");
    videos = await import("../src/app/api/videos/route");
    video = await import("../src/app/api/videos/[id]/route");
    mcp = await import("../src/app/mcp/route");
  });
  after(async () => {
    await fake?.close();
    await db?.drop();
  });

  test("an open-ended date_to of 9999-12-31 searches instead of failing", async () => {
    const res = await search.GET(get("/api/search?q=governance&date_from=2020-01-01&date_to=9999-12-31"));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).items.length, 3);
  });

  test("year 0000, which Postgres cannot store, is a 400 and spends no embedding", async () => {
    const before = fake.calls.embeddings;
    const res = await search.GET(get("/api/search?q=never-asked-before&date_from=0000-01-01"));
    assert.equal(res.status, 400);
    assert.equal(fake.calls.embeddings, before);
  });

  test("NUL bytes, which Postgres text cannot hold, do not cause a 500", async () => {
    assert.equal((await videos.GET(get("/api/videos?type=%00"))).status, 200);
    assert.equal((await videos.GET(get("/api/videos?topic=%00leios"))).status, 200);
    const one = await video.GET(get("/api/videos/x"), { params: Promise.resolve({ id: "abc\0defghij" }) });
    assert.equal(one.status, 404);
    const { getLibraryVideos } = await import("../src/lib/browse");
    assert.equal((await getLibraryVideos({ q: "Video\0" })).total, 40);
  });

  test("a question containing a NUL byte is answered and stored without it", async () => {
    const res = await ask.POST(new NextRequest("http://localhost/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "what about\0 governance?" }),
    }));
    assert.equal(res.status, 200);
    const rows = await db.sql<{ question: string }[]>`SELECT question FROM answers`;
    assert.deepEqual(rows.map((r) => r.question), ["what about governance?"]);
  });

  test("MCP get_segment reports an unknown or malformed id as not_found", async () => {
    for (const segment_id of ["not-a-uuid", "", "00000000-0000-4000-8000-000000000000"]) {
      const res = await mcp.POST(new NextRequest("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_segment", arguments: { segment_id } } }),
      }));
      const { result } = await res.json();
      assert.equal(result.isError, false, segment_id);
      assert.deepEqual(JSON.parse(result.content[0].text), { error: "not_found" });
    }
  });

  test("paging through /api/videos returns every video once, even when sort keys tie", async () => {
    for (const sort of ["recent", "cited", "viewed", "longest"]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res: Response = await videos.GET(get(`/api/videos?sort=${sort}&limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`));
        const body: { items: { id: string }[]; next_cursor: string | null } = await res.json();
        seen.push(...body.items.map((v) => v.id));
        cursor = body.next_cursor;
      } while (cursor);
      assert.equal(seen.length, 40, sort);
      assert.equal(new Set(seen).size, 40, `${sort}: ${40 - new Set(seen).size} videos were repeated and as many never listed`);
    }
  });
});
