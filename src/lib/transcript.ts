import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { decodeEntities, looksIncomplete } from './ingest-utils';

export interface TranscriptSegment {
    text: string;
    offset: number; // in milliseconds
    duration: number; // in milliseconds
}

export interface TranscriptResult {
    text: string;
    // Timed caption cues. Persisted to transcripts.segments so generate-embeddings
    // can produce TIMED transcript_chunks (start/end seconds) for deep-links.
    segments: TranscriptSegment[];
    source: 'youtube_captions' | 'extractor' | 'whisper' | 'yt-dlp' | 'panel';
    /** Set when the text is short for the video's length (a partial caption track). */
    incomplete?: boolean;
}

export interface FetchOptions {
    /** Video length, used to spot partial caption tracks. */
    durationSeconds?: number | null;
}

/**
 * yt-dlp options shared by the caption fetch and the Whisper audio download:
 * optional browser cookies for YouTube's bot check
 * (YTDLP_COOKIES_FROM_BROWSER=safari|chrome|brave|firefox in .env) and the EJS
 * solver YouTube's n-challenge needs (with a JS runtime such as deno).
 */
export function ytDlpBaseArgs(): string[] {
    const args = ['--remote-components', 'ejs:github', '--no-warnings'];
    if (process.env.YTDLP_COOKIES_FROM_BROWSER) args.unshift('--cookies-from-browser', process.env.YTDLP_COOKIES_FROM_BROWSER);
    return args;
}

export function hasYtDlp(): boolean {
    try { execFileSync('yt-dlp', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function finish(segments: TranscriptSegment[], source: TranscriptResult['source'], opts: FetchOptions): TranscriptResult | null {
    const clean = segments
        .map((s) => ({ ...s, text: decodeEntities(s.text).replace(/\s+/g, ' ').trim() }))
        .filter((s) => s.text.length > 0);
    if (clean.length === 0) return null;
    const text = clean.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
    return { text, segments: clean, source, incomplete: looksIncomplete(text.length, opts.durationSeconds) };
}

/**
 * Fetch the caption transcript for a YouTube video (no Whisper; the caller
 * decides whether to pay for that). Tries yt-dlp's json3 captions, then the
 * request behind YouTube's own transcript panel. A result that looks partial
 * for the video's length doesn't stop the search: the longest one wins and
 * keeps `incomplete` so the caller can fall back to Whisper.
 */
export async function fetchTranscript(videoId: string, opts: FetchOptions = {}): Promise<TranscriptResult | null> {
    let best: TranscriptResult | null = null;
    const consider = (r: TranscriptResult | null) => {
        if (r && (!best || r.text.length > best.text.length)) best = r;
        return !!best && !best.incomplete;
    };

    if (consider(await fetchTranscriptYtDlp(videoId, opts))) return best;
    console.log(`[Transcript] ${best ? 'Captions look partial' : 'No yt-dlp captions'}; trying the transcript panel...`);
    if (consider(await fetchTranscriptPanel(videoId, opts))) return best;
    return best;
}

/**
 * Extract captions with yt-dlp: downloads only the subtitle file in json3
 * format (no audio/video), then parses its events into timed segments.
 * Manual English subtitles win over auto-generated ones when both exist.
 */
export async function fetchTranscriptYtDlp(videoId: string, opts: FetchOptions = {}): Promise<TranscriptResult | null> {
    if (!hasYtDlp()) {
        console.log(`[Transcript] yt-dlp not available, skipping`);
        return null;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hosksaid_${videoId}_`));
    try {
        console.log(`[Transcript] Fetching captions via yt-dlp for ${videoId}...`);
        execFileSync('yt-dlp', [
            ...ytDlpBaseArgs(),
            '--write-subs', '--write-auto-subs',
            '--sub-langs', 'en,en-US,en-GB,en-orig',
            '--sub-format', 'json3',
            '--skip-download',
            '-o', path.join(dir, 'sub'),
            `https://www.youtube.com/watch?v=${videoId}`,
        ], { stdio: 'pipe', timeout: 120000 });

        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json3'));
        // yt-dlp names manual and auto tracks the same way, so prefer by language:
        // en / en-US / en-GB (manual, or auto in English) before en-orig.
        const order = ['sub.en.json3', 'sub.en-US.json3', 'sub.en-GB.json3', 'sub.en-orig.json3'];
        const file = order.find((f) => files.includes(f)) ?? files[0];
        if (!file) {
            console.log(`[Transcript] No subtitle file found for ${videoId}`);
            return null;
        }

        const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
        // json3: { events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }
        const segments: TranscriptSegment[] = (data.events || [])
            .filter((e: { segs?: unknown[] }) => e.segs && e.segs.length > 0)
            .map((e: { tStartMs?: number; dDurationMs?: number; segs: { utf8?: string }[] }) => ({
                text: e.segs.map((x) => x.utf8 || '').join(''),
                offset: e.tStartMs || 0,
                duration: e.dDurationMs || 0,
            }));

        const result = finish(segments, 'yt-dlp', opts);
        if (!result) console.log(`[Transcript] Parsed 0 segments for ${videoId}`);
        else console.log(`[Transcript] ✅ yt-dlp: ${result.segments.length} segments (${result.text.length} chars)${result.incomplete ? ' — looks partial' : ''}`);
        return result;
    } catch (error) {
        const msg = error instanceof Error ? (error as { stderr?: Buffer }).stderr?.toString().trim() || error.message : String(error);
        console.error(`[Transcript] yt-dlp error for ${videoId}: ${msg.split('\n').slice(-3).join(' | ')}`);
        return null;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// --- YouTube's transcript panel (get_panel) ---------------------------------
// The request behind the "Show transcript" panel since late 2026, the same one
// the YouTube → Claude Transcriber extension (v1.2.1) uses. It needs only the
// watch page's client version and visitor id, no API key. Works from a
// residential IP; datacenter IPs get a bot check on the watch page.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PANEL_ID = 'PAmodern_transcript_view';

/** The panel's params: from the watch page when present, else the same small protobuf built from the video id. */
function panelParams(videoId: string, html: string): string {
    const re = /"tag":"PAmodern_transcript_view"\},"globalConfiguration":\{"params":"([^"]+)"/g;
    for (const m of html.matchAll(re)) {
        try {
            if (Buffer.from(decodeURIComponent(m[1]), 'base64').toString('latin1').includes(videoId)) return m[1];
        } catch { /* not base64 */ }
    }
    const bytes = Buffer.concat([
        Buffer.from([0xaa, 0x09, videoId.length + 4, 0x0a, videoId.length]),
        Buffer.from(videoId, 'latin1'),
        Buffer.from([0x18, 0x02]),
    ]);
    return bytes.toString('base64');
}

function parseClock(text: unknown): number {
    const parts = String(text ?? '').trim().split(':').map((p) => parseInt(p, 10));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

interface PanelCue { startMs: number; text: string }

// Loose shape of the renderer objects in YouTube's panel JSON.
type Node = Record<string, unknown> & {
    simpleText?: string; text?: { content?: string }; snippet?: { runs?: { text?: string }[]; simpleText?: string };
    startMs?: string | number; timestamp?: string;
};

function collectPanelCues(node: unknown, out: PanelCue[]): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) collectPanelCues(item, out); return; }
    const obj = node as Record<string, unknown>;
    const vm = obj.transcriptSegmentViewModel as Node | undefined;
    if (vm) {
        const text = vm.simpleText ?? vm.text?.content ?? vm.snippet?.runs?.map((r) => r.text || '').join('') ?? '';
        const startMs = vm.startMs != null ? parseInt(String(vm.startMs), 10) : parseClock(vm.timestamp) * 1000;
        out.push({ startMs, text: String(text) });
        return;
    }
    const legacy = obj.transcriptSegmentRenderer as Node | undefined;
    if (legacy) {
        const text = legacy.snippet?.runs?.map((r) => r.text || '').join('') ?? legacy.snippet?.simpleText ?? '';
        out.push({ startMs: parseInt(String(legacy.startMs), 10) || 0, text: String(text) });
        return;
    }
    for (const value of Object.values(obj)) collectPanelCues(value, out);
}

export async function fetchTranscriptPanel(videoId: string, opts: FetchOptions = {}): Promise<TranscriptResult | null> {
    try {
        const page = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
            headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'SOCS=CAI; CONSENT=YES+' },
            signal: AbortSignal.timeout(20000),
        });
        const html = await page.text();
        const version = html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/)?.[1];
        const visitor = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1];
        if (!page.ok || !version) {
            console.log(`[Transcript] Panel: watch page gave no client config (HTTP ${page.status}${/not a bot/i.test(html) ? ', bot check' : ''})`);
            return null;
        }

        const context = { client: { clientName: 'WEB', clientVersion: version, hl: 'en', gl: 'US', visitorData: visitor } };
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'User-Agent': UA,
            Origin: 'https://www.youtube.com',
            'X-Youtube-Client-Name': '1',
            'X-Youtube-Client-Version': version,
        };
        if (visitor) headers['X-Goog-Visitor-Id'] = visitor;

        const cues: PanelCue[] = [];
        const seen = new Set<string>();
        let body: Record<string, unknown> | null = { panelId: PANEL_ID, params: panelParams(videoId, html) };
        // Long transcripts can arrive in pages, each naming the next.
        for (let pageNo = 0; body && pageNo < 50; pageNo++) {
            const resp = await fetch('https://www.youtube.com/youtubei/v1/get_panel?prettyPrint=false', {
                method: 'POST', headers, body: JSON.stringify({ context, ...body }), signal: AbortSignal.timeout(20000),
            });
            if (!resp.ok) {
                console.log(`[Transcript] Panel: get_panel HTTP ${resp.status}`);
                break;
            }
            const data = await resp.json();
            const before = cues.length;
            collectPanelCues(data, cues);
            let next: string | null = null;
            JSON.stringify(data, (key, value) => {
                if (key === 'continuationItemRenderer' && !next) {
                    const token = value?.continuationEndpoint?.continuationCommand?.token;
                    if (token && !seen.has(token)) next = token;
                }
                return value;
            });
            if (!next || cues.length === before) break;
            seen.add(next);
            body = { continuation: next };
        }

        // The panel gives start times only; a cue lasts until the next one starts.
        const segments: TranscriptSegment[] = cues.map((c, i) => ({
            text: c.text,
            offset: c.startMs,
            duration: Math.max(0, (cues[i + 1]?.startMs ?? c.startMs + 3000) - c.startMs),
        }));
        const result = finish(segments, 'panel', opts);
        if (result) console.log(`[Transcript] ✅ Panel: ${result.segments.length} segments (${result.text.length} chars)${result.incomplete ? ' — looks partial' : ''}`);
        else console.log(`[Transcript] Panel: no transcript in the response`);
        return result;
    } catch (error) {
        console.error(`[Transcript] Panel error for ${videoId}: ${error instanceof Error ? error.message : error}`);
        return null;
    }
}

/**
 * Format transcript with timestamps for display
 */
export function formatTranscriptWithTimestamps(segments: TranscriptSegment[]): string {
    return segments
        .map((seg) => {
            const seconds = Math.floor(seg.offset / 1000);
            const minutes = Math.floor(seconds / 60);
            const remainingSeconds = seconds % 60;
            const timestamp = `[${minutes}:${remainingSeconds.toString().padStart(2, '0')}]`;
            return `${timestamp} ${seg.text}`;
        })
        .join('\n');
}

/**
 * Group transcript segments into paragraphs based on pauses
 */
export function groupIntoParagraphs(
    segments: TranscriptSegment[],
    pauseThreshold: number = 2000 // 2 seconds
): string[] {
    if (segments.length === 0) return [];

    const paragraphs: string[] = [];
    let currentParagraph: string[] = [];

    for (let i = 0; i < segments.length; i++) {
        currentParagraph.push(segments[i].text);

        // Check if there's a significant pause before the next segment
        if (i < segments.length - 1) {
            const currentEnd = segments[i].offset + segments[i].duration;
            const nextStart = segments[i + 1].offset;
            const pause = nextStart - currentEnd;

            if (pause > pauseThreshold) {
                paragraphs.push(currentParagraph.join(' ').trim());
                currentParagraph = [];
            }
        }
    }

    // Add remaining text
    if (currentParagraph.length > 0) {
        paragraphs.push(currentParagraph.join(' ').trim());
    }

    return paragraphs;
}

/**
 * Create a text snippet around a search term for display
 */
export function createSnippet(
    text: string,
    searchTerm: string,
    contextLength: number = 100
): string | null {
    const lowerText = text.toLowerCase();
    const lowerTerm = searchTerm.toLowerCase();
    const index = lowerText.indexOf(lowerTerm);

    if (index === -1) return null;

    const start = Math.max(0, index - contextLength);
    const end = Math.min(text.length, index + searchTerm.length + contextLength);

    let snippet = text.slice(start, end);

    // Add ellipsis if we're not at the boundaries
    if (start > 0) snippet = '...' + snippet;
    if (end < text.length) snippet = snippet + '...';

    return snippet;
}

/**
 * Clean up raw transcript text for better readability
 */
export function cleanTranscriptText(
    text: string,
    options: {
        removeFillers?: boolean;
        addParagraphs?: boolean;
        sentencesPerParagraph?: number;
    } = {}
): string {
    const {
        removeFillers = true,
        addParagraphs = true,
        sentencesPerParagraph = 4,
    } = options;

    let cleaned = text;

    // Decode HTML entities (handle double-encoded entities first)
    cleaned = cleaned
        .replace(/&amp;#39;/g, "'")
        .replace(/&amp;quot;/g, '"')
        .replace(/&amp;amp;/g, '&')
        .replace(/&amp;lt;/g, '<')
        .replace(/&amp;gt;/g, '>')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ');

    // Remove verbal fillers if requested
    if (removeFillers) {
        // Remove common verbal fillers (case insensitive, with word boundaries)
        cleaned = cleaned
            .replace(/\b(um|uh|er|ah)\b[,.]?\s*/gi, '')
            .replace(/\byou know[,.]?\s*/gi, '')
            .replace(/\blike\b[,.]?\s+(?=\b(um|uh|I|we|they|he|she|it|you|so|and|but|the|a|an)\b)/gi, '');
    }

    // Normalize whitespace
    cleaned = cleaned
        .replace(/\s+/g, ' ')
        .trim();

    // Add paragraph breaks if requested
    if (addParagraphs && sentencesPerParagraph > 0) {
        // Split by sentence endings
        const sentences = cleaned.match(/[^.!?]+[.!?]+\s*/g) || [cleaned];
        const paragraphs: string[] = [];

        for (let i = 0; i < sentences.length; i += sentencesPerParagraph) {
            const paragraph = sentences
                .slice(i, i + sentencesPerParagraph)
                .join('')
                .trim();
            if (paragraph) {
                paragraphs.push(paragraph);
            }
        }

        cleaned = paragraphs.join('\n\n');
    }

    return cleaned;
}

