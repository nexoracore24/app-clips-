-- Música: una canción puede empezar como borrador escrito (letra por partes) y grabarse después.
ALTER TABLE songs ADD COLUMN origin text NOT NULL DEFAULT 'upload' CHECK (origin IN ('upload','ai')),
  ADD COLUMN brief text NOT NULL DEFAULT '', ADD COLUMN style text NOT NULL DEFAULT '',
  ADD COLUMN sections jsonb NOT NULL DEFAULT '[]', -- [{name, seconds, lines:[], styles:[]}]
  ADD COLUMN target_seconds int NOT NULL DEFAULT 150, ADD COLUMN instrumental boolean NOT NULL DEFAULT false,
  ADD COLUMN writing text NOT NULL DEFAULT 'none' CHECK (writing IN ('none','working','failed')), ADD COLUMN writing_error text,
  ADD COLUMN isrc text, ADD COLUMN track_no int, ADD COLUMN production_id uuid;

-- Cada grabación pagada de una canción. Solo la aprobada pasa a ser su audio.
CREATE TABLE song_takes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  song_id uuid NOT NULL REFERENCES songs ON DELETE CASCADE,
  provider text NOT NULL, model text NOT NULL, seconds int NOT NULL, usd real,
  spec jsonb NOT NULL, -- letra y estilo con los que se grabó
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','review','approved','rejected','failed')),
  asset_id uuid REFERENCES assets ON DELETE SET NULL, words jsonb,
  calls int NOT NULL DEFAULT 0, state jsonb NOT NULL DEFAULT '{}', error_message text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON song_takes (song_id, created_at DESC);

CREATE TABLE releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  title text NOT NULL, kind text NOT NULL DEFAULT 'single' CHECK (kind IN ('single','ep','album')),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','released')),
  release_date date, upc text, links jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON releases (artist_id, release_date DESC);
ALTER TABLE songs ADD COLUMN release_id uuid REFERENCES releases ON DELETE SET NULL;

-- Una producción encadena pasos ya existentes. Todo lo que crea lleva su id: si se repite un paso, lo encuentra en vez de duplicarlo.
CREATE TABLE productions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('release','photo')),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','waiting','done','canceled')),
  step text NOT NULL, config jsonb NOT NULL, data jsonb NOT NULL DEFAULT '{}',
  ask jsonb, -- {code, text, link, skip, watch}: qué se necesita de la persona
  budget_usd real NOT NULL, spent_usd real NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE INDEX ON productions (artist_id, created_at DESC);
CREATE TABLE production_events (
  id bigserial PRIMARY KEY, production_id uuid NOT NULL REFERENCES productions ON DELETE CASCADE,
  step text NOT NULL, text text NOT NULL, usd real, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON production_events (production_id, id);
CREATE TABLE autopilots (
  artist_id uuid PRIMARY KEY REFERENCES artists ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false, every_days int NOT NULL DEFAULT 14, config jsonb NOT NULL,
  budget_usd real NOT NULL, monthly_usd real NOT NULL, next_run_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE image_collections ADD COLUMN production_id uuid;
ALTER TABLE videoclips ADD COLUMN production_id uuid;
ALTER TABLE shorts ADD COLUMN production_id uuid;
CREATE INDEX ON songs (production_id) WHERE production_id IS NOT NULL;
CREATE INDEX ON image_collections (production_id) WHERE production_id IS NOT NULL;
CREATE INDEX ON videoclips (production_id) WHERE production_id IS NOT NULL;
CREATE INDEX ON shorts (production_id) WHERE production_id IS NOT NULL;

CREATE TABLE heartbeats (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
