#!/bin/sh
set -eu

private_fail() { printf 'PRIVATE_STORAGE: %s\n' "$*" >&2; exit 2; }
if [ -n "${MEDULLA_PRIVATE_DIRS:-}" ]; then
  [ "${BROKER_BOX_DOCKER:-}" = 1 ] && [ "$(id -u)" = 0 ] ||
    private_fail 'The existing Docker bootstrap must run before the user change.'
  case "${BROKER_BOX_UID:-}" in ''|*[!0-9]*) private_fail 'Invalid bootstrap UID.';; esac
  case "${BROKER_BOX_GID:-}" in ''|*[!0-9]*) private_fail 'Invalid bootstrap GID.';; esac
  [ "$BROKER_BOX_UID" -gt 0 ] || private_fail 'A non-root agent UID is required.'
  case "$MEDULLA_PRIVATE_DIRS" in :*|*:|*::*) private_fail 'Empty private target.';; esac
  private_remaining=$MEDULLA_PRIVATE_DIRS
  while [ -n "$private_remaining" ]; do
    private_dir=${private_remaining%%:*}
    case "$private_dir" in /workspace/*) ;; *) private_fail 'Private targets must stay under /workspace.';; esac
    [ -d "$private_dir" ] && [ "$private_dir" = "$(readlink -f -- "$private_dir")" ] ||
      private_fail "Target is absent or has a symlink: $private_dir"
    PRIVATE_MOUNT_TARGET="$private_dir" awk '
      { point=$5; gsub(/\\040/, " ", point); if (point==ENVIRON["PRIVATE_MOUNT_TARGET"]) found=1 }
      END { exit !found }
    ' /proc/self/mountinfo || private_fail "Target is not a mountpoint: $private_dir"
    case "$private_remaining" in *:*) private_remaining=${private_remaining#*:};; *) private_remaining=;; esac
  done
  private_remaining=$MEDULLA_PRIVATE_DIRS
  while [ -n "$private_remaining" ]; do
    private_dir=${private_remaining%%:*}
    exec 3< "$private_dir" || private_fail "Cannot open target: $private_dir"
    [ "$private_dir" = "$(readlink -f /proc/self/fd/3)" ] || private_fail "Target changed: $private_dir"
    chown --dereference "$BROKER_BOX_UID:$BROKER_BOX_GID" -- /proc/self/fd/3 ||
      private_fail "Cannot set target owner: $private_dir"
    exec 3<&-
    case "$private_remaining" in *:*) private_remaining=${private_remaining#*:};; *) private_remaining=;; esac
  done
fi
unset MEDULLA_PRIVATE_DIRS
exec /usr/local/bin/broker-box-entry /mnt/init-docker.sh "$@"
