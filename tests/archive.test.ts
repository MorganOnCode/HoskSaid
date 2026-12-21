import test from "node:test";
import assert from "node:assert/strict";
import { createTestDb, SKIP_DB } from "./helpers/db";
import {
  channel,
  validateCapture,
  passages,
  anchors,
} from "../src/lib/archive";
import { ingest, indexVideo, align, parseNotes } from "../src/scripts/archive";
const text =
  "the speaker gave a detailed overview of Cardano protocol design and future governance improvements for the community";
const record = {
  id: "abcdefghijk",
  title: "Meeting",
  channel,
  published: "2025-01-01",
  duration: 20,
  source: "whisper",
  segments: [{ offset: 3000, duration: 15000, text }],
};
test("guard against partial, wrong channel or invalid timestamps", () => {
  assert.equal(validateCapture(record), text);
  for (const bad of [
    { duration: 800 },
    { channel: "someone" },
    { segments: [] },
    { segments: [{ ...record.segments[0], offset: -1 }] },
  ])
    assert.throws(() => validateCapture({ ...record, ...bad }));
  assert.equal(
    anchors([...record.segments, ...record.segments])(text),
    undefined,
  );
  assert.deepEqual(anchors(record.segments)(text), [3, 4]);
  const parts = passages(record.segments, text);
  assert.throws(() =>
    parseNotes(
      '{"points":["a"],"chapters":[{"index":2,"title":"oops"}]}',
      parts,
    ),
  );
  assert.equal(
    parseNotes(
      '{"points":["a"],"chapters":[{"index":0,"title":"hello"}]}',
      parts,
    ).chapters[0].t_seconds,
    3,
  );
  assert.equal(
    passages(null, text.repeat(50))
      .map((p) => p.content)
      .join(" "),
    text.repeat(50),
  );
});
test(
  "duplicate capture, timed upgrade, retry and stable citations",
  { skip: SKIP_DB },
  async () => {
    const db = await createTestDb();
    try {
      await ingest(record);
      await ingest(record);
      await ingest({
        ...record,
        id: "xs-1234567890abc",
        channel: "IOHK_Charles",
      });
      const rows =
        await db.sql`select v.id,segments from videos v join transcripts t on v.id=t.video_id`;
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].segments, record.segments);
      const id = rows[0].id;
      const parts = passages(null, text);
      await assert.rejects(indexVideo(id, parts, async () => []));
      assert.equal((await db.sql`select * from transcript_chunks`).length, 0);
      for (let i = 0; i < 2; i++)
        await indexVideo(id, parts, async () => [Array(1536).fill(0.01)]);
      const [before] = await db.sql`select id from transcript_chunks`;
      assert.equal(await align(id, record.segments), 1);
      const after = await db.sql`select id,start_time from transcript_chunks`;
      assert.equal(after.length, 1);
      assert.equal(after[0].id, before.id);
      assert.equal(after[0].start_time, 3);
    } finally {
      await db.drop();
    }
  },
);

import { sourceUrl, thumbnail } from "../src/lib/media";
import { getTranscriptApi } from "../src/lib/api";
import { getVideoChunks } from "../src/lib/browse";
test(
  "X Space has an X source and usable text before embeddings",
  { skip: SKIP_DB },
  async () => {
    const db = await createTestDb();
    try {
      const key = "xs-1234567890abc";
      await ingest({ ...record, id: key, channel: "IOHK_Charles" });
      assert.equal(sourceUrl(key), "https://x.com/i/spaces/1234567890abc");
      assert.equal(thumbnail(key), "/space.svg");
      assert.equal((await getTranscriptApi(key, "text"))?.content, text);
      assert.match(
        String((await getTranscriptApi(key, "vtt"))?.content),
        /00:00:03.000 --> 00:00:18.000/,
      );
      const [video] = await db.sql`select id from videos`;
      assert.deepEqual((await getVideoChunks(video.id)).timed, [
        { start: 3, text },
      ]);
      await db.sql`insert into transcript_chunks(video_id,content) values(${video.id},${text}),(${video.id},'no matching anchor')`;
      assert.equal(await align(video.id, record.segments), 0);
      assert.equal(
        (
          await db.sql`select * from transcript_chunks where start_time is not null`
        ).length,
        0,
      );
    } finally {
      await db.drop();
    }
  },
);

import { getLibraryVideos, getSourceCounts } from "../src/lib/browse";
import guests from "../src/lib/guest-episodes.json";
import { checkInterview } from "../src/lib/guest-check";

function interview(id: keyof typeof guests) {
  const guest = guests[id];
  const segments = [];
  for (let sec = 0; sec < guest.seconds; sec += 20) {
    const topic = guest.checks.find(c => Math.abs(c.at-sec)<10)?.terms[0] ?? "other";
    const text = topic + " " + Array.from({length:32},(_,i) => id.replace(/[^a-z]/gi,"") + (sec*100+i)).join(" ");
    segments.push({offset:sec*1000,duration:Math.min(20,guest.seconds-sec)*1000,text});
  }
  segments[0].text += " the guest explained how community members can support digital currency projects through research";
  return {...record,id,channel:guest.channel,duration:guest.seconds,title:"Charles Hoskinson "+guest.titleMarker,segments};
}

test("hold clips, unverified episodes, gaps, reuploads, and compilations", () => {
  const c = interview("QsIXBrHWqvM");
  const check = (v:typeof c) => checkInterview(v,validateCapture(v));
  const body = validateCapture(c);
  assert.throws(()=>check(interview("s6sCx60z36U")), /unconfirmed/);
  assert.throws(()=>check({...c,title:c.title+" Highlights"}), /title/);
  assert.throws(()=>check({...c,duration:c.duration+12}), /duration/);
  assert.throws(()=>check({...c,segments:c.segments.filter(s=>s.offset<300000 || s.offset>500000)}), /gap/);
  assert.throws(()=>check({...c,segments:c.segments.slice(0,-5)}), /ending/);
  assert.throws(()=>check({...c,segments:c.segments.map(s=>({...s,text:s.text.replace("midnight","other")}))}), /chapter/);
  assert.throws(()=>check(c).compare("mirror",body.toUpperCase()+"!!"), /duplicate/);
  assert.throws(()=>check(c).compare("longer","other introduction "+body+" more"), /overlaps/);
  const joined = check(c);
  joined.compare("a",body.slice(0,body.length*.20));
  assert.throws(()=>joined.compare("b",body.slice(body.length*.3,body.length*.51)), /compilation/);
  check(c).compare("short",body.slice(0,body.length*.03));
});

test("source, guest channel, search and type compose without admitting unrelated uploads", {skip: SKIP_DB}, async () => {
  const db = await createTestDb();
  try {
    await ingest(record);
    await ingest({...record, id:"xs-1234567890abcd", channel:"IOHK_Charles"});
    for (const [id, guest] of Object.entries(guests)) {
      assert.throws(() => validateCapture({...record, id}));
      assert.throws(() => validateCapture({...record, channel:guest.channel}));
      const sample = interview(id as keyof typeof guests);
      if (!guest.fullEpisode) {
        await assert.rejects(ingest(sample), /unconfirmed/);
        continue;
      }
      await ingest(sample);
      await ingest(sample);
    }
    assert.deepEqual({...await getSourceCounts()}, {youtube:4, x:1});
    assert.equal((await getLibraryVideos({source:"x",q:"governance"})).total,1);
    assert.equal((await getLibraryVideos({source:"youtube",type:"Interview",limit:1})).total,3);
    const result = await getLibraryVideos({source:"youtube",q:"Shawn Ryan"});
    assert.equal(result.rows[0].youtube_id,"_DZgdAUGXug");
    assert.equal(result.rows[0].channel_name, guests._DZgdAUGXug.host);
    assert.equal((await getLibraryVideos({source:"x",q:"Shawn Ryan"})).total,0);
  } finally {await db.drop();}
});
