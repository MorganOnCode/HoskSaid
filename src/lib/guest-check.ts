import { createHash } from "node:crypto";
import { guestEpisode, type Capture } from "./archive";

const tokenize = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const digest = (words: string[]) => createHash("sha256").update(words.join(" ")).digest("hex");

// Keep an index only for the incoming interview. Stream existing transcripts in batches.
const width = 7;
function phrases(words: string[], visit: (phrase: string) => void) {
  for (let i = 0; i + width <= words.length; i++)
    visit(words.slice(i, i + width).join(" "));
}

export function checkInterview(c: Capture, text: string) {
  const episode = guestEpisode(c.id);
  if (!episode?.fullEpisode || !episode.evidence || episode.channel !== c.channel)
    throw Error("unconfirmed full interview");
  if (Math.abs(c.duration - episode.seconds) > 5)
    throw Error("publisher duration mismatch");
  if (!c.title.toLowerCase().includes(episode.titleMarker.toLowerCase()) ||
      !/charles hoskinson/i.test(c.title) ||
      /\b(clips?|shorts?|highlights?|excerpts?|reactions?|trailer|preview|recap|compilation|part\s*\d+)\b/i.test(c.title))
    throw Error("title needs editorial review");

  let end = 0;
  for (const cue of c.segments) {
    if (cue.offset - end > (end ? 90000 : 45000)) throw Error("interview transcript gap");
    end = Math.max(end, cue.offset + Math.min(cue.duration, 30000));
  }
  if (end < c.duration * 1000 - 60000) throw Error("missing interview ending");
  const matches = episode.checks.map(({at, terms}) => {
    const nearby = c.segments.filter(s => s.offset >= (at - 60) * 1000 && s.offset <= (at + 240) * 1000);
    const words = new Set(tokenize(nearby.map(s => s.text).join(" ")));
    return terms.some(term => words.has(term));
  });
  if (matches.length < 3 || !matches[0] || !matches.at(-1) || matches.filter(Boolean).length < 3)
    throw Error("publisher chapter checks failed");

  const words = tokenize(text);
  const sha256 = digest(words);
  const candidate = new Set<string>();
  phrases(words, phrase => candidate.add(phrase));
  if (candidate.size < words.length * 0.45) throw Error("repetitive interview text");
  const reused = new Set<string>();
  return {
    sha256, matches,
    compare(id: string, existing: string) {
      const other = tokenize(existing);
      if (digest(other) === sha256) throw Error("duplicate transcript " + id);
      const common = new Set<string>();
      phrases(other, phrase => {
        if (candidate.has(phrase)) {
          common.add(phrase);
          reused.add(phrase);
        }
      });
      // Direction matters: an old excerpt within a longer new original is OK.
      if (common.size / candidate.size >= 0.25) throw Error("interview overlaps " + id);
      if (reused.size / candidate.size >= 0.35) throw Error("possible compilation");
    },
    overlap: () => reused.size / candidate.size,
  };
}
