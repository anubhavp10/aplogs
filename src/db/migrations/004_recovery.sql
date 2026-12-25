CREATE TABLE recovery_runs (
  session_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  destination_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, destination_id, id),
  FOREIGN KEY (session_id, destination_id) REFERENCES destinations,
  UNIQUE (session_id, idempotency_key)
);

CREATE INDEX recovery_runs_recent ON recovery_runs (session_id, created_at DESC);

CREATE TABLE recovery_items (
  session_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  run_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  selected_version bigint NOT NULL CHECK (selected_version >= 0),
  generation integer NOT NULL CHECK (generation > 0),
  result text CHECK (result IN ('acknowledged', 'failed')),
  finished_at timestamptz,
  PRIMARY KEY (session_id, destination_id, run_id, delivery_id),
  FOREIGN KEY (session_id, destination_id, run_id) REFERENCES recovery_runs,
  FOREIGN KEY (session_id, destination_id, delivery_id) REFERENCES deliveries (session_id, destination_id, id),
  UNIQUE (session_id, delivery_id, generation),
  CHECK ((result IS NULL) = (finished_at IS NULL))
);

CREATE TABLE demo_fulfillments (
  session_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (session_id, id),
  FOREIGN KEY (session_id, delivery_id) REFERENCES deliveries,
  UNIQUE (session_id, delivery_id)
);
