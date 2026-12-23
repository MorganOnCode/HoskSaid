# HoskSaid: notes for agents

Next.js app that searches and answers questions over Charles Hoskinson's video transcripts.
Self-hosted Postgres with pgvector. Operator detail is in `docs/OPERATIONS.md`, ingestion in
`MIGRATION_RUNBOOK.md`; read the relevant one before changing that area.

## Commands

```sh
npm ci --ignore-scripts
npx tsc --noEmit
npx eslint .
npm test                 # set TEST_DATABASE_URL (see README) or the database tests are skipped
npx next build
npx tsx src/cli/hosk.ts  # operator CLI (needs DATABASE_URL)
```

CI (`.github/workflows/ci.yml`) runs the first five on Node 24 with pgvector on Postgres 16.

## Layout

- `src/app/api/*`, `src/app/mcp`: public HTTP and MCP entry points. `src/lib/api.ts` builds their payloads.
- `src/lib/limits.ts`: input validation shared by every entry point that can spend money.
- `src/lib/usage.ts`, `src/lib/ratelimit.ts`: daily caps, concurrency gate, request limits.
- `src/lib/retrieval.ts`, `src/lib/ask-core.ts`: scoped retrieval, prompt, citation contract.
- `src/lib/browse.ts`: catalogue queries, memoised by `src/lib/cache.ts` (public data only).
- `src/scripts/*`: ingestion and enrichment, run by hand. `src/cli/*`: operator CLI.
- `docker/init-db.sql` plus `docker/migrations/NNN-name.sql`: the schema.

## Sharp edges

- Every call paid with the site's `OPENAI_API_KEY` from a request must go through `src/lib/usage.ts`.
  The scripts in `src/scripts` are not capped; most of them spend money. Use `--dry-run` where it exists.
- The site shows only videos with `status = 'completed'`. Changing a status hides or publishes a video.
- Postgres `text` rejects NUL bytes and has no year 0000. Validate or strip before the query.
- Lists paged with `OFFSET` need a unique last sort key.
- Transcript text and model output are untrusted: render them as React text, never as HTML.
- Dates are UTC everywhere, including in client components.
- Applied migrations are checksummed: add a new numbered file (with a rollback), never edit an old one.
- Tests must not reach the network. Use `tests/helpers/fake-openai.ts` and `tests/helpers/fake-youtube.ts`.

## Done means

All five commands pass with the database tests running, a bug fix has a test that failed before it,
and the docs match the new behaviour (`/privacy` too, if storage changed).
