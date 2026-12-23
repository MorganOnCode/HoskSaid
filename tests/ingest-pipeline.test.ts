/** The ingest scripts and the cron route against a real database, a fake YouTube and a fake OpenAI. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import { SKIP_DB, createTestDb, randomUnit, seedVideo, type TestDb } from "./helpers/db";
import { startFakeOpenAI, type FakeOpenAI } from "./helpers/fake-openai";
import { fakeYouTube, type FakeVideo } from "./helpers/fake-youtube";

const DAY = 86_400_000;
/** Whole seconds, like YouTube's own timestamps. */
const ago = (days: number) => new Date(Math.floor((Date.now() - days * DAY) / 1000) * 1000).toISOString();

describe("ingestion", { skip: SKIP_DB }, () => {
  let db: TestDb;
  let fake: FakeOpenAI;
  const realFetch = globalThis.fetch;
  const realPath = process.env.PATH;

  /** Run a script the way an operator does. PATH is empty so yt-dlp and ffmpeg are never found. */
  const script = async (name: string, args: string[], videos: FakeVideo[] = []) =>
    (await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/helpers/fake-youtube.ts", `src/scripts/${name}.ts`, ...args],
      { env: { NODE_ENV: "test", PATH: "/nonexistent", DATABASE_URL: db.url, YOUTUBE_API_KEY: "test", FAKE_YOUTUBE: JSON.stringify(videos) } }
    )).stdout;
  const row = async (id: string) =>
    (await db.sql<{ status: string; raw_text: string | null; segments: { offset: number }[] | null; chunks: number }[]>`
      SELECT v.status, t.raw_text, t.segments, (SELECT count(*)::int FROM transcript_chunks c WHERE c.video_id = v.id) AS chunks
      FROM videos v LEFT JOIN transcripts t ON t.video_id = v.id WHERE v.youtube_id = ${id}`)[0];

  before(async () => {
    db = await createTestDb();
    fake = await startFakeOpenAI({ embeddingFor: () => randomUnit(1), chatReply: () => JSON.stringify({ tags: ["Hydra"] }) });
    process.env.YOUTUBE_API_KEY = "test";
  });
  beforeEach(async () => {
    process.env.PATH = "/nonexistent";
    await db.sql`TRUNCATE videos, channels CASCADE`;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.PATH = realPath;
  });
  after(async () => {
    await fake?.close();
    await db?.drop();
  });

  test("--reingest leaves a published video published when YouTube gives nothing back", async () => {
    await seedVideo(db.sql, {
      youtube_id: "goodvideo01", raw_text: "The transcript we already have.", cleaned_text: "The transcript we already have.",
      chunks: [{ content: "The transcript we already have.", embedding: randomUnit(2) }],
    });
    const out = await script("ingest", ["--channel=UCtest", "--reingest", "--skip-llm", "--no-whisper"], [{ id: "goodvideo01", publishedAt: ago(1) }]);
    assert.match(out, /Failed: 1/);
    const v = await row("goodvideo01");
    assert.equal(v.status, "completed");
    assert.equal(v.raw_text, "The transcript we already have.");
    assert.equal(v.chunks, 1);
  });

  test("--reingest never swaps a full transcript for a partial caption track", async () => {
    const full = "All of the words. ".repeat(500);
    await seedVideo(db.sql, { youtube_id: "goodvideo02", raw_text: full, chunks: [{ content: "All of the words.", embedding: randomUnit(2) }] });
    await script("ingest", ["--channel=UCtest", "--reingest", "--skip-llm", "--no-whisper"], [
      { id: "goodvideo02", publishedAt: ago(1), duration: "PT10M", cues: [[0, "Only the first line."]] },
    ]);
    const v = await row("goodvideo02");
    assert.equal(v.raw_text?.length, full.length);
    assert.equal(v.chunks, 1);
  });

  test("--reingest replaces the transcript when the new one is complete, and a new failure is still marked failed", async () => {
    await seedVideo(db.sql, { youtube_id: "goodvideo03", raw_text: "old", chunks: [{ content: "old", embedding: randomUnit(2) }] });
    await script("ingest", ["--channel=UCtest", "--reingest", "--skip-llm", "--no-whisper"], [
      { id: "goodvideo03", publishedAt: ago(1), cues: [[0, "Hello"], [2000, "again"]] },
      { id: "nocaptions1", publishedAt: ago(2) },
    ]);
    const v = await row("goodvideo03");
    assert.deepEqual([v.status, v.raw_text, v.segments?.map((s) => s.offset), v.chunks], ["completed", "Hello again", [0, 2000], 0]);
    assert.equal((await row("nocaptions1")).status, "failed");
  });

  test("the embedding backfill does not add a chunk that only repeats the previous one's tail", async () => {
    // 1,900 characters: windows 0-1000 and 900-1900 already cover everything.
    await seedVideo(db.sql, { youtube_id: "untimed0001", raw_text: "word ".repeat(380).trim() + "." });
    assert.match(await script("generate-embeddings", ["--dry-run"]), /would embed 2 chunks/);
  });

  test("cron: skips live streams, keeps timed cues, and retries a video that failed before", async () => {
    await seedVideo(db.sql, { youtube_id: "olddone0001", published_at: ago(9) });
    await seedVideo(db.sql, { youtube_id: "failedvid01", published_at: ago(3), status: "failed" });
    fakeYouTube([
      { id: "livestream1", publishedAt: ago(0), live: "live", cues: [[0, "partial"]] },
      { id: "brandnew001", publishedAt: ago(1), cues: [[0, "Hydra heads"], [4000, "are opening"]] },
      { id: "failedvid01", publishedAt: ago(3), cues: [[0, "It works"], [1000, "this time"]] },
    ]);
    const { GET } = await import("../src/app/api/cron/ingest/route");
    const res = await GET(new NextRequest("http://localhost/api/cron/ingest"));
    assert.equal(res.status, 200);
    assert.equal(await row("livestream1"), undefined);
    const fresh = await row("brandnew001");
    assert.equal(fresh.status, "completed");
    assert.deepEqual(fresh.segments?.map((s) => s.offset), [0, 4000]);
    assert.equal((await row("failedvid01")).status, "completed");
  });
});
