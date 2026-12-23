#!/usr/bin/env npx tsx
/**
 * Ingestion script for HoskSaid — writes to the self-hosted Postgres
 * (via DATABASE_URL). Same CLI surface as the legacy Supabase version:
 *
 *   npx tsx src/scripts/ingest.ts --channel=UCiJiqEvUZxT6isIaXK7RXTg
 *   npx tsx src/scripts/ingest.ts --video=VIDEO_ID
 *   npx tsx src/scripts/ingest.ts --channel=... --limit=10 --skip-llm
 *
 * Flags:
 *   --reingest    re-fetch videos that are already completed (timestamp backfill)
 *   --untimed     with --reingest: only videos whose transcript has no timed cues yet
 *   --full        page through the whole channel; by default paging stops at the
 *                 first page whose videos are all completed (uploads are newest-first)
 *   --no-whisper  never pay for Whisper; keep partial captions or skip the video
 *   --dry-run     list what would be processed, write nothing
 */

import { config } from 'dotenv';
config(); // reads .env; compose injects env directly in containers, where no .env exists

import { sql } from '../lib/db';
import { getChannel, getChannelVideos, getVideo, parseDuration, type YouTubeVideo } from '../lib/youtube';
import { fetchTranscript, type TranscriptResult } from '../lib/transcript';
import { transcribeWithWhisper } from '../lib/whisper';
import { processTranscript } from '../lib/llm';

// --- args ------------------------------------------------------------------

const args = process.argv.slice(2);
const getArg = (name: string): string | undefined => {
    const arg = args.find(a => a.startsWith(`--${name}=`));
    return arg ? arg.split('=')[1] : undefined;
};
const hasFlag = (name: string): boolean => args.includes(`--${name}`);

const channelId = getArg('channel');
const videoId = getArg('video');
const limit = parseInt(getArg('limit') || '0', 10);
const skipLlm = hasFlag('skip-llm');
const dryRun = hasFlag('dry-run');
// Re-process already-completed videos. Needed for the timestamp backfill: the
// existing archive was ingested before transcripts.segments existed, so a
// re-fetch is the only way to capture timed cues. See MIGRATION_RUNBOOK.md.
const reingest = hasFlag('reingest');
const full = hasFlag('full');
const untimedOnly = hasFlag('untimed');
const noWhisper = hasFlag('no-whisper');

if (!channelId && !videoId) {
    console.error('Usage: npx tsx src/scripts/ingest.ts --channel=CHANNEL_ID [--limit=N] [--skip-llm]');
    console.error('       npx tsx src/scripts/ingest.ts --video=VIDEO_ID [--skip-llm]');
    process.exit(1);
}

// --- DB helpers ------------------------------------------------------------

interface ChannelRow { id: string; youtube_id: string; name: string; }

async function ensureChannel(ytChannelId: string): Promise<ChannelRow> {
    const existing = await sql<ChannelRow[]>`
        SELECT id, youtube_id, name FROM channels WHERE youtube_id = ${ytChannelId} LIMIT 1
    `;
    if (existing[0]) {
        console.log(`📺 Using existing channel: ${existing[0].name}`);
        return existing[0];
    }

    console.log(`📺 Fetching channel info for ${ytChannelId}...`);
    const channelInfo = await getChannel(ytChannelId);
    if (!channelInfo) throw new Error(`Channel not found: ${ytChannelId}`);

    const [inserted] = await sql<ChannelRow[]>`
        INSERT INTO channels (youtube_id, name, description, thumbnail_url)
        VALUES (${channelInfo.id}, ${channelInfo.title},
                ${channelInfo.description ?? null}, ${channelInfo.thumbnailUrl ?? null})
        RETURNING id, youtube_id, name
    `;
    console.log(`✅ Created channel: ${channelInfo.title}`);
    return inserted;
}

async function logStep(
    videoDbId: string,
    step: string,
    status: string,
    details?: Record<string, unknown>
) {
    // jsonb cast on a JSON-stringified value sidesteps the driver's strict
    // JSONValue typing for the sql.json() helper.
    const detailsJson = details ? JSON.stringify(details) : null;
    await sql`
        INSERT INTO ingestion_logs (video_id, step, status, details)
        VALUES (${videoDbId}, ${step}, ${status}, ${detailsJson}::jsonb)
    `;
}

// --- per-video ingestion ---------------------------------------------------

type IngestOutcome = { success?: boolean; skipped?: boolean; failed?: boolean; error?: string };

/** Captions first; Whisper only when they are missing or look partial, keeping the longer text. */
async function getTranscript(video: YouTubeVideo, durationSeconds: number): Promise<TranscriptResult | null> {
    const captions = await fetchTranscript(video.id, { durationSeconds });
    if (captions && !captions.incomplete) return captions;
    if (noWhisper) {
        if (captions) console.log(`   ⚠️  Captions look partial; keeping them (--no-whisper)`);
        return captions;
    }
    console.log(`   ⚠️  ${captions ? 'Captions look partial' : 'No captions found'}. Trying Whisper (~$${(0.006 * durationSeconds / 60).toFixed(2)})...`);
    const whisper = await transcribeWithWhisper(video.id, durationSeconds);
    if (!whisper) return captions;
    if (!captions || whisper.text.length > captions.text.length) return whisper;
    return captions;
}

async function ingestVideo(
    channelDbId: string,
    videoInfo: YouTubeVideo,
    skipLlmProcessing: boolean
): Promise<IngestOutcome> {
    const ytVideoId = videoInfo.id;
    console.log(`\n🎬 Processing video: ${ytVideoId} — ${videoInfo.title.slice(0, 60)}`);

    const [existing] = await sql<{ id: string; status: string }[]>`
        SELECT id, status FROM videos WHERE youtube_id = ${ytVideoId} LIMIT 1
    `;
    // A --reingest of a published video keeps it published until the new
    // transcript is in, and for good if there is none: the site hides every
    // video that is not 'completed'.
    const published = existing?.status === 'completed';
    const markFailed = async (id: string) => {
        if (!published) await sql`UPDATE videos SET status = 'failed' WHERE id = ${id}`;
    };

    if (published && !reingest) {
        console.log(`   ⏭️  Already processed, skipping (use --reingest to re-fetch)`);
        return { skipped: true };
    }

    // A live/upcoming broadcast has no fixed end, so a Whisper download streams
    // it in real time and never terminates. Skip until it becomes a normal VOD;
    // a later run picks it up. Checked before the INSERT so no dangling
    // 'processing' row is left behind.
    if (videoInfo.liveBroadcastContent === 'live' || videoInfo.liveBroadcastContent === 'upcoming') {
        console.log(`   ⏭️  ${videoInfo.liveBroadcastContent === 'live' ? 'Live' : 'Upcoming'} broadcast — skipping until it ends`);
        return { skipped: true };
    }

    const durationSeconds = parseDuration(videoInfo.duration);
    if (dryRun) {
        console.log(`   🔍 Would ingest (${Math.round(durationSeconds / 60)} min)`);
        return { skipped: true };
    }

    let videoDbId: string;
    if (existing) {
        videoDbId = existing.id;
        // Refresh the stored metadata while we're here (titles and counts change).
        await sql`
            UPDATE videos SET status = ${published ? 'completed' : 'processing'}, title = ${videoInfo.title},
                description = ${videoInfo.description ?? null},
                duration_seconds = ${durationSeconds}, view_count = ${videoInfo.viewCount ?? null}
            WHERE id = ${videoDbId}
        `;
    } else {
        const [row] = await sql<{ id: string }[]>`
            INSERT INTO videos (
                channel_id, youtube_id, title, description, published_at,
                duration_seconds, thumbnail_url, view_count, status
            ) VALUES (
                ${channelDbId}, ${videoInfo.id}, ${videoInfo.title},
                ${videoInfo.description ?? null}, ${videoInfo.publishedAt ?? null},
                ${durationSeconds}, ${videoInfo.thumbnailUrl ?? null},
                ${videoInfo.viewCount ?? null}, 'processing'
            ) RETURNING id
        `;
        videoDbId = row.id;
    }

    try {
        await logStep(videoDbId, 'fetch_transcript', 'started');
        const transcriptResult = await getTranscript(videoInfo, durationSeconds);

        if (!transcriptResult) {
            console.log(`   ❌  No transcript available (captions missing${noWhisper ? '' : ' & Whisper failed'})`);
            await logStep(videoDbId, 'fetch_transcript', 'failed', { error: 'No transcript found' });
            await markFailed(videoDbId);
            return { failed: true, error: 'No transcript' };
        }

        if (published && transcriptResult.incomplete) {
            const [old] = await sql<{ chars: number }[]>`
                SELECT length(raw_text) AS chars FROM transcripts WHERE video_id = ${videoDbId}
            `;
            if (old?.chars > transcriptResult.text.length) {
                console.log(`   ⏭️  Only a partial transcript came back; keeping the longer one already stored`);
                await logStep(videoDbId, 'fetch_transcript', 'skipped', { reason: 'partial', length: transcriptResult.text.length, kept: old.chars });
                return { skipped: true };
            }
        }

        console.log(`   ✅ Got transcript (${transcriptResult.text.length} chars, ${transcriptResult.segments.length} cues) via ${transcriptResult.source}${transcriptResult.incomplete ? ' — still looks partial' : ''}`);
        await logStep(videoDbId, 'fetch_transcript', 'completed', {
            source: transcriptResult.source,
            length: transcriptResult.text.length,
            segments: transcriptResult.segments.length,
            incomplete: !!transcriptResult.incomplete,
        });

        let cleanedText = transcriptResult.text;
        let summary = '';
        let tags: string[] = [];
        let llmDone = false;

        if (!skipLlmProcessing) {
            console.log(`   🤖 Processing with LLM...`);
            await logStep(videoDbId, 'llm_processing', 'started');
            try {
                const processed = await processTranscript(transcriptResult.text);
                cleanedText = processed.cleanedText;
                summary = processed.summary;
                tags = processed.tags;
                llmDone = true;
                console.log(`   ✅ LLM processing complete (${tags.length} tags)`);
                await logStep(videoDbId, 'llm_processing', 'completed', { tags });
            } catch (llmError) {
                console.log(`   ⚠️  LLM processing failed, using raw transcript`);
                await logStep(videoDbId, 'llm_processing', 'failed', { error: String(llmError) });
            }
        } else {
            console.log(`   ⏭️  Skipping LLM processing`);
        }

        const segmentsJson = sql.json(transcriptResult.segments as unknown as Parameters<typeof sql.json>[0]);

        // One transaction: a crash never leaves a half-written video behind.
        await sql.begin(async (tx) => {
            // Timed cues must land as a real jsonb array: use sql.json(), NOT
            // `${JSON.stringify(x)}::jsonb`, which double-encodes into a jsonb
            // *string* that generate-embeddings can't read.
            await tx`
                INSERT INTO transcripts (
                    video_id, raw_text, cleaned_text, summary, source, segments, processing_status
                ) VALUES (
                    ${videoDbId}, ${transcriptResult.text}, ${cleanedText},
                    ${summary || null}, ${transcriptResult.source}, ${segmentsJson}, 'completed'
                )
                ON CONFLICT (video_id) DO UPDATE SET
                    raw_text          = EXCLUDED.raw_text,
                    -- Without a fresh LLM pass (--skip-llm or a failure), keep the
                    -- existing cleaned text and summary rather than raw captions.
                    cleaned_text      = CASE WHEN ${llmDone} THEN EXCLUDED.cleaned_text
                                             ELSE COALESCE(transcripts.cleaned_text, EXCLUDED.cleaned_text) END,
                    summary           = CASE WHEN ${llmDone} THEN EXCLUDED.summary
                                             ELSE transcripts.summary END,
                    source            = EXCLUDED.source,
                    segments          = EXCLUDED.segments,
                    processing_status = EXCLUDED.processing_status
            `;

            if (existing) {
                // The transcript changed, so its search chunks and chapters are stale:
                // generate-embeddings and derive-chapters redo them on their next run.
                await tx`DELETE FROM transcript_chunks WHERE video_id = ${videoDbId}`;
                await tx`UPDATE videos SET chapters = NULL WHERE id = ${videoDbId}`;
            }

            const names = [...new Set(tags.map((t) => t.toLowerCase().trim()).filter(Boolean))];
            if (names.length > 0) {
                const tagRows = await tx<{ id: string }[]>`
                    INSERT INTO tags (name) SELECT unnest(${names}::text[])
                    ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
                    RETURNING id
                `;
                await tx`
                    INSERT INTO video_tags (video_id, tag_id)
                    SELECT ${videoDbId}, unnest(${tagRows.map((r) => r.id)}::uuid[])
                    ON CONFLICT DO NOTHING
                `;
            }

            await tx`UPDATE videos SET status = 'completed' WHERE id = ${videoDbId}`;
        });

        console.log(`   ✅ Video processing complete!`);
        return { success: true };

    } catch (error) {
        console.error(`   ❌ Error processing video:`, error);
        await logStep(videoDbId, 'error', 'failed', { error: String(error) });
        await markFailed(videoDbId);
        return { failed: true, error: String(error) };
    }
}

function count(stats: { success: number; skipped: number; failed: number }, r: IngestOutcome) {
    if (r.success) stats.success++;
    else if (r.skipped) stats.skipped++;
    else stats.failed++;
}

// --- main ------------------------------------------------------------------

async function main() {
    console.log('🚀 HoskSaid Ingestion Script\n');
    if (dryRun) console.log('🔍 DRY RUN MODE - No changes will be made\n');

    const stats = { success: 0, skipped: 0, failed: 0 };

    if (videoId) {
        const video = await getVideo(videoId);
        if (!video) {
            console.error(`Video not found: ${videoId}`);
            process.exit(1);
        }
        const channel = await ensureChannel(video.channelId);
        count(stats, await ingestVideo(channel.id, video, skipLlm));

    } else if (channelId) {
        const channel = await ensureChannel(channelId);
        console.log(`\n📥 Fetching videos from channel...`);

        let pageToken: string | undefined;
        let processedCount = 0;
        let stop = false;

        do {
            const result = await getChannelVideos(channelId, { maxResults: 50, pageToken });
            const ids = result.videos.map((v) => v.id);
            const doneRows = await sql<{ youtube_id: string }[]>`
                SELECT youtube_id FROM videos WHERE status = 'completed' AND youtube_id = ANY(${ids})
            `;
            const done = new Set(doneRows.map((r) => r.youtube_id));
            // --reingest --untimed: videos that already have timed cues count as done.
            const timedRows = reingest && untimedOnly ? await sql<{ youtube_id: string }[]>`
                SELECT v.youtube_id FROM videos v JOIN transcripts t ON t.video_id = v.id
                WHERE v.youtube_id = ANY(${ids}) AND jsonb_typeof(t.segments) = 'array' AND jsonb_array_length(t.segments) > 0
            ` : [];
            const timed = new Set(timedRows.map((r) => r.youtube_id));
            console.log(`   Found ${result.videos.length} videos in this batch (${done.size} already completed)`);

            for (const video of result.videos) {
                if (limit > 0 && processedCount >= limit) {
                    console.log(`\n⏹️  Reached limit of ${limit} videos`);
                    stop = true;
                    break;
                }
                if (done.has(video.id) && (!reingest || timed.has(video.id))) {
                    stats.skipped++;
                    continue;
                }
                count(stats, await ingestVideo(channel.id, video, skipLlm));
                processedCount++;
            }

            // Uploads come newest-first: once a whole page is already done, the
            // older pages are too (barring old failures; use --full to retry those).
            if (!reingest && !full && done.size === result.videos.length) {
                console.log(`   ✋ Whole page already ingested — stopping (use --full to scan everything)`);
                stop = true;
            }
            pageToken = result.nextPageToken;
        } while (pageToken && !stop);
    }

    console.log('\n📊 Ingestion Summary:');
    console.log(`   ✅ Success: ${stats.success}`);
    console.log(`   ⏭️  Skipped: ${stats.skipped}`);
    console.log(`   ❌ Failed: ${stats.failed}`);
    console.log('\n✨ Done!');

    await sql.end({ timeout: 5 });
}

main().catch(async (error) => {
    console.error('Fatal error:', error);
    await sql.end({ timeout: 5 });
    process.exit(1);
});
