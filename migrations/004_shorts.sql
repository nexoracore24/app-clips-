-- Vídeos cortos para redes. Cada uno guarda su montaje completo: se puede rehacer igual y comparar con los demás para no repetirse.
CREATE TABLE shorts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  song_id uuid NOT NULL REFERENCES songs ON DELETE CASCADE,
  format text NOT NULL DEFAULT '9:16' CHECK (format IN ('16:9','9:16')),
  from_ms int NOT NULL, to_ms int NOT NULL, CHECK (to_ms > from_ms),
  shots jsonb NOT NULL, -- [{startMs,endMs,assetId,kind,atMs,motion,zoom,transition}]
  settings jsonb NOT NULL, -- {pace, lyrics, look, videoIds}: lo que se pidió, para hacer otra versión
  lyrics text NOT NULL, look text NOT NULL, hook text NOT NULL DEFAULT '', ending text NOT NULL DEFAULT '', caption text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','rendering','review','approved','rejected','failed')),
  progress real NOT NULL DEFAULT 0, version int NOT NULL DEFAULT 1,
  asset_id uuid REFERENCES assets ON DELETE SET NULL,
  error_message text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON shorts (artist_id, created_at DESC);
CREATE INDEX ON shorts (song_id);
