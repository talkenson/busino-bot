#!/bin/sh
set -eu
umask 077

SQLITE_PATH=${SQLITE_PATH:-/data/denokv.sqlite}
BACKUP_DIR=${BACKUP_DIR:-/backups}
BACKUP_INTERVAL_SECONDS=${BACKUP_INTERVAL_SECONDS:-86400}
BACKUP_RETRY_SECONDS=${BACKUP_RETRY_SECONDS:-300}
BACKUP_KEEP=${BACKUP_KEEP:-14}
BACKUP_BUSY_TIMEOUT_MS=${BACKUP_BUSY_TIMEOUT_MS:-10000}

log() {
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

positive_integer() {
    case "$2" in
        ''|*[!0-9]*|0*|??????????*)
            log "$1 must be an integer between 1 and 999999999"
            exit 2
            ;;
    esac
}

positive_integer BACKUP_INTERVAL_SECONDS "$BACKUP_INTERVAL_SECONDS"
positive_integer BACKUP_RETRY_SECONDS "$BACKUP_RETRY_SECONDS"
positive_integer BACKUP_KEEP "$BACKUP_KEEP"
positive_integer BACKUP_BUSY_TIMEOUT_MS "$BACKUP_BUSY_TIMEOUT_MS"

# Resolve relative paths before changing to the destination directory. Dot-command
# filenames below are generated locally, so arbitrary source/directory names are safe.
case "$SQLITE_PATH" in /*) ;; *) SQLITE_PATH=$PWD/$SQLITE_PATH ;; esac
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR=$PWD/$BACKUP_DIR ;; esac

backup_once() (
    mkdir -p "$BACKUP_DIR" || exit 1
    cd "$BACKUP_DIR" || exit 1
    exec 9>.busino-backup.lock || exit 1
    if ! flock -n 9; then
        log "Another SQLite backup is running"
        exit 1
    fi
    if [ ! -f "$SQLITE_PATH" ]; then
        log "SQLite source does not exist: $SQLITE_PATH"
        exit 1
    fi

    temporary=$(mktemp ".busino-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX") || exit 1
    trap 'rm -f -- "$temporary" "$temporary-journal" "$temporary-wal" "$temporary-shm"' EXIT
    trap 'exit 143' TERM
    trap 'exit 130' INT

    # SQLite's backup API includes committed WAL data without copying a live file.
    # The source is opened read-only and the CLI handles SQLITE_BUSY for a bounded time.
    sqlite3 -batch -bail -readonly "$SQLITE_PATH" \
        ".timeout $BACKUP_BUSY_TIMEOUT_MS" ".backup '$temporary'" || exit 1
    # Keep each published snapshot self-contained, regardless of the source's
    # journal mode. Restoring it must not require any WAL/SHM sidecars.
    sqlite3 -batch -bail "$temporary" 'PRAGMA journal_mode=DELETE;' >/dev/null || exit 1
    if [ "$(sqlite3 -batch -bail -readonly "$temporary" 'PRAGMA quick_check;')" != ok ]; then
        log "SQLite backup failed integrity validation"
        exit 1
    fi

    destination=${temporary#.}.sqlite
    mv -- "$temporary" "$destination" || exit 1
    log "SQLite backup created: $BACKUP_DIR/$destination"

    # Only complete snapshots in our exact filename namespace are eligible. Failed
    # temporary files never enter rotation. Recheck old files before removing them.
    snapshots=$(find . -maxdepth 1 -regextype posix-extended -type f \
        -regex './busino-[0-9]{8}T[0-9]{6}Z-[a-zA-Z0-9]{6}\.sqlite' \
        -printf '%T@ %f\n' | LC_ALL=C sort -rn | cut -d ' ' -f 2-)
    # Always retain the snapshot just published, including when several snapshots
    # finish in the same second or the system clock moves backwards.
    count=1
    printf '%s\n' "$snapshots" | while IFS= read -r snapshot; do
        [ -n "$snapshot" ] || continue
        [ "$snapshot" != "$destination" ] || continue
        count=$((count + 1))
        if [ "$count" -gt "$BACKUP_KEEP" ]; then
            if [ "$(sqlite3 -batch -bail -readonly "$snapshot" 'PRAGMA quick_check;')" = ok ]; then
                rm -- "$snapshot" || exit 1
                log "Expired SQLite backup removed: $snapshot"
            else
                log "Keeping unreadable SQLite backup for inspection: $snapshot"
            fi
        fi
    done
)

case "${1:-loop}" in
    once)
        backup_once
        ;;
    loop)
        # A shell waiting on a child otherwise delays SIGTERM until sleep finishes.
        sleeper=
        trap '[ -z "$sleeper" ] || kill "$sleeper" 2>/dev/null || true; exit 0' TERM INT
        while :; do
            if backup_once; then
                delay=$BACKUP_INTERVAL_SECONDS
            else
                log "SQLite backup failed; retrying in $BACKUP_RETRY_SECONDS seconds"
                delay=$BACKUP_RETRY_SECONDS
            fi
            sleep "$delay" &
            sleeper=$!
            wait "$sleeper" || true
            sleeper=
        done
        ;;
    *)
        log 'Usage: backup-sqlite [once|loop]'
        exit 2
        ;;
esac
