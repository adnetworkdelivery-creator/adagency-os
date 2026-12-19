-- Stage 3: editable layer-based designs (posters, ads, banners). The document is layer JSON, never a flattened image.
CREATE TABLE designs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id  uuid REFERENCES products(id) ON DELETE SET NULL,
  name        text NOT NULL,
  width       integer NOT NULL CHECK (width BETWEEN 100 AND 8000),
  height      integer NOT NULL CHECK (height BETWEEN 100 AND 8000),
  document    jsonb NOT NULL,
  thumbnail   text,                         -- small JPEG data URL for lists
  version     integer NOT NULL DEFAULT 1,   -- optimistic concurrency: saves must name the version they edited
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX designs_business_idx ON designs(business_id, updated_at DESC);

ALTER TABLE designs ENABLE ROW LEVEL SECURITY;
ALTER TABLE designs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON designs
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
