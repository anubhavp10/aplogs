CREATE TABLE demo_request_windows (
  bucket text PRIMARY KEY,
  resets_at timestamptz NOT NULL,
  used integer NOT NULL CHECK (used > 0)
);

CREATE INDEX demo_request_expiry ON demo_request_windows (resets_at);

ALTER TABLE demo_sessions
  ADD COLUMN accepted_events integer NOT NULL DEFAULT 0,
  ADD COLUMN payload_bytes bigint NOT NULL DEFAULT 0;

UPDATE demo_sessions s SET accepted_events = usage.events, payload_bytes = usage.bytes
FROM (
  SELECT session_id, count(*) AS events, sum(octet_length(body)) AS bytes
  FROM events GROUP BY session_id
) usage WHERE s.id = usage.session_id;
