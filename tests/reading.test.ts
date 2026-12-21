import test from "node:test";
import assert from "node:assert/strict";
import {formatCues, groupCues, readingParagraphs} from "../src/lib/reading";

test("unique matching context transfers punctuation without rewriting captions", () => {
  const cues = [{start:1,text:"we use cardano"}, {start:5,text:"in this talk"}];
  assert.equal(formatCues(cues,"we use Cardano, in this talk")[0].text,"we use Cardano,");
  assert.deepEqual(formatCues(cues,"we use another network today"),cues);
  assert.deepEqual(formatCues(cues,"we use Cardano, in this and we use cardano in this"),cues);
  assert.deepEqual(groupCues(cues),[{start:1,text:"we use cardano in this talk"}]);
  assert.deepEqual(groupCues(cues,new Set([5])),cues);
});
test("wrap unpunctuated text and keep breaks, content and entities", () => {
  const text = "one &amp; two\n\n" + "words ".repeat(200);
  const blocks = readingParagraphs(text);
  assert.equal(blocks[0],"one & two");
  assert.ok(blocks.length > 3);
  assert.equal(blocks.slice(1).join(" "),"words ".repeat(200).trim());
});
