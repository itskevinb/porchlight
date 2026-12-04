# Porchlight (Porchlight) in one image: the app, the detector, visual search and the recorder are separate services in
# docker/compose.yml, all built from this image with different commands. go2rtc runs from its own official image.
# Base: Debian 13, the same as the reference install: Node 24 LTS (NodeSource's apt repo, as deploy/porchlight/install.sh
# sets up; key docker/nodesource-repo.gpg.asc), Python 3.13, ffmpeg 7.

FROM debian:trixie-slim AS node
COPY docker/nodesource-repo.gpg.asc /etc/apt/keyrings/nodesource.asc
RUN echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
 && printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodesource

FROM node AS web
# Refuse to build an image from the private checkout (it would be publishable by mistake), see docker/check-public-build.sh.
ARG PORCHLIGHT_LOCAL_BUILD=
COPY docker/check-public-build.sh /tmp/check-public-build.sh
COPY services/models /tmp/ctx/services/models
RUN PORCHLIGHT_LOCAL_BUILD=$PORCHLIGHT_LOCAL_BUILD /tmp/check-public-build.sh /tmp/ctx
# python3/make/g++: better-sqlite3 builds itself if its prebuilt binary for this platform is missing.
# ca-certificates first: apt needs it for NodeSource's https repo.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && apt-get update && apt-get install -y --no-install-recommends nodejs python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/porchlight
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY apps apps
# The files outside apps/ that the server tests read: the model manifest and its fetcher (licences.test.ts,
# docker-quickstart.test.ts), the docker folder (go2rtc-config.test.ts: compose, go2rtc's image, guard and patches), and
# the README and this Dockerfile (docker-quickstart.test.ts). Only this build stage has them; docker-quickstart.test.ts
# checks this list against what the tests read.
COPY services/models/manifest.json services/models/fetch_models.py services/models/
COPY docker docker
COPY Dockerfile README*.md ./
# npm test only on the build machine's own platform: under emulation (the arm64 half of CI's multi-arch build, QEMU on
# amd64) the HTTP tests ran ~10x slower and timed out (v0.1.0, 2026-12-01). The same tests pass in the native build and
# CI's test job; the emulated platform is still built and its Python suites below still run.
ARG TARGETARCH
ARG BUILDARCH
RUN npm run build \
 && if [ "$TARGETARCH" = "$BUILDARCH" ]; then npm test; else echo "npm test skipped: $TARGETARCH built under emulation on $BUILDARCH"; fi \
 && npm prune --omit=dev

FROM node
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && apt-get update \
 && apt-get install -y --no-install-recommends \
      nodejs ffmpeg python3 python3-venv ca-certificates tini curl util-linux \
    && rm -rf /var/lib/apt/lists/*
# Intel iGPU/Arc drivers for the detector (x86 only): the same compute-runtime and IGC versions as the reference install (Debian 13 has
# no intel-opencl-icd), checksums from Intel's release pages. Unused without /dev/dri; ARM builds skip them.
ARG TARGETARCH
RUN if [ "$TARGETARCH" = "amd64" ]; then set -e; cd /tmp; \
      CR=https://github.com/intel/compute-runtime/releases/download/26.14.37833.4; \
      IGC=https://github.com/intel/intel-graphics-compiler/releases/download/v2.32.7; \
      for u in $IGC/intel-igc-core-2_2.32.7+21184_amd64.deb $IGC/intel-igc-opencl-2_2.32.7+21184_amd64.deb \
               $CR/intel-opencl-icd_26.14.37833.4-0_amd64.deb $CR/libigdgmm12_22.9.0_amd64.deb \
               $CR/libze-intel-gpu1_26.14.37833.4-0_amd64.deb; do curl -fsSLO "$u"; done; \
      printf '%s\n' \
        "64e5230788e3a31e611e8d815a141b1facb91e5f0ef239233ef3f0614bfe3fd6  intel-igc-core-2_2.32.7+21184_amd64.deb" \
        "3c9bddbfe558279402bbeaabcf9c63b8de46b956b0ad9625415fd35dda53ad52  intel-igc-opencl-2_2.32.7+21184_amd64.deb" \
        "2e15eeb4fe9c1bba467a655967373eec6a20dd04cc7159de53c359f17ab53e41  intel-opencl-icd_26.14.37833.4-0_amd64.deb" \
        "9d712f71c18baee076de9961dda71e8089291e1bd0deb5d649ab5ba5de114f97  libigdgmm12_22.9.0_amd64.deb" \
        "34ce5791160d87ce6d54edb558a4030858ee1dad2afb067b9c5c58d4cde774c6  libze-intel-gpu1_26.14.37833.4-0_amd64.deb" \
        | sha256sum -c -; \
      apt-get update && apt-get install -y --no-install-recommends ./*.deb ocl-icd-libopencl1 && rm -rf /var/lib/apt/lists/* /tmp/*.deb; \
    fi
COPY services/detect/requirements.txt /tmp/detect.txt
COPY services/search/requirements.txt /tmp/search.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir -r /tmp/detect.txt -r /tmp/search.txt
ENV PATH=/opt/venv/bin:$PATH PYTHONUNBUFFERED=1
WORKDIR /opt/porchlight
COPY --from=web /opt/porchlight/node_modules node_modules
COPY --from=web /opt/porchlight/apps/server/dist apps/server/dist
COPY --from=web /opt/porchlight/apps/server/package.json apps/server/
COPY --from=web /opt/porchlight/apps/web/dist apps/web/dist
COPY package.json ./
COPY services services
# Read: porchlight_recorder.py runs the upkeep from deploy/recorder/upkeep.py (its MAINT default)
COPY services/recorder/upkeep.py deploy/recorder/
COPY docker/entrypoint.sh docker/groups.sh docker/porchlight.json docker/
RUN (cd services/detect && python3 -m unittest -q test_detect_core.py) \
 && python3 services/models/test_fetch_models.py \
 && (cd services/search && python3 -m unittest -q test_search.py test_faces.py) \
 && python3 services/recorder/test_recorder.py \
 && useradd --system --uid 1000 --home-dir /nonexistent --shell /usr/sbin/nologin porchlight
# Licences, in the image itself (AGPL-3.0 sections 4 and 6; THIRD_PARTY_NOTICES.md): Porchlight's licence, the
# third-party notices with the written offer for the GPL / LGPL parts, and the exact source package and version of every
# Debian package and Python wheel installed here, so the matching source can be fetched (or asked for) for this image.
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/doc/porchlight/
RUN dpkg-query -W -f='${source:Package} ${source:Version}\n' | sort -u > /usr/share/doc/porchlight/debian-sources.txt \
 && pip list --format=freeze --disable-pip-version-check > /usr/share/doc/porchlight/python-packages.txt \
 && test -s /usr/share/doc/porchlight/debian-sources.txt && test -s /usr/share/doc/porchlight/python-packages.txt
# Everything a container writes: /data (state, logins, merged config), /recordings, /config (your settings).
ENV PORCHLIGHT_CONFIG=/data/porchlight.json \
    PORCHLIGHT_APPLY_BASE=/config/porchlight.json \
    PORCHLIGHT_APPLY_BASE_GO2RTC=/config/go2rtc.yaml \
    PORCHLIGHT_APPLY_STATE=/data/app \
    PORCHLIGHT_APPLY_CONFIG=/data/porchlight.json \
    PORCHLIGHT_APPLY_GO2RTC=/data/go2rtc/cameras.yaml \
    PORCHLIGHT_APPLY_CREDS=/data/credentials \
    PORCHLIGHT_APPLY_CRED_PREFIX=CAM_ \
    PORCHLIGHT_GO2RTC_RTSP=rtsp://go2rtc:8554/ \
    PORCHLIGHT_GO2RTC_API=http://go2rtc:1984 \
    PORCHLIGHT_SOUND_DIR=/data/sound \
    PORCHLIGHT_AIM_REQUESTS=/data/app/aim-requests \
    PORCHLIGHT_DETECT_DIR=/data/detect \
    PORCHLIGHT_ZONES=/data/app/zones.json \
    PORCHLIGHT_PAUSE=/data/app/pause.json \
    PORCHLIGHT_MODEL=/models/rfdetr-nano-int8.xml \
    PORCHLIGHT_CLIP_DIR=/models \
    PORCHLIGHT_RECORDER_STATE=/data/app/recorder-restarts.json \
    PORCHLIGHT_SITE=/data/app/site.json \
    PORCHLIGHT_STORAGE_STATE=/data/app/storage.json \
    PORCHLIGHT_RECORDING_METRICS=/data/metrics/recording.prom \
    PORCHLIGHT_EXIT_ON_CONFIG_CHANGE=1
# The release's tag and the address of its exact source tree (public/workflows/ci.yml build args), which the app reads at
# run time for its "Source code" links (AGPL-3.0 section 13, apps/server/src/about.ts); empty for any other build, which
# links the public repository. A modified build can set PORCHLIGHT_SOURCE_URL on the app container instead. Last, so a
# new release tag doesn't rebuild the layers above.
ARG PORCHLIGHT_VERSION=
ARG PORCHLIGHT_SOURCE_URL=
ENV PORCHLIGHT_VERSION=$PORCHLIGHT_VERSION PORCHLIGHT_SOURCE_URL=$PORCHLIGHT_SOURCE_URL
# GHCR links the package to this repository through the source label, so the package page shows the README (with the
# source directions for the image's GPL and LGPL parts).
LABEL org.opencontainers.image.source="https://github.com/itskevinb/porchlight"
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/porchlight/docker/entrypoint.sh"]
CMD ["app"]
