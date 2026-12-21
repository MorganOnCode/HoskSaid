# HoskSaid archive operations

The Mac fetches public YouTube media from a residential IP and runs MLX locally. The VPS receives timed transcript JSON over the existing SSH connection on Tailscale port 2222. Database credentials stay on the VPS. No incoming connection to the Mac or new network listener is required.

## Mac setup

Use an Apple Silicon Mac with Homebrew, Tailscale and working key-based SSH to morganic@morganic. For the existing home-directory install, run once on the Mac

    ssh morganic cat hosksaid-ingestion/scripts/archive/move.py | python3

The migration waits for capture to finish, moves the source and archive into tools/mac and points both LaunchAgents at a separate copy of the six required scripts in ~/Library/Application Support/HoskCapture/runtime. This copy is independent of edits to the project. Run `ssh morganic cat hosksaid-ingestion/scripts/archive/status.py | python3` on the Mac to check the active paths. For a fresh install only, run

    cd ~/Documents/CODE/HoskSaid && mkdir -p tools && mkdir tools/mac && cd tools/mac && echo "*" > .gitignore && scp morganic:.local/share/hosksaid-archive/hosk-mac.tgz . && tar xzf hosk-mac.tgz --strip-components 1 && bash install.sh --notes

For a foreground run without installing LaunchAgents, append --once to the installer command. After setup run `bash ~/Documents/CODE/HoskSaid/tools/mac/collect.sh` from any directory. The SSH alias supplies the user, port and identity. The collector disables port forwarding and needs no database tunnel. Avoid running the old ingest command at the same time. Its enrich step updates cleaned text, summary and tags and its embedding step updates the public index. Mac notes remain drafts and the local index is separate.

Keep ~/Documents/CODE/HoskSaid/tools/mac in place. The installer uses Homebrew for missing tools, uv for Python 3.12 and launchd for two per-user jobs. The first transcription and summary can download several GB. The --notes flag enables Qwen3 4B Instruct 2507 4-bit through mlx-lm. Remove the local-notes marker in the state directory to stop generating drafts. The model sees up to 32 excerpts distributed across a transcript. It can miss context or misattribute speakers. All written notes remain private drafts.

Both LaunchAgents run at login and then on their own schedules while awake. After a restart, log in and reconnect Tailscale. The hourly collector checks the newest 40 items each from videos, streams and Shorts. It tries four recordings per run including backfill. Live and pending YouTube items are deferred. Failed captures can retry after six hours. The Mac prefers English captions and uses MLX Whisper large-v3 when necessary. Transfers retry from outbox. The receiver can add new YouTube videos to the live archive and attach timing to existing transcripts. It preserves prior summaries, text, search embeddings and citation IDs. A sent file confirms queue receipt only. Check the VPS review directory for rejected records before retrying.

## Battery safeguards

For the migrated installation, run once on the Mac.

    ssh morganic cat hosksaid-ingestion/scripts/archive/battery.py | python3

The updater waits for an idle collector, checks the installed versions and updates the project and scheduled copies. It starts a power-aware run. Plug in first to process pending Spaces. The hourly job retries outstanding uploads. On battery it limits new YouTube checks to once every three hours, accepts captions, and skips audio, backfill, and local drafts. With AC it prioritizes a queued Space. Unplugging suspends an active audio download, Whisper or draft process group until AC returns. A suspended task keeps its memory and collector lock. If no task is suspended, deferred work waits for a scheduled run on AC. Sleep is allowed.

## X Spaces

Use the official X API on the VPS. Run once from the Mac with a fresh app bearer token and available X API credit.

    ssh -t morganic python3 hosksaid-ingestion/scripts/archive/x-discovery.py setup

The hidden prompt writes only the bearer token to ~/.config/hosksaid/x-bearer on the VPS (0600). The consumer key and secret are unnecessary. The cumulative limit defaults to 25 US cents and cannot exceed 50 cents. Each UTC day is limited to 10 cents. The first actual search verifies access and enables hosk-x.timer. Every six hours the VPS searches recent posts by IOHK_Charles containing Space links. Optional history defaults off and requests at most one additional page per day back to 2021. Both use a shared cumulative cap, with ten posts reserved per request at $0.005 each. Check the current rates at https://docs.x.com/x-api/getting-started/pricing before enabling. HTTP errors pause polling. After correcting the cause, repeat setup with a valid token. Repeating setup preserves recorded spend. Stop with `systemctl --user disable --now hosk-x.timer`.

State is in ~/.local/state/hosksaid-archive/x-discovery.json. The VPS checks candidate links directly using yt-dlp and retries for a week. Only hosted replays qualify. Unlinked Spaces, guest appearances and live-only audio can be missed. Keep the optional third-party Mac watcher off when using this workflow.

The VPS can check a public replay directly on X and queue it for the next available Mac backfill slot. This requires no X or third-party API key. From the VPS checkout run

    python3 scripts/archive/queue-replay.py 'https://x.com/i/spaces/REPLACE_WITH_ID'

The bridge puts outstanding requests before older timestamp work. After import the ID leaves the request list automatically. The live library filter is /library?type=X%20Space. Select the X link for audio. The archive hosts timed text. The deployed web image is hosksaid:library-sources-20261217. In /opt/hosksaid apply docker-compose.prod.yml followed by config/foundations/docker-compose.override.yml, config/foundations/x-spaces.yml and config/foundations/library-sources.yml. Omit only the last override to return to the X release. To revert further, disable imports by moving the accept-x marker out of the state folder first. Check for published Spaces before reverting to a YouTube-only image.

Alternatively queue a known hosted Space directly on the Mac with

    bash ~/Documents/CODE/HoskSaid/tools/mac/queue-space.sh 'https://x.com/i/spaces/REPLACE_WITH_ID'

The collector also checks the existing ~/x-live/IOHK_Charles/spaces.json replay list. A guest appearance needs a verified role. Without a verified role, the uploader handle must match IOHK_Charles.

For optional third-party discovery only, the updated Mac package supports TwitterAPI.io. Leave this off for direct X capture. To opt in with a separate discovery budget run

    bash ~/Documents/CODE/HoskSaid/tools/mac/enable-spaces.sh

The prompt hides the key and stores it in ~/.config/twitterapi/credentials.env. The updated watcher checks recent links from Charles and mentions every ten minutes while awake and searches one historical page an hour back to January 2021 when credits permit. It can miss unlinked guest appearances. It checks host, admin or speaker status before starting a recording. Partial live recordings stay on the Mac. Complete replays go through the collector. Keep the Mac awake to catch live-only events. The VPS importer checks the accept-x marker before importing Space transcripts. Do not start a second watcher with this key.

The Mac watcher reserves up to 300 credits per search page and 30 per Space detail, with a 3,000-credit UTC daily ceiling and a cumulative search-budget limit. See https://twitterapi.io/pricing/details. HTTP 402 or 429 creates search-paused. Check the account and limit before removing that marker. Remove search-enabled to switch discovery off.

Mac state and logs live in ~/Library/Application Support/HoskCapture. To unload both jobs without deleting data run

    for job in capture spaces; do
      launchctl bootout "gui/$UID/com.morganic.hosk.$job"
    done

## VPS operations

Run from ~/hosksaid-ingestion. The scripts use the existing /opt/hosksaid/.env in place. Keep this worktree until the jobs are moved. State is private to the account in ~/.local/state/hosksaid-archive. Only PostgreSQL data enters the existing nightly database backup. Local vectors are rebuildable. Preserve Mac-only live audio and private drafts separately.

    systemctl --user list-timers 'hosk*'
    journalctl --user -u hosk-index.service -u hosk-receive.service -n 25
    scripts/archive/worker plan
    scripts/archive/local search 'Cardano treasury governance'

The receive timer runs every 15 minutes. It imports eligible YouTube captures, applies existing passage timing only if all untimed chunks match unique anchors, refreshes the backfill list and writes private extracts and topic markers under drafts/. MLX notes land in notes/ keyed by transcript revision. The index timer runs hourly. It computes a separate 384-dimensional MiniLM index in SQLite and reads PostgreSQL in read-only mode. Production Ask uses 1,536-dimensional embeddings. Never mix these vectors. Missing public coverage is prioritized in the local build. Use the private search command via SSH until a site integration has been reviewed.

The optional OpenAI enhance command requires a separate paid-enabled marker and is never scheduled. No provider keys are needed for testing. Keep it off unless explicitly budgeted. No HF Jobs or Inference Endpoint is used.

To pause VPS processing

    systemctl --user disable --now hosk-index.timer hosk-receive.timer
    systemctl --user stop hosk-index.service hosk-receive.service

To rebuild on this VPS from this checkout after npm ci

    hf download Xenova/all-MiniLM-L6-v2 onnx/model_quantized.onnx tokenizer.json --local-dir ~/.local/share/hosk-minilm
    uv venv ~/.local/share/hosk-minilm/env --python 3.12
    uv pip install --python ~/.local/share/hosk-minilm/env/bin/python -r scripts/archive/requirements.txt
    bash scripts/archive/bundle.sh
    scripts/archive/worker plan
    cp scripts/archive/hosk-*.{service,timer} ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now hosk-index.timer hosk-receive.timer

## Restore drill

On 17 December 2026 Restic checked 22 nightly snapshots. Snapshot a3f96bc1 restored to a fresh pgvector/pg16 database with 766 transcripts, 11,745 passages and no invalid indexes. Use PGOPTIONS='-c maintenance_work_mem=128MB' for pg_restore --exit-on-error --no-owner --no-acl into an empty isolated database. The default 64 MB failed creating the IVFFlat index. Check counts and indexes after the restore. A successful pg_restore to /dev/null alone misses this failure. Retention and cron are maintained in /opt/hosksaid by the backup operator.

## Guest interviews

The library accepts `?source=youtube` and `?source=x`. Older `?type=X%20Space` links still work. YouTube guest episodes use the Interview type. The library indexes channel names, including former names when present in the host credit.

Only reviewed original episodes in `src/lib/guest-episodes.json` are eligible. Verify the original uploader, exact video ID, stable YouTube channel ID and Charles’s participation before adding an entry. Skip news coverage, reactions, compilations and excerpts of an already listed episode. The VPS plan supplies the approved ID pairs to the Mac. Both ends check the pair. The importer stores the originating channel and preserves its credit. The interview title and transcript can contain the host’s speech.

Use the same Mac update command under Battery safeguards for the initial interview upgrade. Later additions to the VPS list appear automatically. The collector tries one interview per plugged-in run, after a priority Space. It prefers complete English captions, then uses local Whisper. Failures wait six hours before retry. The VPS checks the inbox every 15 minutes. Keep a separate review process for new candidates.

### Full episode checks

A channel or a title match alone does not qualify an episode. Verify the direct interview and the complete published edition using the host’s source page, runtime and chapter list. Keep uncertain entries at `fullEpisode: false`. Use YouTube’s runtime and chapter timings for the exact ID because audio feeds can have different ads or edits. Record the publisher evidence link, a distinctive title marker, and at least three timestamped topics spanning the opening, middle and close. Only mark an episode eligible after those checks.

The Mac plan excludes held entries. The VPS checks the exact video/channel pair, title, duration (within five seconds), first caption (within 45 seconds), last caption (within 60 seconds) and gaps (maximum 90 seconds). Each cue contributes at most 30 seconds towards continuity. Topic matches require the first and last checkpoints and at least three in total. These conservative checks may hold legitimate edits, long silences or transcription errors.

Before publication the receiver computes SHA-256 over normalized transcript words and compares consecutive seven-word phrases with existing transcripts. A 25% match against one recording or 35% across recordings sends the candidate to review. These thresholds apply to the incoming recording. A short existing excerpt alone should not block a much longer original. The digest covers transcript text, not the YouTube media file. Differences in wording, translations or substantially changed audio can evade this comparison.

Accepted captures store the digest, chapter checks, reference, duration and overlap in ingestion_logs. A held capture stays in the VPS state folder under review/ with a .reason sidecar. Inspect the publisher record and correct any metadata or transcript issues before returning a file to inbox/ for validation. Never promote a rejected clip directly to completed. Existing published videos are unchanged.

### Private notes and reviewed takeaways

The receive service refreshes the evidence files and active-drafts.json every 15 minutes under
~/.local/state/hosksaid-archive. Both workers use exclusive claims per transcript revision.
Claims expire after an hour. Mac results go in notes/ and VPS results in server-notes/.
Failed VPS revisions go in failed-notes/ for inspection and can still be processed by the Mac.
The workers sample excerpts, so verify all claims against the full transcript before publication.

The VPS user timer hosk-notes.timer runs up to six drafts per batch, then waits three minutes.
The service uses CPU 3 on this VPS. For another host check the CPU number first.
Under ~/.local/share/hosksaid-archive the llm/ directory contains node-llama-cpp 3.22.4
and model/ contains unsloth/Qwen3-1.7B-GGUF's Qwen3-1.7B-Q4_K_M.gguf.
Copy both hosk-notes unit files from scripts/archive into ~/.config/systemd/user, reload
the user manager and enable the timer. Monitor with `journalctl --user -u hosk-notes.service -f`.
Stop scheduling further batches with `systemctl --user disable --now hosk-notes.timer`.

For publication put only the current reviewed batch in reviewed.json in the private state directory.
Use a JSON array of objects with id, revision, points and chapters. Both lists contain pairs of
whole seconds and text. Use null seconds for points on untimed transcripts and omit chapters.
From the ingestion checkout run `~/.local/share/hosk-minilm/env/bin/python scripts/archive/reviewed.py check`
to validate the batch in a rolled-back transaction. Use publish in place of check for approved entries.
Changed transcripts require fresh review. Existing summaries and chapters are preserved.
The reviewed_notes ingestion log ties takeaway links to the published summary and records the
previous summary for recovery. The web image override is /opt/hosksaid/config/foundations/takeaways.yml.
Omitting that last override when recreating the web service restores the previous UI.

### Private dashboard and Library search

From the Mac, keep this SSH session open while viewing http://127.0.0.1:8765/ in a browser.

`ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:8765:/home/morganic/.local/state/hosksaid-archive/admin.sock morganic`

Ctrl-C closes only the tunnel. The dashboard reads current data on refresh. Its draft list
includes only current revisions from the latest receive cycle. Failed VPS drafts remain
eligible for the Mac. The discovery reserve comes from the local X ledger and does not
report the account balance. Mac activity is inferred from received uploads only.

The VPS user services hosk-dashboard and hosk-semantic use the existing MiniLM virtual
environment. Install their .service files from scripts/archive in ~/.config/systemd/user
and enable them after reloading the user manager. The dashboard uses an owner-only
Unix socket. Keep it outside the web container. Only the search/ subdirectory with
query.sock is bind-mounted read-only by /opt/hosksaid/config/foundations/meaning.yml,
the compose override following takeaways.yml. Omit meaning.yml to roll back the web UI.

Library mode=semantic ranks the best passage per recording by MiniLM cosine similarity
(minimum 0.43), then applies catalogue visibility and filters before pagination. The
hourly index updates invalidate the in-memory results on the next query. When the
service is unavailable the Library explicitly falls back to keyword results. Ask, MCP
and /api/search retain their existing retrieval and budget controls.

### Transcript reading and Mac collector update (2026-12-21)

On the installed Mac run `ssh morganic cat hosksaid-ingestion/scripts/archive/battery.py | python3`.
It waits on collector.lock, updates the project and scheduled runtime from the VPS bundle
and requests one power-aware run. Keep the existing hourly LaunchAgent. Check locally with
`ssh morganic cat hosksaid-ingestion/scripts/archive/status.py | python3`.
Run scripts/archive/bundle.sh after editing the collector and add the prior known capture.py
digest to the updater before distributing another version.

The Mac sends check-ins to the bridge when a discovery cycle starts and finishes. Battery
skips and disconnected runs can leave the prior check-in visible. The private dashboard
reports server receipt time and upload counts. Successful uploads still require VPS validation.
On AC up to eight candidates can be attempted to get four uploads. On battery the limit
remains four attempts and no backlog or Whisper. Keep only complete English tracks,
prefer manual captions, and fall back to local Whisper when necessary.

The reading view uses source cues before search chunks, keeps real start times for deep links
and offers a timed line view. Formatting happens at display time and leaves stored text intact.
The final production Compose override after meaning.yml is /opt/hosksaid/config/foundations/reading.yml.
