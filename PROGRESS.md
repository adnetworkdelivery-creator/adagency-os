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
- ~~Members can only be added if they already registered.~~ Solved by invitations (see Registration control).
- Rate limiting is in-memory (one server instance). Move to Redis/Postgres store if you run several instances.
- ~~No password reset yet.~~ Added later (see Password reset).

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

## Stage 6 — Professional video timeline editor ✅ (2026-12-20)
Built:
- **Video document** (`shared/timeline.ts`, shared by browser and server): tracks drawn bottom-to-top (video/image, text, audio); clips with source in/out, start, speed, volume, frame box (full, halves, picture-in-picture, logo corner), fill/fit, zoom + pan (crop), brightness/contrast/saturation, transition in (cross-fade, slide, fade from black); text with font, size, colour, background box, position, alignment and entrance animation (fade, slide up, pop); audio with volume and fade in/out. Positions are relative, so changing the aspect ratio (9:16, 4:5, 1:1, 16:9) keeps the layout.
- `videos` and `video_renders` tables (migration 006, business-scoped RLS). The API validates every document strictly: clip types match their track, sources belong to the business, trims stay inside the source, max 10 min. Saves use a version number, so two tabs cannot silently overwrite each other (409).
- **Editor** (`/studio/video/:id`): media bin (clips, music, the business's images as slides or overlays), live canvas preview with play/pause synced to the media, multi-track timeline with ruler scrubbing, drag to move (snapping to edges and playhead, between tracks of the same kind), drag edges to trim, split at playhead, duplicate, delete, add/remove tracks, mute/hide tracks, zoom; inspector for every property; undo/redo (100 steps); autosave; keyboard (Space, S, Delete, Ctrl+D, Ctrl+Z / Ctrl+Shift+Z, arrows step one frame).
- **Rendering** (`server/render.ts`): the document is snapshotted and rendered by FFmpeg in the job queue into an H.264/AAC MP4 (fast start), with progress, play, download and delete in the editor. Phone rotation is honoured; text uses the same Google Font as the preview (downloaded once into `fonts/`, free), with the text passed as a file so no user text is interpreted by FFmpeg. One render per video at a time; At most 10 render requests per minute.
- Video Studio list: new video in a chosen format, duplicate, delete (removes its render files). Clients can see videos and media of their granted businesses, read-only.

Verified: 38/38 API tests (6 new: document validation and isolation, FFmpeg graph, a real render checked pixel by pixel — clip order, image overlay position, cross-fade midpoint colour, caption drawn, audio present — fatal failure when a source is deleted, file clean-up); typecheck; build; browser run: upload clip + music, new square video, add clip, music and caption, split / undo / redo, trim by dragging, move text, cross-fade, preview playback, render to a 1080×1080 12 s MP4 whose frames match the preview, reload keeps every edit; no page errors.

Limits:
- The browser preview is close to, not identical to, the render (text wrapping and fonts may differ by a few pixels; slide transitions are linear). The MP4 is the reference.
- Render time depends on the server CPU (roughly real time for 1080p with a few layers on 2 threads); videos are capped at 10 minutes.
- Transitions are entrance effects of the incoming clip over what is beneath it on the same track (cross-fade needs the previous clip to end where the next starts); no keyframed motion paths yet.
- Text has no outline/stroke style yet; captions are typed manually (automatic subtitles are Stage 8).

## Stage 7 — AI automatic video editing & production ✅ (2026-12-20)
Built:
- **Footage analysis** (`server/analyze.ts`, local FFmpeg, free, cached per file): splits each clip into shots at the scene cuts (long takes into ≤6 s pieces), measures motion, brightness and colour, and removes dead time (black or frozen frames, partial frames at cuts); finds where people are talking (silence detection) in testimonials and demos; finds the music's tempo and beat phase (onset envelope, autocorrelation, refined over the whole track so cuts stay on the beat for minutes; steady sound or noise is reported as "no beat").
- **Automatic production** (`server/autoedit.ts`, job queue): the user picks clips, music, product, call to action, format, length and any of six styles — fast-paced sales, premium, cinematic, promotion/discount, product demonstration, short-form social — and writes an optional instruction. One version per style is made:
  - **Planner**: with an Anthropic key, Claude sees a frame of every usable shot plus the brief and chooses shots, order and copy per style (one call for all versions). Without a key, or if the AI fails or declines, built-in editing rules do it (best shot opens, then source order). AI output is untrusted: unknown shots are dropped, copy with numbers that are not in the brief is replaced, and the price is always the product's real price.
  - **Editing engine** (same for both): attention-grabbing opening, shot lengths in the style's rhythm snapped to the beat, music started on its first beat, reuse of later parts of long shots, slow motion for cinematic, style transitions and colour grade, animated hook and captions (product, benefit, price, offer) placed on cuts, logo in the corner, branded end card in the brand colour with product photo, logo, call to action and website; testimonial/demo sound kept with the music ducked under it.
- Every version is an ordinary video: it opens in the Stage 6 timeline editor for manual changes, and renders to MP4.
- **Video Studio → AI auto-edit**: the form, live progress (analysing → planning → building), notes when footage is short or the music has no beat, cost per production, and a side-by-side comparison of the versions with "Render all versions to compare", inline playback, edit, download and delete.

Verified: 45/45 API tests (7 new: dead-time removal and shot boundaries, 120 BPM and beat phase within 40 ms on a click track and "no beat" on a steady tone, untrusted AI output (unknown shots, invented "50% off" and a fake price removed), request checks (viewer 403, AI not configured, clips of another business, audio as clip, unknown style), a rules production checked clip by clip (cuts on the beat, duration, brand background, logo, CTA on the end card, price, music on its first beat, ducking under the testimonial, no dead time used) and rendered to MP4, an AI production with a fake model (frames sent, real price in the brief, requested order, cost logged), and a clear failure for all-black footage); typecheck; build; browser run: upload two clips and a 128 BPM track, auto-edit three 9:16 versions, render all three, compare and open one in the editor; rendered frames checked (hook, price caption, end card), no page errors.

Limits:
- The automatic editor judges shots by picture statistics; only the AI planner actually "looks" at them (one frame per shot). Without a key the rules can pick a well-lit but boring shot.
- It does not understand speech yet: testimonials are kept whole per shot, not cut by sentence (transcription arrives with subtitles in Stage 8).
- No beat-synced effects beyond cuts (no zoom pulses or keyframed motion); visual effects are the style's grade, zoom and transitions.
- Short footage gives shorter videos (a note says so) rather than repeating shots.
- AI planning cost: about US$0.05–0.15 per production with Claude Opus 5.5 (frames are sent small); logged in the AI spend total.

## Stage 8 — AI voice, music, subtitles and sound ✅ (2026-12-20)
Built (all local and free; no audio leaves the server):
- **Voiceover** (`server/speech.ts`, job queue): script (up to 2,000 characters) → Kokoro v1.0 voice → AAC file saved to the business's Media Library as a voiceover (licence "own", note naming the model) → placed on the timeline at the playhead. 15 voices in 7 languages: English (US ×4, UK ×2), Spanish, French, Italian, Brazilian Portuguese and Hindi, female and male; speed 0.8–1.2×. Optional **"Write script with AI"** (Claude, only with an API key): writes to the video's length at ~2.5 words/second from the business and product facts, never inventing prices or claims; cost logged.
- **Automatic subtitles**: Silero VAD finds speech, Whisper (base, int8) transcribes it, cached per file and language. Language is auto-detected or chosen from 12. The editor maps the speech through each clip's trim and speed, keeps only the words inside the trim, splits it into short lines (≤32 characters, ≤3 s, at sentence ends and commas) and adds them as an editable text track in the brand font. Undo removes them; render burns them in. Muted tracks, music and sound effects are skipped.
- **Music recommendations**: music tracks get their tempo measured when uploaded (Stage 7 beat detection). The auto-edit form ranks them for the chosen style's tempo (half/double time counts) and the video length, preselects the best and says why ("128 BPM fits 118–140 · long enough"). Music still must be marked owned, licensed or royalty-free on upload.
- **Sound-effect suggestions**: one click places the library's own sound effects by title — swooshes on cuts and transitions, pops/hits on animated text — on a new audio track (undoable).
- **Music and scene synchronisation**: cuts on the beat and music ducking under speech come from Stage 7; voiceovers and effects are placed relative to cuts and the playhead.
- `npm run models:audio` downloads and checksums the models from the sherpa-onnx GitHub releases (~340 MB).

Verified: 52/52 API tests (7 new: subtitle mapping through trim and 2× speed, cut words dropped, line length and timing, no overlaps, comma breaks, muted tracks skipped; music ranking by style and length; sound-effect placement; request checks (viewer 403, unknown voice, script too long, bad speed, unknown language, media of another business, another workspace's task 404, AI script 503 without a key); a real voiceover → saved as licensed media → transcribed back containing "air fryer" and "free delivery", cached; music tempo measured on upload (120 BPM); AI script with a fake model (word budget, cost logged)); all 15 voices synthesised and transcribed back in their language; typecheck; build; browser run: upload clips, music and effects, music recommendation shown, voiceover in a UK voice, subtitles, sound effects, autosave, render 1080×1920 MP4 with the subtitle burned in and the voice audible; no page errors.

Limits:
- Speed on this 2-core server: a voice takes about 1–2 s of CPU per second of speech (plus ~1–2 s to load a language); transcription runs ~10× real time. Jobs run one at a time per worker.
- Whisper base is the small model: clear English is near perfect, Spanish/Portuguese mishear some words, Hindi comes out in Urdu script, Afrikaans is weak. Always proofread subtitles (they are ordinary editable text). A larger model (Whisper small, ~0.6 GB) can be swapped in later for better accuracy at ~3× the time.
- No Afrikaans or Zulu voices exist in Kokoro; no voice cloning. Subtitle timing within a phrase is proportional to text length, not word-exact.
- Music under a new voiceover is not ducked automatically (it is in auto-edited videos); lower the music clip's volume in the inspector.
- Sound effects come only from the business's own library; nothing is generated or downloaded.

## Stage 9 — Social media export and creative adaptation ✅ (2026-12-20)
Built (all in the browser and existing renderers; free):
- **Placement specs** (`shared/platforms.ts`): Facebook Feed, Instagram Feed, Instagram Stories, Instagram Reels, Facebook Reels, TikTok, YouTube Shorts, website/YouTube 16:9, website banner / link ad 1.91:1 and the 300×250 display ad — size, image/video, safe zone (areas covered by each app's buttons and captions), recommended maximum length and file-size limits. Shown as guidance: platforms change their specs.
- **Adapt to platforms** (design and video editors): pick placements; one editable copy is made per canvas size (e.g. Reels, Stories, TikTok and Shorts share one 9:16 copy, using the strictest safe zone). The original is not changed.
  - Designs: full-bleed backgrounds and photos stretch to the new canvas; other elements keep their relative position and scale by the geometric mean of the size change (text stays readable on very different shapes), stepping down only while text would collide, and are kept inside the safe zone. A warning names copies where text still overlaps.
  - Videos: footage refits (relative boxes, cover crop); captions are re-wrapped to the new width and moved, with logos and overlays, out of the button areas; each copy can be rendered to MP4 at once. A warning names placements the video is too long for.
- **Safe-zone guide**: a toggle in both editors shades the areas a chosen placement covers.
- **Export checks**: every finished render lists the placements it is ready for, and why not for near misses (resolution, length, file size). Renders are H.264 High/AAC 192 kbps, CRF 20, fast-start MP4 at the full 1080p-class size; image export stays PNG/JPG at 1–3×.
- Design list draws adapted copies from their document until they get a saved thumbnail.

Verified: 56/56 API tests (4 new: a typical poster adapted to all 10 placements — background fills, every element in bounds and outside the safe zone, shapes kept, no new text collisions, readable text sizes; grouping by size with the strictest safe zone; video adaptation landscape → Reels with caption wrapped, words unchanged, moved above the buttons, logo kept visible, source untouched; render checks for aspect, resolution, length and size); typecheck; build; browser run: a square "Bold promo" poster adapted to four sizes and checked against the Stories safe zone, design list previews, a 16:9 video adapted to 4:5 and 9:16 with renders, the 9:16 render reported ready for Stories, Reels (both), TikTok and Shorts; no page errors.

Limits:
- Adaptation refits the existing layout; it does not redesign it. Very different shapes (vertical → banner) give a smaller, centred arrangement rather than a new two-column layout — review each copy; the overlap warning flags the worst cases. Re-running a layout (Layouts tab) on the copy gives a fresh layout for that size.
- Video copies crop the footage to fill the new frame from its centre; pan the clip in the inspector if the subject is off-centre (no automatic subject tracking).
- Platform specs are built in and need updating by hand when Meta, TikTok or YouTube change them. Nothing is uploaded to the platforms yet (Stage 11).
- No ZIP "export everything" package; each design/render is downloaded on its own.

## Stage 10 — AI Marketing Strategist and central agent ✅ (2026-12-20)
Built:
- **Shared business context** (`server/strategist.ts` `businessContext`): every AI request reads the business's saved profile, brand, preferences (objective, audience, ages, locations, budget, CTAs), active products with prices and offers, recent designs and videos, ready footage and earlier strategies, so nothing is re-explained. Both AI pages show what the AI knows and which profile fields are missing (the AI then lists its assumptions).
- **AI Strategist** (`POST /api/businesses/:id/strategies`, one Anthropic call): one structured plan, shown by team role — Marketing Researcher (positioning, needs, differentiators, risks, from your data only), Audience Strategist (1–3 Meta-targetable audiences), Copywriter (angles, primary texts, headlines, descriptions, Meta CTA buttons), Creative Director (2–4 poster concepts and a video recommendation), Campaign Strategist (Meta objective, placements, budget note marked as an estimate, test plan, metrics to watch, assumptions). Plans are saved per business and listed on the Strategist page.
- Model output is untrusted: enums and lengths are clamped and **any copy with a number that is not in the business data or the instruction is dropped** (invented discounts, "only 3 left", "90 % of buyers"), as in the poster and video planners.
- **AI Agent** page: one instruction (plus optional product and objective) → strategy → editable posters saved in the Design Studio (layout engine, 1080×1350; adapt to other sizes with Stage 9) → a 15 s vertical video production from the business's ready clips and best-fitting music (Stage 7 engine). Created creatives are linked to the strategy. The remaining steps — prepare the Meta campaign, your approval, monitoring and optimisation — are shown as waiting for Stages 11–13; nothing is simulated.
- Performance Analyst, Optimisation and Approval roles state plainly that there are no results yet: no forecasts, no sample data.
- Migration 009 (`strategies`, row-level security per workspace and business). Cost of each call logged in `ai_requests` (shown on Integrations) and the activity log.

Verified: 61/61 API tests (5 new, fake AI: sanitiser clamps ages, enums, placements and drops invented numbers while keeping the real price in any format; context sent from saved data including the previous strategy; cost and audit logged; outputs only link creatives of the same business; refusals/garbage store nothing; viewer 403, other workspace 404/empty, wrong-business product 400, unknown objective 400, no key 503); typecheck; build; browser run with a stubbed AI reply: "Create a new advertising campaign for this product" → strategy, 3 posters in the Design Studio, a promo video produced from the showroom clip, all linked on the Strategist page; no page errors.

Limits:
- Needs an Anthropic API key; about US$0.10–0.30 per strategy (Opus 5.5, ~6k in / ~4k out tokens). Without it the pages explain this and point to the free quick variations and rule-based video editing.
- "Research" is reasoning over your own data — no web, competitor or market data (none is connected, and none is invented).
- The number check is deliberately strict: true but derived figures (e.g. "save R2 000" computed from old and new price) are dropped unless they appear in the product's offer text.
- "Previous approved creatives" are, for now, the latest saved designs and videos: formal approval arrives with Stage 12.
- The agent's video is always 15 s vertical from up to 10 ready clips; use the Video Studio for other lengths or formats.

## Stage 11 — Meta Marketing API integration ✅ (2026-12-20)
Built (`server/meta.ts`, `web/src/Meta.tsx`, migration 010; official Graph/Marketing API, v26.0 by default):
- **Connections are per business:**
  - An admin connects with Facebook, or sends the client a single-use **invite link** (7 days). The client signs in to Facebook and chooses what to share, with no AD Network Social Studio account needed.
  - Before the Facebook step, a consent page states exactly what is read and that nothing is published.
  - A connection is only ever used for its own business.
- **Verified before shown as connected:**
  - Code exchange, then a long-lived token.
  - `debug_token` must report the token as valid for this app, with `ads_read` granted.
  - `/me` must answer.
  - Refusals, wrong app, missing permission, forged, reused or expired links all connect nothing.
- **Tokens:** AES-256-GCM encrypted at rest (`TOKEN_ENCRYPTION_KEY`), `appsecret_proof` on every call, never sent to the browser. Meta's invalid-token error marks the connection "Expired — reconnect".
- **Permission monitoring:** granted permissions, expiry and last verification are shown; "Check now" re-verifies and refreshes the shared accounts.
- **Assets:** ad accounts, Facebook Pages and Instagram professional accounts shared by the connection; admins tick which the business uses, and only ticked accounts are read.
- **Actual data:**
  - Campaigns, then ad sets, then ads (drill-down) with status, objective and budgets.
  - Spend, reach, impressions, clicks, CTR, CPC, CPM, purchases, leads and ROAS for a chosen date range.
  - Read live from Meta, cached up to 5 minutes. Metrics Meta doesn't report show "—", never 0.
- **Disconnect** revokes the app's access at Meta and deletes the token and the account list. Meta's signed deauthorize and data-deletion callbacks are handled (HMAC-verified), with a deletion status page.
- New permission `meta:manage` (admin and owner) for connecting, choosing accounts and disconnecting; reading is `business:read`.
- Audit-logged: connected, client link created, accounts linked, disconnected, deauthorised and data deleted.
- `docs/META_SETUP.md`: Meta app setup, redirect and callback URLs, permissions, Standard vs Advanced access, business verification and App Review.

Verified: 71/71 API tests (10 new, fake Graph API):
- consent page and dialog URL;
- code and long-lived exchange;
- token stored encrypted and absent from every response;
- refused, wrong-app, missing-scope, forged and expired flows;
- client invite;
- isolation between businesses and workspaces;
- linking only the business's own assets;
- budget minor units (ZAR vs JPY);
- insights mapping, with null for unreported metrics;
- parent-id validation;
- token-invalid marking the connection expired;
- signed and forged deauthorize and data-deletion callbacks;
- disconnect revoking at Meta.

Also typecheck, build, and a browser run against a stubbed Graph API: client invite → consent page → callback → "Connected · verified by Meta" → tick an ad account → campaigns for the last 30 days → ad sets → ads → disconnect. No page errors.

Limits:
- **Not tested against the real Meta API.** It is unreachable from the build environment and needs your Meta app. The first real connection is the true test.
- **Clients' ad accounts need Meta approval first:** Advanced access, which means business verification and App Review. Until then, only people with a role on the Meta app can connect.
- **Tokens:** user tokens last about 60 days, then the business reconnects. System-user tokens are not supported yet.
- **Data:** live reads with a 5-minute cache. At most 100 objects per level and 1,000 shared assets. No history and no charts yet (added in Stage 13 on the Analytics page).

## Stage 12 — AI Meta campaign manager and approvals ✅ (2026-12-20)
Built (`server/campaigns.ts`, `web/src/Campaigns.tsx`, migration 011; changes in `meta.ts`, `designs.ts`, the design editor, the Meta page and the agent):
- **Campaign drafts**, blank or from a strategy:
  - Prefilled from the strategy: objective, first audience's ages and gender, placements, copy (primary texts, headlines, descriptions, CTA), and its posters and videos.
  - Prefilled from the business: the linked ad account, Page and Instagram account when there is exactly one of each.
  - Editable: special ad category, pixel, daily budget, schedule, countries, ages, gender, **real Meta interests** (looked up in Meta's interest list; the strategist's interests are suggestions to search), Advantage+ or manual placements (FB/IG feed, Stories, Reels), landing page, up to 6 ads.
  - Creatives: designs (the editor's new **Save for ads** stores the full-size image the server cannot render itself) and videos (their latest finished render).
- **Preview:** an approximate feed card per ad (Page, primary text cut at 125 characters, image or video, headline, description, button), labelled as approximate.
- **Recommendations:** the strategist's budget note (marked as an AI estimate) and a learning-phase calculator (50 × cost per result ÷ 7, the cost an assumption), plus rule-based tips. Nothing is presented as a result.
- **Validation before submission** (server-side, shown live):
  - Blocking: linked and active ad account and Page, `ads_management` granted, supported objective, pixel for sales and leads, budget, countries, ages, dates, https landing page, creatives ready with files present, text present, website CTAs only, special-category limits.
  - Warnings: truncation, stale ad image or render, aspect ratio vs placement, no end date, budget above the business's monthly budget, low budget.
- **Approvals enforced on the server** (`approvals` table, new permission `campaigns:approve` for admin and owner):
  - A request stores the exact Graph API payload and its SHA-256. It shows business, ad account, campaign, action, current settings (read from Meta) against proposed, budget impact and risks.
  - Approving must quote that fingerprint. Editing the draft cancels its pending request. The worker runs an approved request once (a duplicate job or retry sends nothing), re-checks the fingerprint, and for live changes stops if Meta no longer shows what was approved.
  - Covers: publish, daily budget, pause or start, ad set targeting (countries, ages, gender) and delete. Live changes are requested from the Meta Ads Manager table.
  - Everything is audit-logged: requested, approved, rejected, cancelled, executed, failed.
- **Publishing:** upload images and videos (thumbnail from FFmpeg, waits for Meta's processing), then the campaign **paused** with a campaign daily budget, then the ad set (exact audience), creatives and ads. Delivery starts only if the request said so, as the last call. A failure part-way leaves a paused campaign and says so.
- `ads_management` is now requested. The consent page says changes need approval. Older connections show "Read-only" until reconnected.
- The agent now prepares the campaign draft from its strategy and points to the approval step.

Verified: 77/77 API tests (6 new, fake Graph API):
- validation errors and warnings;
- unknown fields refused;
- interest search;
- the exact publish call sequence and parameters (budget minor units, targeting, story spec, image and video);
- editors cannot approve; a wrong fingerprint is refused; one decision only;
- a second run sends nothing;
- a tampered payload is not sent;
- editing cancels the request;
- an object in another ad account is refused;
- a change made on Meta after approval stops execution;
- budget, pause (rejected), targeting and delete flows;
- no publishing without `ads_management`;
- workspace isolation.

Also typecheck, build, and a browser run against a stubbed Graph API: client invite → link accounts → new campaign → validation errors → fill in, Meta interest search → open the poster and "Save for ads" → no blocking problems → request → approve → "Done on Meta: campaign, ad set, 1 ad, paused" → budget change from the Meta table → approval showing ZAR 250 → 300 (+ZAR 50 a day) → approve → done. No page errors.

Limits:
- **Not run against the real Marketing API**, which is unreachable from here. Field combinations follow Meta's v26 docs, and the first real publish is the true test (it is created paused).
- Needs `ads_management` with Advanced access (App Review) for clients' accounts.
- Not supported yet: daily budgets only (no lifetime budget), one ad set per campaign, website destinations only (no lead forms, apps, call or message buttons), and no custom or lookalike audiences, regions or cities.
- The preview is approximate (not Meta's `generatepreviews`).
- Approved changes run in the job worker (inside the server by default), usually within seconds of approval.
- **Cost:** no AI calls in this stage; the Meta API is free. Ad spend is whatever you approve.

## Stage 13 — Analytics and AI optimisation ✅ (2026-12-20)
Built (`server/analytics.ts`, `web/src/Analytics.tsx`, migration 012; small changes in `meta.ts`, `campaigns.ts`, `strategist.ts`, `creative.ts`):
- **Sync from Meta** (editors and admins; automatic once per visit when results are older than 6 hours):
  - Daily ad-level and account-level insights for the chosen period plus the period before, with Meta's cursor paging.
  - Age and gender breakdowns for the period.
  - Stored per business in `insight_daily` (row-level security like every business table). A re-sync replaces the window, so corrected numbers do not linger.
- **Analytics dashboard** (`/analytics`, also open to client logins for their own business):
  - Spend, impressions, daily reach, clicks, CTR, CPC, CPM, conversions, cost per result and ROAS (only where Meta reports purchase value), each against the previous equal period.
  - A daily chart of any metric, with a table view.
  - Campaign, ad set and ad comparisons. Our own published ads link to the design or video they came from.
  - Audience by age and gender, CSV export, and a printable client report.
- **Findings** are rule-based and computed from actual numbers only. Each shows its evidence. Ads under 1,000 impressions are left out.
  - Underperforming ads: spent at least twice the account's cost per result with no conversions, or CTR under half the median.
  - Strong ads: CTR or ROAS at least 1.5× the account.
  - Creative fatigue: CTR down 25 % or more, last 7 days against the 7 before, for ads running at least 14 days.
  - Budget efficiency: an ad set's share of spend against its share of results, a gap of 25 points or more.
  - Audience segments: poor or strong responders.
  - Missing conversion tracking.
- **Actions go through Approvals.** "Pause this ad" and "±20 % daily budget" create the same server-enforced approval requests as Stage 12. The approvals endpoint now accepts a percentage change (applied to the budget read from Meta) and ad-level pause, start and delete.
- **Optional AI analyst** (Claude): summarises results and findings for the client, up to 5 priorities each marked *actual* or *estimate*, and creative ideas. Cached for a day and logged with its cost.
- **Back to the Creative Studio:**
  - The best and worst ads of the last 30 days, with actual metrics, are added to the AI strategist's and AI creative concepts' briefs.
  - Fatigue and strong-ad findings link to the creative to edit or vary.

Verified:
- 82/82 API tests (5 new, fake Graph API):
  - paging and re-sync replacing rows;
  - totals and the previous period;
  - zero conversions for tracked ads instead of "not reported";
  - each finding type with its action;
  - percentage budget and ad-pause approval requests, and a budget change on an ad refused;
  - creative learnings;
  - workspace isolation;
  - the AI analyst answering 503 without a key.
- Typecheck, build, and a browser run against a stubbed Graph API: publish a campaign → Analytics syncs automatically → KPI tiles, chart, findings, tables with the creative link → "pause this ad" and "+20 % budget" requests appear on Approvals → print view. No page errors.

Limits:
- **Not run against the real Insights API**, which is unreachable from here.
- Meta reports in the ad account's time zone; the window is computed in UTC, so the edges can be off by a day.
- Reach over a period is not additive, so the dashboard shows average daily reach. Meta's de-duplicated period reach is on the Meta Ads Manager page.
- Frequency is not part of the fatigue check.
- Conversions are purchases plus leads from the Pixel or Conversions API. Other events are not counted.
- A sync reads at most 10,000 ad-day rows; enough for about 100 ads over 90 days.
- No scheduled background sync: results refresh when someone opens the page or presses Sync.
- **Cost:** the Meta API is free. The AI analyst is optional, at about US$0.02–0.05 a run with Claude Opus 5.5 (cached runs are free). Adding results to the strategist and creative briefs adds a few hundred input tokens, under US$0.002 a call.

## Stage 14 — Integration, security, performance and deployment ✅ (2026-12-20)
Built:
- **Security sweep tests** (`test/security.test.ts`). They run over every registered API route, so a route added later without protection fails the suite.
  - Every non-public route answers 401 without a session.
  - No GET route returns another workspace's business, product or design, whatever id it is given.
  - No write route changes another workspace's business.
  - Cookie flags, CSRF (non-JSON writes refused), CSP, HSTS, nosniff, hashed passwords and login throttling.
  - The built frontend contains no secret values.
- **Fix found by the sweep:** Fastify validated request bodies before the permission check, so anonymous requests got validation errors (400) instead of 401. Auth now runs first, before the body is even parsed.
- **Production start-up guards:** the server refuses to start in production with a database role that bypasses row-level security, or with a non-https `PUBLIC_URL`.
- **Deployment:**
  - `Dockerfile`: Ubuntu 24.04, FFmpeg, Node from nodejs.org checked by SHA-256, non-root user, health check.
  - `docker-compose.yml`: Postgres 16, app, separate worker, Caddy with automatic HTTPS.
  - `deploy/initdb.sh` creates the app's database role without superuser or BYPASSRLS.
  - `scripts/backup.sh` (database dump and files, 14-day retention) and `docs/DEPLOY.md` (install, settings, backups, restore, monitoring, updates, scaling).
- **Performance:**
  - `scripts/loadtest.ts` seeds 100 ads × 180 days of insights and loads the busiest reads.
  - The analytics fatigue query now reads only the 14 days it needs: the report went from 43 to 28 ms alone, and 105 to 152 req/s under load.
  - `PG_POOL_MAX` is configurable.

Verified:
- 87/87 tests, typecheck, build, `npm audit` (0 vulnerabilities).
- The browser integration run: account → business → Meta connect → campaign → approval → publish → analytics → findings → approval requests. No page errors.
- The Docker stack built and ran here over HTTPS (Caddy):
  - registration with Secure cookie and HSTS;
  - a video upload processed by the separate worker container (FFmpeg);
  - backup, restore into a fresh database and in place, with row-level security intact.
- Load test, 20 concurrent clients on 4 cores:
  - reads: 2,100–5,500 req/s, p95 ≤ 15 ms;
  - analytics report: 152 req/s, p95 168 ms (30 days); 84 req/s, p95 312 ms (90 days).

Limits:
- **Not deployed to a real server or domain.** HTTPS was checked with Caddy's local certificate.
- Inside this sandbox the image only builds with the sandbox's proxy certificate added. A normal server needs nothing extra.
- Model downloads inside the container were not run here.
- Not done:
  - email (password reset, invitations);
  - off-site backup upload;
  - centralised log or metrics service;
  - two-factor sign-in.
- Before going live with clients' ad accounts, Meta App Review and Business Verification are still needed (`docs/META_SETUP.md`).
- **Cost:** a 4 vCPU / 8 GB VPS at about US$25–60 a month. Everything else in the stack is free; AI and ad spend as described in earlier stages.

## AD Network Social Studio (after stage 14)
- **Three concepts:** one product gives three different posters, with free image scenes and automatic checks.
- **Posting:** Facebook Pages and Instagram through Meta's own API, with approval, scheduling and a calendar.
- **Studio interface:** new name, logo and light theme; side-by-side comparison of new or saved designs; History keeps every generated set (`generations` table) even when it was not saved.
- **Password reset:** a one-time emailed link (free with Gmail), or `npm run reset-link` on the server when email is not set up (`docs/DEPLOY.md`).
- **Registration control:** only the first account can sign up freely; everyone else joins through a one-time invitation from Settings > Members. Clients and removed people cannot start workspaces of their own. `OPEN_REGISTRATION=on` restores open sign-up.
- The database, container image and repository keep the name `adagency`, so existing installs upgrade without changes.

## Status
All 14 stages and the Social Studio upgrade are complete.
