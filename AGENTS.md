# AGENTS.md

Headless bb plugin that registers local on-device voice transcription through
Anomaly's embedded Hex daemon (`hex service --embedded`) and `ffmpeg`, powering
both Mac and iOS composer microphone buttons from the BB server host.

For install and usage, see [`README.md`](README.md). Store copy lives in
[`PLUGIN_OVERVIEW.md`](PLUGIN_OVERVIEW.md); security boundaries and disclosure
live in [`SECURITY.md`](SECURITY.md).

## Runtime boundary and module map

| Entry / Module | Owns |
| --- | --- |
| `server.ts` | BB plugin factory: settings, `hex` AI service registration, CLI wiring, post-commit `prewarm` background service, disposal |
| `src/constants.ts` | All IDs, binary probe paths, MIME/extension/demuxer allowlists, byte caps, and timeout budgets |
| `src/errors.ts` | Typed `HexVoiceError` domain error with preserved cause chains and cancellation classification |
| `src/binaries.ts` | Fail-closed executable discovery and canonical override path validation for `hex` and `ffmpeg` |
| `src/hex-settings.ts` | Bounded read-only loader for Hex's `settings.json` transcription defaults (nullable-safe) |
| `src/process-stop.ts` | Bounded graceful child teardown (`stdin.end` → `SIGTERM` → `SIGKILL`), fast-pathing failed spawns |
| `src/hex-protocol.ts` | Pure synchronous Zod decoders for ready handshakes, loopback origins (`1..65535`), `/health`, `/models`, SSE events, `/transcriptions`, and model/language resolution |
| `src/hex-client.ts` | Direct non-proxied `node:http` loopback client (`127.0.0.1:<port>`, `agent: false`, explicit 3xx rejection, end-to-end deadlines across headers, JSON bodies, and incremental SSE streams) |
| `src/hex-daemon.ts` | Single-process four-state daemon controller (`idle \| starting \| ready \| stopping`) preventing overlapping Metal daemons and encapsulating automatic timeout/cancel/exit recovery |
| `src/hex-service.ts` | Child-process-free orchestration: off-queue `ffmpeg` transcoding, FIFO abortable Metal mutex, non-lossy status, fast disposal |
| `src/transcode.ts` | Input audio validation, `0o700` temp-file staging for seekable iOS MP4s, protocol/format-whitelisted `ffmpeg` WAV transcoding, awaited teardown before cleanup |
| `src/settings.ts` | Owned settings types, `bb.settings.define` descriptors, and non-transforming Zod `experimental_schema` validation |
| `src/cli.ts` | `bb hex-voice` CLI commands (`status`, `models`, `prewarm`) |
| `skills/hex-voice/SKILL.md` | Agent reference for CLI commands, settings, and voice setup |

Do not hardcode operational literals inline; keep shared limits in
`src/constants.ts`.

## Stable invariants

- **Server-only headless bundle:** No `bb.app` or `bb.host` entry is declared.
  Keeping `@get-bb/plugin-sdk` in `devDependencies` matches BB's bare-import
  server rule; keep `zod` in `dependencies`.
- **Loopback-only authenticated daemon:** `decodeReadyHandshake` accepts only
  `http://127.0.0.1:<port>` with `apiVersion: "2"` and `pid === child.pid`.
  Bearer tokens, raw audio bytes, and spoken transcripts are never logged.
- **No surprise downloads:** `resolveTargetModel` selects only models reporting
  `installed: true && verified: true`.
- **Seekable iOS MP4 support:** `transcodeToWav` stages the clip in a `0o700`
  temporary directory with `0o600` permissions before running `ffmpeg` (so
  trailing-`moov` MP4 clips from iOS `WKWebView` decode cleanly) and removes the
  directory in `finally`.
- **Clean cancellation & teardown:** Aborting an in-flight transcription
  recycles the embedded Hex process so native Metal inference never leaks;
  `bb.onDispose` aborts startup and stops the active daemon cleanly.
- **TypeScript & size gates:** `tsconfig.json` enforces `strict: true` and
  `erasableSyntaxOnly: true` (no `enum` or parameter properties). Keep files
  concise, `jscpd --threshold 0` at zero clones, and `lizard -C 15 -L 100`
  warning-free.

## Commands

| Goal | Command |
| --- | --- |
| Install locked dependencies | `npm ci --ignore-scripts` |
| Enable git hooks (once per clone) | `scripts/setup-hooks` |
| Full local/push gate | `npm run check` |
| Format, lint, typecheck, clones | `npm run lint`, `npm run typecheck`, `npm run duplicates` |
| Automated smoke suite | `npm run smoke` |
| Build, install, reload | `bb plugin build . && bb plugin install --yes . && bb plugin reload hex-voice` |

## Hooks and delivery

- `.githooks/` holds shared generic hooks from the `dotf` template. Never edit
  the template hooks or `.githooks/lib/`; place repo checks in
  `.githooks/<hook>.d/`, `scripts/check`, and `scripts/lint-sh`.
- Install `gitleaks`, `shellcheck`, `shfmt`, `lizard`, `semgrep`, `osv-scanner`,
  and `markdownlint-cli2`. Every check must pass before pushing; never use
  `--no-verify`.
- Use Conventional Commits with a WHY-focused body and signed DCO commits
  (`git commit -s -S`). Development is trunk-based on `main`.
