# Third-party notices

Porchlight is licensed under the GNU Affero General Public License v3.0 (see `LICENSE`). It includes, downloads or
runs alongside the following work by others, each under its own licence.

## Models (downloaded by the `models` service)
| What | Source | Licence |
|---|---|---|
| Detector: RF-DETR Nano, exported to ONNX and quantised to INT8 for OpenVINO | Roboflow, github.com/roboflow/rf-detr | Apache-2.0 |
| Visual search: OpenCLIP ViT-B/32 `laion2b_s34b_b79k`, image and text towers in OpenVINO FP16 | LAION / OpenCLIP, github.com/mlfoundations/open_clip | MIT |
| Face detection: YuNet (`face_detection_yunet_2023mar.onnx`) | Shiqi Yu et al., OpenCV Zoo, github.com/opencv/opencv_zoo | MIT |
| Face recognition: SFace (`face_recognition_sface_2021dec.onnx`) | Yaoyao Zhong et al., OpenCV Zoo, github.com/opencv/opencv_zoo | Apache-2.0 |
| Glass breaking / barking: YAMNet (`yamnet.h5` weights in OpenVINO FP32, `yamnet.xml`) | Google, github.com/tensorflow/models (research/audioset/yamnet) | Apache-2.0 |

## Shipped in this repository
| What | Source | Licence |
|---|---|---|
| CLIP tokenizer vocabulary (`services/search/bpe_simple_vocab_16e6.txt.gz`, unchanged) | OpenAI CLIP, github.com/openai/CLIP | MIT |

## Logo and icons
| What | Source | Licence |
|---|---|---|
| Lantern (`camping-lantern`), used in the app icon and in-app mark (recoloured, with a flame and halo added) | IconOven by Appic Marketing (iconoven.com/icons), via Iconify (iconify.design) | MIT (copyright line and full text in the web app's `/licenses.md`, from `apps/web/licenses/IconOven-MIT.txt`) |
| The "settings" and "history" icons (copied path data, in `apps/web/src/components/Icon.tsx`) | Lucide, lucide.dev (neither is one of Lucide's Feather-derived icons) | ISC (copyright line and full text in the web app's `/licenses.md`, from `apps/web/licenses/Lucide-ISC.txt`) |

## Runs alongside (separate container or image layers)
| What | Source | Licence |
|---|---|---|
| go2rtc 1.9.15 (camera connections, restream, live view), rebuilt from source with two small patches of ours, and statically linked with its own Go dependencies (pion, miekg/dns, rs/zerolog, yaml and others, each MIT, BSD or Apache-2.0; `go.mod` and `go.sum` in its source list them) (`docker/go2rtc/patches`: an mDNS fix for Apple Home and a LAN guard on its API); the Go toolchain used for that build is not shipped. Built locally by `docker compose`, not published as an image | github.com/AlexxIT/go2rtc | MIT; our patches in `docker/go2rtc/patches` are offered under the same MIT licence as go2rtc (not the AGPL), so the patched go2rtc stays MIT |
| FFmpeg (Debian packages in the image) | ffmpeg.org | LGPL-2.1+ / GPL-2+ (Debian build) |
| Intel compute runtime 26.14.37833.4: OpenCL (`intel-opencl-icd`) and Level Zero (`libze-intel-gpu1`) GPU drivers (x86 image only, like the next two: downloaded from Intel's release pages with checksums checked) | github.com/intel/compute-runtime | MIT, with some headers under BSD-3-Clause and SGI Free B (`/usr/share/doc/<package>/copyright` in the image) |
| Intel Graphics Compiler 2.32.7 (`intel-igc-core-2`, `intel-igc-opencl-2`) | github.com/intel/intel-graphics-compiler | MIT for Intel's code; it includes LLVM and Clang (Apache-2.0 WITH LLVM-exception), SPIR-V Tools (Apache-2.0), the SPIR-V LLVM translator, libclc, SPIR-V headers and protobuf (BSD- and MIT-style), with every text in `/usr/local/lib/igc2/NOTICES.txt` in the image |
| gmmlib 22.9.0 (`libigdgmm12`) | github.com/intel/gmmlib | MIT |
| OpenVINO runtime (`openvino` wheel, runs every model above on the Intel GPU or the CPU) | github.com/openvinotoolkit/openvino | Apache-2.0 |
| Node.js 24 (NodeSource's Debian package) | nodejs.org | MIT (with the licences of its bundled parts, listed in Node's own `LICENSE`, `/usr/share/doc/nodejs/copyright` in the image) |
| npm and corepack, which come with NodeSource's Node.js package (`/usr/lib/node_modules/npm`, `/usr/lib/node_modules/corepack`; Porchlight doesn't use them at run time) | github.com/npm/cli, github.com/nodejs/corepack | npm: Artistic-2.0; corepack: MIT (each package's own `LICENSE` in its folder) |
| Python 3.13 and its standard library (Debian package) | python.org | PSF-2.0 |
| tini, curl, ca-certificates and the other Debian 13 packages of the base image | debian.org | their own licences, in `/usr/share/doc/*/copyright` inside the image |

## Libraries
Direct dependencies:

| Package | Licence |
|---|---|
| express, zod, @simplewebauthn/server, @simplewebauthn/browser, react, react-dom, qrcode | MIT |
| better-sqlite3 (bundles SQLite, which is in the public domain) | MIT |
| hls.js, @anthropic-ai/sdk | Apache-2.0 |
| web-push | MPL-2.0 (used unmodified) |
| @fontsource/instrument-sans, @fontsource/jetbrains-mono (Instrument Sans, JetBrains Mono) | SIL OFL 1.1 |
| numpy (its wheel bundles OpenBLAS, BSD-3-Clause, and libgfortran under the GPL runtime exception) | BSD-3-Clause |
| opencv-python-headless (its wheel bundles an LGPL-2.1 FFmpeg and other libraries) | Apache-2.0 (OpenCV), MIT (wheel packaging) |
| regex | Apache-2.0 |

What those packages pull in (from `package-lock.json`, runtime only; the Python wheels may bring small helpers of
their own: `pip show` inside the image lists them and their licences): MIT, ISC, BSD-2-Clause and
BSD-3-Clause for most (for example qs, asn1js, buffer-equal-constant-time), Apache-2.0 (ecdsa-sig-formatter, reflect-metadata, @opentelemetry/api),
0BSD (tslib), Unlicense (fast-sha256). Run `npm ls --omit=dev --all` and read each package's own `LICENSE` file for the
exact text. Of Porchlight's own npm dependencies, none is under a licence stricter than MPL-2.0 (web-push,
unmodified); the image's GPL and LGPL parts come from Debian and the Python wheels, and are listed under "Source code"
below.

## Licence texts
Each package's own licence text travels with it: `node_modules/<package>/LICENSE`, the Python wheels' `*.dist-info/`
folders, and `/usr/share/doc/*/copyright` for Debian packages, all inside the image. Porchlight's own `LICENSE` and this
file are in the image at `/usr/share/doc/porchlight/`. The web app's bundled libraries and fonts (React, hls.js,
qrcode, SimpleWebAuthn, the two font families), the lantern icon (MIT, Appic Marketing / IconOven) and the full Apache-2.0
text are in `licenses.md`, built next to the app and served at `/licenses.md` (linked as "Licences" at the bottom of
Settings and on the sign-in, first-run and invite pages). The model licences are at the sources listed above. If you
redistribute an image, keep those files in it. For the MPL-2.0 package (web-push) the source is its npm release,
unmodified.

## Source code
**Porchlight** (AGPL-3.0): this repository. The app (at the bottom of Settings and on the sign-in, first-run and invite
pages) and every shared link have a "Source code" link to the source of the version that is running. The server reads
it when it starts, from the `PORCHLIGHT_SOURCE_URL` environment variable (and the version from `PORCHLIGHT_VERSION`): a
release image has both set to its tag and the exact commit it was built from (build arguments set by the release
workflow), and with neither set the link is this repository. If you modify Porchlight and let others use it over a
network, AGPL-3.0 section 13 asks you to offer them your modified source: set `PORCHLIGHT_SOURCE_URL` to it, either as a
build argument (`docker compose build --build-arg PORCHLIGHT_SOURCE_URL=https://...`) or in the `app` service's
`environment:` in `docker/compose.yml`. A login in that URL is never shown.

**GPL and LGPL parts of the image** (FFmpeg and its codec libraries such as x264 and x265, the GNU C library, GCC's
runtime libraries, bash, coreutils, util-linux and the other Debian packages under the GPL or LGPL; libgfortran and
libquadmath in the numpy and opencv-python-headless wheels; the LGPL FFmpeg libraries in the
opencv-python-headless wheel). Each image lists exactly what it contains, and the README says how to read the lists
without running the app:
- `/usr/share/doc/porchlight/debian-sources.txt`: every source package installed with apt and its exact version.
  Debian's own packages: `apt-get source <package>=<version>`, or https://snapshot.debian.org/package/<package>/<version>/ ,
  which keeps every version Debian has published. Two entries are not Debian's: `nodejs` (NodeSource's build of Node.js,
  MIT; its source is https://nodejs.org/dist/ under `v<version>`, the part before `-1nodesource`) and, on x86, the Intel
  GPU packages (`intel-compute-runtime`, `intel-gmmlib`, `intel-igc-core-2` and `intel-igc-opencl-2`: the release tag of
  that version at github.com/intel/compute-runtime, github.com/intel/gmmlib and github.com/intel/intel-graphics-compiler).
- `/usr/share/doc/porchlight/python-packages.txt`: every Python package and its exact version. Their sources are the
  projects' releases of that version: numpy (github.com/numpy/numpy), opencv-python-headless (github.com/opencv/opencv-python:
  its tag for that version has the scripts that build its FFmpeg from FFmpeg's own source release), openvino
  (github.com/openvinotoolkit/openvino) and regex (pypi.org/project/regex). The GCC runtime libraries bundled
  in the numpy and opencv-python-headless wheels (the same files in both, in their `.libs` folders: on x86
  `libgfortran-83c28eba` and `libquadmath-2284e583`, on arm64 `libgfortran-e1b7dfc8` and no libquadmath) are GCC 8's
  (only `GFORTRAN_8` symbols), as shipped by the wheels' build image, manylinux_2_28 (AlmaLinux 8, GCC 8.5.0): their
  source is AlmaLinux 8's `gcc` source package, https://vault.almalinux.org/ .

**Written offer.** For as long as we offer a given image of Porchlight (`ghcr.io/itskevinb/porchlight:<tag>`) for
download, and for at least three years after we stop offering it, we will give anyone who asks a complete machine-readable copy of the
corresponding source code of every GPL or LGPL component in that image, on a medium customarily used for software
interchange, for no more than our cost of physically making the copy. Ask by opening an issue in this repository
(https://github.com/itskevinb/porchlight) naming the image tag.

## Not included
- The ArcFace face model (InsightFace `buffalo_l`) is under a non-commercial licence, so it is not in the model
  manifest, is never downloaded and no converter for it is included. Porchlight uses SFace (above).
- The iPhone app is not part of this repository.

Development-only tools (TypeScript, Vite, Vitest, tsx) are not shipped in the image.
