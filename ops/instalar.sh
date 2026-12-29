#!/bin/bash
# Prepara un servidor Ubuntu o Debian nuevo de principio a fin. Se puede repetir: no toca los datos ni las claves que ya existan.
# Uso: CLAVE='tu contraseña' DOMINIO='' RAMA='' bash instalar.sh
set -euo pipefail
exec > >(tee -a /var/log/empire-instalar.log) 2>&1
CLAVE=${CLAVE:-} DOMINIO=${DOMINIO:-} RAMA=${RAMA:-main} REPO=${REPO:-https://github.com/nexoracore24/app-clips-.git} DIR=${DIR:-/opt/empire}
[ "$(id -u)" = 0 ] || { echo 'Hay que ejecutarlo como root'; exit 1; }
if [ ! -f "$DIR/.env" ]; then
  [ "${#CLAVE}" -ge 10 ] && [ "$CLAVE" != 'CAMBIA-ESTO-POR-TU-CLAVE' ] || { echo 'Elige una contraseña de 10 caracteres o más en la línea CLAVE'; exit 1; }
  case "$CLAVE" in *[\'\"\\\$\`\ ]*) echo 'La contraseña no puede llevar comillas, espacios, $, ` ni \'; exit 1;; esac
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -q && apt-get install -yq git curl openssl ufw unattended-upgrades
command -v docker > /dev/null || curl -fsSL https://get.docker.com | sh
ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw --force enable
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
[ -d "$DIR/.git" ] || git clone --branch "$RAMA" --single-branch "$REPO" "$DIR"
cd "$DIR"
if [ ! -f .env ]; then
  # Sin dominio propio se usa uno gratuito que apunta a la dirección del servidor. Sirve para empezar.
  [ -n "$DOMINIO" ] || DOMINIO="$(curl -4fsS https://api.ipify.org | tr . -).sslip.io"
  mem=$(awk '/MemTotal/{print int($2/1048576*0.65)}' /proc/meminfo); [ "$mem" -ge 1 ] || mem=1
  umask 077
  cat > .env.nuevo <<V
APP_PASSWORD='$CLAVE'
ENCRYPTION_KEY=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
BACKUP_PASSPHRASE=$(openssl rand -hex 24)
DOMAIN=$DOMINIO
APP_MEMORY=${mem}g
V
  mv .env.nuevo .env
fi
cat > /etc/systemd/system/empire-actualizar.service <<V
[Unit]
Description=Actualiza AI MUSIC EMPIRE
[Service]
Type=oneshot
ExecStart=$DIR/ops/actualizar.sh
V
cat > /etc/systemd/system/empire-actualizar.timer <<V
[Timer]
OnCalendar=*-*-* 04:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
V
systemctl daemon-reload; systemctl enable --now empire-actualizar.timer
docker compose up -d --build
echo "Listo: https://$(sed -n 's/^DOMAIN=//p' .env)"
