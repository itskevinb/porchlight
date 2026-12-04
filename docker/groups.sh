#!/bin/sh
# The supplementary groups the unprivileged user (uid 1000) runs with, comma-separated for setpriv --groups: the ones
# Docker gave this container (compose group_add) and whichever group owns the GPU's render nodes passed in with
# `devices: ["/dev/dri:/dev/dri"]`. Only the render nodes: OpenVINO needs nothing else, so the card nodes' group (usually
# video) isn't joined. The render group's number differs from host to host and the image has no group of that name, so
# it is read off the devices themselves: uncommenting `devices` is all the GPU needs (public review 3.3).
# Never root's group (0). Arguments, for the test: the device folder and the current groups.
dri=${1:-/dev/dri}
have=${2:-$(id -G)}
{
  for g in $have; do echo "$g"; done
  for f in "$dri"/renderD*; do
    [ -e "$f" ] && ls -lnd "$f" | awk '{print $4}'
  done
} | grep -vx 0 | sort -un | paste -sd, -
