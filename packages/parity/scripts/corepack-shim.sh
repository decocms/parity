#!/bin/sh
# corepack, pnpm, pnpx, yarn and yarnpkg in the worker image (Dockerfile.worker links them all here).
# Corepack has one home, which it both looks in and downloads to. The versions the image carries are in
# /opt/corepack, read-only: used as the home, a project whose `packageManager` pins any other version
# fails. So the home stays the user's, which a sandbox mounts empty, and the image's versions are linked in.
image=/opt/corepack
home=${COREPACK_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/node/corepack}
for from in "$image"/v1/*/*; do
  to=$home${from#"$image"}
  # Two first calls can race: the one that loses finds the link there, which is all it wanted.
  [ -e "$to" ] || { mkdir -p "${to%/*}" && ln -s "$from" "$to"; } 2>/dev/null
done
exec node "$image/dist/$(basename "$0").js" "$@"
