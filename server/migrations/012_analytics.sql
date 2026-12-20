-- Stage 13: actual daily performance copied from the Meta Insights API, per business.
CREATE TABLE insight_daily (
  org_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id    uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  account_id     text NOT NULL,             -- the ad account id as Meta lists it (act_…)
  level          text NOT NULL CHECK (level IN ('account','ad')),
  object_id      text NOT NULL,
  object_name    text,
  campaign_id    text, campaign_name text,
  adset_id       text, adset_name text,
  date           date NOT NULL,
  spend          numeric NOT NULL DEFAULT 0,
  impressions    bigint NOT NULL DEFAULT 0,
  reach          bigint,                    -- daily reach; not additive across days or ads
  clicks         bigint NOT NULL DEFAULT 0,
  purchases      numeric, leads numeric, purchase_value numeric,
  fetched_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, level, object_id, date)
);
CREATE INDEX insight_daily_acct_idx ON insight_daily(business_id, account_id, date);

CREATE TABLE analytics_syncs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  account_id  text NOT NULL,
  since       date NOT NULL,
  until       date NOT NULL,
  rows        int NOT NULL,
  breakdowns  jsonb NOT NULL DEFAULT '[]',
  synced_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  synced_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX analytics_syncs_idx ON analytics_syncs(business_id, account_id, synced_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['insight_daily','analytics_syncs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
      WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))$p$, t);
  END LOOP;
END $$;
