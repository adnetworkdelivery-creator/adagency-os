-- Stage 8: local speech (voiceover, subtitles) and the transcript cache.
ALTER TABLE media ADD COLUMN transcripts jsonb NOT NULL DEFAULT '{}'; -- {"<language or auto>": {language, segments:[{start,end,text}]}}

CREATE TABLE speech_tasks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('voiceover','transcribe')),
  input       jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','working','ready','failed')),
  error       text,
  result      jsonb,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
ALTER TABLE speech_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE speech_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON speech_tasks
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id))
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid AND app_business_visible(business_id));
