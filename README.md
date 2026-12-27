# AD Network Social Studio

AI advertising agency platform: graphic design studio, video production studio, AI strategist and Meta Ads management for many businesses from one account. Built in stages; see `PROGRESS.md` for what is live.

## Run locally

Requires Node 22.18+ (runs TypeScript natively, no build step for the server), PostgreSQL 14+, FFmpeg (video stages).

```bash
npm install
cp .env.example .env            # set DATABASE_URL (and optionally ANTHROPIC_API_KEY)
npm run models                  # optional: downloads the ~180 MB background-removal model (Apache-2.0)
npm run models:audio            # optional: ~340 MB of local speech models (voiceover + subtitles), checksummed
npm run dev:api                 # API on :3000, applies migrations on start, runs media jobs
npm run dev:web                 # UI on :5173 (proxies /api)
# production: npm run build && NODE_ENV=production npm start   (serves UI + API on :3000)
npm run worker                  # optional: jobs (media, renders, approved Meta changes) in a separate process (set WORKER=off for the API)
npm test                        # API and security tests against TEST_DATABASE_URL (the test DB is wiped)
npm run typecheck
```

The database role used by the app **must not be a superuser or have BYPASSRLS**, otherwise row-level security is skipped:
```sql
CREATE ROLE adagency LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE adagency OWNER adagency;
```
In production the server refuses to start with such a role.

## Deploy

`docker compose up -d --build` runs Postgres, the app, a job worker and Caddy (automatic HTTPS) on one server. Steps, backups, restore, monitoring and measured performance: `docs/DEPLOY.md`. For a free server and address: `sudo bash scripts/install.sh` (see "Free option" there), or on your own Windows PC with `scripts\install-windows.ps1` (Tailscale Funnel).

## Architecture

| Layer | Choice | Why |
|---|---|---|
| API | Node 22 + Fastify, TypeScript run natively | Fast, small, no build step |
| DB | PostgreSQL, plain SQL migrations (`server/migrations`) | Relational data, JSONB for design/timeline documents, row-level security |
| Web | React + Vite + React Router | Needed for the layer editor and video timeline later |
| Auth | scrypt passwords, opaque session tokens (only SHA-256 stored), httpOnly SameSite cookie | No third-party auth cost |
| Jobs (Stage 5+) | Postgres job table + worker process running FFmpeg | No Redis needed until volume requires it |
| Graphics (Stage 3+) | Layer JSON document rendered and exported by a Konva canvas editor in the browser | Designs stay editable |

**Tenancy.** A *workspace* is your agency. Businesses/clients (Stage 2) live inside a workspace. Every tenant table carries `org_id` and is protected by Postgres Row-Level Security; queries run through `withTenant()`, which sets `app.org_id` for the transaction. A query that forgets its filter still sees nothing from other workspaces.

**Roles.** `owner > admin > editor > viewer > client`, checked on the server from one permission map (`server/auth.ts`). A *client* is an external business owner: read-only and limited to the businesses granted to them — enforced by RLS too (`app.business_ids`). The UI only hides what the server already refuses.

**Audio (Stage 8).** Voiceovers and subtitles are made locally in the job queue (`server/speech.ts`); no audio leaves the server. Music must be marked as owned, licensed or royalty-free on upload; music tracks get their tempo measured for recommendations.

**Video (Stage 6).** Timelines are JSON documents (`shared/timeline.ts`) previewed on a canvas in the browser and rendered to MP4 by FFmpeg in the job queue. Text fonts are fetched once from Google Fonts into `FONT_DIR` (default `./fonts`, free).

**Uploads.** Images are checked by their bytes (PNG/JPEG/WebP; SVG refused), max 10 MB, stored under `UPLOAD_DIR` (default `./uploads`), served only to members who can see that business.

**Security in place.** Accounts by invitation only (after the first), login/register rate limiting, constant-time login (no account enumeration), JSON-only mutating requests (CSRF), helmet security headers + CSP, input validation on every route, audit log of significant actions, secrets only in server env.

## External services and costs

| Service | Needed from | Cost |
|---|---|---|
| PostgreSQL, FFmpeg, Node hosting | now | Free software; a small VPS ~US$10–25/month (video processing wants 2+ CPU cores and disk for footage, roughly 1.5× the uploaded size) |
| Anthropic API (AI art director, video editor, copy, strategy) | Stage 4 / 7 / 10 (optional) | Pay per use, **not included in Claude Pro**. Default model Claude Opus 5.5 ($4 / $20 per million input/output tokens): about US$0.05–0.15 per batch of concepts or per automatic video production, about US$0.10–0.30 per marketing strategy (AI Strategist / Agent); repeated concept briefs are cached free. Automatic video editing also works without it (built-in rules). Set `AI_MODEL` to change model |
| Background removal (ISNet, local) | Stage 4 | Free, runs on your server's CPU |
| Voiceover, subtitles (Kokoro TTS, Whisper base, Silero VAD via sherpa-onnx, local) | Stage 8 | Free (Apache-2.0 / MIT), run on your server's CPU at roughly real time for voice and ~10× real time for transcription; ~340 MB of models, ~0.5 GB RAM while in use. The optional "Write script with AI" uses the Anthropic API (well under US$0.01 per script) |
| AI image / video generation | not planned | Not needed for the stages so far; any paid provider would be costed and approved first |
| Meta Marketing API | Stages 11–13 | Free API. Requires a Meta developer app, Business Verification and App Review for `ads_management`/`ads_read` (Advanced Access) to manage other businesses' accounts. Weeks of lead time — start early. Setup steps: `docs/META_SETUP.md` |
| Email (member invites, reports) | later | Free tiers exist (e.g. a transactional email provider) |
