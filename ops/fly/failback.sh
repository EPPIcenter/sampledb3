#!/usr/bin/env bash
# Move sampledb3 and/or ros-sdb3 from Fly back to arwen, keeping writes made on Fly.
# Usage: failback.sh [sampledb3] [ros-sdb3]     (default: both)
# Env: PORKBUN_ENV=path to file with PORKBUN_API_KEY / PORKBUN_API_SECRET
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work="${SNAP_DIR:-$HOME/sampledb-fly-snapshots}/failback-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$work"
set -a; . "${PORKBUN_ENV:?}"; set +a

datadir() { case $1 in sampledb3) echo /opt/sampledb3/data;; ros-sdb3) echo /var/lib/ros-sdb3;; *) echo "unknown: $1" >&2; exit 1;; esac; }

porkbun() {
  curl -fsS -X POST "https://api.porkbun.com/api/json/v3/$1" \
    -d "{\"apikey\":\"$PORKBUN_API_KEY\",\"secretapikey\":\"$PORKBUN_API_SECRET\"${2:+,$2}}"
}

for n in "${@:-sampledb3 ros-sdb3}"; do for n in $n; do
  app=$n-eppi dir=$(datadir "$n")
  m=$(fly machine list -a "$app" -q | tr -d " \t" | grep . | head -1)

  echo "=== $n: freezing Fly app (downtime starts)"
  # Keep the machine (and volume) up for ssh, but without the app process.
  fly machine update "$m" -a "$app" --command "sleep infinity" --skip-health-checks --yes >/dev/null

  echo "=== $n: snapshot from Fly"
  fly ssh console -q -a "$app" -C 'rm -f /tmp/out.sqlite'
  fly ssh console -q -a "$app" -C "bun -e 'import {Database} from \"bun:sqlite\"; new Database(\"/data/sampledb.sqlite\").run(\"VACUUM INTO \x27/tmp/out.sqlite\x27\")'"
  fly ssh sftp get -a "$app" /tmp/out.sqlite "$work/$n.sqlite" >/dev/null
  [ "$(sqlite3 "$work/$n.sqlite" 'pragma integrity_check')" = ok ] || { echo "integrity_check failed" >&2; exit 1; }

  echo "=== $n: installing on arwen"
  scp -q "$work/$n.sqlite" "arwen:fly-migration-$n.sqlite"
  ssh arwen "set -e
    img=\$(docker inspect $n --format '{{.Image}}')
    docker run --rm -v $dir:/data -v \$HOME/fly-migration-$n.sqlite:/in.sqlite:ro --entrypoint sh \$img -c '
      mkdir -p /data/pre-failback && cp -p /data/sampledb.sqlite* /data/pre-failback/ &&
      cp /in.sqlite /data/sampledb.sqlite.new && mv /data/sampledb.sqlite.new /data/sampledb.sqlite &&
      rm -f /data/sampledb.sqlite-wal /data/sampledb.sqlite-shm'
    rm -f ~/fly-migration-$n.sqlite
    docker start $n >/dev/null"

  echo "=== $n: DNS back to wildcard (arwen)"
  porkbun "dns/deleteByNameType/eppi.center/CNAME/$n"; echo

  echo "=== $n: stopping Fly machine ('fly deploy' restores the normal command if you need it again)"
  # Otherwise Fly's proxy restarts it for clients still holding the old DNS answer.
  fly machine update "$m" -a "$app" --autostart=false --skip-health-checks --yes >/dev/null
  fly machine stop "$m" -a "$app" >/dev/null

  for i in $(seq 1 30); do
    ssh arwen "docker inspect $n --format '{{.State.Health.Status}}'" | grep -q healthy && { echo "$n healthy on arwen"; break; }
    sleep 5
  done
done; done
echo "Snapshots kept in $work. Pre-failback arwen copies are in <datadir>/pre-failback/."
