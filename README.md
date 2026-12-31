# Shinobi Rewind

[English](README.md) | [한국어](README_KOR.md)

An unofficial, self-hosted companion for finding Shinobi recordings by exact time, reviewing up to six cameras on one shared timeline, and preserving explicitly favorited segments on a separate archive drive.

![Shinobi Rewind recorded review with six synthetic camera feeds](docs/assets/shinobi-rewind-demo.jpg)

_Synthetic demo only. No real CCTV footage, site details, private addresses, or operator data are shown._

The operator UI supports Korean and English. The language switch in the top bar is saved in browser storage; first-time visitors use their browser language, with English as the fallback.

## Run

`make run` builds the embedded React UI and launches demo mode at `http://localhost:8080`. Demo mode includes recording, gap, and corrupt timeline states and deliberately reports `모션 데이터 사용 불가 · detector off`.

For a live, read-only installation copy `.env.example` to `.env`, set `DEMO_MODE=false`, and provide `SHINOBI_URL`, `SHINOBI_GROUP_KEY`, and `SHINOBI_API_KEY` through your secret manager. Prefer a dedicated RTSP-to-HLS bridge through `LIVE_HLS_URL`; it keeps live-view reconnects independent from Shinobi recording. Bridge path names are derived server-side from the camera ID and quality. `SHINOBI_LOW_STREAM_CHANNEL` remains an optional compatibility path and must not share a multi-input FFmpeg process with recording cameras. Credentials and upstream recording paths are never sent to the browser or included in request logs.

The included Compose example joins an existing `cctv` Docker network and binds to `127.0.0.1:8092` by default. Override `SHINOBI_REWIND_BIND_IP` and `SHINOBI_REWIND_PORT` in the deployment environment; keep site-specific addresses out of the public repository.

## Container image

Release tags publish a multi-stage Docker image to `ghcr.io/blkpark/shinobi-rewind`. Pin a released version in production instead of a floating tag:

```sh
docker pull ghcr.io/blkpark/shinobi-rewind:v0.5.1
```

The image contains this project's license and [third-party notices](THIRD_PARTY_NOTICES.md). It still requires a local `.env`, a trusted network, and an existing Shinobi deployment.

`npm` is only required to build the embedded web UI; the running Go service and release image do not use an npm cache. A build host that needs a custom cache location can set `NPM_CONFIG_CACHE` in its shell or CI environment. Do not put that build-only path in the application's runtime `.env` file.

## Security boundary

Shinobi Rewind is designed for a trusted LAN or an authenticated VPN/reverse proxy. It does not provide user authentication. In particular, archive creation is a write operation, so never expose the service directly to the public internet. Keep the default loopback bind unless an external access-control layer protects every route. See [SECURITY.md](SECURITY.md) before operating with real cameras.

Set `ARCHIVE_ROOT` to a dedicated writable directory to enable favorite preservation. The service streams the completed original segment from Shinobi into a `.part` file, verifies its byte count and SHA-256 digest, and atomically publishes only the verified copy. The archive is intentionally independent of browser favorite removal and exposes no permanent-delete API while the LAN service has no authentication boundary.

## API

`GET /api/v1/capabilities`, `/cameras`, `/timeline?date=YYYY-MM-DD&camera=...`, `/events?from=RFC3339&to=RFC3339&camera=...`, and `GET|HEAD /api/v1/videos/{opaqueId}`. Video proxying forwards HTTP ranges without buffering; gap, corrupt, malformed, and unplayable segments return a safe error. The archive API accepts idempotent favorite preservation requests, lists them by KST date or month, and serves HTTP Range previews only for verified artifacts.

Timeline segments expose `hasAudio` as `true`, `false`, or `null`. Only explicit Shinobi video metadata becomes true/false; missing or ambiguous metadata stays null rather than being guessed. The browser keeps at most one audible camera and mutes audio above 4x.

The control view keeps one active video per camera, supports native PiP with fullscreen fallback, 0.25x–20x custom speed, fixed-playhead drag/zoom, direct time jumps, ±5 second arrow-key jumps, and absolute-KST local favorites. Incident search drills from month to week to day and keeps detector-off, zero-event, no-data, and partial failures distinct.

## Checks

Run `make fmt test lint typecheck build`. The frontend uses only React/Vite/TypeScript; backend uses Go standard library.

## Open-source status

The source is MIT licensed and contains a credential-free demo mode. It is suitable for self-hosted evaluation and trusted-network use, but version `0.5.x` should be treated as beta: deployments must supply their own authentication boundary, Shinobi instance, archive storage, and optional RTSP-to-HLS bridge.

Shinobi Rewind is not affiliated with, endorsed by, or supported by Shinobi Systems. It does not include Shinobi source code. Operators remain responsible for complying with the [Shinobi license](https://gitlab.com/Shinobi-Systems/Shinobi/-/blob/master/LICENSE.md) and any camera-vendor terms that apply to their own installation.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution rules, [SECURITY.md](SECURITY.md) for private vulnerability reporting, and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled dependency notices.

## Live integration note

Live mode uses Shinobi's documented `/{apiKey}/videos/{groupKey}/{monitorId}` and `/{apiKey}/events/{groupKey}/{monitorId}` routes with KST `start` and `end` bounds, decoding their `{videos:[...]}` and `{events:[...]}` envelopes. The UI intentionally does not claim motion is absent when the detector/event source is unavailable.

### Optional rolling low-bitrate archive
Set `COMPACT_ARCHIVE_ROOT` to an operator-configured, dedicated **read-only** mount in live mode. Unset or blank disables it. It must be separate from the writable favorites archive. The reader uses verified, atomically published MP4 files under `<UTC-day>/<camera-id>/<unix-start-ms>-<duration-ms>-<sha256>.mp4`. It uses the known camera IDs from Shinobi and keeps KST dates unchanged in playback. Originals are preferred in overlaps; rolling copies are yellow and labeled “Low bitrate”. Favoriting a rolling-only copy does not preserve a second permanent copy.

The optional `tools/publish-compact-archive.py` command needs Python 3.11+ and FFmpeg/ffprobe. Provide a completed source file, verified camera ID and timezone-aware start, and configure a separate mounted disk, dedicated archive root, site-specific marker, storage cap and filesystem usage ceiling. The command defaults to dry-run; `--apply` encodes, verifies and publishes one file. It does not discover recordings, enable a timer, change source retention or remove any source file. Keep mounts, credentials, policies, camera settings and recordings in private deployment configuration outside this public repository.

`tools/scan-compact-archive.py` runs bounded scheduled passes for Shinobi MariaDB installs that record completed local MP4s. It uses a read-only database transaction, pins both filesystem UUIDs, and treats existing valid publications as checkpoints. Its private JSON config specifies `source_mount`, `source_root`, `source_uuid`, `archive_mount`, `archive_root`, `archive_uuid`, `archive_id`, `db_container`, `group`, `cameras`, `filename_timezone_minutes`, `lookback_hours`, `delay_hours`, `batch`, `max_bytes`, and `disk_percent`. The fixed offset describes the wall time in the camera filenames and stored timestamps; validate both against a recording before enabling. Inspect the default dry run before using `--apply`. Run scheduled passes under a service manager configured to stop the whole process group; monitor unavailable clips, failed passes, backlog and disk ceilings.

For executable overnight passes, set a private JSON window such as
`"schedule": {"timezone": "Asia/Seoul", "start": "01:00", "end": "07:00"}`.
The timezone is an IANA name and is separate from the filename offset. The start is inclusive, the end is exclusive, and an end earlier than the start is on the next calendar day. Outside the configured window, even a manual scan with `--apply` exits before touching disks, querying recordings or starting the encoder; a dry run remains available for diagnosis. Near the end, the scanner leaves time to finish/verify an already-started clip, then resumes unfinished work on the next scheduled pass. Use a short, wall-clock-triggered service timer to pick up changes to the private JSON without waiting until the next fixed calendar trigger. Omitting the setting retains unrestricted scheduling.

The private settings `parallel_workers` (1–3, default 1) and `preset` (`medium`, or `veryfast` when benchmarked) can help fit a short window. Measure successful publishes per hour and source expiration during a complete night before relying on projected capacity. A faster encode alone does not guarantee throughput: the scanner also reads the source disk, verifies the entire encoded clip, syncs the target disk, and checks storage limits. The schedule changes the archive worker only, not live recording or original-file retention.

Automatic expiry is off unless `expire_days` is configured and a separate `.compact-retirement-owner` marker in the newly dedicated archive root matches `archive_id`. Only expired compact copies for configured cameras in that root are eligible. Never point it at raw recordings, favorites or evidence. This tool does not change Shinobi recording settings or primary-disk retention.

### Optional offline motion providers

Keep camera IDs, credentials, scheduling, filesystem paths and detector
thresholds in private operator configuration. Leave `MOTION_MODE=off`
(the default) to leave existing Shinobi behavior unchanged. Public demo mode
never enables local result processing.

- **Internal:** an operator-run, single-clip CPU analyzer can read a completed
  recording or verified compact copy on the same host. Run it as a separately
  bounded low-priority job, out of the recorder process, using the private
  flags/config documented by `tools/index-recording-motion.py --help`.
  Do not assume that one sample establishes capacity while all cameras and
  services are busy. Start with a small camera/window limit.
- **External:** a separate, operator-managed worker can produce the same
  index format, for example on a dedicated CPU/GPU host. Rewind does not
  contact that worker, claim a GPU, send video, or trigger any remote transfer.
  The operator configures any transfer, bandwidth cap and scheduling or
  GPU reservation separately. Use an authenticated/private transfer if needed.
- For either mode, set `MOTION_INDEX_ROOT` to the worker's verified result
  folder and bind it read-only into Rewind. For `<UTC-day>/<camera-id>/<start-ms>.json`,
  publish a bounded JSON document atomically after processing. Required keys are
  `version: 1`, `startMs`, `endMs`, and `events` (an array of
  `{atMs, endMs?}` records). Use POSIX epoch milliseconds for the times;
  day/camera/file must match the authoritative clip identity. A successfully
  analyzed clip with no detections publishes `events: []`. A missing or
  invalid index is not a zero-motion result, and partial date coverage is labelled.

Scheduling and encoder concurrency for the compact archive remain independent
from motion-analysis provider settings; do not add both workloads at once
without measuring the recorder, replay and disk margins.
