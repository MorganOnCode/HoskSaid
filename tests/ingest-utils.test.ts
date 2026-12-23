import assert from "node:assert/strict";
import { test } from "node:test";
import { batches, decodeEntities, looksIncomplete, mapLimit, splitForCleaning } from "../src/lib/ingest-utils";
import { parseDuration } from "../src/lib/youtube";

test("decodeEntities undoes double-encoded caption entities", () => {
  assert.equal(decodeEntities("I can&amp;#39;t &amp;quot;wait&amp;quot; &lt;3"), `I can't "wait" <3`);
  assert.equal(decodeEntities("we&#39;re &amp; you"), "we're & you");
});

test("splitForCleaning keeps every word of unpunctuated text", () => {
  const words = Array.from({ length: 9000 }, (_, i) => `word${i}`);
  const text = words.join(" ");
  const pieces = splitForCleaning(text, 12000);
  assert.ok(pieces.length > 1);
  assert.ok(pieces.every((p) => p.length <= 12000));
  assert.equal(pieces.join(" "), text);
});

test("splitForCleaning prefers sentence ends and keeps trailing text", () => {
  const sentence = "This is a sentence about Cardano governance and Voltaire. ";
  const text = sentence.repeat(400) + "and a tail with no full stop";
  const pieces = splitForCleaning(text, 5000);
  assert.ok(pieces.slice(0, -1).every((p) => p.endsWith(".")));
  assert.equal(pieces.join(" "), text.replace(/\s+/g, " ").trim());
  assert.ok(pieces.at(-1)!.endsWith("no full stop"));
});

test("splitForCleaning returns one piece for short text and none for empty", () => {
  assert.deepEqual(splitForCleaning("  hello   world ", 100), ["hello world"]);
  assert.deepEqual(splitForCleaning("", 100), []);
});

test("looksIncomplete flags partial caption tracks only on longer videos", () => {
  assert.equal(looksIncomplete(798, 185), true); // 259 chars/min
  assert.equal(looksIncomplete(14532, 958), false);
  assert.equal(looksIncomplete(50, 90), false); // short video, not judged
  assert.equal(looksIncomplete(500, null), false);
});

test("mapLimit keeps order and caps concurrency", async () => {
  let inFlight = 0, peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});

test("batches splits evenly with a remainder", () => {
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("an impossible character reference is left as text instead of aborting the transcript", () => {
  assert.equal(decodeEntities("a &#99999999; b &#xFFFFFF; c &#39;"), "a &#99999999; b &#xFFFFFF; c '");
});

test("parseDuration counts days, which YouTube uses from 24 hours up", () => {
  assert.equal(parseDuration("PT2H14M8S"), 8048);
  assert.equal(parseDuration("P1DT2H3S"), 93603);
  assert.equal(parseDuration("P0D"), 0);
});
