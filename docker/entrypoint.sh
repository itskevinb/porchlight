#!/bin/sh
# One image, several jobs. The first start of `app` writes a starter /config/porchlight.json and the data folders.
set -e
# Started as root only to create the folders and hand them to the unprivileged user (uid 1000), then this script runs
# again as that user, in the groups groups.sh names: any compose group_add plus the GPU's render group read off
# /dev/dri, never root's own group 0.
if [ "$(id -u)" = 0 ]; then
  # uid 1000 owns what's inside /data and /config, so a link there could aim root's chown at anything in the container
  # (this script, say): root never follows one (chown -h) and leaves links alone. chmod has no -h: it runs below, as 1000.
  chown -h 1000:1000 /data
  for d in app detect search sound heard aim go2rtc credentials metrics; do
    if [ -L "/data/$d" ]; then echo "note: /data/$d is a link, left alone: remove it and restart"; continue; fi
    mkdir -p "/data/$d" && chown -h 1000:1000 "/data/$d"
  done
  mkdir -p /recordings
  # only where it's mounted writable (search mounts it read-only): there a failed chown is worth a note
  if [ -w /recordings ]; then
    chown -h 1000:1000 /recordings 2>/dev/null || echo "note: couldn't hand /recordings to uid 1000 (a NAS share squashing root?); recording needs it writable by uid 1000"
  fi
  for d in /config /models; do [ -d "$d" ] && [ ! -L "$d" ] && [ -w "$d" ] && chown -h 1000:1000 "$d" 2>/dev/null || true; done
  f=/config/porchlight.json # a plain file with one name only: never a link or a hard link to someone else's file
  if [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %h "$f")" = 1 ]; then chown -h 1000:1000 "$f" 2>/dev/null || true; fi
  groups=$(sh /opt/porchlight/docker/groups.sh)
  if [ -n "$groups" ]; then exec setpriv --reuid=1000 --regid=1000 --groups="$groups" "$0" "$@"; fi
  exec setpriv --reuid=1000 --regid=1000 --clear-groups "$0" "$@"
fi
[ -d /data/credentials ] && [ ! -L /data/credentials ] && chmod 700 /data/credentials 2>/dev/null || true # as uid 1000: harmless whatever it is
case "${1:-app}" in
  app)      [ -f /config/porchlight.json ] || { cp /opt/porchlight/docker/porchlight.json /config/porchlight.json; echo "wrote a starter /config/porchlight.json"; }
            exec node /opt/porchlight/apps/server/dist/index.js ;;
  models)   exec python3 /opt/porchlight/services/models/fetch_models.py /models ;;
  detect)   python3 /opt/porchlight/services/models/fetch_models.py --wait detect; cd /opt/porchlight/services/detect && STATE_DIRECTORY=/data/detect PORCHLIGHT_METRICS=/data/metrics/detect.prom exec python3 porchlight_detect.py ;;
  search)   python3 /opt/porchlight/services/models/fetch_models.py --wait search; cd /opt/porchlight/services/search && STATE_DIRECTORY=/data/search PORCHLIGHT_SEARCH_HOST=0.0.0.0 PORCHLIGHT_METRICS=/data/metrics/search.prom exec python3 porchlight_search.py ;;
  sound)    cd /opt/porchlight/services/sound && STATE_DIRECTORY=/data/sound PORCHLIGHT_METRICS=/data/metrics/sound.prom exec python3 porchlight_sound.py ;;
  heard)    cd /opt/porchlight/services/sound && STATE_DIRECTORY=/data/heard PORCHLIGHT_METRICS=/data/metrics/heard.prom PORCHLIGHT_YAMNET=/models/yamnet.xml PORCHLIGHT_PAUSE=/data/app/pause.json exec python3 porchlight_heard.py ;;
  aim)      cd /opt/porchlight/services/aim && STATE_DIRECTORY=/data/aim PORCHLIGHT_METRICS=/data/metrics/aim.prom exec python3 porchlight_aim.py ;;
  recorder) exec python3 /opt/porchlight/services/recorder/porchlight_recorder.py ;;
  auth)     shift; exec node /opt/porchlight/apps/server/dist/auth-cli.js "$@" ;;
  *)        exec "$@" ;;
esac
