#!/usr/bin/env bash
# Deploys the latest commit of a branch on the machine that runs Pulse, from the repo checkout.
#
#   scripts/deploy.sh                      # origin/main with compose.yaml
#   COMPOSE_FILE=my-compose.yaml scripts/deploy.sh
#   scripts/deploy.sh --branch some-branch --force
#   scripts/deploy.sh --no-backup          # only when you have just backed up the database yourself
#
# Steps: check the checkout and Docker, fetch and reset to origin/<branch>, build the image (Docker's layer cache keeps
# unchanged layers), dump Postgres, keep the running image as pulse:previous, recreate the containers, wait for the
# app's HEALTHCHECK, and roll back to pulse:previous when it never turns healthy (restore the dump by hand if a
# migration ran: docs/setup.md, Backups). Then remove the dangling images the rebuild left behind.
#
# Dumps go to backups/, readable by you only, for 14 days at most. Set BACKUP_PASSPHRASE in .env to encrypt them.
set -euo pipefail

BRANCH=main
FORCE=0
BACKUP=1
COMPOSE_FILE=${COMPOSE_FILE:-compose.yaml}
IMAGE=pulse:latest
CONTAINER=pulse
HEALTH_TIMEOUT=${HEALTH_TIMEOUT:-120}

while [ $# -gt 0 ]; do
  case $1 in
    --branch) BRANCH=$2; shift 2 ;;
    --force) FORCE=1; shift ;;
    --no-backup) BACKUP=0; shift ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

START=$(date +%s)
step() { printf '\n\033[1;36m[%s] %s\033[0m\n' "$(date +%H:%M:%S)" "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

cd "$(git rev-parse --show-toplevel)"
# compose.override.yaml (gitignored) holds this machine's own additions, e.g. joining a tunnel's Docker network.
compose() {
  if [ -f compose.override.yaml ]; then docker compose -f "$COMPOSE_FILE" -f compose.override.yaml "$@"; else docker compose -f "$COMPOSE_FILE" "$@"; fi
}

step "Pre-flight"
[ -f "$COMPOSE_FILE" ] || die "$COMPOSE_FILE not found (set COMPOSE_FILE)"
[ -f .env ] || die ".env not found"
docker info >/dev/null 2>&1 || die "Docker is not reachable"
# Untracked files (a local compose file) are fine; edits to tracked files would be lost by the reset.
git diff --quiet HEAD || [ "$FORCE" = 1 ] || die "tracked files have local changes; commit them or pass --force"
ok "compose $COMPOSE_FILE, docker $(docker version -f '{{.Server.Version}}')"

step "Fetching origin/$BRANCH"
git fetch --quiet origin "$BRANCH"
OLD=$(git rev-parse HEAD)
# The commit that last turned healthy, written at the end. The checkout alone says nothing about what is running: after a
# failed build or a rollback it is already at the new commit.
DEPLOYED_FILE=$(git rev-parse --git-dir)/pulse-deployed
DEPLOYED=$(cat "$DEPLOYED_FILE" 2>/dev/null || true)
NEW=$(git rev-parse "origin/$BRANCH")
RUNNING=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo missing)
if [ "$OLD" = "$NEW" ] && [ "$DEPLOYED" = "$NEW" ] && [ "$RUNNING" = healthy ] && [ "$FORCE" = 0 ]; then
  ok "already on $(git log -1 --format='%h %s') and healthy; nothing to do (--force to rebuild)"
  exit 0
fi
git log --oneline "$OLD..$NEW" | sed 's/^/  + /'
git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
git reset --quiet --hard "origin/$BRANCH"
ok "now at $(git log -1 --format='%h %s')"

step "Backing up Postgres"
# Migrations run at boot; a dump first means a bad migration can be undone. Kept: the last 10, for 14 days at most.
# Where the data is: the address the app's container uses, else the one compose would give it.
DB_URL=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" 2>/dev/null | sed -n 's/^DATABASE_URL=//p' || true)
[ -n "$DB_URL" ] || DB_URL=$(compose config 2>/dev/null | sed -n "s/^ *DATABASE_URL: *//p" | head -1 | sed "s/^[\"']//; s/[\"']$//" || true)
case "$DB_URL" in
  ''|*@db:*|*@db/*|*@pulse-db:*|*@pulse-db/*) DB=compose ;;
  *) DB=external ;;
esac
dump() {
  if [ "$DB" = compose ]; then docker exec pulse-db pg_dump -U pulse -Fc pulse
  # Through the environment, so the password is in no process list.
  else DATABASE_URL=$DB_URL docker run --rm -e DATABASE_URL postgres:18-alpine sh -c 'exec pg_dump -Fc "$DATABASE_URL"'; fi
}
BACKUP_PASSPHRASE=${BACKUP_PASSPHRASE:-$(sed -n 's/^BACKUP_PASSPHRASE=//p' .env | tail -1 | sed "s/^[\"']//; s/[\"']$//")}
export BACKUP_PASSPHRASE
seal() { if [ -n "$BACKUP_PASSPHRASE" ]; then openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE; else cat; fi; }
if [ "$BACKUP" = 0 ]; then
  ok "skipped (--no-backup)"
elif [ "$DB" = external ] || docker inspect pulse-db >/dev/null 2>&1; then
  mkdir -p backups
  # Every user's health data and Google tokens: for this account only, older dumps included.
  chmod 700 backups
  find backups -type f -name 'pre-deploy-*' -exec chmod 600 {} +
  f="backups/pre-deploy-$(date +%Y%m%d-%H%M%S).dump"
  [ -z "$BACKUP_PASSPHRASE" ] || f="$f.enc"
  # Under a temporary name until it is whole: a broken dump must never count as one of the 10, or let a migration run.
  if ! (umask 077; dump | seal > "$f.tmp"); then
    rm -f "$f.tmp"
    die "backup failed; nothing was built or restarted (fix it, then run again)"
  fi
  mv "$f.tmp" "$f"
  ok "saved $f ($(du -h "$f" | cut -f1))"
  [ -n "$BACKUP_PASSPHRASE" ] || ok "not encrypted: set BACKUP_PASSPHRASE in .env to encrypt backups"
  # shellcheck disable=SC2012 # our own names: no spaces or newlines
  ls -1t backups/pre-deploy-*.dump backups/pre-deploy-*.dump.enc 2>/dev/null | tail -n +11 | xargs -r rm -f || true
  find backups -type f -name 'pre-deploy-*' -mtime +13 -delete
else
  ok "no pulse-db container yet; nothing to back up"
fi

step "Building $IMAGE"
docker image inspect "$IMAGE" >/dev/null 2>&1 && docker tag "$IMAGE" pulse:previous && ok "kept the current image as pulse:previous"
# Plain progress, cut to step lines (BuildKit "#5 [3/9] ...", the classic builder's "Step 3/9") and errors.
set +e
docker compose -f "$COMPOSE_FILE" --progress plain build 2>&1 | grep -E --line-buffered '^#[0-9]+ (\[|DONE|CACHED|ERROR)|^Step [0-9]+/|[Ee]rror' | sed 's/^/  /'
rc=${PIPESTATUS[0]}
set -e
[ "$rc" = 0 ] || die "build failed (run: docker compose -f $COMPOSE_FILE build)"
ok "built"

step "Starting $CONTAINER"
compose up -d --no-build
wait_healthy() {
  local t=0 s
  while [ "$t" -lt "$HEALTH_TIMEOUT" ]; do
    s=$(docker inspect -f '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null || echo missing)
    printf '\r  health: %-10s %3ss' "$s" "$t"
    [ "$s" = healthy ] && { echo; return 0; }
    [ "$s" = unhealthy ] && break
    sleep 3; t=$((t + 3))
  done
  echo; return 1
}
if ! wait_healthy; then
  docker logs --tail 30 "$CONTAINER" 2>&1 | sed 's/^/  | /'
  if docker image inspect pulse:previous >/dev/null 2>&1; then
    step "Rolling back to pulse:previous"
    docker tag pulse:previous "$IMAGE"
    compose up -d --no-build --force-recreate
    wait_healthy && die "new build was unhealthy; rolled back to the previous image (code is still at $(git rev-parse --short HEAD))"
  fi
  die "container is not healthy"
fi
git rev-parse HEAD > "$DEPLOYED_FILE"
ok "healthy"

step "Cleaning up"
docker image prune -f --filter label=app=pulse >/dev/null
ok "removed dangling Pulse images"
docker logs --since 2m "$CONTAINER" 2>&1 | grep -m1 '\[worker\]' | sed 's/^/  /' || true

step "Deployed $(git rev-parse --short HEAD) in $(( $(date +%s) - START ))s"
