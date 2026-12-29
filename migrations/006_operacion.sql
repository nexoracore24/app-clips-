-- Claves y ajustes que se ponen desde la propia aplicación. El valor va cifrado y nunca se devuelve.
CREATE TABLE app_settings (name text PRIMARY KEY, value_enc text NOT NULL, note text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());

-- Todo lo que cuesta dinero se apunta aquí antes de pedirlo, lo encargue una persona o el piloto.
CREATE TABLE expenses (
  id bigserial PRIMARY KEY, artist_id uuid REFERENCES artists ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('text','song','voice','image','video','other')), label text NOT NULL,
  usd real NOT NULL, estimated boolean NOT NULL DEFAULT false, -- el proveedor no publica un precio por uso: se apunta una reserva
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON expenses (created_at);
INSERT INTO expenses(artist_id,kind,label,usd,estimated,created_at) SELECT p.artist_id,'other',e.text,e.usd,true,e.created_at FROM production_events e JOIN productions p ON p.id=e.production_id WHERE e.usd IS NOT NULL AND e.usd<>0;

CREATE TABLE social_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_id uuid NOT NULL REFERENCES post_targets ON DELETE CASCADE,
  external_id text NOT NULL, author text NOT NULL DEFAULT '', body text NOT NULL, likes int, posted_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','sending','answered','uncertain','dismissed')),
  suggestion text, reply text, replied_at timestamptz, error_message text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target_id, external_id)
);
CREATE INDEX ON social_comments (status, posted_at DESC);
ALTER TABLE post_targets ADD COLUMN comments_synced_at timestamptz;

ALTER TABLE video_scenes ADD COLUMN overlay text NOT NULL DEFAULT '', ADD COLUMN look text;
ALTER TABLE songs ADD COLUMN critique text NOT NULL DEFAULT ''; -- qué dijo el crítico antes de darla por buena

-- Qué hay ya en el almacén externo, para subir solo lo nuevo.
CREATE TABLE offsite_files (name text PRIMARY KEY, bytes bigint NOT NULL, uploaded_at timestamptz NOT NULL DEFAULT now());
