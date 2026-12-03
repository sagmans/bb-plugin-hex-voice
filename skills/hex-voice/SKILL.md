---
name: hex-voice
description: "Configure, inspect, or troubleshoot local on-device Hex voice dictation for BB on Mac and iOS via the hex-voice plugin."
---

# Hex Voice

The `hex-voice` plugin registers the local `hex` (`Hex`) voice AI service backed
by Anomaly's embedded Hex daemon (`hex service --embedded`) and `ffmpeg`. Because
BB's voice service runs on the Mac server, selecting it makes both Mac and iOS
composer microphone buttons transcribe locally with zero cloud calls.

## Commands

- `bb hex-voice status [--json]` — checks `hex` and `ffmpeg` binary discovery,
  embedded daemon health/PID, and the active installed model.
- `bb hex-voice models [--json]` — lists models exposed by the embedded Hex
  daemon and highlights the active installed model.
- `bb hex-voice prewarm [--json]` — starts the embedded Hex daemon and loads the
  active model into Metal memory.
- `bb settings ai-services set voice hex --plugin hex-voice` — sets Hex as BB's
  sole voice service (no fallback to bb cloud or Codex).
- `bb voice transcribe <audio-file> [--type <mime>]` — transcribes an audio clip
  through the active voice service.

## Settings

Configure via Settings → Installed plugins → Hex Voice or
`bb plugin config hex-voice set <key> <value>`:

- `hexBinaryPath` (default `""`): auto-detects `/Applications/Hex.app/Contents/MacOS/hex`,
  Homebrew, `~/.local/bin/hex`, or `PATH`.
- `ffmpegBinaryPath` (default `""`): auto-detects `/opt/homebrew/bin/ffmpeg`,
  `/usr/local/bin/ffmpeg`, or `PATH`.
- `model` (default `"auto"`): follows Hex's saved model when installed and
  verified, else picks the first installed verified model. Never triggers
  background downloads during live dictation.
- `language` (default `"auto"`): follows Hex's saved language when compatible
  with the active model, else defaults to model capabilities.
- `prewarmOnStart` (default `true`): loads the active model asynchronously when
  BB loads the plugin so the first recording transcribes in ~100 ms.
