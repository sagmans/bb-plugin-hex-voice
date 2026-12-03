# Security Policy

## Supported versions

Development is trunk-based on `main`. Security fixes land on `main` and ship in
the next signed SemVer tag.

| Version | Supported |
| --- | --- |
| `main` / latest `0.1.x` tag | Yes |

## Reporting a vulnerability

Do **not** open a public issue for suspected vulnerabilities, credential leaks,
or trust-boundary bypasses. Report findings privately via GitHub Private
Vulnerability Reporting:

- <https://github.com/sagmans/bb-plugin-hex-voice/security/advisories/new>

## Security model and boundaries

- **100% local processing:** Audio clips never leave the BB server host. No
  cloud STT endpoints, external API keys, or remote model downloads are invoked
  during transcription.
- **Strict binary execution:** Subprocesses (`hex`, `ffmpeg`) always spawn with
  `shell: false` and explicit argument arrays. User-configured override paths
  must be absolute, contain no control characters, and point to regular
  executable files.
- **Validated loopback handshake and redirect denial:** Embedded Hex handshakes
  are rejected unless `apiVersion === "2"`, `pid` matches the spawned child PID,
  the token has no whitespace or control characters, and the URL is a plain
  `http://127.0.0.1:<1..65535>` origin with no credentials, query, or path.
  Loopback requests use direct non-proxied `node:http` connections to
  `127.0.0.1:<port>` (`agent: false`, immune to `HTTP_PROXY` and
  `NODE_USE_ENV_PROXY`) and explicitly reject 3xx redirects so bearer tokens and
  audio cannot leave localhost.
- **Demuxer-restricted, bounded transcoding:** Incoming clips are allowlisted by
  MIME type (with extension fallback only on empty/`application/octet-stream`
  MIME) and capped at `25 MiB`; `ffmpeg` runs with `-protocol_whitelist file`
  and an audio-only `-format_whitelist` (blocking `concat`/`sdp`/`data`); WAV
  output is capped at `128 MiB`; HTTP responses are capped at `4 MiB`; `ffmpeg`
  stderr is stripped of temp paths, ANSI escapes, and control characters.
- **Private temporary staging:** Audio files staged for `ffmpeg` transcoding
  live inside per-request `0o700` directories with `0o600` file permissions;
  child termination is awaited before removing the temporary directory.
- **Sanitized logging:** Logs emit only structured operational metrics (format,
  byte counts, model ID, elapsed milliseconds, exit codes) — never bearer
  tokens, audio bytes, or spoken transcripts.
- **Supply-chain gates:** `.npmrc` enforces `save-exact=true`,
  `ignore-scripts=true`, and `min-release-age=7`. Local `scripts/check` and
  `.githooks/pre-push` fail closed on `gitleaks`, `semgrep`, `osv-scanner`,
  `npm audit`, `lizard`, `jscpd`, and commit signature verification.
