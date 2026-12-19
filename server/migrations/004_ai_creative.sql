-- Stage 4: background-removed product cut-outs (derived assets) and a log of AI requests
-- (cost transparency + cache so the same brief is never paid for twice).

ALTER TABLE assets DROP CONSTRAINT assets_kind_check;
ALTER TABLE assets ADD CONSTRAINT assets_kind_check CHECK (kind IN ('logo','product_image','image','cutout'));
ALTER TABLE assets ADD COLUMN source_asset_id uuid REFERENCES assets(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX assets_cutout_source_idx ON assets(source_asset_id) WHERE kind = 'cutout';

CREATE TABLE ai_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id   uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind          text NOT NULL,
  cache_key     text NOT NULL,
  model         text NOT NULL,
  input_tokens  integer NOT NULL,
  output_tokens integer NOT NULL,
  cost_usd      numeric(10,4) NOT NULL,
  result        jsonb NOT NULL,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_requests_cache_idx ON ai_requests(org_id, cache_key, created_at DESC);
ALTER TABLE ai_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_requests
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
