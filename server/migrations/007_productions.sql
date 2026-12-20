-- Stage 7: footage analysis cache and AI automatic video productions.
ALTER TABLE media ADD COLUMN analysis jsonb; -- shots, dead time, silences (video) or beats (audio); computed on first use

CREATE TABLE video_productions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  request     jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','working','ready','failed')),
  stage       text,                 -- progress message shown while working
  error       text,
  notes       jsonb NOT NULL DEFAULT '[]',
  versions    jsonb NOT NULL DEFAULT '[]', -- [{videoId, style, name, rationale}]
  planner     text,                 -- 'ai' or 'rules'
  cost_usd    numeric(10,4) NOT NULL DEFAULT 0,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX video_productions_business_idx ON video_productions(business_id, created_at DESC);
ALTER TABLE video_productions ENABLE ROW LEVEL SECURITY;
ALTER TABLE video_productions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON video_productions
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
