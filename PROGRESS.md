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

## Next: Stage 4 — AI graphics
To be planned at approval: AI copy and layout suggestions via the Anthropic API (optional, pay per use), background removal (local open-source model preferred), optional AI image generation with costs stated first.

## Outstanding stages
4 AI graphics · 5 Media upload & jobs · 6 Timeline editor · 7 AI video editing · 8 Voice/music/subtitles · 9 Format export · 10 AI strategist & agent · 11 Meta API · 12 Campaign manager & approvals · 13 Analytics · 14 Hardening & deploy
