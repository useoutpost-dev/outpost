#!/bin/sh
# Outpost server container entrypoint.
#
# Runs as root only long enough to make the mounted data volume writable by the
# unprivileged `node` user, then drops privileges for the server process itself.
# Fly mounts the volume over /data at boot, so the Dockerfile's build-time chown
# does not survive — it has to happen here, every boot.
set -eu

DATA_DIR="$(dirname "${OUTPOST_DB_PATH:-/data/outpost.db}")"

if [ "$(id -u)" = "0" ]; then
    if ! mkdir -p "$DATA_DIR"; then
        echo "entrypoint: cannot create data dir $DATA_DIR" >&2
        exit 1
    fi
    if ! chown node:node "$DATA_DIR"; then
        echo "entrypoint: cannot chown data dir $DATA_DIR" >&2
        exit 1
    fi
    # setpriv ships with util-linux in the Debian base; no gosu/su-exec needed.
    exec setpriv --reuid=node --regid=node --clear-groups "$@"
fi

# Already unprivileged (e.g. `docker run --user`): the volume must already be
# writable, so fail loudly here rather than deep inside SQLite.
if [ ! -w "$DATA_DIR" ]; then
    echo "entrypoint: data dir $DATA_DIR is not writable by uid $(id -u)" >&2
    exit 1
fi
exec "$@"
