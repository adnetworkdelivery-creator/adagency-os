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

## Next: Stage 3 — Graphic Design Engine & editable poster editor
Plan: `designs` table (business-scoped, RLS) storing a layer JSON document; canvas editor (Konva or Fabric — chosen at Stage 3) with text, images, shapes, price tags, logo, layers, alignment, undo/redo; brand + product auto-fill from the active business; PNG/JPG export at full resolution. Templates as layer JSON, no AI calls yet (AI comes in Stage 4).

## Outstanding stages
4 AI graphics · 5 Media upload & jobs · 6 Timeline editor · 7 AI video editing · 8 Voice/music/subtitles · 9 Format export · 10 AI strategist & agent · 11 Meta API · 12 Campaign manager & approvals · 13 Analytics · 14 Hardening & deploy
