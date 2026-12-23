#!/usr/bin/env npx tsx
/**
 * Generate pgvector embeddings for any videos that don't yet have
 * transcript_chunks rows.
 *
 * Prefers the TIMED caption cues stored in transcripts.segments — grouping them
 * into ~CHUNK_SIZE windows that carry a start/end (seconds) so every chunk can
 * deep-link to its moment in the video. Falls back to char-windowing the cleaned
 * text (untimed) for videos ingested before segments were captured.
 *
 * Bounded and resumable:
 *   --dry-run          count videos/chunks/estimated tokens; makes NO API calls
 *   --limit=N          at most N videos (default 10)
 *   --max-chunks=N     stop before embedding more than N chunks in this run (default 2000)
 *   --video=<uuid>     one video
 *   --upgrade-untimed  also redo videos whose chunks are untimed but that now have
 *                      timed segments (after a --reingest backfill). Each video is
 *                      swapped in one transaction, so search keeps working throughout.
 *                      Replacing chunks gives them new ids.
 * Chunks are embedded ~100 per API request and a video's chunks are written in
 * one transaction, so an interrupted run never leaves a half-embedded video.
 * Re-running resumes where it stopped. Chunk text is entity-decoded
 * (`&amp;#39;` -> `'`) before embedding.
 */

import { config } from 'dotenv';
config(); // reads .env

import { sql, toVectorLiteral } from '../lib/db';
import { generateEmbeddings as embedBatch } from '../lib/llm';
import { batches } from '../lib/ingest-utils';
import { decodeEntities } from '../lib/text';

const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 100;
const EMBED_BATCH = 100;

function getArg(name: string): string | null {
    const arg = process.argv.find((a) => a.startsWith(`--${name}=`));
    return arg ? arg.split('=')[1] : null;
}

interface Chunk {
    text: string;
    start: number | null; // seconds
    end: number | null; // seconds
}

interface TimedSegment {
    text: string;
    offset: number; // ms
    duration: number; // ms
}

/** Char-window the text when no timed segments exist (untimed fallback). */
function splitText(text: string): Chunk[] {
    const chunks: Chunk[] = [];
    if (!text) return chunks;
    const normalized = decodeEntities(text).replace(/\s+/g, ' ').trim();

    let start = 0;
    while (start < normalized.length) {
        let end = start + CHUNK_SIZE;
        if (end < normalized.length) {
            const boundary = normalized.slice(start, end + 50).lastIndexOf('.');
            if (boundary > CHUNK_SIZE * 0.8) end = start + boundary + 1;
        }
        chunks.push({ text: normalized.slice(start, end).trim(), start: null, end: null });
        if (end >= normalized.length) break; // the rest would only repeat this chunk's overlap
        start = end - CHUNK_OVERLAP;
    }
    return chunks;
}

/**
 * Coerce the stored `transcripts.segments` value into a timed-segment array.
 * Accepts a real jsonb array (correct, current writes) and also recovers from a
 * legacy jsonb *string* (double-encoded by an old `${JSON.stringify(x)}::jsonb`
 * pattern). Returns null when there are no usable timed segments.
 */
function normalizeSegments(value: TimedSegment[] | string | null | undefined): TimedSegment[] | null {
    let segs: unknown = value;
    if (typeof segs === 'string') {
        try { segs = JSON.parse(segs); } catch { return null; }
    }
    return Array.isArray(segs) && segs.length ? (segs as TimedSegment[]) : null;
}

/** Group timed caption cues into ~CHUNK_SIZE windows, carrying start/end seconds. */
function chunkSegments(segments: TimedSegment[]): Chunk[] {
    const out: Chunk[] = [];
    let text = '';
    let start: number | null = null;
    let end = 0;
    for (const seg of segments) {
        const t = decodeEntities(seg.text || '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        if (start === null) start = Math.floor((seg.offset || 0) / 1000);
        text += (text ? ' ' : '') + t;
        end = Math.ceil(((seg.offset || 0) + (seg.duration || 0)) / 1000);
        if (text.length >= CHUNK_SIZE) {
            out.push({ text, start, end });
            text = '';
            start = null;
        }
    }
    if (text.trim() && start !== null) out.push({ text, start, end });
    return out;
}

async function generateEmbeddings() {
    const limit = parseInt(getArg('limit') || '10', 10);
    const maxChunks = parseInt(getArg('max-chunks') || '2000', 10);
    const dryRun = process.argv.includes('--dry-run');
    const videoIdArg = getArg('video');
    const upgradeUntimed = process.argv.includes('--upgrade-untimed');

    console.log(`🧠 Generating semantic embeddings (videos ≤ ${limit}, chunks ≤ ${maxChunks}${upgradeUntimed ? ', upgrading untimed chunks' : ''}${dryRun ? ', DRY RUN — no API calls' : ''})...`);

    // Completed videos with a transcript and no chunks yet; with
    // --upgrade-untimed, also those whose chunks are untimed but that now have
    // timed segments.
    const videos = await sql<{
        id: string;
        title: string;
        cleaned_text: string | null;
        raw_text: string | null;
        segments: TimedSegment[] | string | null;
        has_chunks: boolean;
    }[]>`
        SELECT v.id, v.title, t.cleaned_text, t.raw_text, t.segments,
               EXISTS (SELECT 1 FROM transcript_chunks tc WHERE tc.video_id = v.id) AS has_chunks
        FROM videos v
        JOIN transcripts t ON t.video_id = v.id
        WHERE v.status = 'completed'
          ${videoIdArg ? sql`AND v.id = ${videoIdArg}` : sql``}
          AND (
            NOT EXISTS (SELECT 1 FROM transcript_chunks tc WHERE tc.video_id = v.id)
            ${upgradeUntimed ? sql`OR (
                jsonb_typeof(t.segments) = 'array' AND jsonb_array_length(t.segments) > 0
                AND EXISTS (SELECT 1 FROM transcript_chunks tc WHERE tc.video_id = v.id AND tc.start_time IS NULL)
            )` : sql``}
          )
        ORDER BY v.published_at DESC NULLS LAST
        LIMIT ${limit}
    `;

    console.log(`Found ${videos.length} videos to process.`);
    let processedCount = 0;
    let failedCount = 0;
    let chunkTotal = 0;
    let chunkBudget = maxChunks;
    let plannedChunks = 0;
    let plannedChars = 0;

    for (const video of videos) {
        const segments = normalizeSegments(video.segments);
        let chunks: Chunk[];
        if (segments) {
            chunks = chunkSegments(segments);
        } else {
            const textToChunk = video.cleaned_text || video.raw_text;
            if (!textToChunk) {
                console.log(`   ⚠️  No text found for video: ${video.title}`);
                continue;
            }
            chunks = splitText(textToChunk);
        }
        if (!chunks.length) continue;

        if (chunks.length > chunkBudget) {
            console.log(`   ⏸  Chunk budget reached (${maxChunks}); stopping before "${video.title}". Re-run to continue.`);
            break;
        }
        chunkBudget -= chunks.length;
        plannedChunks += chunks.length;
        plannedChars += chunks.reduce((n, c) => n + c.text.length, 0);

        const label = `${video.title.slice(0, 70)} (${chunks.length} chunks${segments ? ', timed' : ''}${video.has_chunks ? ', replacing' : ''})`;
        if (dryRun) {
            console.log(`   📝 Would embed: ${label}`);
            continue;
        }
        console.log(`   🎬 ${label}`);

        try {
            // Embed everything first; write all-or-nothing.
            const vectors: number[][] = [];
            for (const batch of batches(chunks, EMBED_BATCH)) {
                vectors.push(...(await embedBatch(batch.map((c) => c.text))));
            }
            if (vectors.length !== chunks.length || vectors.some((v) => !v.length)) throw new Error('empty or missing embedding');
            const rows = chunks.map((c, i) => ({
                video_id: video.id,
                content: c.text,
                start_time: c.start,
                end_time: c.end,
                embedding: toVectorLiteral(vectors[i]),
            }));
            await sql.begin(async (tx) => {
                await tx`DELETE FROM transcript_chunks WHERE video_id = ${video.id}`;
                for (const part of batches(rows, 200)) {
                    await tx`INSERT INTO transcript_chunks ${tx(part, 'video_id', 'content', 'start_time', 'end_time', 'embedding')}`;
                }
            });
            processedCount++;
            chunkTotal += rows.length;
        } catch (e) {
            failedCount++;
            console.error('      ❌ Embedding failed; nothing written for this video (will retry next run):', e instanceof Error ? e.message : e);
        }
    }

    const estTokens = Math.ceil(plannedChars / 4);
    if (dryRun) {
        console.log(`\n📝 Dry run: would embed ${plannedChunks} chunks (~${estTokens} tokens).`);
    } else {
        console.log(`\n✅ Finished. Videos embedded: ${processedCount} (${chunkTotal} chunks, ~${estTokens} tokens), failed: ${failedCount}`);
    }
    await sql.end({ timeout: 5 });
}

generateEmbeddings().catch(async (e) => {
    console.error('Fatal error:', e);
    await sql.end({ timeout: 5 });
    process.exit(1);
});
