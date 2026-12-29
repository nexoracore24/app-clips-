#!/bin/sh
# Copia completa: base de datos cifrada y archivos. Se ejecuta sola cada noche (servicio «backup») o a mano: docker compose run --rm --no-deps backup once
set -eu
: "${DATABASE_URL:?}" "${BACKUP_PASSPHRASE:?Define BACKUP_PASSPHRASE: cifra la copia de la base de datos}"
MEDIA=${MEDIA_DIR:-/data/media} OUT=${BACKUP_DIR:-/backups} KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}

copy() {
  day=$(date -u +%Y-%m-%d) f="$OUT/db/empire-$(date -u +%Y-%m-%dT%H%M%SZ).dump.enc"
  mkdir -p "$OUT/db" "$OUT/media"
  pg_dump -Fc --no-owner "$DATABASE_URL" > "$OUT/db/.tmp.dump"
  # Se comprueba que la copia se puede leer antes de darla por buena.
  pg_restore --list "$OUT/db/.tmp.dump" | grep -q 'TABLE DATA public artists'
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$OUT/db/.tmp.dump" -out "$f.tmp"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$f.tmp" | cmp -s - "$OUT/db/.tmp.dump"
  mv "$f.tmp" "$f"; rm -f "$OUT/db/.tmp.dump"
  # Los archivos nunca cambian después de crearse: basta con copiar los nuevos. «.montaje» es memoria temporal y se puede rehacer.
  (cd "$MEDIA" && find . -maxdepth 1 -type f ! -name '.*' | while read -r x; do
    [ -f "$OUT/media/$x" ] && [ "$(stat -c %s "$OUT/media/$x")" = "$(stat -c %s "$x")" ] || { cp "$x" "$OUT/media/.tmp" && mv "$OUT/media/.tmp" "$OUT/media/$x"; }; done)
  # Lo borrado en la aplicación se conserva en la copia el mismo tiempo que las bases antiguas.
  (cd "$OUT/media" && find . -maxdepth 1 -type f ! -name '.*' | while read -r x; do
    if [ -f "$MEDIA/$x" ]; then rm -f "$OUT/media/.gone-${x#./}"; elif [ ! -f "$OUT/media/.gone-${x#./}" ]; then touch "$OUT/media/.gone-${x#./}"; fi; done
    find . -maxdepth 1 -name '.gone-*' -mtime "+$KEEP_DAYS" | while read -r g; do n=${g#./.gone-}; rm -f "$n" "$g"; done)
  find "$OUT/db" -name 'empire-*.dump.enc' -mtime "+$KEEP_DAYS" ! -name 'empire-????-??-01T*' -delete
  find "$OUT/db" -name 'empire-*.dump.enc' -mtime +190 -delete
  date -u +%Y-%m-%dT%H:%M:%SZ > "$OUT/ultima-copia"
  echo "Copia hecha: $f ($(du -h "$f" | cut -f1)), archivos: $(find "$OUT/media" -maxdepth 1 -type f ! -name '.*' | wc -l)"
}
if [ "${1:-}" = once ]; then copy; exit; fi
trap 'exit 0' TERM INT
while :; do
  copy || echo "LA COPIA HA FALLADO. La aplicación avisará si pasan 36 horas sin una buena." >&2
  # Espera hasta las 03:15 UTC.
  s=$(( ( $(date -u -d 'tomorrow 03:15' +%s) - $(date -u +%s) ) % 86400 )); sleep "$s" & wait $!
done
