#!/bin/sh
set -eu
exec bun run --cwd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)" lander:status "$@"
