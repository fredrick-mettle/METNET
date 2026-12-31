-- METNET hotspot schema (PostgreSQL / Supabase).
-- Row Level Security is enabled on every table with no public policies, so the
-- Supabase REST API (anon / authenticated keys) cannot read or write any data.
-- The server connects with DATABASE_URL (table owner), which bypasses RLS.

CREATE TABLE IF NOT EXISTS plans (
  id               text PRIMARY KEY,
  name             text NOT NULL,
  description      text NOT NULL DEFAULT '',
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  price_pesewas    integer NOT NULL CHECK (price_pesewas > 0),
  active           boolean NOT NULL DEFAULT true,
  sort_order       integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vouchers (
  id                   bigserial PRIMARY KEY,
  code                 text NOT NULL UNIQUE,
  plan_id              text NOT NULL REFERENCES plans(id),
  transaction_ref      text UNIQUE,
  duration_minutes     integer NOT NULL,
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_mac             text,
  last_ip              text,
  router_authorized_at timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vouchers_expires ON vouchers (expires_at);

CREATE TABLE IF NOT EXISTS transactions (
  id                bigserial PRIMARY KEY,
  reference         text NOT NULL UNIQUE,
  plan_id           text NOT NULL REFERENCES plans(id),
  phone             text NOT NULL,
  email             text,
  mac               text NOT NULL,
  ip                text NOT NULL,
  ap                text,
  ssid              text,
  radio_id          text,
  link_login        text,
  link_orig         text,
  amount_pesewas    integer NOT NULL,
  currency          text NOT NULL DEFAULT 'GHS',
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failed')),
  paystack_status   text,
  access_code       text,
  authorization_url text,
  voucher_id        bigint REFERENCES vouchers(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  paid_at           timestamptz
);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions (status);
CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions (created_at DESC);

-- Work queue for router logins. The web app enqueues; the relay on the
-- network that can reach the router claims and completes jobs.
CREATE TABLE IF NOT EXISTS router_jobs (
  id               bigserial PRIMARY KEY,
  voucher_id       bigint NOT NULL REFERENCES vouchers(id),
  mac              text NOT NULL,
  ip               text NOT NULL,
  ap               text,
  ssid             text,
  radio_id         text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS idx_router_jobs_queue ON router_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS idx_router_jobs_voucher ON router_jobs (voucher_id);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions (expires_at);

-- Fixed-window counters shared by every serverless instance.
CREATE TABLE IF NOT EXISTS rate_limits (
  key          text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL
);

INSERT INTO plans (id, name, description, duration_minutes, price_pesewas, active, sort_order) VALUES
  ('1h',  '1 Hour',   'Quick Browse',  60,     200,   true, 1),
  ('3h',  '3 Hours',  'Short Session', 180,    500,   true, 2),
  ('24h', '24 Hours', 'Daily Pass',    1440,   1000,  true, 3),
  ('7d',  '7 Days',   'Weekly Pass',   10080,  4000,  true, 4),
  ('30d', '30 Days',  'Monthly Pass',  43200,  12000, true, 5)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE router_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
