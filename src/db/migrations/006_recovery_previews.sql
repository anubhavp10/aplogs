CREATE TABLE recovery_previews (
  session_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL,
  versions jsonb NOT NULL CHECK (jsonb_typeof(versions) = 'object'),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
  confirmed_ids uuid[],
  run_id uuid,
  PRIMARY KEY (session_id, id),
  FOREIGN KEY (session_id, destination_id) REFERENCES destinations,
  FOREIGN KEY (session_id, destination_id, run_id) REFERENCES recovery_runs,
  CHECK ((confirmed_ids IS NULL) = (run_id IS NULL))
);

CREATE INDEX recovery_previews_expiry ON recovery_previews (session_id, expires_at)
  WHERE run_id IS NULL;
