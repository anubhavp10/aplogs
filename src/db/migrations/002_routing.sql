CREATE TABLE demo_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sources (
  session_id uuid NOT NULL REFERENCES demo_sessions,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> ''),
  PRIMARY KEY (session_id, id),
  UNIQUE (session_id, name)
);

CREATE TABLE destinations (
  session_id uuid NOT NULL REFERENCES demo_sessions,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  receiver text NOT NULL CHECK (receiver IN ('fulfillment', 'audit_log')),
  mode text NOT NULL DEFAULT 'healthy' CHECK (mode IN ('healthy', 'failing', 'slow', 'process_then_timeout')),
  CHECK (receiver = 'fulfillment' OR mode <> 'process_then_timeout'),
  PRIMARY KEY (session_id, id),
  UNIQUE (session_id, receiver)
);

CREATE TABLE subscriptions (
  session_id uuid NOT NULL,
  source_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  PRIMARY KEY (session_id, source_id, destination_id),
  FOREIGN KEY (session_id, source_id) REFERENCES sources,
  FOREIGN KEY (session_id, destination_id) REFERENCES destinations
);
