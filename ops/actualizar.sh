#!/bin/bash
# Cada noche, después de la copia: si hay una versión nueva la instala. Si no arranca, vuelve sola a la anterior.
set -euo pipefail
cd "$(dirname "$0")/.."
old=$(git rev-parse HEAD); branch=$(git rev-parse --abbrev-ref HEAD)
git fetch -q origin "$branch"; new=$(git rev-parse FETCH_HEAD)
[ "$old" != "$new" ] || { echo 'Ya está al día'; exit 0; }
sana() { for _ in $(seq 60); do docker compose exec -T app node -e "fetch('http://localhost:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2> /dev/null && return 0; sleep 3; done; return 1; }
docker compose run --rm --no-deps backup once # sin copia buena no se actualiza
git reset -q --hard "$new"
if docker compose up -d --build && sana; then echo "Actualizado a ${new:0:7}"; docker image prune -f > /dev/null; exit 0; fi
echo "La versión ${new:0:7} no arranca: se vuelve a ${old:0:7}" >&2
git reset -q --hard "$old"; docker compose up -d --build; sana; exit 1
