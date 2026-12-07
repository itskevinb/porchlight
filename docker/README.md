# Running Porchlight with Docker

Needs an **x86-64** machine (any Intel/AMD PC or mini PC). An Intel iGPU makes detection fast but isn't required:
without one the detector runs on the CPU and gives the same results, just slower. ARM machines (Raspberry Pi, Apple
Silicon) can record and show live video, but detection is switched off there for now: the model's ARM results are
wrong (see "ARM" below).

## Start
```sh
cd docker
mkdir -p models config recordings
docker compose up -d        # the `models` service downloads ~370 MB of models (10 files) into ./models, checksums checked
# your one-time setup code: waits up to 5 minutes for it (an install that already has an admin prints none)
for i in $(seq 100); do docker compose logs app | grep "FIRST RUN" && break; sleep 3; done
docker compose logs app | grep -q "FIRST RUN" || echo "No setup code yet: see what the app says with: docker compose logs app"
```
Open `http://<this machine>:8090`, enter the setup code and your name: that makes you the admin. Choose a password, add
the code to an authenticator app, and you're in. Then:
- Settings → This install: your time zone, and a Claude API key if you want descriptions, false-alarm checks and Ask.
- Settings → Cameras → Add a camera.
- Settings → People: invite the rest of the household.

On `http://<this machine>:8090` (or `http://localhost:8090`) you sign in with your password and authenticator code;
Porchlight offers passkeys only on an address listed in `auth.origins`, and the starter lists none you can reach. Invite
links (Settings → People) use the address you're on when you make them.

For passkeys and phone notifications Porchlight must be reached over HTTPS (a reverse proxy, or Tailscale's HTTPS
names): set `auth.rpId` (the host name), `auth.origins` (`https://` + that name), `auth.publicUrl` (invite links then
use it from any address) and `notify.publicUrl` in `config/porchlight.json` to that address and
`docker compose restart app`. Passkeys are offered wherever the browser's address is in `auth.origins`, whatever the
proxy does. Also set `auth.trustProxy` for the proxy, as "Behind a reverse proxy" below says: only then does the app
believe the visitor addresses the proxy passes on, which sign-in limits and the audit log use.

The starter leaves both public addresses out: alert links and pictures then open on whatever address each phone turned
notifications on from. Shared clip links and the pictures in iPhone app alerts need a whole address: either
`notify.publicUrl` or `auth.publicUrl` is enough (alerts use `notify.publicUrl` first, then `auth.publicUrl`).

### Behind a reverse proxy
Tell the app where the proxy connects from, or it can't tell your visitors apart (they all share the proxy's address:
one stranger's wrong passwords lock everyone out), session cookies aren't marked Secure and HSTS stays off. There are
two safe setups:
- **A proxy on this machine** (Caddy, nginx, Traefik or `tailscale serve` on the host): put `PORCHLIGHT_LISTEN=127.0.0.1`
  in `.env`, so only this machine reaches :8090 (your phones go through the proxy), and set `"trustProxy": "loopback,
  gateway"` in `auth`. `gateway` is the Docker network's gateway, where the host's connections into the container come
  from. The app ignores `gateway` (and says so in its log) unless the port is published on 127.0.0.1: otherwise
  Docker's own port forwarder hands other visitors over from that same address (IPv6 visitors, rootless Docker), and
  trusting it would let them name any address they like. On Docker Desktop the host's connections arrive from its
  VM's address instead: with the port on 127.0.0.1, list the address the app names in its `X-Forwarded-For from ...`
  line.
- **A proxy in another container** on Porchlight's compose network: `"trustProxy": "loopback, network"` (the gateway
  is never part of `network`), and `PORCHLIGHT_LISTEN=127.0.0.1` too if nothing else needs :8090.
- A proxy on another machine: `"loopback, <its address>"`, and keep that machine the only way in from outside.

The app logs `X-Forwarded-For from ..., which auth.trustProxy doesn't trust` once if a proxy it doesn't trust is in
front of it. Only if **Cloudflare** is in front of your proxy, also set `"cloudflare": true` in `auth`: the visitor's
address then comes from Cloudflare's `CF-Connecting-IP`, believed only from Cloudflare's own addresses. Leave it off
otherwise: any other proxy passes a visitor's own copy of that header through.

What counts as "on your network" (no per-name sign-in limit, live tiles at home, `/metrics`, `/api/health`, API keys
made for the home network only): in Docker, **nothing, until you say**. Docker's forwarders hand visitors over from
addresses that say nothing about them: the Docker network's gateway (the host itself, IPv6 visitors, rootless Docker),
and on Docker Desktop one address of its VM for every visitor, the internet's too. To have your house count, name its
LAN in `auth`, e.g. `"lan": "10.0.0.0/24"` (addresses, CIDRs, or `uniquelocal` for every private address), and
`docker compose restart app`: a visitor whose own address reaches :8090 inside it (Linux Docker keeps it for IPv4) is
then at home. The gateway never counts, listed or not, and nothing that came through a proxy does. On Docker Desktop
and rootless Docker every visitor shares one address, so leave `lan` out there. Prometheus scraping `/metrics` needs
its address in `lan` too. Outside Docker the default is every private address.

Camera addresses: Settings → Cameras refuses this machine, loopback, link-local, carrier-grade NAT (`100.64.0.0/10`,
Tailscale included), multicast and the compose service names, after resolving a name once; Test dials that one
address. go2rtc resolves a saved name again on every reconnect, so a name whose DNS someone else controls can later
lead elsewhere: type the camera's IP address to pin it.

Models come from the release of github.com/itskevinb/porchlight whose tag matches the image's own model list
(`models-1`), with nothing to set. To host them yourself set `PORCHLIGHT_MODELS_URL` to an `https://` folder (`file://`
only for a folder mounted into the `models` container), or copy the files listed in `services/models/manifest.json`
into `./models` by hand. The detector and search wait, with a message in their logs, until their files are there. Licences: RF-DETR Nano is Apache-2.0 (Roboflow), the CLIP model is OpenCLIP
ViT-B/32 laion2b_s34b_b79k, MIT (LAION).

## Where the image comes from
`ghcr.io/itskevinb/porchlight` is built only from the exported public tree (`scripts/export-public.sh`, then the public
repo's release build), never from the private checkout: the Dockerfile refuses that (`docker/check-public-build.sh`)
unless you pass `--build-arg PORCHLIGHT_LOCAL_BUILD=1` for a throwaway local image. `docker compose build` from the
public repo makes the same image locally.

## Storage
Recordings go to the folder `PORCHLIGHT_RECORDINGS` in `.env` names (copy `.env.example`). How much space depends on each
camera's bitrate more than its resolution. Measured on the reference install: a 1080p Wi-Fi camera recorded all the
time used about 6 GB a day, a 704×480 stream at a high bitrate about 12 GB a day, and indoor cameras recording only
around activity 5 to 10 GB a day. Five days of four cameras came to about 170 GB.

- **Another disk:** mount it on the host and point at a folder on it: `PORCHLIGHT_RECORDINGS=/mnt/disk2/porchlight`.
- **A NAS:** mount the share on the host (so it's there after a reboot) and point at it.
  - NFS, in `/etc/fstab`: `nas.local:/volume1/porchlight  /mnt/nas/porchlight  nfs  rw,hard,_netdev  0 0`
  - SMB, in `/etc/fstab`: `//nas.local/porchlight  /mnt/nas/porchlight  cifs  credentials=/root/.smb-porchlight,uid=0,gid=0,noserverino,_netdev  0 0`
    (`noserverino` avoids stale file errors on Samba).
  - Then `PORCHLIGHT_RECORDINGS=/mnt/nas/porchlight` and `docker compose up -d`.
  - Prefer docker's own NFS volume? Replace the recordings line in compose.yml with a named volume:
    `volumes: { recordings: { driver: local, driver_opts: { type: nfs, o: "addr=nas.local,rw,nfsvers=4", device: ":/volume1/porchlight" } } }`
    and mount `recordings:/recordings` on the `app` and `recorder` services.

In the app, **Settings → This install → Storage** shows where recordings live, how full the disk is, what each camera
uses and keeps, and the **space limit**: when the disk passes it (90% by default), the oldest recordings go first, from
any camera, whatever their days say. Each camera's days are set on its own settings page.

## What runs
| Service | Job |
|---|---|
| `models` | one-shot: downloads and verifies the model files, then exits |
| `go2rtc` | the only thing that connects to your cameras; everything else reads its restream |
| `app` | web app + API on :8090; applies camera changes made in the app |
| `recorder` | one ffmpeg per recorded camera, retention, restarts a stalled recording |
| `detect` | people, cars and animals (RF-DETR Nano, OpenVINO) |
| `search` | visual search (CLIP) over what the detector saw |

Data: the `data` volume (accounts, settings, logins, events), `./recordings`, `./config`. Back up `data` and `config`.

## Intel iGPU
Uncomment `devices: ["/dev/dri:/dev/dri"]` under `detect` in compose.yml and `docker compose up -d detect`. The
container starts as root only long enough to join whichever group owns the GPU's render nodes (`docker/groups.sh`; the
render group's number differs between distributions; the card nodes' group isn't joined), then runs as uid 1000. A `group_add` you add yourself is kept
too. The x86 image carries Intel's compute runtime 26.14 + IGC 2.32.7 (the
versions the reference install runs on an Iris Xe). The detector log says `inference on GPU` when it's in use.

## Claude (optional, bring your own key)
Everything runs on your machine by default: detection, recording, phone alerts (straight from the detector) and search
by appearance (CLIP), which is also what the Ask tab does without a key.

The Claude-assisted features need **your own Anthropic API key**, entered in **Settings → This install** (it's checked
with Anthropic before it's saved; or set `ANTHROPIC_API_KEY` on the `app` service). You pay Anthropic for what you use:
- **Ask** answers questions in words ("did a package come today?", "when did the dogs last go out?").
- **Alert checks**: Claude looks at each outdoor alert first, hushes false alarms and says what happened.
- **Package check**: before/after pictures of each visit, was a package left or picked up.

What goes to Anthropic (outdoor cameras with the Claude options on): for each alert and person moment, the whole frame
with the detection outlined plus a close-up of it (close-ups of people can show faces); for "alerts in your words", the
same two pictures and your phrase; for the package check, before and after pictures; and Ask's text log of moments
(times, cameras, labels, descriptions, names you gave people) for every camera the asker can see, indoor cameras and
heard sounds included, as text only. Indoor cameras' pictures, recordings, face vectors and audio never leave your
machine. The full list is in the main README.

Set the key in the app, or put `ANTHROPIC_API_KEY=...` in `docker/.env` (keep it private).

## Off-site copies (optional)
Add an `offsite` block to `config/porchlight.json` (an S3 or B2 bucket) and put the key in `.env` as `OFFSITE_KEY_ID=...`
and `OFFSITE_KEY=...` (ideally a key that can write but not delete; keep the file private), then `docker compose up -d`.
Settings → Off-site copies shows whether it's on.

## Home Assistant (optional)
Add an `mqtt` block to `config/porchlight.json` (`"url": "mqtt://host:1883"`, `username`) and `MQTT_PASSWORD=...` to
`.env`, then `docker compose up -d`. To remove the entities again set `"enabled": false` in that block and restart
`app`; deleting the block leaves the retained entities in your broker.

## Doorbell (optional)
While a person is at one camera (the same Claude-checked presence Home Assistant gets), Porchlight can POST a URL on
your network with a bearer token: at once when they arrive, then every `repeatSeconds` (5; keep it above the receiver's cooldown and below its hold) while they're there, each
with a `timeoutSeconds` (5) limit and never waited on. Made for dipping the music in the house when someone is at the
door. Add `"doorbell": {"url": "http://192.0.2.10:8095/api/doorbell", "camera": "porch_cam"}` to
`config/porchlight.json` and `DOORBELL_TOKEN=...` to `.env`, then `docker compose up -d`. The app's log says
`doorbell on (...)` or why it's off; `porchlight_doorbell_rings_total` counts the answers. Failures are logged at most once
every 10 minutes and only stretch the gap to the next ring (up to 2 minutes, back to the start for the next visit);
nothing is retried.

## Network layout
`app` joins `go2rtc`'s network (`network_mode: service:go2rtc`), so it talks to go2rtc on 127.0.0.1, and that container
publishes :8090 (the app) and :8555 (WebRTC). go2rtc's API on :1984 is never published; the other containers reach it
as another host, and `guard.yaml` (baked into the go2rtc image, loaded after every other config) gives them only
`/api/frame.jpeg`. `search` (its API has no sign-in) is alone on an internal network with go2rtc, so only the app
reaches it and it has no way out. Every container starts as root just long enough to prepare its folders, then runs as
uid 1000 with no capabilities and `no-new-privileges`, and mounts only what it uses (`./config`: the app, and go2rtc
read-only; the recordings: the app, the recorder, and search read-only). If go2rtc's container restarts on its own, the app is left in the old network; it notices within
about 10 s, exits, and Docker restarts it into the new one (`restart: unless-stopped`, health check on `/healthz`).
`docker compose restart go2rtc` restarts `app` after it as well (Compose 2.17+).

**WebRTC (Safari, iPhone, iPad):** inside Docker's bridge network go2rtc only knows its container address, which no
phone can reach, so it offers none. Set `PORCHLIGHT_LAN_IP` in `.env` to this machine's address on your network
(`hostname -I | awk '{print $1}'`) and `docker compose up -d`: compose hands go2rtc `<that address>:8555` as its WebRTC
candidate, on the port it publishes. Left empty, those browsers play live video over HLS instead (a few seconds
behind); Chrome and Firefox use the app's own socket and don't need it. A `webrtc: candidates:` list in
`config/go2rtc.yaml` replaces it.

**Apple Home isn't supported in Docker** (pairing needs mDNS and ports on the LAN; the bridge network and the closed
API prevent both).

**Upgrading a test install:** an earlier test build's `config/porchlight.json` has `"go2rtcUrl": "http://go2rtc:1984"`.
Change it to `"http://127.0.0.1:1984"`, or delete `config/porchlight.json` so a fresh starter is written (your
cameras live in the `data` volume, but any `mqtt` or `api` block you added there is lost), then `docker compose up -d`.
A `config/porchlight.json` written by v0.1.0 has `"publicUrl": "https://localhost"` under `auth` and under `notify`:
delete both entries (or set your HTTPS address) so invite links and alert links use the address you're on instead of
`https://localhost`.

## ARM
OpenVINO 2026.4's ARM CPU path runs the INT8 detector but scores real objects at 0.1-0.2 (a dog the x86 CPU scores
0.69), so the detector refuses to start on ARM rather than report junk. Set `PORCHLIGHT_ALLOW_ARM=1` on `detect` only to
experiment. A full-precision model for ARM is future work.
