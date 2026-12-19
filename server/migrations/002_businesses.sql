-- Stage 2: businesses (clients), brand profiles, products/services, uploaded assets, client access.
-- RLS: rows are visible only inside the active workspace (app.org_id) AND, for client users,
-- only for the businesses granted to them (app.business_ids = '*' for everyone else).

ALTER TABLE memberships DROP CONSTRAINT memberships_role_check;
ALTER TABLE memberships ADD CONSTRAINT memberships_role_check CHECK (role IN ('owner','admin','editor','viewer','client'));

CREATE FUNCTION app_business_visible(bid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.business_ids', true), '') = '*'
      OR bid::text = ANY (string_to_array(current_setting('app.business_ids', true), ','))
$$;

CREATE TABLE businesses (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name           text NOT NULL,
  industry       text NOT NULL DEFAULT '',
  description    text NOT NULL DEFAULT '',
  website        text NOT NULL DEFAULT '',
  phone          text NOT NULL DEFAULT '',
  email          text NOT NULL DEFAULT '',
  address        text NOT NULL DEFAULT '',
  currency       char(3) NOT NULL DEFAULT 'USD',
  logo_asset_id  uuid,
  brand          jsonb NOT NULL DEFAULT '{}',   -- colours, fonts, voice, tagline, style
  ad_preferences jsonb NOT NULL DEFAULT '{}',   -- objective, audience, platforms, tone, notes
  archived_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX businesses_org_idx ON businesses(org_id, name);

CREATE TABLE assets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('logo','product_image','image')),
  filename    text NOT NULL,
  mime        text NOT NULL,
  size_bytes  integer NOT NULL,
  sha256      text NOT NULL,
  storage_key text NOT NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX assets_business_idx ON assets(business_id, created_at DESC);
ALTER TABLE businesses ADD FOREIGN KEY (logo_asset_id) REFERENCES assets(id) ON DELETE SET NULL;

CREATE TABLE products (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind             text NOT NULL DEFAULT 'product' CHECK (kind IN ('product','service')),
  name             text NOT NULL,
  description      text NOT NULL DEFAULT '',
  category         text NOT NULL DEFAULT '',
  sku              text NOT NULL DEFAULT '',
  price            numeric(12,2) CHECK (price >= 0),
  compare_at_price numeric(12,2) CHECK (compare_at_price >= 0),  -- original price when on promotion
  offer            text NOT NULL DEFAULT '',                       -- e.g. "20% off this weekend"
  image_asset_id   uuid REFERENCES assets(id) ON DELETE SET NULL,
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_business_idx ON products(business_id, name);

-- Which businesses a 'client' member may see.
CREATE TABLE member_businesses (
  org_id      uuid NOT NULL,
  user_id     uuid NOT NULL,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, user_id, business_id),
  FOREIGN KEY (org_id, user_id) REFERENCES memberships(org_id, user_id) ON DELETE CASCADE
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['businesses','assets','products','member_businesses'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

CREATE POLICY tenant_isolation ON businesses
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(id));
CREATE POLICY tenant_isolation ON assets
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
CREATE POLICY tenant_isolation ON products
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
CREATE POLICY tenant_isolation ON member_businesses
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
