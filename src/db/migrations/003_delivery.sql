CREATE TABLE events (
  session_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL,
  source_event_id text NOT NULL CHECK (btrim(source_event_id) <> '' AND octet_length(source_event_id) <= 255),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 262144),
  safe_headers jsonb NOT NULL DEFAULT '{}',
  order_id text CHECK (btrim(order_id) <> '' AND octet_length(order_id) <= 255),
  PRIMARY KEY (session_id, id),
  FOREIGN KEY (session_id, source_id) REFERENCES sources,
  UNIQUE (session_id, source_id, source_event_id),
  CHECK (jsonb_typeof(safe_headers) = 'object'
    AND safe_headers - ARRAY['content-type', 'user-agent'] = '{}'
    AND octet_length(safe_headers::text) <= 4096)
);

CREATE INDEX events_by_receipt ON events (session_id, received_at DESC, id);

CREATE TABLE deliveries (
  session_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'retrying', 'in_flight', 'acknowledged', 'failed')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  next_attempt_at timestamptz DEFAULT now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, id),
  FOREIGN KEY (session_id, event_id) REFERENCES events,
  FOREIGN KEY (session_id, destination_id) REFERENCES destinations,
  UNIQUE (session_id, event_id, destination_id),
  UNIQUE (session_id, destination_id, id),
  CHECK ((state IN ('pending', 'retrying')) = (next_attempt_at IS NOT NULL)),
  CHECK ((state = 'in_flight') = (lease_token IS NOT NULL)),
  CHECK ((state = 'in_flight') = (lease_expires_at IS NOT NULL))
);

CREATE INDEX deliveries_due ON deliveries (next_attempt_at, id)
  WHERE state IN ('pending', 'retrying');
CREATE INDEX deliveries_destination_due ON deliveries (session_id, destination_id, next_attempt_at, id)
  WHERE state IN ('pending', 'retrying');
CREATE INDEX deliveries_expired ON deliveries (lease_expires_at, id)
  WHERE state = 'in_flight';
CREATE INDEX deliveries_inbox ON deliveries (session_id, destination_id, state, updated_at DESC, id);

CREATE TABLE attempts (
  session_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation >= 0),
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  lease_token uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('acknowledged', 'http_error', 'network_error', 'unknown')),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  duration_ms integer CHECK (duration_ms >= 0),
  error_code text,
  response_preview text CHECK (octet_length(response_preview) <= 4096),
  next_attempt_at timestamptz,
  PRIMARY KEY (session_id, delivery_id, generation, attempt_number),
  FOREIGN KEY (session_id, delivery_id) REFERENCES deliveries,
  CHECK ((outcome IS NULL) = (finished_at IS NULL)),
  CHECK (finished_at >= started_at),
  CHECK (CASE
    WHEN outcome = 'acknowledged' THEN http_status IS NOT NULL AND http_status BETWEEN 200 AND 299
    WHEN outcome = 'http_error' THEN http_status IS NOT NULL AND http_status NOT BETWEEN 200 AND 299
    ELSE http_status IS NULL
  END)
);

CREATE UNIQUE INDEX attempts_one_open ON attempts (session_id, delivery_id)
  WHERE finished_at IS NULL;
