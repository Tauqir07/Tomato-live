CREATE TABLE IF NOT EXISTS users(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text NOT NULL,
  email text UNIQUE, password_hash text, capacity int NOT NULL DEFAULT 2,
  lat float8, lng float8);
CREATE TABLE IF NOT EXISTS orders(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users, restaurant_id uuid NOT NULL REFERENCES users,
  rider_id uuid REFERENCES users, status text NOT NULL DEFAULT 'PLACED',
  total int NOT NULL, items jsonb NOT NULL, paid boolean NOT NULL DEFAULT false,
  idem_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(customer_id, idem_key));
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id, status);
CREATE TABLE IF NOT EXISTS offers(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL REFERENCES users, status text NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS payment_events(id text PRIMARY KEY);
