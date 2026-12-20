-- Stage 12: campaign drafts, the approvals that gate every change sent to Meta, and full-size ad images of designs.

-- A design's full-size image as exported from the editor (content-addressed, so a key pins the exact bytes).
ALTER TABLE designs ADD COLUMN ad_image_key text, ADD COLUMN ad_image_at timestamptz;

CREATE TABLE campaign_drafts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  strategy_id      uuid REFERENCES strategies(id) ON DELETE SET NULL,
  name             text NOT NULL,
  spec             jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  meta_campaign_id text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaign_drafts_business_idx ON campaign_drafts(business_id, updated_at DESC);

-- payload = the exact Meta calls to make; payload_hash = what the approver approved. Nothing else is ever executed.
CREATE TABLE approvals (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  draft_id     uuid REFERENCES campaign_drafts(id) ON DELETE SET NULL,
  kind         text NOT NULL CHECK (kind IN ('publish','status','budget','targeting','delete')),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled','executing','done','failed')),
  summary      jsonb NOT NULL,
  payload      jsonb NOT NULL,
  payload_hash text NOT NULL,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at   timestamptz,
  note         text,
  result       jsonb,
  error        text,
  executed_at  timestamptz
);
CREATE INDEX approvals_business_idx ON approvals(business_id, requested_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['campaign_drafts','approvals'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
      WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))$p$, t);
  END LOOP;
END $$;
