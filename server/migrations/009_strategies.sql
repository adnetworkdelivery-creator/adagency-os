-- Stage 10: AI marketing strategies (strategist + central agent). Each row is one plan for one business.
CREATE TABLE strategies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  product_id  uuid REFERENCES products(id) ON DELETE SET NULL,
  instruction text NOT NULL DEFAULT '',
  plan        jsonb NOT NULL,                -- sanitised strategy (see server/strategist.ts)
  outputs     jsonb NOT NULL DEFAULT '{"designIds":[],"productionIds":[]}', -- creatives the agent made from it
  model       text NOT NULL,
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX strategies_business_idx ON strategies(business_id, created_at DESC);
ALTER TABLE strategies ENABLE ROW LEVEL SECURITY;
ALTER TABLE strategies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON strategies
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
