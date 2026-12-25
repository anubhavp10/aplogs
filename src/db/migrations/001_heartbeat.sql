CREATE TABLE IF NOT EXISTS worker_heartbeat (
  singleton boolean PRIMARY KEY CHECK (singleton),
  checked_in_at timestamptz NOT NULL
);
