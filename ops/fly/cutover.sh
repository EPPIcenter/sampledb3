#!/usr/bin/env bash
# Move sampledb3 and/or ros-sdb3 from arwen to Fly.
# Usage: cutover.sh [sampledb3] [ros-sdb3]     (default: both)
# Env: PORKBUN_ENV=path to file with PORKBUN_API_KEY / PORKBUN_API_SECRET
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work="${SNAP_DIR:-$HOME/sampledb-fly-snapshots}/cutover-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$work"
set -a; . "${PORKBUN_ENV:?}"; set +a

datadir() { case $1 in sampledb3) echo /opt/sampledb3/data;; ros-sdb3) echo /var/lib/ros-sdb3;; *) echo "unknown: $1" >&2; exit 1;; esac; }

porkbun() { # porkbun <path> [extra json fields]
  curl -fsS -X POST "https://api.porkbun.com/api/json/v3/$1" \
    -d "{\"apikey\":\"$PORKBUN_API_KEY\",\"secretapikey\":\"$PORKBUN_API_SECRET\"${2:+,$2}}"
}

for n in "${@:-sampledb3 ros-sdb3}"; do for n in $n; do
  app=$n-eppi dir=$(datadir "$n")
  echo "=== $n: stopping container on arwen (downtime starts)"
  ssh arwen "docker stop $n >/dev/null"

  echo "=== $n: final snapshot"
  ssh arwen "set -e; mkdir -p ~/fly-migration; rm -f ~/fly-migration/$n.sqlite
    img=\$(docker inspect $n --format '{{.Image}}')
    docker run --rm -v $dir:/data -v \$HOME/fly-migration:/out --entrypoint bun \$img \
      -e 'import {Database} from \"bun:sqlite\"; new Database(\"/data/sampledb.sqlite\").run(\"VACUUM INTO \x27/out/$n.sqlite\x27\")'"
  scp -q "arwen:fly-migration/$n.sqlite" "$work/$n.sqlite"
  ssh arwen "rm -f ~/fly-migration/$n.sqlite"

  echo "=== $n: installing on Fly"
  "$here/push-db.sh" "$app" "$work/$n.sqlite"

  target=$(fly certs setup "$n.eppi.center" -a "$app" | awk -v h="$n.eppi.center" '$1=="CNAME" && $2==h {print $4}')
  [ -n "$target" ] || { echo "could not read CNAME target from 'fly certs setup'" >&2; exit 1; }
  echo "=== $n: DNS $n.eppi.center -> $target"
  porkbun "dns/create/eppi.center" "\"name\":\"$n\",\"type\":\"CNAME\",\"content\":\"$target\",\"ttl\":\"600\""; echo

  echo "=== $n: waiting for certificate"
  for i in $(seq 1 60); do
    fly certs show "$n.eppi.center" -a "$app" 2>/dev/null | grep -qiE "status.*(issued|ready)" && { echo "cert issued"; break; }
    sleep 10
  done
  curl -fsS --connect-to "$n.eppi.center:443:$app.fly.dev:443" "https://$n.eppi.center/health" >/dev/null \
    && echo "$n.eppi.center healthy on Fly (TLS ok)" || echo "WARNING: HTTPS check via Fly failed; check 'fly certs show $n.eppi.center -a $app'"
done; done
echo "Snapshots kept in $work. Old DNS answers expire within 10 minutes."
