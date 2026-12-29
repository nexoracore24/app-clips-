#!/bin/sh
set -eu
case "${1:-}" in restore) shift; exec /ops/restore.sh "$@";; *) exec /ops/backup.sh "$@";; esac
