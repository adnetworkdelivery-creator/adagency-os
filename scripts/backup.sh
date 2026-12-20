#!/usr/bin/env bash
# Nightly backup for the Docker stack: database dump + uploaded/rendered files, keeping the last $KEEP days.
# cron: 15 2 * * * cd /opt/adagency-os && scripts/backup.sh >> backups/backup.log 2>&1
# Copy backups/ off the server too (another disk or object storage); a backup on the same disk is not a backup.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR=backups; KEEP=${KEEP:-14}; TS=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$DIR"
docker compose exec -T db pg_dump -U postgres -Fc adagency > "$DIR/db-$TS.dump"
docker compose run --rm --no-deps -T --user root -v "$PWD/$DIR:/backup" --entrypoint tar app czf "/backup/uploads-$TS.tar.gz" -C /data uploads
find "$DIR" -name 'db-*.dump' -mtime +"$KEEP" -delete
find "$DIR" -name 'uploads-*.tar.gz' -mtime +"$KEEP" -delete
echo "$TS backup ok: $(du -sh "$DIR" | cut -f1) in $DIR"
