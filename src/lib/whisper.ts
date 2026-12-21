import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { getClient } from './llm';
import { TranscriptResult, TranscriptSegment, hasYtDlp, ytDlpBaseArgs } from './transcript';
import { looksIncomplete, mapLimit } from './ingest-utils';

/**
 * Download audio from YouTube and transcribe it with OpenAI Whisper.
 * Fallback for when captions are missing or partial.
 * Requires `yt-dlp` and `ffmpeg` on PATH.
 *
 * The API caps uploads at 25MB, so the audio is re-encoded once to mono 16kHz
 * (Whisper's native rate: no loss for speech) and split into 10-minute chunks,
 * which are transcribed a few at a time and stitched back together in order.
 * whisper-1 is used because it is the only OpenAI transcription model that
 * returns segment timestamps.
 */

const WHISPER_LIMIT_MB = 24;   // API hard cap is 25MB; stay under it.
const CHUNK_SECONDS = 600;     // 10-min mono 16kHz @48k ≈ 3.6MB/chunk.
const CONCURRENCY = 3;

// Whisper's prompt steers spelling of names it would otherwise guess at.
const VOCABULARY_PROMPT =
    'Charles Hoskinson on Cardano, Input Output (IOG, IOHK), Ouroboros, Plutus, Marlowe, Hydra, Mithril, ' +
    'Midnight, NIGHT, DUST, Voltaire, Chang hard fork, Plomin, Intersect, Emurgo, Cardano Foundation, ADA, ' +
    'Lace, Catalyst, Atala PRISM, stake pools, DReps, Bitcoin, Ethereum, Solana, zero-knowledge proofs.';

function hasFfmpeg(): boolean {
    try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

export async function transcribeWithWhisper(videoId: string, durationSeconds?: number | null): Promise<TranscriptResult | null> {
    if (!hasYtDlp()) { console.error('❌ yt-dlp is not installed or not found in PATH.'); return null; }
    if (!hasFfmpeg()) { console.error('❌ ffmpeg is not installed or not found in PATH.'); return null; }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `hosksaid_${videoId}_audio_`));
    console.log(`🎙️ [Whisper] Downloading audio for ${videoId}...`);

    try {
        // The smallest audio stream is plenty for speech, and skipping yt-dlp's
        // own mp3 conversion avoids encoding the audio twice.
        // `--match-filter "!is_live"` refuses in-progress live streams, which
        // never finish downloading; yt-dlp then exits 0 without a file.
        execFileSync('yt-dlp', [
            ...ytDlpBaseArgs(),
            '-f', 'bestaudio[abr<=96]/worstaudio/bestaudio',
            '--match-filter', '!is_live',
            '-o', path.join(dir, 'source.%(ext)s'),
            `https://www.youtube.com/watch?v=${videoId}`,
        ], { stdio: 'inherit' });

        const source = fs.readdirSync(dir).find((f) => f.startsWith('source.'));
        if (!source) {
            console.error(`❌ [Whisper] No audio downloaded for ${videoId} (live stream or blocked).`);
            return null;
        }
        const sizeMB = fs.statSync(path.join(dir, source)).size / (1024 * 1024);
        console.log(`🎙️ [Whisper] Audio downloaded (${sizeMB.toFixed(1)} MB). Re-encoding + chunking...`);

        execFileSync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-i', path.join(dir, source),
            '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k',
            '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), path.join(dir, 'chunk_%03d.mp3'),
        ], { stdio: 'inherit' });

        const chunks = fs.readdirSync(dir).filter((f) => f.startsWith('chunk_')).sort().map((f) => path.join(dir, f));
        if (chunks.length === 0) {
            console.error('❌ [Whisper] ffmpeg produced no audio chunks.');
            return null;
        }

        console.log(`🎙️ [Whisper] Transcribing ${chunks.length} chunk(s), ${CONCURRENCY} at a time...`);
        const client = getClient();

        const results = await mapLimit(chunks, CONCURRENCY, async (chunk, i) => {
            const chunkMB = fs.statSync(chunk).size / (1024 * 1024);
            if (chunkMB > WHISPER_LIMIT_MB) {
                console.warn(`   ⚠️ chunk ${i + 1} is ${chunkMB.toFixed(1)}MB (>limit) — skipping.`);
                return null;
            }
            const resp = await client.audio.transcriptions.create({
                file: fs.createReadStream(chunk),
                model: 'whisper-1',
                response_format: 'verbose_json',
                timestamp_granularities: ['segment'],
                prompt: VOCABULARY_PROMPT,
                language: 'en',
            });
            console.log(`   ✅ chunk ${i + 1}/${chunks.length} transcribed`);
            return resp;
        });

        // Stitch in order; each chunk's real duration advances the offset so
        // timestamps stay continuous (nominal length if it was skipped).
        const allSegments: TranscriptSegment[] = [];
        const textParts: string[] = [];
        let offsetMs = 0;
        for (const resp of results) {
            if (resp) {
                for (const seg of ((resp.segments || []) as Array<{ text: string; start: number; end: number }>)) {
                    allSegments.push({
                        text: seg.text.trim(),
                        offset: Math.round(seg.start * 1000) + offsetMs,
                        duration: Math.round((seg.end - seg.start) * 1000),
                    });
                }
                if (resp.text) textParts.push(resp.text.trim());
            }
            const dur = (resp as unknown as { duration?: number } | null)?.duration;
            offsetMs += Math.round((dur ?? CHUNK_SECONDS) * 1000);
        }

        const fullText = textParts.join(' ').trim() || allSegments.map((s) => s.text).join(' ');
        if (!fullText) {
            console.error('❌ [Whisper] No transcript text produced.');
            return null;
        }

        console.log(`✅ [Whisper] Transcription complete (${fullText.length} chars across ${chunks.length} chunk(s)).`);
        return {
            text: fullText,
            segments: allSegments.filter((s) => s.text),
            source: 'whisper',
            incomplete: looksIncomplete(fullText.length, durationSeconds),
        };
    } catch (error) {
        console.error(`❌ [Whisper] Error processing video ${videoId}:`, error instanceof Error ? error.message : error);
        return null;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
