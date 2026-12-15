#!/usr/bin/env sh
# Logical MySQL backup. Exits non-zero (and leaves no file behind) when mysqldump
# fails: POSIX sh has no pipefail, so the dump is written to a temp file first
# instead of being piped straight into gzip (which used to produce a valid but
# empty 20-byte .sql.gz and report success).
set -eu

: "${MYSQL_HOST:?MYSQL_HOST is required}"
: "${MYSQL_PORT:=3306}"
: "${MYSQL_USER:?MYSQL_USER is required}"
: "${MYSQL_PASSWORD:?MYSQL_PASSWORD is required}"
: "${MYSQL_DB:?MYSQL_DB is required}"
: "${BACKUP_DIR:=/backups}"

umask 077
mkdir -p "$BACKUP_DIR"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$BACKUP_DIR/${MYSQL_DB}_${timestamp}.sql.gz"
tmp="$BACKUP_DIR/.${MYSQL_DB}_${timestamp}.sql.tmp"
trap 'rm -f "$tmp" "$tmp.gz"' EXIT

if ! MYSQL_PWD="$MYSQL_PASSWORD" mysqldump \
  --host="$MYSQL_HOST" --port="$MYSQL_PORT" --user="$MYSQL_USER" \
  --single-transaction --routines --events --databases "$MYSQL_DB" \
  > "$tmp"; then
  echo "mysqldump failed for $MYSQL_DB@$MYSQL_HOST (server not ready or wrong credentials)" >&2
  exit 1
fi

# A real dump always ends with this marker; a truncated one does not.
if ! tail -n 1 "$tmp" | grep -q "Dump completed"; then
  echo "mysqldump output is incomplete, refusing to keep it" >&2
  exit 1
fi

gzip -c "$tmp" > "$tmp.gz"
gzip -t "$tmp.gz"
mv "$tmp.gz" "$file"

echo "Created $file ($(wc -c < "$file") bytes)"
