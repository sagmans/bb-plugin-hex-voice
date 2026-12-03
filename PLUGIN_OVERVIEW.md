Local on-device voice transcription for bb's composer microphone button on macOS
and iOS, backed by Anomaly's embedded Hex daemon (`hex service --embedded`).

## How it works

1. Registers the `hex` (`Hex`) voice AI service through BB's server AI service
   registry.
2. Transcodes desktop (`audio/webm`) and iOS (`audio/mp4`) clips into 16 kHz
   mono 16-bit PCM WAV using `ffmpeg` inside an owner-only temporary directory.
3. Maintains one warm `hex service --embedded` child process on loopback
   `127.0.0.1` with bearer-token authentication and clean stdin-owned shutdown
   when BB reloads or exits.
4. Respects the speech model and language you already configured in Hex while
   refusing silent multi-hundred-megabyte downloads during live dictation.

## Quick setup

```sh
bb settings ai-services set voice hex --plugin hex-voice
bb hex-voice status
```
