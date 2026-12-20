-- Stage 11: Meta Marketing API connections. One connection per business, authorised by whoever owns the assets.

-- No RLS: looked up by its unguessable state (only a hash is stored) when Meta redirects back, before any session exists.
CREATE TABLE meta_auth_requests (
  state_hash  text PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  via         text NOT NULL CHECK (via IN ('staff','client')),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meta_connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id      uuid NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
  meta_user_id     text NOT NULL,
  meta_user_name   text NOT NULL DEFAULT '',
  token_enc        text,                      -- AES-256-GCM; NULL once revoked
  token_expires_at timestamptz,               -- NULL = Meta reports no expiry
  scopes           text[] NOT NULL DEFAULT '{}',
  status           text NOT NULL CHECK (status IN ('active','expired','revoked','error')),
  last_error       text,
  last_checked_at  timestamptz NOT NULL DEFAULT now(),
  connected_via    text NOT NULL CHECK (connected_via IN ('staff','client')),
  connected_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE meta_assets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('ad_account','page','instagram')),
  meta_id     text NOT NULL,
  name        text NOT NULL DEFAULT '',
  details     jsonb NOT NULL DEFAULT '{}',
  linked      boolean NOT NULL DEFAULT false,   -- chosen for this business; only linked assets are used
  available   boolean NOT NULL DEFAULT true,    -- still visible to the connection at the last check
  UNIQUE (business_id, type, meta_id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['meta_connections','meta_assets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
      WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))$p$, t);
  END LOOP;
END $$;

-- No RLS and no secrets: which workspaces to clean up when Meta reports a deauthorisation or data-deletion request.
CREATE TABLE meta_user_orgs (
  meta_user_id text NOT NULL,
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  PRIMARY KEY (meta_user_id, org_id)
);
CREATE TABLE meta_deletions (
  code       text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
