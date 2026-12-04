#!/bin/sh
# Run by the Dockerfile before it copies anything: the image that gets published (ghcr.io/itskevinb/porchlight) is built
# only from the exported public tree (scripts/export-public.sh, then the public repo's own release build). A checkout of
# the private repo still holds tools and files that must not ship in an image (the ArcFace converter, release tooling,
# private notes in tests); building from it is for local use only and must say so: --build-arg PORCHLIGHT_LOCAL_BUILD=1.
#   check-public-build.sh <build context folder>
root=${1:-.}
if [ -e "$root/services/models/stage_assets.py" ] || [ -e "$root/services/models/arcface_to_openvino.py" ]; then
  if [ -z "${PORCHLIGHT_LOCAL_BUILD:-}" ]; then
    echo "This is the private checkout, not the exported public tree: its image must never be published." >&2
    echo "Build and publish from the output of scripts/export-public.sh. For a local test image only: docker build --build-arg PORCHLIGHT_LOCAL_BUILD=1 ..." >&2
    exit 1
  fi
  echo "LOCAL build from the private checkout: do not push this image." >&2
fi
