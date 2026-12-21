import guests from "./guest-episodes.json";
export function guestEpisode(id: string) {
  return Object.prototype.hasOwnProperty.call(guests, id) ? guests[id as keyof typeof guests] : undefined;
}
import { isSpace } from "./media";
import { decodeEntities } from "./text";

export type Cue = { text: string; offset: number; duration: number };
export type Capture = {
  id: string;
  title: string;
  published: string;
  duration: number;
  channel: string;
  segments: Cue[];
  source: string;
};
export const channel = "UCiJiqEvUZxT6isIaXK7RXTg";
export function validateCapture(c: Capture) {
  const x = isSpace(c.id);
  if (
    typeof c.id !== "string" ||
    (x
      ? c.channel !== "IOHK_Charles"
      : !/^[\w-]{11}$/.test(c.id) || c.channel !== (guestEpisode(c.id)?.channel ?? channel)) ||
    typeof c.title !== "string" ||
    !c.title.trim() ||
    c.title.length > 500 ||
    !Number.isInteger(c.duration) ||
    c.duration < 1 ||
    c.duration > 86400 ||
    typeof c.published !== "string" ||
    !(
      Date.parse(c.published) > 0 &&
      Date.parse(c.published) <= Date.now() + 86400000
    ) ||
    !["whisper", "yt-dlp"].includes(c.source) ||
    !Array.isArray(c.segments) ||
    !c.segments.length
  )
    throw Error("invalid metadata");
  let prev = -1;
  for (const s of c.segments) {
    if (
      !Number.isInteger(s.offset) ||
      s.offset < 0 ||
      s.offset < prev ||
      !Number.isInteger(s.duration) ||
      s.duration <= 0 ||
      s.offset + s.duration > (c.duration + 30) * 1000 ||
      typeof s.text !== "string" ||
      !s.text.trim() ||
      s.text.length > 4000
    )
      throw Error("invalid cue");
    prev = s.offset;
  }
  const last = c.segments.at(-1)!;
  const text = c.segments.map((s) => s.text.trim()).join(" ");
  if (
    new Set(text.toLowerCase().match(/[a-z]+/g) ?? []).size <
    Math.min(10, Math.max(2, Math.floor(c.duration / 5)))
  )
    throw Error("repetitive capture");
  if (
    c.duration >= 120 &&
    (text.length < c.duration * 5 ||
      last.offset + last.duration < c.duration * 850)
  )
    throw Error("partial capture");
  return text;
}

export type Passage = {
  content: string;
  start_time: number | null;
  end_time: number | null;
};
export function passages(segments: Cue[] | null, text: string): Passage[] {
  const out: Passage[] = [];
  let part: Passage = { content: "", start_time: null, end_time: null };
  function flush() {
    if (part.content) out.push(part);
    part = { content: "", start_time: null, end_time: null };
  }
  const cues = segments?.length ? segments : [{ text, offset: 0, duration: 0 }];
  for (const cue of cues) {
    for (const word of decodeEntities(cue.text).split(/\s+/u)) {
      if (!word) continue;
      if (part.content.length + word.length > 1100) flush();
      if (cue.duration > 0) {
        part.start_time ??= Math.floor(cue.offset / 1000);
        part.end_time = Math.max(
          part.end_time ?? 0,
          Math.ceil((cue.offset + cue.duration) / 1000),
        );
      }
      part.content += (part.content ? " " : "") + word;
      if (part.content.length >= 800 && /[.!?]$/.test(word)) flush();
    }
  }
  flush();
  return out;
}

// Existing passage UUIDs are public citations. Add timing only for unique,
// ordered, verbatim anchors. Never replace their text, IDs or vectors.
export function anchors(cues: Cue[]) {
  const words: string[] = [],
    seconds: number[] = [];
  const tokens = (value: string) =>
    decodeEntities(value)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const c of cues)
    for (const w of tokens(c.text)) {
      words.push(w);
      seconds.push(Math.floor(c.offset / 1000));
    }
  const index = new Map<string, number>();
  for (let i = 0; i + 8 <= words.length; i++) {
    const key = words.slice(i, i + 8).join(" ");
    index.set(key, index.has(key) ? -1 : i);
  }
  return (value: string) => {
    const w = tokens(value);
    if (w.length < 16) return;
    const a = index.get(w.slice(0, 8).join(" ")),
      b = index.get(w.slice(-8).join(" "));
    if (
      a == null ||
      b == null ||
      a < 0 ||
      b <= a ||
      Math.abs(b + 8 - a - w.length) > w.length * 0.15
    )
      return;
    return [seconds[a], seconds[b + 7] + 1];
  };
}
