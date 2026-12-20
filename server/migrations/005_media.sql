-- Stage 5: video/audio media library and a Postgres job queue processed by an FFmpeg worker.

CREATE TABLE media (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id   uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('video','audio')),
  purpose       text NOT NULL CHECK (purpose IN ('clip','product_demo','testimonial','music','voiceover','sound_effect','other')),
  title         text NOT NULL,
  filename      text NOT NULL,
  mime          text NOT NULL,
  size_bytes    bigint NOT NULL,
  sha256        text NOT NULL,
  storage_key   text NOT NULL,
  status        text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','ready','failed')),
  error         text,
  duration_s    numeric(10,3),
  width         integer,
  height        integer,
  fps           numeric(7,3),
  has_audio     boolean NOT NULL DEFAULT false,
  probe         jsonb NOT NULL DEFAULT '{}',   -- codec summary
  scenes        jsonb,                          -- detected cut times in seconds
  peaks         jsonb,                          -- audio waveform, 0..1 per bucket
  poster_key    text,
  proxy_key     text,
  -- audio rights: music and sound effects must be user-owned, licensed or royalty-free
  licence       text CHECK (licence IN ('own','licensed','royalty_free')),
  licence_note  text,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (purpose NOT IN ('music','sound_effect') OR licence IS NOT NULL)
);
CREATE INDEX media_business_idx ON media(business_id, created_at DESC);
CREATE INDEX media_key_idx ON media(org_id, storage_key);

ALTER TABLE media ENABLE ROW LEVEL SECURITY;
ALTER TABLE media FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON media
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));

-- System queue: read only by the worker (never exposed through the API); job results land on tenant rows.
CREATE TABLE jobs (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  payload     jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  attempts    integer NOT NULL DEFAULT 0,
  run_after   timestamptz NOT NULL DEFAULT now(),
  locked_at   timestamptz,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_queue_idx ON jobs(run_after) WHERE status = 'queued';
