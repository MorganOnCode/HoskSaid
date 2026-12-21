import assert from "node:assert/strict";
import { test } from "node:test";

process.env.OPENAI_API_KEY ||= "test-key";
import { cleanTranscript, getClient } from "../src/lib/llm";

type Reply = (input: string) => { content: string; finish_reason: string };

function fakeOpenAI(reply: Reply) {
  const calls: string[] = [];
  const completions = getClient().chat.completions as unknown as { create: unknown };
  completions.create = async (req: { messages: { role: string; content: string }[] }) => {
    const input = req.messages.find((m) => m.role === "user")!.content;
    calls.push(input);
    const r = reply(input);
    return { choices: [{ message: { content: r.content }, finish_reason: r.finish_reason }] };
  };
  return calls;
}

// 37k chars of unpunctuated, entity-laden captions: the shape that used to
// come back as 150 characters.
const raw = Array.from({ length: 6000 }, (_, i) => (i % 50 === 0 ? "we&amp;#39;re" : `word${i}`)).join(" ");

test("cleanTranscript cleans every piece of long unpunctuated text", async () => {
  const calls = fakeOpenAI((input) => ({ content: input.toUpperCase(), finish_reason: "stop" }));
  const out = await cleanTranscript(raw);
  assert.ok(calls.length >= 3, `expected several pieces, got ${calls.length}`);
  assert.ok(calls.every((c) => c.length <= 12000));
  assert.ok(!calls.join(" ").includes("&amp;"), "entities decoded before cleaning");
  assert.equal(out.replace(/\s+/g, " "), calls.join(" ").toUpperCase());
});

test("cleanTranscript keeps the raw piece when the model output is cut off or too short", async () => {
  let n = 0;
  fakeOpenAI((input) => {
    n++;
    if (n === 1) return { content: input.slice(0, 500), finish_reason: "length" };
    if (n === 2) return { content: input.slice(0, input.length / 3), finish_reason: "stop" };
    return { content: input, finish_reason: "stop" };
  });
  const out = await cleanTranscript(raw);
  const normalized = raw.replace(/&amp;#39;/g, "'");
  assert.equal(out.replace(/\s+/g, " "), normalized);
});
