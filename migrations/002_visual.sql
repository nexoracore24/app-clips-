-- Biblioteca visual: lo que ya existía queda aprobado y sigue funcionando igual.
ALTER TABLE assets DROP CONSTRAINT assets_kind_check;
ALTER TABLE assets
  ADD CONSTRAINT assets_kind_check CHECK (kind IN ('photo','reference','logo','cover','promo','scene','video','audio')),
  ADD COLUMN review text NOT NULL DEFAULT 'approved' CHECK (review IN ('pending','approved','rejected')),
  ADD COLUMN shot text, ADD COLUMN format text, ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN face jsonb, ADD COLUMN video_ready boolean NOT NULL DEFAULT false, ADD COLUMN generation_id uuid;
ALTER TABLE artists ADD COLUMN image_model text; -- «proveedor:modelo»; vacío = el general

-- La identidad nunca se sobrescribe: cada cambio es una versión nueva y se puede volver a cualquiera.
CREATE TABLE visual_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  version int NOT NULL, traits jsonb NOT NULL, note text NOT NULL DEFAULT '',
  rights_confirmed_at timestamptz NOT NULL DEFAULT now(),
  is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (artist_id, version)
);
CREATE UNIQUE INDEX visual_identity_active ON visual_identities (artist_id) WHERE is_active;
CREATE TABLE identity_refs (
  identity_id uuid NOT NULL REFERENCES visual_identities ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES assets,
  role text NOT NULL CHECK (role IN ('face_front','face_three_quarter','face_profile','body','hair','outfit')),
  position int NOT NULL, PRIMARY KEY (identity_id, position), UNIQUE (identity_id, asset_id)
);
CREATE TABLE image_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  name text NOT NULL, template text NOT NULL, brief text NOT NULL DEFAULT '',
  created_by text NOT NULL CHECK (created_by IN ('user','ai')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE image_generations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artist_id uuid NOT NULL REFERENCES artists ON DELETE CASCADE,
  collection_id uuid NOT NULL REFERENCES image_collections ON DELETE CASCADE,
  identity_id uuid REFERENCES visual_identities,
  parent_id uuid REFERENCES image_generations,
  shot text NOT NULL, spec jsonb NOT NULL, prompt text NOT NULL DEFAULT '',
  provider text NOT NULL, model text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','review','approved','rejected','failed','canceled')),
  asset_id uuid REFERENCES assets ON DELETE SET NULL,
  identity_check text CHECK (identity_check IN ('match','doubtful','mismatch','no_face','unavailable','not_applicable')),
  face_distance real, calls int NOT NULL DEFAULT 0, state jsonb NOT NULL DEFAULT '{}',
  note text NOT NULL DEFAULT '', error_message text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON image_generations (artist_id, status, created_at DESC);
CREATE INDEX ON assets (generation_id) WHERE generation_id IS NOT NULL;
CREATE INDEX ON assets (derived_from) WHERE derived_from IS NOT NULL;
