ALTER TABLE songs ADD COLUMN lyrics text NOT NULL DEFAULT '',
  ADD COLUMN lyric_lines jsonb, -- [{start,end,text,words:[{text,start,end}]}] en segundos, solo si están sincronizadas de verdad
  ADD COLUMN voice jsonb, -- {assetId, offsetMs, match, ranges:[[inicio,fin]]}: dónde se canta y cuánto hay que mover la pista de voz para que cuadre
  ADD COLUMN voice_status text NOT NULL DEFAULT 'none' CHECK (voice_status IN ('none','working','ready','failed')),
  ADD COLUMN voice_error text, ADD COLUMN voice_state jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN vocals_asset_id uuid REFERENCES assets ON DELETE SET NULL,
  ADD COLUMN analysis jsonb, ADD COLUMN analysis_asset_id uuid;

CREATE TABLE videoclips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  song_id uuid NOT NULL REFERENCES songs,
  title text NOT NULL, concept text NOT NULL DEFAULT '',
  format text NOT NULL DEFAULT '16:9' CHECK (format IN ('16:9','9:16')),
  settings jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'preparing' CHECK (status IN ('preparing','editing','failed')),
  error_message text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON videoclips (artist_id, created_at DESC);

-- Las escenas cubren la canción entera, sin huecos: el final de una es el principio de la siguiente.
CREATE TABLE video_scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clip_id uuid NOT NULL REFERENCES videoclips ON DELETE CASCADE,
  start_ms int NOT NULL, end_ms int NOT NULL, CHECK (end_ms > start_ms),
  mode text NOT NULL DEFAULT 'camera' CHECK (mode IN ('camera','animate','lipsync','footage')),
  shot text NOT NULL, description text NOT NULL DEFAULT '', motion text NOT NULL DEFAULT 'push_in',
  transition text NOT NULL DEFAULT 'cut' CHECK (transition IN ('cut','fade','flash')),
  image_asset_id uuid REFERENCES assets ON DELETE SET NULL,
  image_generation_id uuid REFERENCES image_generations ON DELETE SET NULL,
  footage_asset_id uuid REFERENCES assets ON DELETE SET NULL, footage_offset_ms int NOT NULL DEFAULT 0
);
CREATE INDEX ON video_scenes (clip_id, start_ms);
CREATE INDEX ON video_scenes (image_generation_id);

CREATE TABLE video_takes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scene_id uuid REFERENCES video_scenes ON DELETE SET NULL, -- la toma pagada sobrevive a los cambios de guion
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  mode text NOT NULL, spec jsonb NOT NULL, prompt text NOT NULL DEFAULT '',
  provider text NOT NULL, model text NOT NULL, seconds real NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','review','approved','rejected','failed','canceled')),
  asset_id uuid REFERENCES assets ON DELETE SET NULL,
  identity_check text, face_distance real,
  -- Labios contra voz: parecido (-1 a 1), retraso medido y corrección que se aplica al montar.
  sync_check text, sync_score real, sync_lag_ms int, offset_ms int NOT NULL DEFAULT 0,
  calls int NOT NULL DEFAULT 0, state jsonb NOT NULL DEFAULT '{}',
  error_message text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON video_takes (scene_id, created_at DESC);

CREATE TABLE video_renders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clip_id uuid NOT NULL REFERENCES videoclips ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('draft','full','teaser')), format text NOT NULL,
  from_ms int NOT NULL, to_ms int NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','rendering','review','approved','rejected','failed')),
  progress real NOT NULL DEFAULT 0, asset_id uuid REFERENCES assets ON DELETE SET NULL,
  error_message text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON video_renders (clip_id, created_at DESC);
