# AdAgency OS

AI advertising agency platform: graphic design studio, video production studio, AI strategist and Meta Ads management for many businesses from one account. Built in stages; see `PROGRESS.md` for what is live.

## Run locally

Requires Node 22.18+ (runs TypeScript natively, no build step for the server), PostgreSQL 14+, FFmpeg (video stages).

```bash
npm install
cp .env.example .env            # set DATABASE_URL
npm run dev:api                 # API on :3000, applies migrations on start
npm run dev:web                 # UI on :5173 (proxies /api)
# production: npm run build && NODE_ENV=production npm start   (serves UI + API on :3000)
npm test                        # API tests against TEST_DATABASE_URL (the test DB is wiped)
npm run typecheck
```

The database role used by the app **must not be a superuser or have BYPASSRLS**, otherwise row-level security is skipped:
```sql
CREATE ROLE adagency LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE adagency OWNER adagency;
```

## Architecture

| Layer | Choice | Why |
|---|---|---|
| API | Node 22 + Fastify, TypeScript run natively | Fast, small, no build step |
| DB | PostgreSQL, plain SQL migrations (`server/migrations`) | Relational data, JSONB for design/timeline documents, row-level security |
| Web | React + Vite + React Router | Needed for the layer editor and video timeline later |
| Auth | scrypt passwords, opaque session tokens (only SHA-256 stored), httpOnly SameSite cookie | No third-party auth cost |
| Jobs (Stage 5+) | Postgres job table + worker process running FFmpeg | No Redis needed until volume requires it |
| Graphics (Stage 3+) | Layer JSON document rendered by a canvas editor in the browser, server-side export | Designs stay editable |

**Tenancy.** A *workspace* is your agency. Businesses/clients (Stage 2) live inside a workspace. Every tenant table carries `org_id` and is protected by Postgres Row-Level Security; queries run through `withTenant()`, which sets `app.org_id` for the transaction. A query that forgets its filter still sees nothing from other workspaces.

**Roles.** `owner > admin > editor > viewer > client`, checked on the server from one permission map (`server/auth.ts`). A *client* is an external business owner: read-only and limited to the businesses granted to them — enforced by RLS too (`app.business_ids`). The UI only hides what the server already refuses.

**Uploads.** Images are checked by their bytes (PNG/JPEG/WebP; SVG refused), max 10 MB, stored under `UPLOAD_DIR` (default `./uploads`), served only to members who can see that business.

**Security in place.** Login/register rate limiting, constant-time login (no account enumeration), JSON-only mutating requests (CSRF), helmet security headers + CSP, input validation on every route, audit log of significant actions, secrets only in server env.

## External services and costs

| Service | Needed from | Cost |
|---|---|---|
| PostgreSQL, FFmpeg, Node hosting | now | Free software; a small VPS ~US$10–25/month |
| Anthropic API (AI director, copy, strategy) | Stage 4 / 10 | Pay per use, **not included in Claude Pro**. Typically cents per creative brief |
| AI image / video / voice generation | Stage 4 / 8 (optional) | Pay per use; provider chosen and costed at that stage |
| Meta Marketing API | Stage 11 | Free API. Requires a Meta developer app, Business Verification and App Review for `ads_management`/`ads_read` (Advanced Access) to manage other businesses' accounts. Weeks of lead time — start early |
| Email (member invites, reports) | later | Free tiers exist (e.g. a transactional email provider) |
