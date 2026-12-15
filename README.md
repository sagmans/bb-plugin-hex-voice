# bb-plugin-hex-voice

Local on-device voice transcription plugin for [bb](https://github.com/get-bb/bb)
powered by Anomaly's [Hex](https://github.com/anomalyco/hex) embedded daemon
(`hex service --embedded`) and `ffmpeg`.

The plugin id is `hex-voice`, and it registers the `hex` (`Hex`) voice AI
service inside bb's server runtime.

## Why

bb's composer microphone button on macOS (`audio/webm`) and iOS (`audio/mp4`)
uploads recorded clips to the bb server's configured `voice` AI service. With
this plugin installed and explicitly selected as the `voice` service, both Mac
and iOS dictate through your local Mac's Hex Metal runtime (~100 ms warm) with
zero cloud calls and zero fallback to bb cloud or Codex.

## Requirements

- macOS with [Hex](https://github.com/anomalyco/hex) installed (for example
  `/Applications/Hex.app`) and at least one verified speech model downloaded in
  Hex (such as `parakeet_unified_en`). The plugin never triggers silent model
  downloads during live dictation.
- `ffmpeg` on `PATH` or installed via Homebrew (`/opt/homebrew/bin/ffmpeg`).
- bb `0.50` or later (`@get-bb/plugin-sdk` `0.6.157` or later).
- Node.js `22.18` or later when running contributor TypeScript scripts locally
  (`npm run smoke`, `npm run check`); bb builds and runs plugins inside its own
  runtime.

## Install and activate

Install a versioned release directly from GitHub with bb and select `hex` as
your `voice` service:

```sh
bb plugin install git:https://github.com/sagmans/bb-plugin-hex-voice.git@^0.1.0
bb settings ai-services set voice hex --plugin hex-voice
```

To track `main` instead of a SemVer tag range:

```sh
bb plugin install https://github.com/sagmans/bb-plugin-hex-voice
bb settings ai-services set voice hex --plugin hex-voice
```

Or build and install from a local clone for development:

```sh
git clone https://github.com/sagmans/bb-plugin-hex-voice.git
cd bb-plugin-hex-voice
npm ci --ignore-scripts
bb plugin build .
bb plugin install --yes .
bb settings ai-services set voice hex --plugin hex-voice
```

After a local edit:

```sh
bb plugin build . && bb plugin reload hex-voice
```

Verify readiness, inspect available models, and prewarm the active Metal model:

```sh
bb hex-voice status
bb hex-voice models
bb hex-voice prewarm
```

All three `bb hex-voice` subcommands accept `--json`. To test an audio clip
directly from the terminal, run `bb voice transcribe <audio-file> [--type <mime>]`.

## Architecture

- **`server.ts`, `src/settings.ts`, `src/cli.ts`**: Registers the `hex` voice
  AI service, plugin settings, `bb hex-voice` CLI commands, reload-safe startup
  prewarming, settings reconciliation, and clean disposal.
- **`src/transcode.ts`**: Validates incoming browser and iOS clips, stages them
  privately for seekable decoding, and transcodes to 16 kHz mono 16-bit PCM WAV
  via `ffmpeg`.
- **`src/hex-service.ts`, `src/hex-daemon.ts`**: Runs transcoding off-queue,
  serializes Metal inference in FIFO order, supervises one embedded Hex daemon
  process, and recycles wedged or cancelled runs automatically.
- **`src/hex-client.ts`, `src/hex-protocol.ts`**: Validates loopback ready
  handshakes and JSON/SSE payloads with Zod over direct `127.0.0.1` HTTP.
- **`src/binaries.ts`, `src/hex-settings.ts`, `src/process-stop.ts`,
  `src/errors.ts`, `src/constants.ts`, `skills/hex-voice/SKILL.md`**: Binary
  discovery, Hex user-preference lookup, bounded child teardown, typed errors,
  shared limits, and the bundled agent skill.

## Settings

Edit in **Settings -> Installed plugins -> Hex Voice** or via
`bb plugin config hex-voice` / `bb plugin config hex-voice set <key> <value>`:

| Key | Default | Purpose |
| --- | --- | --- |
| `hexBinaryPath` | `""` | Absolute path to `hex` (auto-detects `Hex.app`, Homebrew, `~/.local/bin/hex`, and `PATH` when empty) |
| `ffmpegBinaryPath` | `""` | Absolute path to `ffmpeg` (auto-detects Homebrew and `PATH` when empty) |
| `model` | `"auto"` | Installed verified Hex model id, or `"auto"` to follow Hex's selected model |
| `language` | `"auto"` | BCP-47 language code, or `"auto"` to follow Hex's preference and model defaults |
| `prewarmOnStart` | `true` | Warm the active Metal model asynchronously when bb loads the plugin |

## Security and privacy

Audio stays on the bb server host with no outbound STT calls, no automatic model
downloads, and no bearer tokens, raw audio, or transcripts written to logs. See
[`SECURITY.md`](SECURITY.md) for the full threat model, trust boundaries, and
private vulnerability reporting.

## Development

```sh
scripts/setup-hooks   # once per clone: turns on the repository Git hooks
npm run check         # runs every lint, type, security, complexity, build, and smoke check
npm run smoke         # protocol, proxy isolation, ffmpeg, daemon lifecycle, conditional live macOS Hex
```

`scripts/check` and `.githooks/pre-push` require `bb`, `ffmpeg`, Node.js
`>= 22.18`, `gitleaks`, `semgrep`, `osv-scanner`, `lizard`, `markdownlint-cli2`,
`shellcheck`, and `shfmt` on `PATH`. A missing tool blocks the check. Never
bypass hooks with `--no-verify`.

Commits use Conventional Commits with a WHY-focused body and signed DCO commits
(`git commit -s -S`). See [`AGENTS.md`](AGENTS.md) for repository-specific
invariants and contributor guidance.

## License

[MIT](LICENSE). bb itself is also MIT-licensed.
