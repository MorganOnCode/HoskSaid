/**
 * Pure helpers for the ingestion pipeline (no network, no DB), kept apart so
 * they can be unit-tested: tests/ingest-utils.test.ts.
 */

/** Decode the HTML entities YouTube caption feeds leave in text (incl. double-encoded ones). */
export function decodeEntities(text: string): string {
    let out = text;
    // Two passes undo double encoding such as `&amp;#39;`.
    for (let i = 0; i < 2; i++) {
        out = out
            .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
            .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&');
    }
    return out;
}

/**
 * Split text into pieces of at most `max` characters without losing any of it.
 * Prefers a sentence end in the last 30% of the window, then a space, then a
 * hard cut. Joining the pieces with a single space gives back the normalised
 * input. (The old splitter matched only text ending in . ! or ?, so it dropped
 * everything after the last full stop: unpunctuated auto-captions lost almost
 * all of their text.)
 */
export function splitForCleaning(text: string, max: number): string[] {
    const normalized = text.replace(/\s+/g, ' ').trim();
    const pieces: string[] = [];
    let pos = 0;
    while (pos < normalized.length) {
        if (normalized.length - pos <= max) {
            pieces.push(normalized.slice(pos));
            break;
        }
        const window = normalized.slice(pos, pos + max);
        const floor = Math.floor(max * 0.7);
        let cut = -1;
        for (const m of window.matchAll(/[.!?]["')\]]?\s/g)) {
            const end = (m.index ?? 0) + m[0].length - 1; // index of the space
            if (end >= floor) cut = end;
        }
        if (cut < 0) {
            const space = window.lastIndexOf(' ');
            cut = space > 0 ? space : max;
        }
        pieces.push(normalized.slice(pos, pos + cut).trim());
        pos += cut;
        while (normalized[pos] === ' ') pos++;
    }
    return pieces.filter(Boolean);
}

/**
 * Whether a transcript looks cut short for the video's length. Charles speaks
 * about 800-1,000 characters a minute; partial caption tracks have come in at
 * 50-260. Short videos (under 2 minutes) are never judged.
 */
export const MIN_CHARS_PER_MINUTE = 300;
export function looksIncomplete(textLength: number, durationSeconds: number | null | undefined): boolean {
    if (!durationSeconds || durationSeconds < 120) return false;
    return textLength / (durationSeconds / 60) < MIN_CHARS_PER_MINUTE;
}

/** Map with at most `limit` calls in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}

/** Split an array into batches of `size`. */
export function batches<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}
