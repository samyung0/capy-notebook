#!/usr/bin/env bash
# shellcheck disable=SC2029 # checked values expand on the runner on purpose
# Deploy ingest services: one shared service on the ingest host, formula OCR or
# layout, at a revision on main (runbook §7.6, §7.7). On the runner it ships the
# revision's compose file and service directory to the host and then runs
# itself there as the deploy user (the `host` phase): the image builds beside
# the running container, the new source replaces /opt/capy-<service>/src and
# Compose recreates the service and waits for its health check. A failed check
# restores the previous source and image, like Deploy ingest's rollback.
set -euo pipefail

die() { printf 'ingest-service-release: %s\n' "$1" >&2; exit 1; }

# Globals, not locals: the EXIT traps read stage and the SSH settings, and
# start reads the service, its compose command and file.
host_release() {
  local revision="$2"
  service="$1"
  stage="$3"
  base="${CAPY_SERVICES_ROOT:-/opt}/capy-$service"
  file="deploy/docker-compose.$service.yml"
  [[ "$service" == formula || "$service" == layout ]] || die 'invalid service'
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || die 'invalid revision'
  # The runner's check: the literal prefix, then letters and digits only.
  [[ "$stage" == "$base/.src."* && "${stage#"$base/.src."}" =~ ^[A-Za-z0-9]+$ && -d "$stage" ]] ||
    die 'invalid staging directory'
  trap 'rm -rf -- "$stage"' EXIT
  # A run interrupted between its renames leaves the running release's source
  # in .old.*: removed only while src exists, never the only copy.
  local leftover
  if [[ -e "$base/src" ]]; then
    rm -rf -- "$base"/.old.*
  else
    for leftover in "$base"/.old.*; do
      [[ ! -e "$leftover" ]] || die "$base/src is missing; $leftover holds the last release's source, move its src back (runbook §7.6)"
    done
  fi
  compose=(docker compose -p "capy-$service")
  if [[ "$service" == formula ]]; then
    variable=FORMULA_REVISION
    # Workers bind-mount it; Docker would put an empty root-owned one in its place.
    [[ -d "$base/run" ]] || die "$base/run is missing; create it once (runbook §7.7)"
  else
    variable=LAYOUT_REVISION
    [[ -r "$base/.env" ]] || die "$base/.env is not readable by the deploy user (runbook §7.6)"
    # The dispatch names the revision; a value in the file would go stale.
    ! grep -q '^LAYOUT_REVISION=' "$base/.env" || die "remove LAYOUT_REVISION from $base/.env (runbook §7.6)"
    compose+=(--env-file "$base/.env")
  fi
  export "$variable=$revision"
  # Every dispatch builds, like Deploy ingest; the host's build cache makes a
  # repeat quick. Building from the staging copy leaves src and the running
  # container as they were when the build fails.
  "${compose[@]}" -f "$stage/$file" build "$service"
  if [[ "$service" == layout ]]; then
    local hash
    hash="$(docker run --rm --network none --entrypoint sha256sum "capy-layout:$revision" /opt/layout/inference.onnx)"
    hash="${hash%% *}"
    [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || die 'could not read the layout model hash'
    # Printed, never refused: runbook §7.6 compares it with the measured model.
    printf 'Layout model sha256: %s\n' "$hash"
  fi
  # The release this replaces, from its container even when it is stopped.
  local id image replaced=""
  id="$(docker ps -aq --filter "label=com.docker.compose.project=capy-$service" --filter "label=com.docker.compose.service=$service")"
  id="${id%%$'\n'*}"
  if [[ -n "$id" ]]; then
    image="$(docker inspect --format '{{.Config.Image}}' "$id")"
    [[ "$image" =~ ^capy-$service:([0-9a-f]{40})$ ]] || die "the service runs $image, not a capy-$service:<sha> release"
    replaced="${BASH_REMATCH[1]}"
  fi
  # Two renames on one filesystem; only this script reads src. The old source
  # stays until the new release is healthy.
  local old=""
  if [[ -e "$base/src" ]]; then
    old="$(mktemp -d "$base/.old.XXXXXXXX")"
    mv "$base/src" "$old/src"
  fi
  mv "$stage" "$base/src"
  if ! start "$revision"; then
    [[ -n "$replaced" && -n "$old" ]] ||
      die "capy-$service:$revision failed its health check; there is no previous release to restore"
    mv "$base/src" "$old/failed"
    mv "$old/src" "$base/src"
    # The settings the replaced container ran with, once a roll has kept them.
    if [[ -f "$base/.env.running" ]]; then
      compose=(docker compose -p "capy-$service" --env-file "$base/.env.running")
    fi
    start "$replaced" ||
      die "capy-$service:$revision failed its health check, and restoring capy-$service:$replaced failed too"
    rm -rf -- "$old"
    die "capy-$service:$revision failed its health check; restored capy-$service:$replaced"
  fi
  if [[ -n "$old" ]]; then rm -rf -- "$old"; fi
  local health
  id="$("${compose[@]}" -f "$base/src/$file" ps -q "$service")"
  image="$(docker inspect --format '{{.Config.Image}}' "$id")"
  health="$(docker inspect --format '{{.State.Health.Status}}' "$id")"
  [[ "$image" == "capy-$service:$revision" && "$health" == healthy ]] ||
    die "running $image ($health), expected capy-$service:$revision"
  # Kept for a later restore, as Deploy ingest keeps its previous config.
  if [[ "$service" == layout ]]; then
    cp -p "$base/.env" "$base/.env.running.tmp"
    mv "$base/.env.running.tmp" "$base/.env.running"
  fi
  # The rollback release; a same-revision redeploy keeps the earlier one.
  if [[ -n "$replaced" && "$replaced" != "$revision" ]]; then
    printf '%s\n' "$replaced" >"$base/previous.tmp"
    mv "$base/previous.tmp" "$base/previous"
  fi
  local previous=""
  if [[ -f "$base/previous" ]]; then
    previous="$(cat "$base/previous")"
    [[ "$previous" =~ ^[0-9a-f]{40}$ ]] || die "$base/previous does not hold a revision"
  fi
  printf 'Running %s (healthy); it replaced %s; previous release %s.\n' \
    "$image" "${replaced:-nothing}" "${previous:-none}"
  # Keep the running and the previous image; a failed removal leaves the
  # release in place.
  local tag
  for tag in $(docker images "capy-$service" --format '{{.Tag}}'); do
    [[ "$tag" == "$revision" || "$tag" == "$previous" ]] ||
      docker rmi "capy-$service:$tag" >/dev/null || true
  done
}

# Starts the service from src at a revision and waits for its health check.
start() {
  export "$variable=$1"
  "${compose[@]}" -f "$base/src/$file" up -d --no-build --pull never --force-recreate \
    --wait --wait-timeout 300 "$service"
}

runner_release() {
  local service="${SERVICE:-}" revision="${DEPLOY_REVISION:-}"
  local host="${INGEST_HOST:-}" user="${INGEST_HOST_USER:-}" port="${INGEST_HOST_SSH_PORT:-}"
  [[ "$service" == formula || "$service" == layout ]] || die 'SERVICE must be formula or layout'
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || die 'DEPLOY_REVISION must be a lowercase full Git SHA'
  [[ "$host" =~ ^[A-Za-z0-9._:-]+$ ]] || die 'INGEST_HOST is invalid'
  [[ "$user" =~ ^[a-z_][a-z0-9_-]*$ ]] || die 'INGEST_HOST_USER is invalid'
  [[ "$port" =~ ^[0-9]+$ ]] || die 'INGEST_HOST_SSH_PORT must be numeric'
  ssh_args=(-o BatchMode=yes -o ConnectTimeout=15 -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -p "$port")
  target="$user@$host"
  # The staging directory sits beside src so the swap is a rename.
  stage="$(ssh "${ssh_args[@]}" "$target" "mktemp -d /opt/capy-$service/.src.XXXXXXXX")"
  [[ "$stage" =~ ^/opt/capy-$service/\.src\.[A-Za-z0-9]+$ ]] || die 'invalid staging directory'
  # Removes what a failed upload left; after a release the directory is src.
  trap 'ssh "${ssh_args[@]}" "$target" "rm -rf -- '\''$stage'\''" >/dev/null || true' EXIT
  # COPY keeps file modes in the image, so extract with a readable umask.
  git archive --format=tar "$revision" "deploy/docker-compose.$service.yml" "$service" |
    ssh "${ssh_args[@]}" "$target" "umask 022 && tar -xf - -C '$stage'"
  ssh "${ssh_args[@]}" "$target" "bash -s -- host '$service' '$revision' '$stage'" <"${BASH_SOURCE[0]}"
}

if [[ "${1:-}" == host ]]; then
  host_release "$2" "$3" "$4"
else
  runner_release
fi
