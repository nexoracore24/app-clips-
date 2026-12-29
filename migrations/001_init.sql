CREATE TABLE artists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  origin text NOT NULL CHECK (origin IN ('manual','ai')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('proposed','active','archived')),
  name text NOT NULL,
  approval_mode text NOT NULL DEFAULT 'manual' CHECK (approval_mode IN ('manual','auto')),
  timezone text NOT NULL DEFAULT 'UTC',
  identity jsonb NOT NULL DEFAULT '{}',
  playbook jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Cada cambio de identidad guarda la versión anterior: la identidad original nunca se pierde.
CREATE TABLE artist_revisions (
  id bigserial PRIMARY KEY,
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  name text NOT NULL, identity jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('photo','reference','logo','cover','video','audio')),
  title text NOT NULL DEFAULT '',
  file text NOT NULL, mime text NOT NULL, bytes bigint NOT NULL,
  width int, height int, duration_ms int, poster text,
  ai_generated boolean NOT NULL DEFAULT true,
  derived_from uuid REFERENCES assets ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON assets (artist_id, created_at DESC);
CREATE TABLE songs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  title text NOT NULL, notes text NOT NULL DEFAULT '', release_date date,
  audio_asset_id uuid REFERENCES assets ON DELETE SET NULL,
  cover_asset_id uuid REFERENCES assets ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE social_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  platform text NOT NULL, external_id text NOT NULL, username text NOT NULL,
  access_token_enc text, refresh_token_enc text,
  access_expires_at timestamptz, refresh_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','needs_reauth','disconnected')),
  status_detail text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, external_id)
);
CREATE TABLE oauth_states (
  state text PRIMARY KEY, platform text NOT NULL,
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  candidates_enc text, expires_at timestamptz NOT NULL
);
CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  name text NOT NULL, goal text NOT NULL DEFAULT '', starts_on date, ends_on date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  campaign_id uuid REFERENCES campaigns ON DELETE SET NULL,
  song_id uuid REFERENCES songs ON DELETE SET NULL,
  brief text NOT NULL DEFAULT '', created_by text NOT NULL CHECK (created_by IN ('user','ai')),
  ai_label boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE post_assets (
  post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets ON DELETE RESTRICT,
  position int NOT NULL, PRIMARY KEY (post_id, position)
);
-- Un destino = una publicación concreta en una cuenta concreta, con su propio texto, hora y estado.
CREATE TABLE post_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES posts ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES social_accounts ON DELETE CASCADE,
  format text NOT NULL, title text NOT NULL DEFAULT '', caption text NOT NULL DEFAULT '',
  hashtags text[] NOT NULL DEFAULT '{}', options jsonb NOT NULL DEFAULT '{}',
  scheduled_at timestamptz,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN
    ('draft','pending_approval','scheduled','publishing','awaiting_user','published','failed','uncertain','canceled')),
  approved_at timestamptz,
  state jsonb NOT NULL DEFAULT '{}',
  external_id text, external_url text, published_at timestamptz,
  error_code text, error_message text, error_hint text,
  metrics_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (post_id, account_id, format)
);
CREATE INDEX ON post_targets (status, scheduled_at);
CREATE TABLE target_events (
  id bigserial PRIMARY KEY,
  target_id uuid NOT NULL REFERENCES post_targets ON DELETE CASCADE,
  level text NOT NULL, event text NOT NULL, detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON target_events (target_id, id);
CREATE TABLE jobs (
  id bigserial PRIMARY KEY, type text NOT NULL, payload jsonb NOT NULL, dedupe_key text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','dead')),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 6, waits int NOT NULL DEFAULT 0,
  locked_by text, locked_until timestamptz, last_error text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON jobs (status, run_at);
CREATE UNIQUE INDEX jobs_dedupe ON jobs (dedupe_key) WHERE status IN ('queued','running');
-- NULL significa "la red no da este dato". Nunca se rellena con cero.
CREATE TABLE metric_snapshots (
  id bigserial PRIMARY KEY,
  target_id uuid NOT NULL REFERENCES post_targets ON DELETE CASCADE,
  captured_at timestamptz NOT NULL DEFAULT now(),
  views bigint, reach bigint, likes bigint, comments bigint, shares bigint, saves bigint,
  avg_watch_ms bigint, retention_pct real, raw jsonb NOT NULL
);
CREATE INDEX ON metric_snapshots (target_id, captured_at DESC);
CREATE TABLE account_snapshots (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES social_accounts ON DELETE CASCADE,
  captured_at timestamptz NOT NULL DEFAULT now(), followers bigint, raw jsonb NOT NULL
);
CREATE INDEX ON account_snapshots (account_id, captured_at DESC);
CREATE TABLE recommendations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  title text NOT NULL, evidence text NOT NULL, rule text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','applied','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE notifications (
  id bigserial PRIMARY KEY, level text NOT NULL, title text NOT NULL, body text NOT NULL DEFAULT '',
  target_id uuid REFERENCES post_targets ON DELETE CASCADE,
  account_id uuid REFERENCES social_accounts ON DELETE CASCADE,
  read_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
