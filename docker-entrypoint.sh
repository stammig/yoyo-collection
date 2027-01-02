#!/bin/sh
# Runs the app as the unprivileged `node` user.
#
# The container starts as root only to hand the data volume over: earlier images
# ran as root, so an existing /data belongs to root and `node` couldn't write
# to it. Everything after this script runs as `node`.
set -e

# Already unprivileged (e.g. `user: 1000:1000` in docker-compose.yml): just run.
[ "$(id -u)" = 0 ] || exec "$@"

as_node() { HOME=/home/node setpriv --reuid=node --regid=node --init-groups "$@"; }

# Only what isn't node's already, so this is instant after the first start.
find /data ! -user node -exec chown -h node:node {} + 2>/dev/null || true

# Some storage can't be handed over (network shares, a container without the
# needed capabilities, a custom DB_PATH or UPLOAD_DIR outside /data). An update
# must not take a working site down, so then it keeps running as root.
blocked=
for dir in "$(dirname "$DB_PATH")" "$UPLOAD_DIR" "${RESTORE_TMP_DIR:-/tmp}"; do
  mkdir -p "$dir" 2>/dev/null || true
  as_node test -w "$dir" 2>/dev/null || blocked="$blocked $dir"
done
for file in "$DB_PATH" "$DB_PATH-wal" "$DB_PATH-shm"; do
  [ ! -e "$file" ] || as_node test -w "$file" 2>/dev/null || blocked="$blocked $file"
done
if [ -n "$blocked" ]; then
  echo "⚠️  Running as root, because the 'node' user (uid 1000) can't write to:$blocked. If that is a normal folder, run 'chown -R 1000:1000' on it and restart to drop root." >&2
  exec "$@"
fi

export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups "$@"
