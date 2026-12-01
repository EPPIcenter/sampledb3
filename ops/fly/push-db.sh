#!/usr/bin/env bash
# Install a SQLite snapshot as the live database of a Fly app.
# Usage: push-db.sh <fly-app> <local.sqlite>
# Only run when nobody is writing to the Fly app (DNS still on arwen, or app freshly cut over).
set -euo pipefail
app=$1 src=$2

[ "$(sqlite3 "$src" 'pragma integrity_check')" = ok ] || { echo "integrity_check failed: $src" >&2; exit 1; }

fly ssh console -a "$app" -C 'rm -f /data/incoming.sqlite'
fly ssh sftp put -a "$app" "$src" /data/incoming.sqlite

want=$(shasum -a 256 "$src" | cut -d' ' -f1)
got=$(fly ssh console -q -a "$app" -C 'sha256sum /data/incoming.sqlite' | tr -d '\r' | cut -d' ' -f1)
[ "$want" = "$got" ] || { echo "checksum mismatch: $want vs $got" >&2; exit 1; }

# Swap the file and drop stale WAL/SHM, then restart so the app opens the new file.
fly ssh console -a "$app" -C 'sh -c "mv /data/incoming.sqlite /data/sampledb.sqlite && rm -f /data/sampledb.sqlite-wal /data/sampledb.sqlite-shm"'
fly machine restart -a "$app" "$(fly machine list -a "$app" -q | tr -d " \t" | grep . | head -1)"

for i in $(seq 1 30); do
  curl -fsS "https://$app.fly.dev/health" >/dev/null 2>&1 && { echo "$app healthy"; exit 0; }
  sleep 2
done
echo "$app did not become healthy" >&2; exit 1
