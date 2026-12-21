import { decodeEntities } from "./text";

type Cue = { start: number; text: string };

export function cleanLine(text: string) {
  return decodeEntities(text).replace(/\s+/gu, " ").trim().replace(/ +([,.;:!?])/g, "$1");
}

// Transfer only casing and trailing punctuation where five consecutive words
// agree uniquely. Never replace a spoken word or shift a cue boundary.
export function formatCues(cues: Cue[], edited?: string | null): Cue[] {
  const lines = cues.map(c => ({start:c.start, text:cleanLine(c.text)}));
  if (!edited) return lines;
  const reference = cleanLine(edited).split(" ");
  const words = lines.flatMap(c => c.text.split(" "));
  const key = (w:string) => w.replace(/[.,!?;:]+$/u, "").toLowerCase();
  const keys = reference.map(key);
  const lookup = new Map<string, number>();
  for (let i=2; i+2<keys.length; i++) {
    const phrase = keys.slice(i-2,i+3).join(" ");
    lookup.set(phrase, lookup.has(phrase) ? -1 : i);
  }
  const tokens = words.map(key);
  let i = 0;
  for (const line of lines) {
    line.text = line.text.split(" ").map(w => {
      const pos = i++;
      if (pos<2 || pos+2>=tokens.length || !/^[\p{L}’'-]+$/u.test(w)) return w;
      const match = lookup.get(tokens.slice(pos-2,pos+3).join(" "));
      return match != null && match >= 0 ? reference[match] : w;
    }).join(" ");
  }
  return lines;
}

export function groupCues(lines: Cue[], anchors = new Set<number>()) {
  const groups: Cue[] = [];
  for (const line of lines) {
    const last = groups.at(-1);
    if (!last || anchors.has(line.start) || line.start-last.start >= 28 || last.text.length+line.text.length > 360 ||
        (last.text.length >= 110 && /[.!?]["”’]?$/.test(last.text)) ||
        /^>>|^\[/.test(line.text)) groups.push({...line});
    else last.text += " " + line.text;
  }
  return groups;
}

export function readingParagraphs(text: string) {
  return text.split(/\n\s*\n/).flatMap(block => {
    const parts: string[] = [];
    for (const word of cleanLine(block).split(" ")) {
      if (!word) continue;
      const last = parts.at(-1);
      if (!last || last.length >= 450 || (last.length >= 185 && /[.!?]["”’]?$/.test(last))) parts.push(word);
      else parts[parts.length-1] += " " + word;
    }
    return parts;
  });
}
