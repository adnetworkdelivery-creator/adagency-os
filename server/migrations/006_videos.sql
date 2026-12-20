-- Stage 6: editable video projects (multi-track timeline document) and their FFmpeg renders.
CREATE TABLE videos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name        text NOT NULL,
  document    jsonb NOT NULL,
  version     integer NOT NULL DEFAULT 1,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX videos_business_idx ON videos(business_id, updated_at DESC);

CREATE TABLE video_renders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  video_id    uuid NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  document    jsonb NOT NULL,       -- exact snapshot that was rendered
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','rendering','ready','failed')),
  progress    real NOT NULL DEFAULT 0,
  error       text,
  duration_s  numeric(10,3) NOT NULL,
  width       integer NOT NULL,
  height      integer NOT NULL,
  size_bytes  bigint,
  storage_key text,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX video_renders_video_idx ON video_renders(video_id, created_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['videos','video_renders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
      WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))$p$, t);
  END LOOP;
END $$;
