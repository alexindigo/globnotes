#!/bin/sh
set -eu

# Resolve and validate before filesystem/ownership effects. Preserve operator env.
projection=$(deno run --cached-only --allow-read --allow-write --allow-env server/config/cli.ts --prepare-shell) || exit 1
eval "$projection"
EXEC_TOOL=${EXEC_TOOL:-su-exec}
owner_path=$LAUNCH_NOTES
if [ -z "$owner_path" ] || [ ! -d "$owner_path" ]; then
    owner_path=$LAUNCH_BASE
fi
if [ -z "${PUID:-}" ]; then
    PUID=$(stat -c %u "$owner_path" 2>/dev/null || echo 1000)
    if [ "$PUID" = 0 ]; then PUID=1000; fi
fi
if [ -z "${PGID:-}" ]; then
    PGID=$(stat -c %g "$owner_path" 2>/dev/null || echo 1000)
    if [ "$PGID" = 0 ]; then PGID=1000; fi
fi

own_metadata() {
    [ -d "$1" ] || return 0
    metadata_root=$(realpath "$1") || return 1
    eval "set -- $launch_notes_roots"
    for notes_root do
        if [ -d "$notes_root" ]; then notes_root=$(realpath "$notes_root") || return 1; fi
        case "$notes_root/" in
            "${metadata_root%/}/"*)
                echo "WARNING: metadata ownership skipped because it would include mounted notes" >&2
                return 0 ;;
        esac
    done
    if ! chown -R "$PUID:$PGID" "$metadata_root"; then
        echo "WARNING: could not own metadata directory (root-squashed mount?)" >&2
    fi
}

if [ "$(id -u)" -eq 0 ] && [ "$(id -g)" -eq 0 ]; then
    # The projection quotes each list element separately, including newlines.
    own_metadata "$LAUNCH_INSTANCE_METADATA"
    eval "set -- $LAUNCH_VAULT_METADATA_DIRS"
    for directory do own_metadata "$directory"; done
    exec "$EXEC_TOOL" "$PUID:$PGID" deno run --unstable-worker-options --cached-only --allow-net --allow-read --allow-write --allow-env server/main.ts
fi
exec deno run --unstable-worker-options --cached-only --allow-net --allow-read --allow-write --allow-env server/main.ts
