#!/bin/sh
# Recupera una copia. BORRA la base actual: docker compose stop app && docker compose run --rm --no-deps backup restore [archivo] && docker compose start app
set -eu
: "${DATABASE_URL:?}" "${BACKUP_PASSPHRASE:?}"
MEDIA=${MEDIA_DIR:-/data/media} OUT=${BACKUP_DIR:-/backups}
f=${1:-$(ls "$OUT"/db/empire-*.dump.enc | tail -n 1)}
echo "Recuperando $f"
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$f" -out "$tmp"
pg_restore --list "$tmp" > /dev/null
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qc 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
pg_restore --no-owner --exit-on-error --single-transaction -d "$DATABASE_URL" "$tmp"
mkdir -p "$MEDIA"
(cd "$OUT/media" && find . -maxdepth 1 -type f ! -name '.*' | while read -r x; do [ -f "$MEDIA/$x" ] || cp "$x" "$MEDIA/$x"; done)
# La aplicación no corre como root: los archivos recuperados tienen que ser suyos.
[ "$(id -u)" != 0 ] || chown -R 1000:1000 "$MEDIA"
echo "Recuperado: $(psql "$DATABASE_URL" -Atc 'SELECT count(*) FROM artists') artistas, $(psql "$DATABASE_URL" -Atc 'SELECT count(*) FROM assets') archivos en la base"
