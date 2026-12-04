# AGENTS.md

Operating map for `bb-plugin-hex-voice`, a headless server-only bb plugin that
transcribes Mac (`audio/webm`) and iOS (`audio/mp4`) voice clips locally through
Anomaly's embedded Hex daemon (`hex service --embedded`) and `ffmpeg`.

Follow these companion docs when an edit touches their scope:

- Install flows, settings, CLI, or user behavior -> update [`README.md`](README.md),
  [`skills/hex-voice/SKILL.md`](skills/hex-voice/SKILL.md), and (when
  capabilities change) [`PLUGIN_OVERVIEW.md`](PLUGIN_OVERVIEW.md).
- Subprocesses, loopback HTTP/handshakes, MIME/transcode limits, logging, or
  dependency policy -> verify against [`SECURITY.md`](SECURITY.md) (single
  source of truth).
- Commits or hook edits -> follow
  [`.githooks/GIT_CONVENTION.md`](.githooks/GIT_CONVENTION.md).
- bb plugin APIs -> run `bb guide plugins` or load bb's `bb-plugin-authoring`
  skill.

## Runtime boundary and module map

bb loads one server bundle and one skill root from `package.json` -> `bb`
(`server: "./server.ts"`, `skills: ["skills"]`). There is no `bb.app` or
`bb.host` entrypoint.

| Path | Owns |
| --- | --- |
| `server.ts` | Plugin factory: `hex` AI service, CLI wiring, `prewarm` background service, settings reconciler, disposal |
| `src/hex-service.ts` | Orchestration: off-queue transcoding, FIFO abortable Metal mutex, non-lossy status, fast disposal |
| `src/hex-daemon.ts` | Single-process four-state `hex service --embedded` lifecycle and automatic recovery |
| `src/hex-client.ts`, `src/hex-protocol.ts` | Direct loopback `node:http` client and Zod handshake/API/SSE decoders + verified model selection |
| `src/transcode.ts` | Input MIME validation, private seekable staging, restricted `ffmpeg` WAV transcoding |
| `src/binaries.ts`, `src/hex-settings.ts`, `src/process-stop.ts`, `src/errors.ts`, `src/constants.ts` | Binary discovery, Hex `settings.json` lookup, bounded child teardown, typed errors, shared limits |
| `src/settings.ts`, `src/cli.ts` | `bb.settings.define` schema/normalization and `bb hex-voice` CLI (`status`, `models`, `prewarm`) |
| `scripts/smoke.ts`, `scripts/mock-hex-service.ts`, `scripts/smoke-fixtures.ts`, `skills/hex-voice/SKILL.md` | Smoke suite (offline, spawned `--use-env-proxy`, `ffmpeg`, mock daemon, conditional live macOS Hex) and bundled bb skill |

## Project invariants

- **Frozen IDs and SDK packaging:** `PLUGIN_ID` (`hex-voice`, derived from
  `package.json` `name`) and `AI_SERVICE_ID` (`hex`) are persisted in users'
  `bb settings ai-services` and `bb plugin config` (`server.ts` warns rather
  than throws on mismatch). Centralize shared IDs, limits, and regexes in
  `src/constants.ts`. Keep `@get-bb/plugin-sdk` in `devDependencies` (bb server
  bare-import rule) and `zod` in `dependencies`.
- **Single daemon, FIFO Metal mutex, and crash-safe teardown:** Keep child
  ownership, bearer tokens, and daemon recovery encapsulated inside
  `src/hex-daemon.ts` so at most one `hex service --embedded` holds Metal
  weights; transition `ready -> stopping` before aborting daemon lifetime.
  Recycle the daemon on RPC timeout/exit and on caller abort during Metal
  `prepareModel`/`transcribe`. Keep `ffmpeg` outside the Metal queue; aborting
  a queued waiter must reject immediately while chaining queue release to its
  predecessor so Metal calls never overlap. `dispose()` must stop the daemon
  before awaiting the queue to avoid hanging until request timeout. Keep
  persistent no-op `.on("error", () => {})` sinks on HTTP requests, responses,
  and spawned children so post-abort errors cannot crash Node.
- **Reload-safe startup and non-transforming settings:** Start prewarming inside
  `bb.background.service("prewarm")` (never top-level `plugin()`) so reloads
  wait for the prior generation's `bb.onDispose`. Supersede earlier settings
  reconciles latest-wins. Keep `bb.settings.define` `experimental_schema`
  validators strictly non-transforming (`.refine(...)` only) and normalize once
  in `normalizeSettings`.
- **Direct `node:http`, file-backed `ffmpeg`, and safe regexes:** Never replace
  `node:http` (`host: "127.0.0.1"`, `agent: false`) with `fetch()` — Node's
  `NODE_USE_ENV_PROXY`/`HTTP_PROXY` can intercept `fetch()`, and direct
  `node:http` enforces explicit 3xx denial and stream-completion checks. Never
  pipe audio through `ffmpeg` stdio — iOS `WKWebView` MP4s carry trailing `moov`
  atoms and Hex rejects unseekable `0xffffffff` WAV headers; stage files
  privately on disk and await child teardown before removing the temp dir. Keep
  `AUDIO_EXTENSION_BY_MIME` a `ReadonlyMap` (immune to prototype keys) and keep
  shared regexes in `src/constants.ts` non-global because callers call `.test()`
  across modules (global `.replace()` patterns stay private in
  `src/transcode.ts`).
- **TypeScript, Node direct execution, and size gates:** `tsconfig.json`
  enforces `strict: true`, `erasableSyntaxOnly: true`, and
  `allowImportingTsExtensions: true` so Node `>=22.18` runs `scripts/*.ts`
  directly without transpilation. Use `as const` objects/unions instead of
  `enum` or parameter properties, and keep explicit `.ts` extensions on every
  relative import (`./errors.ts`, never `./errors` or `./errors.js`) or
  `npm run smoke` fails with `ERR_MODULE_NOT_FOUND`. Keep `jscpd --threshold 0`
  at zero clones and `lizard -C 15 -L 100` warning-free.

## Commands and check targets

| Goal | Command |
| --- | --- |
| Install locked dependencies | `npm ci --ignore-scripts` |
| Enable git hooks (once per clone) | `scripts/setup-hooks` |
| Full gate (matches `pre-push`) | `npm run check` |
| Focused checks | `npm run lint`, `npm run typecheck`, `npm run duplicates` |
| Automated smoke suite | `npm run smoke` |
| Build, install, reload in bb | `bb plugin build . && bb plugin install --yes . && bb plugin reload hex-voice` |
| Live operational checks | `bb hex-voice status --json`, `bb hex-voice models --json`, `bb hex-voice prewarm --json` |

- **Completion gate:** `npm run check` must exit `0`. It requires `bb`,
  `ffmpeg`, Node `>=22.18`, `gitleaks`, `semgrep`, `osv-scanner`, `lizard`,
  `markdownlint-cli2`, `shellcheck`, and `shfmt` on `PATH` (plus network access
  for `npm audit`/`osv-scanner`, and `actionlint`/`zizmor` if workflows are
  added). Missing tools fail closed.
- **Live macOS smoke behavior:** When `/Applications/Hex.app/Contents/MacOS/hex`
  exists on macOS, `npm run smoke` runs live `say` + Hex transcription and fails
  closed if no verified model is installed in Hex.
- **Hardcoded target lists:** New Markdown docs must be added to `scripts/check`
  (`markdownlint-cli2`, 80-col prose per `.githooks/lib/markdownlint.jsonc`;
  `.markdownlint.jsonc` disables `MD041` for `PLUGIN_OVERVIEW.md`). New shell
  scripts under `scripts/` must be added to both `scripts/lint-sh` and
  `.githooks/pre-commit.d/10-project` (`setup-hooks` is `shellcheck`-only, never
  `shfmt`).

## Hooks, dependencies, and delivery

- Leave generic template hooks (`.githooks/{pre-commit,pre-push,commit-msg,pre-merge-commit,prepare-commit-msg}`
  and `.githooks/lib/`) untouched; add repository checks in
  `.githooks/<hook>.d/NN-name`, `scripts/check`, and `scripts/lint-sh`.
- Follow `.npmrc` (`save-exact`, `ignore-scripts`, `min-release-age=7`): pin
  every version, keep `package.json` `overrides` clean under `npm audit` and
  `osv-scanner`, and bump `@get-bb/plugin-sdk` only after the 7-day release age.
- Development is trunk-based on `main`. Use signed DCO Conventional Commits with
  a WHY-focused body (`git commit -s -S`) and signed annotated tags
  (`git tag -s vX.Y.Z -m "..."`); never bypass hooks with `--no-verify`.
