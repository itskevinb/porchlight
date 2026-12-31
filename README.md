# Porchlight NVR

**A free, self-hosted camera recorder (NVR) for your home**, with a phone app that tells you what actually happened
instead of how many times something moved. It runs on your own hardware, in Docker, and keeps your footage there.

> "Porchlight NVR" is the full name, to tell it apart from two small, unrelated GitHub projects that are also called
> porchlight. This is the one with cameras.

- **Records** your cameras all the time or only around activity, for as many days as you choose, on a local disk or a
  NAS. A scrub timeline on every camera, and clips of every moment.
- **Detects** people, cars, dogs, cats and other animals on your own machine (RF-DETR Nano), with zones and ignore
  areas you draw in the app.
- **Moments, not motion:** detections are grouped into moments ("Person and dog in the back yard, 2 min"), with a
  close-up and a clip. A "since you last looked" summary on the first screen.
- **Search by appearance**, on your machine: "white pickup truck", "person carrying a box".
- **Face recognition**, on your machine, on the cameras you choose: name a few faces of each person ("Who's this?" on a
  moment, or Settings → Faces) and their visits get their name ("Sam in Front porch"). Mark a decoration's face "Not a
  person". Faces of people you haven't named are deleted after 14 days. Uses OpenCV's YuNet and SFace (both permissively
  licensed). Off for every camera until you turn it on.
- **History**: every moment (who, what, where) is kept in a small database for a year, after the video itself has
  aged out, so you can filter Moments by person and ask "how many times did Sam come by this month?".
- **Phone alerts** by Web Push (iPhone Home Screen app, Android, desktop), per person and per camera: always, only when
  I'm away, only when nobody's home, quiet hours. Home/away comes from your phone's own automations.
- **Live view** of every camera, through one connection per camera (go2rtc), so cameras that choke on a second
  viewer stay up.
- **Accounts** for the household with passkeys (Face ID / fingerprint) or a password and authenticator code. Each
  person sees only the cameras you give them.
- **Optional Claude** (bring your own Anthropic API key): checks each outdoor alert before it reaches your phone and
  says what happened, answers questions in words ("did a package come today?"), and checks porch visits for packages
  left or picked up. Without a key, everything above still works.
- **Smoke and CO alarms, glass breaking, dog barks** heard through a camera's microphone, on your machine. The audio
  is analysed as it arrives and is never stored or sent anywhere.
- **Camera care:** it tells you when a camera has been moved, covered, gone blurry or offline, and can shift your zones
  to match a camera you re-aimed. Privacy masks (areas you draw) are blacked out of the pictures the detector writes (alert snapshots, close-ups), of clips you download, of the pictures the sound, aim and face services keep, and drawn over live view and playback in the web app. They are **not** applied to the recordings on disk, the restream, Apple Home, Home Assistant camera feeds or anything else that reads the restream.
- **Home Assistant** over MQTT (optional, off by default): "person at the front door", "car in the driveway" and
  similar as native entities, publish-only, with Claude's check (if you use it) applied first so a false alarm doesn't
  switch your lights on. See [Home Assistant and the API](#home-assistant-and-the-api).
- **A documented REST API** (`/api/v1`, optional, off by default): API keys with scopes, per-key cameras, live
  state and an event stream (server-sent events), an OpenAPI document served by the app.
- **Apple Home** (live view and snapshots, through go2rtc's HomeKit support) works on the bare-metal install only. It is **not supported in the Docker install**: pairing needs mDNS and ports on your LAN that Docker's bridge network doesn't give, and the compose file keeps go2rtc's API closed. The Apple Home page in Settings only appears when a camera is set up for it, which Docker never does.
- **Optional off-site copies** of alert clips to an S3-compatible bucket you own (for example Backblaze B2), using a key
  that cannot delete.

**Not included:** the iPhone app. The author's own native iPhone app (alerts through Apple's push service, snapshot
saving) is not part of this repository. The web app installs to your iPhone's Home Screen and gets alerts through Web
Push; Android and desktop work the same way.

## What you need
- An **x86-64** machine running Docker with Compose v2.17 or newer: a mini PC, a NUC, an old desktop, a NAS that runs
  containers. An **Intel CPU with integrated graphics** (or an Arc card) is the target: detection runs on the GPU in
  about 30 ms a frame on the Iris Xe it was measured on. Without one the detector falls back to the **x86 CPU** and
  gave the same results as the GPU on that machine, more slowly. Other Intel graphics (UHD, Arc) and AMD CPUs
  should work the same way but have not been tested yet. NVIDIA GPUs are not used.
- Cameras that speak **RTSP** (most do: Dahua/Amcrest/Lorex, Hikvision/Annke, Reolink, TP-Link Tapo, Axis, UniFi
  Protect, and many more). **Settings → Cameras → Add a camera** has presets for the common brands, tests the
  address and login, and sets everything up; you never edit a config file for a camera. Only Porchlight's go2rtc
  connects to your cameras (many cameras fall over with a second viewer); everything else reads its restream.
- Disk space: on the reference install a 1080p camera recorded all the time used about 6 GB a day. Set the days to
  keep per camera and a space limit; the oldest footage goes first.
- ARM (Raspberry Pi, Apple Silicon) can record and show live video, but detection is off there for now: the model's
  results on ARM CPUs are wrong.

## Install
```sh
git clone https://github.com/itskevinb/porchlight && cd porchlight/docker
cp .env.example .env          # time zone, where recordings go
docker compose up -d          # pulls the image, builds the patched go2rtc, downloads the models (10 files, ~370 MB)
# your one-time setup code: waits up to 5 minutes for it (an install that already has an admin prints none)
for i in $(seq 100); do docker compose logs app | grep "FIRST RUN" && break; sleep 3; done
docker compose logs app | grep -q "FIRST RUN" || echo "No setup code yet: see what the app says with: docker compose logs app"
```
**Models:** the `models` service downloads the ten model files from this project's `models-1` release and checks
their checksums; nothing to copy by hand. The detector and search wait, saying so in their logs, until it's done. To
host the files yourself, set `PORCHLIGHT_MODELS_URL` in `.env` to an `https://` folder holding them.

**Intel GPU:** uncomment the `devices: ["/dev/dri:/dev/dri"]` line under `detect` in `docker/compose.yml` and
`docker compose up -d`. The container joins the group that owns `/dev/dri` on your machine by itself, so there's no
group id to look up. The detector's log says `inference on GPU` when it's used.

**Live view on iPhone, iPad and Safari:** set `PORCHLIGHT_LAN_IP` in `.env` to this machine's address on your network
(`hostname -I | awk '{print $1}'`) so they can use WebRTC. Without it they still play live video over HLS, a few
seconds behind.

Open `http://<this machine>:8090`, enter the setup code from that log line and your name: you're the admin. Then
**Settings → Cameras → Add a camera**. On a plain `http://` address you sign in with a password and an authenticator
code; passkeys and phone notifications need HTTPS. Full guide, storage on another disk or a NAS, the Intel GPU, and
HTTPS: [docker/README.md](docker/README.md).

## Privacy: what goes to Anthropic and OpenAI
Everything runs on your machine. **Nothing is sent to Anthropic unless you add your own API key** in Settings → This
install (or the `ANTHROPIC_API_KEY` line in `.env`). Claude is optional and bring-your-own-key; you pay Anthropic for
what you use. Claude handles Ask and is the default for picture checks.
With a server `OPENAI_API_KEY` and explicit `visionPrimary` opt-in, **OpenAI can receive the outdoor pictures and
text below**, including watch phrases and camera notes, with `store: false`. Choose `"claude-with-sol"` to send
them to OpenAI after a temporary Anthropic failure or timeout. After a verification timeout and successful fallback, that model’s checks go directly to OpenAI for 15 seconds unless OpenAI fails. With `"sol"`, OpenAI receives them first
and Anthropic can receive them on failure. Without the OpenAI key or opt-in, checks go directly to Anthropic. Settings → This install shows the active route.
Picture checks only run on **outdoor** cameras with checks enabled. Ask remains Anthropic-only.
- **Alert and person checks:** for each alert and each person moment, two pictures: the whole frame with the
  detection outlined, and a close-up of it, plus the camera's name and the detected label. A moment can be checked up
  to three times. The verdict hushes false alarms; a hushed moment stays in the list, nothing is deleted.
- **"Alert in your words":** for each new close-up on such a camera, the same two pictures and your phrase.
- **Package check**, if you turn it on for a camera: before and after pictures of a visit.
- **Ask:** your question and a **text** log of recent moments on every camera that person can see, **indoor cameras and
  sounds included**: start time, how long, the camera's name and whether it is indoor, the labels (person, dog, smoke
  alarm, glass breaking...), the zone, the names of people you have named, and earlier descriptions of
  outdoor moments. Only text; no pictures.

Close-ups of people can show their faces, so those pictures go to the providers described above when the checks above are on. What is
**never** sent, with or without a key: any **picture** from an indoor camera (a camera set as indoor can't be
configured to send pictures), recordings, face vectors and the face-recognition model's work (matching runs on your
machine; only the name you gave someone appears in Ask's text), and **audio**: what a microphone heard is analysed
locally, though the *fact* that an alarm, glass or a bark was heard (a label and a time) appears in Ask's text log like
any other moment. Search by appearance runs locally. Phone
alerts go through your phone maker's push service, end to end encrypted. Porchlight collects no telemetry. How
each provider handles what you send is covered by its API terms.

## Home Assistant and the API
Both are off until you turn them on.
- **Home Assistant:** add an `mqtt` block to `config/porchlight.json` pointing at your broker (`"url": "mqtt://host:1883"`,
  with its own `username`), put the password in `docker/.env` as `MQTT_PASSWORD=...` (keep that file private;
  `docker compose up -d` passes it to the app), and Home Assistant discovers `binary_sensor`s for person, vehicle and
  animal at each camera, a motion sensor, an arrived/left event and a camera health sensor. Porchlight only publishes: it
  subscribes to nothing and takes no commands, so a broker outage never affects recording or alerts. To remove the
  entities again, set `"enabled": false` in the `mqtt` block and restart: on that start it connects once and clears
  every entity it announced. Deleting the block instead leaves the retained entities behind in your broker.
  Phone alerts never go through Home Assistant.
- **`/api/v1`:** set `"api": {"enabled": true}`, then make a key in Settings → API and Home Assistant. Keys are shown
  once and stored only as a hash; each has scopes and a camera list, and works only from your network unless you allow
  more. The app serves its own OpenAPI document at `/api/v1/openapi.json`.
- **Doorbell:** `"doorbell": {"url": "http://192.0.2.10:8095/api/doorbell", "camera": "porch_cam"}` and
  `DOORBELL_TOKEN=...` in `docker/.env`: while a person is at that camera (the same Claude-checked presence Home
  Assistant gets) Porchlight POSTs the URL with `Authorization: Bearer <token>`, at once on arrival and every 5 s while
  they stay. Never waited on, never retried, the token never logged (`docker/README.md`).

## Security notes
- **Put it behind HTTPS** if you reach it from outside, and use passkeys or a password plus authenticator code. First
  run needs a one-time code from the server's log, so a fresh install can't be claimed by a stranger who finds the port.
- **go2rtc's own API (port 1984) has no sign-in, and in the compose file it is never published.** The app runs inside
  go2rtc's network namespace (`network_mode: service:go2rtc`), so it reaches go2rtc on loopback and the app proxies live
  view. The other containers (aim, sound) reach that API from another address, and Porchlight's patched go2rtc
  (`docker/go2rtc/guard.yaml`, loaded last by every start) lets them fetch only `/api/frame.jpeg`, with a stream name
  rather than a URL. Config, restart, HomeKit settings and stream edits are loopback only, and `exec:` sources may only
  run ffmpeg. If go2rtc's container is restarted on its own (a crash), the app notices it has lost its network within
  about 10 seconds, exits, and Docker restarts it into the new one; its health check is `/healthz`.
- Sessions last 90 days and are tied to the browser; accounts see only the cameras you give them. An audit log (admins
  only, 90 days by default) records sign-ins, live views, clip downloads and settings changes, never passwords or tokens.
- Shared links, API keys and invite links are stored only as hashes. Camera passwords are kept in one file each, not in
  the config, and are masked in go2rtc's API. In Docker those files, the accounts file and the rest of the state live
  in one volume that every Porchlight container can read (they all run as the same unprivileged user), so the
  protection is against other users and machines, not between Porchlight's own containers.
- Each container starts as root only to prepare its folders, then drops to an unprivileged user (uid 1000) with no
  capabilities and no way to gain any, mounts only what it uses, and every service has memory and process limits. Security headers (a strict content policy) are on by default.
- It is a household tool, not hardened against a hostile network. Report problems privately through GitHub's security
  advisory form on the repository rather than in a public issue.

## Reaching it from outside your home
Passkeys and phone alerts need HTTPS. Put Porchlight behind a reverse proxy you already run (Caddy, Traefik, nginx),
or use Tailscale's HTTPS names, and set the address in `config/porchlight.json` (see the install guide), along with
`auth.trustProxy` so the app sees your visitors' own addresses (and `auth.cloudflare` only if Cloudflare is in front).
In Docker no visitor counts as on your home network until `auth.lan` names it (docker/README.md).
Don't publish go2rtc's port 1984: the app is the only way in.

## Licence
AGPL-3.0 (see [LICENSE](LICENSE)). If you run a modified Porchlight as a service for others, share your changes: set
`PORCHLIGHT_SOURCE_URL` to your source and the app's "Source code" links follow it (THIRD_PARTY_NOTICES.md, "Source code").
Third-party parts and their licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

### Source for the image's GPL and LGPL parts
The `ghcr.io/itskevinb/porchlight` image contains GPL and LGPL software from Debian 13 (FFmpeg, x264, x265, the GNU C
library, bash, coreutils and others) and from Python wheels (FFmpeg in opencv-python-headless, GCC's libgfortran and
libquadmath in numpy and opencv-python-headless). Each image lists the exact source package and version of everything
in it; read the lists without starting anything:

```sh
docker run --rm --entrypoint cat ghcr.io/itskevinb/porchlight:<tag> /usr/share/doc/porchlight/debian-sources.txt
docker run --rm --entrypoint cat ghcr.io/itskevinb/porchlight:<tag> /usr/share/doc/porchlight/python-packages.txt
```

Debian's source for each `<package> <version>` line is `apt-get source <package>=<version>` or
`https://snapshot.debian.org/package/<package>/<version>/`, which keeps every version Debian has published. Where the
rest comes from (Node.js, the Intel GPU packages, each wheel), and our written offer to provide any of it for as long
as an image is offered and three years after, are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), "Source code". Porchlight's
own source for an image is this repository at that image's tag.
