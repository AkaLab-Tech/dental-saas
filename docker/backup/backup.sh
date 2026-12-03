#!/bin/sh
# Scheduled, verified, off-site backups of the Alveo database.
#
# Subcommands:
#   daemon          loop forever, one run per day at BACKUP_HOUR_UTC (default)
#   run-once        one full run now: dump, verify, upload, ping
#   verify-latest   download the newest dump from the bucket and verify it
#   verify-file <dump> <counts.tsv>
#                   restore a local dump into a throwaway cluster and compare
#                   its per-table row counts with the manifest
#   healthcheck     exit 0 when the last successful run is recent enough
#
# Environment (all optional unless noted):
#   BACKUP_ENABLED          must be "true" or the daemon uploads nothing
#   BACKUP_RCLONE_REMOTE    rclone destination, e.g. offsite:bucket, bucket root, no subfolder (required to run)
#   BACKUP_HOUR_UTC         hour of the daily run (default 06)
#   BACKUP_HEALTHCHECK_URL  dead-man's-switch base URL; /start, "" and /fail are pinged
#   BACKUP_ALERT_EMAIL      recipient of failure emails (needs RESEND_API_KEY, EMAIL_FROM)
#   BACKUP_ALERT_DRY_RUN    "true" logs the alert payload instead of sending it
#   BACKUP_RESEND_URL       Resend endpoint (default https://api.resend.com/emails)
#   BACKUP_STATE_DIR        default /state
#   BACKUP_RCLONE_CALL_TIMEOUT_S  hard bound per rclone call in seconds (default 1800)
#   BACKUP_RCLONE_IO_TIMEOUT      rclone --timeout, idle connection (default 60s)
#   BACKUP_RCLONE_CONNECT_TIMEOUT rclone --contimeout (default 15s)
#   BACKUP_MAX_AGE_MIN      healthcheck threshold in minutes (default 1560 = 26 h)
#   PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE   source database (standard libpq vars)
set -eu

STATE_DIR=${BACKUP_STATE_DIR:-/state}
HOUR=${BACKUP_HOUR_UTC:-06}
MAX_AGE_MIN=${BACKUP_MAX_AGE_MIN:-1560}
RESEND_URL=${BACKUP_RESEND_URL:-https://api.resend.com/emails}
RCLONE_CALL_TIMEOUT_S=${BACKUP_RCLONE_CALL_TIMEOUT_S:-1800}
RCLONE_IO_TIMEOUT=${BACKUP_RCLONE_IO_TIMEOUT:-60s}
RCLONE_CONNECT_TIMEOUT=${BACKUP_RCLONE_CONNECT_TIMEOUT:-15s}
SCRATCH_PORT=54329
MODE=${1:-daemon}
export RCLONE_LOG_LEVEL="${RCLONE_LOG_LEVEL:-ERROR}"

WORK=
RUN_LOG=
STEP="startup"
SCRATCH_UP=false

# Row count per public table, as "table<TAB>count", sorted. Extra psql args pick the server.
COUNT_SQL="select tablename || chr(9) || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text from pg_tables where schemaname = 'public' order by tablename"

log() {
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"
  printf '%s\n' "$line"
  if [ -n "$RUN_LOG" ]; then printf '%s\n' "$line" >>"$RUN_LOG"; fi
}

# Run a command, mirroring its output to stdout and the run log, keeping its exit status.
run() {
  if "$@" >"$WORK/cmd.out" 2>&1; then rc=0; else rc=$?; fi
  cat "$WORK/cmd.out"
  if [ -n "$RUN_LOG" ]; then cat "$WORK/cmd.out" >>"$RUN_LOG"; fi
  return "$rc"
}

# Like run, but the output is shown only when the command fails.
runq() {
  if "$@" >"$WORK/cmd.out" 2>&1; then return 0; else rc=$?; fi
  cat "$WORK/cmd.out"
  if [ -n "$RUN_LOG" ]; then cat "$WORK/cmd.out" >>"$RUN_LOG"; fi
  return "$rc"
}

# Every rclone call is bounded so a dead remote fails the run (and fires the alert) instead of hanging.
rclone_b() {
  timeout "$RCLONE_CALL_TIMEOUT_S" rclone --contimeout "$RCLONE_CONNECT_TIMEOUT" --timeout "$RCLONE_IO_TIMEOUT" \
    --retries 2 --low-level-retries 2 "$@"
}

json_escape() {
  tr -d '\000-\010\013-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g' | awk 'BEGIN { ORS = "\\n" } { print }'
}

ping_hc() {
  [ -n "${BACKUP_HEALTHCHECK_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null "${BACKUP_HEALTHCHECK_URL}$1" || log "healthcheck ping '$1' failed"
}

send_alert() {
  failed_step=$1
  [ -n "${BACKUP_ALERT_EMAIL:-}" ] || { log "no BACKUP_ALERT_EMAIL, alert email skipped"; return 0; }
  tail_text=$(tail -n 40 "$RUN_LOG" | json_escape)
  payload=$(printf '{"from":"%s","to":["%s"],"subject":"Alveo backup FAILED at step: %s","text":"Backup run failed at step: %s\\n\\nLast log lines:\\n%s"}' \
    "$(printf '%s' "${EMAIL_FROM:-backup@localhost}" | json_escape | sed 's/\\n$//')" \
    "$BACKUP_ALERT_EMAIL" "$failed_step" "$failed_step" "$tail_text")
  if [ "${BACKUP_ALERT_DRY_RUN:-false}" = "true" ]; then
    log "ALERT DRY RUN: would POST to $RESEND_URL: $payload"
    return 0
  fi
  [ -n "${RESEND_API_KEY:-}" ] || { log "no RESEND_API_KEY, alert email skipped"; return 0; }
  curl -fsS -m 20 -o /dev/null -X POST "$RESEND_URL" \
    -H "Authorization: Bearer $RESEND_API_KEY" -H "Content-Type: application/json" \
    -d "$payload" || log "alert email failed to send"
}

scratch_stop() {
  if [ "$SCRATCH_UP" = "true" ]; then
    pg_ctl -D "$WORK/cluster" -m immediate -w -s stop >/dev/null 2>&1 || true
    SCRATCH_UP=false
  fi
}

on_exit() {
  rc=$?
  trap - EXIT
  scratch_stop
  if [ "$rc" -ne 0 ] && [ "$MODE" = "run-once" ]; then
    log "FAILED at step: $STEP (exit $rc)"
    ping_hc /fail
    send_alert "$STEP"
  fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
  exit "$rc"
}

init_work() {
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/backup.XXXXXX")
  RUN_LOG="$WORK/run.log"
  : >"$RUN_LOG"
  trap on_exit EXIT
  trap 'exit 143' TERM INT
}

# Restore $1 into a throwaway cluster and compare its row counts with manifest $2.
verify_dump() {
  dump=$1
  manifest=$2
  STEP="verify: start throwaway cluster"
  rm -rf "$WORK/cluster" "$WORK/sock"
  mkdir -p "$WORK/sock"
  runq initdb -D "$WORK/cluster" -U postgres -A trust --no-sync -E UTF8 --locale=C.UTF-8
  SCRATCH_UP=true
  runq pg_ctl -D "$WORK/cluster" -w -s -l "$WORK/cluster.log" \
    -o "-p $SCRATCH_PORT -c listen_addresses= -c unix_socket_directories=$WORK/sock -c fsync=off" start
  scratch="-h $WORK/sock -p $SCRATCH_PORT -U postgres"
  STEP="verify: restore dump"
  # shellcheck disable=SC2086
  runq createdb $scratch verify
  # shellcheck disable=SC2086
  runq pg_restore $scratch -d verify --no-owner --exit-on-error "$dump"
  STEP="verify: count restored rows"
  # shellcheck disable=SC2086
  psql $scratch -d verify -X -At -c "$COUNT_SQL" >"$WORK/restored.tsv"
  scratch_stop
  STEP="verify: compare counts with manifest"
  if diff "$manifest" "$WORK/restored.tsv" >"$WORK/diff.out" 2>&1; then
    log "verify OK: $(wc -l <"$manifest" | tr -d ' ') tables, row counts identical to manifest"
  else
    cat "$WORK/diff.out"
    if [ -n "$RUN_LOG" ]; then cat "$WORK/diff.out" >>"$RUN_LOG"; fi
    log "verify FAILED: restored row counts differ from manifest (- manifest, + restored)"
    return 1
  fi
}

count_source() {
  psql -X -At -c "$COUNT_SQL" >"$1"
}

dump_with_manifest() {
  attempt=1
  while :; do
    STEP="manifest before dump (attempt $attempt)"
    count_source "$WORK/before.tsv"
    STEP="pg_dump (attempt $attempt)"
    log "pg_dump -Fc from ${PGHOST:-local}"
    run pg_dump -Fc --no-owner -f "$WORK/$NAME.dump"
    STEP="manifest after dump (attempt $attempt)"
    count_source "$WORK/after.tsv"
    if cmp -s "$WORK/before.tsv" "$WORK/after.tsv"; then
      cp "$WORK/before.tsv" "$WORK/$NAME.counts.tsv"
      return 0
    fi
    if [ "$attempt" -ge 2 ]; then
      STEP="production moved during dump"
      log "row counts changed during the dump twice in a row"
      return 1
    fi
    log "row counts changed during the dump, retrying once"
    attempt=2
  done
}

run_once() {
  init_work
  ping_hc /start
  STEP="configuration"
  [ -n "${BACKUP_RCLONE_REMOTE:-}" ] || { log "BACKUP_RCLONE_REMOTE is not set"; return 1; }
  NAME="alveo-$(date -u +%Y%m%dT%H%M%SZ)"
  dump_with_manifest
  size=$(wc -c <"$WORK/$NAME.dump" | tr -d ' ')
  log "dump ok: $NAME.dump, $size bytes"
  verify_dump "$WORK/$NAME.dump" "$WORK/$NAME.counts.tsv"
  STEP="upload to the off-site remote (daily)"
  run rclone_b copyto "$WORK/$NAME.dump" "$BACKUP_RCLONE_REMOTE/daily/$NAME.dump"
  run rclone_b copyto "$WORK/$NAME.counts.tsv" "$BACKUP_RCLONE_REMOTE/daily/$NAME.counts.tsv"
  if [ "$(date -u +%d)" = "01" ]; then
    STEP="copy to monthly"
    run rclone_b copyto "$BACKUP_RCLONE_REMOTE/daily/$NAME.dump" "$BACKUP_RCLONE_REMOTE/monthly/$NAME.dump"
    run rclone_b copyto "$BACKUP_RCLONE_REMOTE/daily/$NAME.counts.tsv" "$BACKUP_RCLONE_REMOTE/monthly/$NAME.counts.tsv"
  fi
  STEP="record success"
  mkdir -p "$STATE_DIR"
  touch "$STATE_DIR/last-success"
  ping_hc ""
  log "backup complete: $NAME"
}

verify_latest() {
  init_work
  STEP="configuration"
  [ -n "${BACKUP_RCLONE_REMOTE:-}" ] || { log "BACKUP_RCLONE_REMOTE is not set"; return 1; }
  STEP="find newest dump"
  runq rclone_b lsf "$BACKUP_RCLONE_REMOTE/daily" --files-only
  latest=$(grep '\.dump$' "$WORK/cmd.out" | sort | tail -n 1)
  [ -n "$latest" ] || { log "no dump found in $BACKUP_RCLONE_REMOTE/daily"; return 1; }
  base=${latest%.dump}
  log "newest dump: $latest"
  STEP="download $latest"
  run rclone_b copyto "$BACKUP_RCLONE_REMOTE/daily/$latest" "$WORK/$latest"
  run rclone_b copyto "$BACKUP_RCLONE_REMOTE/daily/$base.counts.tsv" "$WORK/$base.counts.tsv"
  verify_dump "$WORK/$latest" "$WORK/$base.counts.tsv"
}

verify_file() {
  [ $# -eq 2 ] || { echo "usage: $0 verify-file <dump> <counts.tsv>" >&2; return 2; }
  dump=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
  manifest=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
  init_work
  verify_dump "$dump" "$manifest"
}

healthcheck() {
  [ "${BACKUP_ENABLED:-}" = "true" ] || return 0
  if [ -f "$STATE_DIR/last-success" ]; then
    marker="$STATE_DIR/last-success"
  elif [ -f "$STATE_DIR/first-start" ]; then
    marker="$STATE_DIR/first-start"
  else
    return 1
  fi
  [ -z "$(find "$marker" -mmin "+$MAX_AGE_MIN")" ]
}

daemon() {
  if [ "${BACKUP_ENABLED:-}" != "true" ]; then
    log "backups disabled (BACKUP_ENABLED is not 'true'); nothing will be dumped or uploaded"
    while :; do sleep 3600; done
  fi
  mkdir -p "$STATE_DIR"
  [ -f "$STATE_DIR/first-start" ] || touch "$STATE_DIR/first-start"
  hour=${HOUR#0}
  log "backups enabled; daily run at ${HOUR} UTC to ${BACKUP_RCLONE_REMOTE:-<unset>}"
  while :; do
    now=$(date -u +%s)
    wait_s=$((hour * 3600 - now % 86400))
    [ "$wait_s" -gt 0 ] || wait_s=$((wait_s + 86400))
    log "next run in ${wait_s}s"
    sleep "$wait_s"
    sh "$0" run-once || log "run failed; next attempt tomorrow"
  done
}

case "$MODE" in
  daemon) daemon ;;
  run-once) run_once ;;
  verify-latest) verify_latest ;;
  verify-file) shift; verify_file "$@" ;;
  healthcheck) healthcheck ;;
  *) echo "usage: $0 {daemon|run-once|verify-latest|verify-file <dump> <counts.tsv>|healthcheck}" >&2; exit 2 ;;
esac
