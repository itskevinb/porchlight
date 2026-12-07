# go2rtc for the Docker install: the official image with its binary swapped for one built with Porchlight's patches
# (docker/go2rtc/patches: the mDNS responder answers the TXT/SRV/A questions Apple devices resolve a HomeKit camera
# with; stock go2rtc answers only PTR, so Add Accessory fails; and a LAN guard: only loopback may change config, restart
# or touch HomeKit, see 0002-lan-guard.patch). Patch 0004 tries a preload
# whose source failed at start again until it starts. Reports version 1.9.15+porchlight.3.
# Keep GO2RTC, its commit and the images in step with deploy/go2rtc/build-patched.sh. Tags can move, so the source is
# checked against the tag's commit and both images are pinned by digest (DEPLOY-18; looked up 2026-11-25).
ARG GO2RTC=1.9.15
ARG GO2RTC_COMMIT=7c05066c90ab6ad1fccb506d5f0408aa31ebe60f
ARG GO2RTC_IMAGE=alexxit/go2rtc:1.9.15@sha256:e098de5c2f8040dc3d4784ed2d5cfdac3b0979f9349afe587ef6a670a14b9f4d
FROM --platform=$BUILDPLATFORM golang:1.27.3-trixie@sha256:af1bfc2614ebb1dbd31af514b78740fd678850e76498762b425ecee4c5c6ea80 AS build
ARG GO2RTC GO2RTC_COMMIT TARGETOS TARGETARCH
RUN git clone -q --depth 1 --branch v${GO2RTC} https://github.com/AlexxIT/go2rtc.git /src \
 && if [ "$(git -C /src rev-parse HEAD)" != "$GO2RTC_COMMIT" ]; then echo "go2rtc v${GO2RTC} is not commit $GO2RTC_COMMIT: the tag moved" >&2; exit 1; fi
COPY docker/go2rtc/patches /patches
WORKDIR /src
RUN for p in /patches/*.patch; do git apply "$p"; done \
 && go test ./internal/api/ \
 && go test -run Preload ./internal/streams/ \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags "-s -w" -o /go2rtc .

FROM ${GO2RTC_IMAGE}
COPY --from=build /go2rtc /usr/local/bin/go2rtc
COPY docker/go2rtc/guard.yaml /etc/porchlight/go2rtc-guard.yaml
RUN go2rtc -version | grep -q "+porchlight.3"
