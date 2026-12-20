# Progress log

Concise record so each stage continues from here instead of re-reading the codebase.

## Stage 1 — Foundation & dashboard ✅ (2026-12-19)

**Built**
- `server/migrations/001_init.sql` — users, organizations (workspaces), memberships(role), sessions, audit_logs (RLS).
- `server/db.ts` — pool, `migrate()`, `withTenant()`, `audit()`.
- `server/auth.ts` — scrypt hashing, session tokens, role → permission map (`can`, `permissionsFor`).
- `server/app.ts` — routes: health, register/login/logout, `/me`, create/switch/rename workspace, members (list/add/role/remove with owner safeguards), audit log, integrations status; serves `web/dist`.
- `web/src` — sign-in/register, app shell with sidebar of every module, workspace switcher, dashboard, activity log, integrations, settings (workspace + members). Unbuilt modules show their stage; no fake data anywhere.
- `test/api.test.ts` — 6 tests: auth, CSRF/415, role enforcement, last-owner guard, cross-workspace isolation incl. a direct RLS check, audit log, logout.

**Verified**: `npm test` 6/6 pass, `npm run typecheck` clean, production build, browser end-to-end run (register → dashboard → rename → activity → planned module → sign out).

**Known limits**
- Members can only be added if they already registered (no email invites yet).
- Rate limiting is in-memory (one server instance). Move to Redis/Postgres store if you run several instances.
- No password reset yet (needs an email provider).

## Stage 2 — Businesses, brand profiles, products, client access ✅ (2026-12-19)

**Built**
- `server/migrations/002_businesses.sql` — `businesses` (profile, currency, logo, `brand` JSON, `ad_preferences` JSON, soft archive), `products` (product/service, price, original price, offer, photo, active), `assets` (uploaded images), `member_businesses` (client grants), new `client` role. RLS on all four: workspace **and** business scope (`app.business_ids`).
- `server/businesses.ts` — business CRUD + archive/restore (admin), products CRUD, image upload/serve, client business grants. All writes audited.
- `server/storage.ts` — image validation by file content (PNG/JPEG/WebP only; SVG refused), 10 MB limit, de-duplicated local storage under `uploads/<workspace>/`.
- `server/db.ts` — `withTenant(db, org, fn, businessIds)`; `server/http.ts` — `HttpError`.
- Unknown request fields are now rejected (400) instead of silently dropped.
- Web: `Businesses.tsx` (list, detail tabs Profile / Brand with live preview + Google Fonts / Products / Advertising), top-bar **business switcher** remembered per workspace, dashboard counts, client role + per-client business access in Settings, client-only navigation. `ui.tsx` holds shared helpers.
- `test/businesses.test.ts` — 7 tests: brand/profile validation, role limits, price rules, upload validation (fake PNG, 11 MB, missing CSRF header, wrong business), client scoping (API + RLS), cross-workspace denial, archive.

**Verified**: `npm test` 13/13, typecheck clean, production build, browser end-to-end (create 2 businesses → profile → logo + colours + fonts → ad preferences persist → product with photo and offer → bad price rejected → client sees only granted business, read-only, no staff menus).

**Known limits**
- Files on local disk: fine for one server; move to S3-compatible storage before running several.
- Brand fonts are names of Google Fonts; uploading custom font files comes with the design editor (Stage 3).
- Meta ad-account linking per business arrives in Stage 11 (the business record is ready for it).

## Stage 3 — Graphic Design Engine & editable poster editor ✅ (2026-12-19)
Built:
- `designs` table (migration 003, business-scoped RLS) holding a layer JSON document, a JPEG thumbnail and a `version` for optimistic locking (a stale save gets 409, never overwrites).
- API `server/designs.ts`: list / create / get / update / duplicate / delete. The document schema is strict (unknown fields and bad colours are rejected); every image and product a design references must belong to the same business. Audited.
- Editor (`web/src/design/`, Konva, all in the browser, no paid services): text (double-click to edit, Google Fonts, stroke, spacing), images (fill/fit, crop zoom + pan, flip, brightness/contrast/saturation), shapes, 12 icons, price-tag badges (burst/circle/rounded/ribbon with strike-through old price), CTA button, logo, product insert (photo + name + price badge + offer), gradients, shadows, background photo + overlay.
- Layers panel (rename, hide, lock, reorder), multi-select, snapping guides, align/distribute, undo/redo (100 steps), keyboard shortcuts, copy/paste, autosave with thumbnail, unsaved-changes warning.
- 4 brand layouts (Bold promo, Clean showcase, Colour split, Big sale) that read the business's colours, fonts, logo, CTA and the product's photo, price and offer; they adapt to square, portrait, story, landscape and A4.
- Export PNG/JPG at 1×/2×/3× (long side capped at 8000 px). Studio page lists designs with previews, duplicate and delete.
- Clients see their granted businesses' designs read-only and can export them.

Verified: 19/19 API tests; typecheck; build (editor loads lazily, main bundle 298 kB); browser run (layout → edit → undo/redo → delete+undo → align → autosave → PNG export → reload keeps changes → duplicate), no page errors.

Limits: snapping only to the canvas (not other objects); no background removal or AI images (Stage 4); images stored on local disk; custom font files not uploadable yet (Google Fonts only); export is browser-side (server-side rendering comes with batch exports in Stage 9).

## Stage 4 — AI graphics & creative variations ✅ (2026-12-19)
Built:
- **Variations panel** in "+ New design": pick a product, optional instruction, 2–6 variations, then
  - *Quick variations · free*: deterministic brand-based plans (no AI, no cost), or
  - *Generate with AI*: an AI art director (`server/creative.ts`, Anthropic API, server-side only) reads the business profile, brand, product data **and the product photo**, and returns concepts (layout, background style, headline, offer line, CTA, colours, price badge, rationale). Output uses a strict JSON schema and is then clamped on the server: brand colours only, known layouts/badges, length limits; it may not invent prices or claims.
  - Every concept renders as a fully editable layered design (never a flat image); "Save all" stores them as designs.
- 2 new layouts (Spotlight, Minimal) → 6 total; 5 editable background styles (layout, spotlight, rays, circles, diagonal); price badge shape and uppercase follow the concept; portrait layouts reposition the product to avoid overlaps.
- **Background removal**, local and free: ISNet ONNX model (Apache-2.0) via onnxruntime-node + sharp, ~1.3 s per image on CPU. `POST /api/assets/:id/cutout` stores a trimmed transparent PNG as a new asset (one per source, reused afterwards). Offered in the variations panel and as "Remove background" on any image layer in the editor.
- Cost control: identical briefs are served from a 30-day cache at no charge ("Regenerate" forces a new call); every AI call (including failures) is logged in `ai_requests` (migration 004, RLS) with tokens and estimated cost; Integrations shows this month's estimated AI spend; rate limits 10/min (AI) and 20/min (cut-outs); both actions are audited.
- AI is optional: without `ANTHROPIC_API_KEY` the AI button is disabled, everything else works.
- Fix: nullable API fields (`price`, `compareAtPrice`, ids) were coerced from `null` to `0`/`""` by the validator, so a product with a price but no original price was rejected. Schemas now list `null` first; regression test added.

Verified: 25/25 API tests (incl. a real cut-out with the model, cache hit / fresh bypass, cost logging, refusal and bad output → 502 but still logged, cross-business and role checks); typecheck; build; browser runs of quick variations with cut-out, AI concepts (scripted fake provider), cache hit, save all, editor background removal + autosave, Integrations spend line; all 6 layouts checked in square, portrait, story and landscape.

Limits:
- **The live Anthropic API has not been called yet** (no key in this environment). The integration is tested end-to-end with a scripted fake provider; first real run needs `ANTHROPIC_API_KEY`.
- No AI image generation: backgrounds are procedural and editable. A paid image model can be added later, costed first.
- Background removal runs in the API process (fine for one user at a time; moves to the job queue in Stage 5). Fine hair/transparent objects may need manual touch-up.
- AI spend shown is our estimate from token counts; the Anthropic invoice is authoritative.
- Minor: on the dark diagonal background the kicker text in the brand's primary colour can have low contrast.

## Stage 5 — Video upload & media management foundation ✅ (2026-12-20)
Built:
- `media` table (migration 005, business-scoped RLS) for video clips, product demos, testimonials, music, voice recordings and sound effects; images stay in the existing assets (logos, product photos).
- Upload (`POST /api/businesses/:id/media`): streamed to disk while hashing (never held in memory), up to 2 GB / 30 min / 8K by default (`MAX_MEDIA_BYTES`, `MAX_MEDIA_SECONDS`). The real format is read with ffprobe; renamed or unsupported files and still images are refused. Content-addressed storage: an identical file is stored once.
- **Audio rights**: music and sound effects cannot be saved without a licence declaration (own / licensed / royalty-free + optional source), enforced by the API and a database constraint.
- **Job queue** (`jobs` table, `FOR UPDATE SKIP LOCKED`, no Redis): retries 3× with back-off, then marks the media failed with a clear message ("Process again" re-queues). Stale jobs from a crashed worker are picked up again. Runs inside the API process by default or as a separate process (`npm run worker`, `WORKER=off` on the API).
- **Processing (FFmpeg, local, free)**: poster frame; browser-friendly H.264/AAC preview (short side ≤ 720 px, fast start), so iPhone HEVC/MOV and MKV play in any browser; **scene-cut detection** (the starting point for AI scene selection in Stage 7); audio waveform (1000 peaks) for video and audio.
- Playback with HTTP Range (seeking without downloading the whole file); original download.
- **Media Library** page: drag & drop multi-upload with per-file progress, purpose and licence per file, per-file errors; grid with posters, durations and processing status (auto-refresh); detail view with player, clickable waveform and scene chips that seek, metadata, rename / change purpose / licence, process again, delete. Clients see their granted businesses read-only.
- Deleting removes the files once no other upload in the workspace uses them. All changes are audited.

Verified: 32/32 API tests (7 new: content probing, purpose/licence rules, size limit with no temp files left, worker output incl. scene cut at the right second and 720×1280 proxy for a portrait clip, Range 206/416, client and outsider isolation, retry after failure, shared-file deletion); typecheck; build; browser run with a 1280×720 clip, an HEVC portrait .mov and an MP3 (upload errors, licence prompt, processing, playback of the HEVC clip through its proxy, scene seek, rename, delete), no page errors.

Limits:
- Uploads are not resumable: a dropped connection restarts that file (resumable uploads can be added if large uploads over mobile data matter).
- Processing speed depends on the server CPU (the preview encode takes roughly real time or less for 1080p on 2 threads); one job at a time by default (`WORKER_CONCURRENCY`).
- Disk: previews add roughly 20–50 % to the original size; there is no per-workspace storage quota yet. Files stay on local disk (S3-compatible storage when running more than one server).
- Scene detection finds hard cuts only; choosing the *best* scenes is Stage 7 (AI).

## Next: Stage 6 — Video timeline editor
To be planned at approval: multi-track timeline (video, text, audio tracks) using the Media Library clips and the business's images, trim/split/rearrange/duplicate/delete, text and captions, transitions, speed, colour, crop and aspect ratio, music controls, undo/redo, preview playback and server-side FFmpeg rendering via the job queue.

## Outstanding stages
6 Timeline editor · 7 AI video editing · 8 Voice/music/subtitles · 9 Format export · 10 AI strategist & agent · 11 Meta API · 12 Campaign manager & approvals · 13 Analytics · 14 Hardening & deploy
