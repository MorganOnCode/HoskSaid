#!/usr/bin/env npx tsx
/**
 * Try each transcript method on one video and report what came back. Writes
 * nothing to the database. Run it on the laptop after YouTube changes
 * something, to see which path still works.
 *
 *   npm run test-transcript -- --video=VIDEO_ID [--whisper]
 *
 * --whisper also runs the paid Whisper fallback (~$0.006 per minute of video).
 */
import { config } from 'dotenv';
config();

import { fetchTranscriptPanel, fetchTranscriptYtDlp, type TranscriptResult } from '../lib/transcript';
import { transcribeWithWhisper } from '../lib/whisper';
import { getVideo, parseDuration } from '../lib/youtube';

const videoId = process.argv.find((a) => a.startsWith('--video='))?.split('=')[1];
const withWhisper = process.argv.includes('--whisper');

function report(name: string, r: TranscriptResult | null, ms: number) {
    if (!r) { console.log(`\n✗ ${name}: nothing (${ms} ms)`); return; }
    const last = r.segments.at(-1);
    console.log(`\n✓ ${name}: ${r.text.length} chars, ${r.segments.length} cues, ends at ${Math.round((last?.offset ?? 0) / 1000)} s${r.incomplete ? ', LOOKS PARTIAL' : ''} (${ms} ms)`);
    console.log(`  ${r.text.slice(0, 240)}…`);
}

async function main() {
    if (!videoId) { console.error('Usage: npm run test-transcript -- --video=VIDEO_ID [--whisper]'); process.exit(1); }
    let durationSeconds: number | null = null;
    if (process.env.YOUTUBE_API_KEY) {
        const v = await getVideo(videoId);
        if (v) { durationSeconds = parseDuration(v.duration); console.log(`${v.title} (${Math.round(durationSeconds / 60)} min)`); }
    }
    const methods: [string, () => Promise<TranscriptResult | null>][] = [
        ['yt-dlp captions', () => fetchTranscriptYtDlp(videoId, { durationSeconds })],
        ['transcript panel (get_panel)', () => fetchTranscriptPanel(videoId, { durationSeconds })],
    ];
    if (withWhisper) methods.push(['Whisper', () => transcribeWithWhisper(videoId, durationSeconds)]);
    for (const [name, run] of methods) {
        const t = Date.now();
        report(name, await run(), Date.now() - t);
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
