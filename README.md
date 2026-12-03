# bb-plugin-hex-voice

Local on-device voice transcription plugin for [bb](https://getbb.app) powered
by Anomaly's [Hex](https://github.com/anomalyco/hex) embedded service and
`ffmpeg`.

## Why

BB's composer microphone button on macOS (`audio/webm`) and iOS (`audio/mp4`)
uploads recorded clips to the BB server's configured `voice` AI service. With
this plugin installed and explicitly selected as the `voice` service, both Mac
and iOS dictate through your local Mac's Hex Metal runtime (~100 ms warm) with
zero cloud calls and zero fallback to bb cloud or Codex.

## Requirements

- macOS with [Hex](https://github.com/anomalyco/hex) installed (for example
  `/Applications/Hex.app`) and at least one verified speech model downloaded in
  Hex (such as `parakeet_unified_en`).
- `ffmpeg` on `PATH` or installed via Homebrew (`/opt/homebrew/bin/ffmpeg`).
- `bb >= 0.50` and Node.js `>= 22.18`.

## Install and activate

```sh
git clone git@github.com:sagmans/bb-plugin-hex-voice.git
cd bb-plugin-hex-voice
scripts/setup-hooks
npm ci --ignore-scripts
bb plugin build .
bb plugin install --yes .
bb settings ai-services set voice hex --plugin hex-voice
```

Verify readiness and prewarm the active model:

```sh
bb hex-voice status
bb hex-voice models
bb hex-voice prewarm
```

## Settings

Edit in **Settings → Installed plugins → Hex Voice** or via
`bb plugin config hex-voice set <key> <value>`:

| Key | Default | Purpose |
| --- | --- | --- |
| `hexBinaryPath` | `""` | Absolute path to `hex` (auto-detects `Hex.app` and `PATH` when empty) |
| `ffmpegBinaryPath` | `""` | Absolute path to `ffmpeg` (auto-detects Homebrew and `PATH` when empty) |
| `model` | `"auto"` | Installed Hex model id, or `"auto"` to follow Hex's selected model |
| `language` | `"auto"` | BCP-47 language code, or `"auto"` to follow Hex's preference |
| `prewarmOnStart` | `true` | Warm the active Metal model asynchronously on plugin load |

## Contributing and hooks

After cloning, run `scripts/setup-hooks` and install `gitleaks`, `shellcheck`,
`shfmt`, `lizard`, `semgrep`, `osv-scanner`, and `markdownlint-cli2`. Every
check in `npm run check` must pass before pushing; never bypass hooks with
`--no-verify`.
