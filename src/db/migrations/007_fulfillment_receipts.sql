CREATE TABLE demo_fulfillment_receipts (
  session_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  generation integer NOT NULL,
  attempt_number integer NOT NULL,
  action text NOT NULL CHECK (action IN ('created', 'reused')),
  PRIMARY KEY (session_id, delivery_id, generation, attempt_number),
  FOREIGN KEY (session_id, delivery_id) REFERENCES demo_fulfillments (session_id, delivery_id),
  FOREIGN KEY (session_id, delivery_id, generation, attempt_number) REFERENCES attempts
);

CREATE UNIQUE INDEX demo_fulfillment_one_creator
  ON demo_fulfillment_receipts (session_id, delivery_id) WHERE action = 'created';
