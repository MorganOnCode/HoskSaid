# HoskSaid runbook

Self-hosted on a VPS, replacing Vercel + Supabase. Migration is complete and
the site is live at https://thehosksaid.com.

## Architecture

The VPS **serves** the site and **hosts** the database. It does **not** run
ingestion — YouTube blocks the VPS's datacenter IP for both the caption API
(`youtube-transcript`) and `yt-dlp`. Ingestion runs from a **residential IP
(your laptop)** against the VPS Postgres over an SSH tunnel.

| Layer | Where | How to reach |
| --- | --- | --- |
| Next.js app (`hosksaid-web`) | docker compose, `127.0.0.1:3001` | `curl http://127.0.0.1:3001/` |
| Postgres + pgvector (`hosksaid-postgres`) | docker compose, `127.0.0.1:5432` (loopback) | `docker compose -f docker-compose.prod.yml exec postgres psql -U hosksaid` |
| Public DNS/TLS | Cloudflare tunnel `f54b9704-…dfda44` | https://thehosksaid.com + www |
| Ingestion | **your laptop** (residential IP) | see "Ingestion" below |

## Operating the server (on the VPS)

```bash
cd /opt/hosksaid
docker compose -f docker-compose.prod.yml up -d            # start stack
docker compose -f docker-compose.prod.yml restart web      # restart app
docker compose -f docker-compose.prod.yml logs -f web      # app logs
docker compose -f docker-compose.prod.yml ps               # health
```

## Schema migrations (on the VPS)

`docker/init-db.sql` only runs on a **fresh** volume. To evolve the **live** DB,
apply the additive, idempotent files in `docker/migrations/` by hand:

```bash
cd /opt/hosksaid
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U hosksaid -d hosksaid -v ON_ERROR_STOP=1 < docker/migrations/001-handoff-schema.sql
```

`001-handoff-schema.sql` adds: `transcripts.segments`, `videos.video_type` +
`videos.chapters`, `transcript_chunks.speaker`, the `topics`/`video_topics` and
`answers` tables (+ a curated topic seed), loosens the `transcripts.source`
CHECK, and extends `match_transcript_chunks()` to also return `end_time`. It is
additive only and safe to re-run.

## Ingestion (from your laptop — the only place it works)

YouTube blocks the VPS IP, so run the pipeline from your laptop's residential
connection, writing into the VPS database through an SSH tunnel.

1. **Open a tunnel** to the VPS Postgres (leave this terminal open):
   ```bash
   ssh -L 5432:127.0.0.1:5432 morganic@<vps-ip>
   ```
2. **In your local HoskSaid checkout**, ensure `.env` has:
   ```
   DATABASE_URL=postgres://hosksaid:<POSTGRES_PASSWORD>@localhost:5432/hosksaid
   OPENAI_API_KEY=...
   YOUTUBE_API_KEY=...
   DEFAULT_CHANNEL_ID=UCiJiqEvUZxT6isIaXK7RXTg
   ```
   (`<POSTGRES_PASSWORD>` is the value from the VPS `/opt/hosksaid/.env`.)
3. **Run the pipeline** (new videos, then their search chunks):
   ```bash
   npm run pipeline
   ```
   which is `npm run ingest -- --channel=$DEFAULT_CHANNEL_ID && npm run generate-embeddings`.
   Paging stops at the first page of uploads that is already ingested, so a
   daily run costs ~3 YouTube API units. Useful flags for `ingest`:
   `--limit=N`, `--full` (scan the whole channel, e.g. to retry old failures),
   `--no-whisper` (never pay for Whisper), `--dry-run`.

   `yt-dlp`, `ffmpeg` and `deno` (for YouTube's n-challenge solver) must be
   installed locally (`brew install yt-dlp ffmpeg deno`); keep yt-dlp current
   (`brew upgrade yt-dlp`), it is what breaks first when YouTube changes.
   If the bot check bites, set `YTDLP_COOKIES_FROM_BROWSER=safari` (or chrome,
   brave, firefox) in `.env`; both the caption fetch and the Whisper download use it.

### How a transcript is chosen

1. yt-dlp json3 captions (manual English first, else auto-generated).
2. If none, or they look partial (under 300 characters a minute on a video over
   2 minutes), the request behind YouTube's own transcript panel (`get_panel`,
   the method the YouTube → Claude Transcriber extension uses since late 2026).
3. If still none or partial, Whisper (~$0.006 a minute; 10-minute chunks, three
   at a time, with a Cardano vocabulary prompt). The longest result wins.

Every path keeps timed cues. When YouTube changes something, find out which path
still works with `npm run test-transcript -- --video=VIDEO_ID` (add `--whisper`
to include the paid path). It writes nothing.

To automate, add a `cron`/`launchd` job on the laptop that opens the tunnel
(`ssh -fNL ...`) then runs `npm run pipeline`. Kept manual by default.

## Repairing truncated cleaned text (VPS or laptop, OpenAI only)

Until 2026-12-07 the LLM cleaner dropped text on long or unpunctuated
transcripts (85 videos had cleaned text under 60% of the raw text; one kept 150
of 37,331 characters). Redo them, with summaries and tags, with:
```bash
npm run enrich -- --truncated --limit=100
```

## Timestamp backfill (laptop — required for seek/deep-links on old videos)

Videos ingested before `transcripts.segments` existed have **untimed** chunks
(`start_time` NULL), and timestamps can't be recovered from stored plain text.
Re-fetch their transcripts, then swap their chunks:

```bash
npm run ingest -- --channel=UCiJiqEvUZxT6isIaXK7RXTg --reingest --untimed --skip-llm --limit=50
npm run generate-embeddings -- --upgrade-untimed
```

- `--untimed` skips videos that already have timed cues; `--skip-llm` keeps the
  existing cleaned text and summary, so the backfill costs no OpenAI calls
  beyond embeddings (and Whisper for caption-less videos).
- A re-ingest deletes that video's old chunks and chapters in the same
  transaction; `--upgrade-untimed` re-embeds any video whose chunks are untimed
  but now has timed cues, one video per transaction, so Ask keeps working.
- A published video stays published throughout. If YouTube returns nothing, or
  only a partial transcript shorter than the stored one, the video is left as it was.
- Run it in batches of ~50 across sessions to stay clear of YouTube's limits.

Verify: `psql "$DATABASE_URL" -c "SELECT count(*) FILTER (WHERE start_time IS NOT NULL) AS timed, count(*) FROM transcript_chunks;"`

## Why not automate on the VPS?

Tested 2026-05: 4/4 known-captioned videos returned NULL via the (now removed) `youtube-transcript` package
from the VPS, and `yt-dlp` got "Sign in to confirm you're not a bot." A VPS-side
timer would just pile up `failed` rows. If you ever want VPS-side automation,
wire a residential proxy or a YouTube cookies file into `src/lib/transcript.ts`
and `src/lib/whisper.ts`, then re-add a systemd timer invoking the compose
`scheduler` profile.

## Data migration (already done; re-runnable)

`scripts/migrate-via-supabase-js.ts` pulls every row from Supabase via PostgREST
(IPv4, no SDK) and reloads local Postgres. Idempotent (truncates first). Needs
`NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` + `DATABASE_URL` in env.
`scripts/parity-check.ts` verifies row counts match Supabase.

## File map

```
docker-compose.prod.yml          # postgres + web + scheduler (manual profile)
Dockerfile                       # multi-stage Next standalone (+ yt-dlp/ffmpeg)
docker/init-db.sql               # schema + pgvector + match_transcript_chunks
.env.example                     # template; copy to .env
src/lib/db.ts                    # Postgres adapter (replaced src/lib/supabase.ts)
src/scripts/{ingest,enrich,generate-embeddings}.ts  # rewritten for Postgres
src/app/api/cron/ingest/route.ts # manual trigger (also IP-blocked on VPS)
scripts/migrate-via-supabase-js.ts # Supabase → local migration (PostgREST)
scripts/parity-check.ts          # row-count + embedding parity vs Supabase
scripts/smoke-test.ts            # exercises every db.ts helper
scripts/migrate-from-supabase.sh # pg_dump variant (needs IPv6 to Supabase)
```

## Rollback (cardano402 untouched throughout)

```bash
sudo cp /etc/cloudflared/config.yml.bak-pre-hosksaid /etc/cloudflared/config.yml
sudo systemctl restart cloudflared
docker compose -f docker-compose.prod.yml down -v   # also drops the DB volume
```
