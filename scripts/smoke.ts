/**
 * End-to-end smoke suite for bb-plugin-hex-voice.
 *
 * Exercises handshake and schema boundaries, prototype-safe MIME checks,
 * nullable Hex preferences, real `ffmpeg` transcoding and demuxer-whitelist
 * rejection, FIFO queue mutual exclusion on queued abort, fast disposal during
 * slow inference, cancellation daemon recycling, and live local Hex
 * transcription when Hex.app is installed.
 */

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  isValidExecutableOverridePath,
  resolveFfmpegBinary,
  resolveHexBinary,
} from "../src/binaries.ts";
import { DEFAULT_HEX_CANDIDATES } from "../src/constants.ts";
import { HexVoiceError } from "../src/errors.ts";
import {
  decodeModelsResponse,
  decodeReadyHandshake,
  resolveTargetModel,
} from "../src/hex-protocol.ts";
import {
  createHexServiceManager,
  type HexVoiceLogger,
} from "../src/hex-service.ts";
import {
  readHexUserPreferences,
  resolveHexSupportDir,
} from "../src/hex-settings.ts";
import {
  defineHexVoiceSettings,
  type HexVoiceRuntimeSettings,
} from "../src/settings.ts";
import { transcodeToWav, validateAudioInput } from "../src/transcode.ts";
import { SAMPLE_HEX_MODELS } from "./smoke-fixtures.ts";

const execFileAsync = promisify(execFile);
const MOCK_SERVER_SCRIPT = resolve("scripts/mock-hex-service.ts");
const HEX_CLIENT_MODULE_URL = pathToFileURL(resolve("src/hex-client.ts")).href;
const HEX_ERRORS_MODULE_URL = pathToFileURL(resolve("src/errors.ts")).href;
const LIVE_HEX_PATH = DEFAULT_HEX_CANDIDATES[0];
const LIVE_PHRASE = "Testing Hex voice input on Mac and iOS.";
const MARKER_POLL_MS = 25;
const MARKER_TIMEOUT_MS = 5_000;
const FAST_DISPOSE_BUDGET_MS = 4_000;
const SILENT_LOGGER: HexVoiceLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

interface StandardSchemaField {
  readonly experimental_schema?: {
    readonly "~standard": { validate(value: unknown): unknown };
  };
}

type CapturedSettingsSchemaMap = Record<string, StandardSchemaField>;

/**
 * Encodes an audio fixture with `ffmpeg` for either `mp4` (iOS AAC) or
 * `webm` (Mac Opus) test clips.
 */
function encodeAudioFixture(
  ffmpegPath: string,
  inputArgs: readonly string[],
  codec: "aac" | "libopus",
  format: "mp4" | "webm",
  outputPath: string,
): void {
  execFileSync(ffmpegPath, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputArgs,
    "-c:a",
    codec,
    "-f",
    format,
    outputPath,
  ]);
}

/**
 * Polls briefly for a marker file written by the mock server once an in-flight
 * `/transcriptions` request has arrived, avoiding flaky wall-clock timers.
 */
async function waitForMarkerFile(path: string): Promise<void> {
  const deadline = Date.now() + MARKER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, MARKER_POLL_MS));
  }
  throw new Error(`Timed out waiting for mock transcription marker at ${path}`);
}

/**
 * Verifies handshake bounds, model/language policy, and non-transforming
 * settings descriptors registered via `defineHexVoiceSettings`.
 */
async function checkProtocolAndSettings(): Promise<void> {
  const valid = decodeReadyHandshake(
    JSON.stringify({
      type: "ready",
      url: "http://127.0.0.1:45555",
      token: "secret-token",
      apiVersion: "2",
      pid: 42,
    }),
    42,
  );
  assert.equal(valid.port, 45555);

  for (const badPayload of [
    { url: "http://example.com:45555", token: "tok", pid: 42 },
    { url: "http://127.0.0.1:0", token: "tok", pid: 42 },
    { url: "http://127.0.0.1:45555", token: "tok\r\n", pid: 42 },
    { url: "http://127.0.0.1:45555", token: "tok", pid: 99 },
  ]) {
    assert.throws(
      () =>
        decodeReadyHandshake(
          JSON.stringify({ type: "ready", apiVersion: "2", ...badPayload }),
          42,
        ),
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "invalid_handshake",
    );
  }

  assert.throws(
    () => decodeModelsResponse([{ ...SAMPLE_HEX_MODELS[0], id: ".." }]),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_response",
  );

  // Exercise the actual bb.settings.define registration without test-only exports.
  const captured: { defs: CapturedSettingsSchemaMap | null } = { defs: null };
  const stubBb = {
    settings: {
      define(defs: CapturedSettingsSchemaMap) {
        captured.defs = defs;
        return { get: async () => ({}), onChange: () => () => {} };
      },
    },
  } as unknown as BbPluginApi;
  defineHexVoiceSettings(stubBb);
  assert.ok(captured.defs !== null);
  const modelResult = captured.defs.model?.experimental_schema?.[
    "~standard"
  ].validate(" parakeet_unified_en ") as { value?: unknown };
  assert.equal(modelResult.value, " parakeet_unified_en ");
  const langResult = captured.defs.language?.experimental_schema?.[
    "~standard"
  ].validate(" EN ") as { value?: unknown };
  assert.equal(langResult.value, " EN ");

  const caseResolved = resolveTargetModel({
    configuredModel: "AUTO",
    configuredLanguage: "EN",
    hexPrefs: { model: "whisper_large_v3_turbo", language: null },
    catalog: SAMPLE_HEX_MODELS,
  });
  assert.equal(caseResolved.model.id, "parakeet_unified_en");
  assert.equal(caseResolved.language, "en");

  assert.throws(
    () =>
      resolveTargetModel({
        configuredModel: "whisper_large_v3_turbo",
        configuredLanguage: "auto",
        hexPrefs: { model: null, language: null },
        catalog: SAMPLE_HEX_MODELS,
      }),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "model_unavailable",
  );
}

/**
 * Verifies nullable Hex preferences, prototype-safe MIME checks, dotless name
 * rejection, and binary override validation.
 */
async function checkPrefsAndAudioBoundaries(): Promise<void> {
  const prefDir = await mkdtemp(join(tmpdir(), "bb-hex-prefs-"));
  try {
    await writeFile(
      join(prefDir, "settings.json"),
      JSON.stringify({
        transcription: { model: "parakeet_unified_en", language: null },
      }),
      "utf8",
    );
    const prefs = await readHexUserPreferences(prefDir);
    assert.equal(prefs.model, "parakeet_unified_en");
    assert.equal(prefs.language, null);
  } finally {
    await rm(prefDir, { recursive: true, force: true });
  }

  for (const invalidFile of [
    new File([], "empty.webm", { type: "audio/webm" }),
    new File(["hello"], "mp4", { type: "text/plain" }),
    new File(["hello"], "mp4", { type: "" }),
    new File(["hello"], "evil.txt", { type: "constructor" }),
    new File(["hello"], "evil.txt", { type: "__proto__" }),
  ]) {
    assert.throws(
      () => validateAudioInput(invalidFile),
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "invalid_audio",
    );
  }

  assert.equal(
    validateAudioInput(
      new File([new Uint8Array([1, 2, 3])], "clip.mp4", {
        type: "application/octet-stream",
      }),
    ).extension,
    "mp4",
  );

  await assert.rejects(
    () => resolveHexBinary("relative/hex"),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_setting",
  );

  // Guard against stateful `/g` regex regression across repeated `.test()` calls.
  assert.equal(isValidExecutableOverridePath("/tmp/a\nb"), false);
  assert.equal(isValidExecutableOverridePath("/tmp/a\nb"), false);
  assert.equal(
    resolveHexSupportDir(
      {
        HEX_APPLICATION_SUPPORT_DIR: "/longer/bad/path/\n",
        XDG_DATA_HOME: "/a\nb",
      },
      "linux",
      "/home/u",
    ),
    "/home/u/.local/share/hex",
  );
}

/**
 * Spawns a fresh Node child process with `--use-env-proxy` and unreachable
 * `HTTP_PROXY`/`http_proxy` (with `NO_PROXY` unset) to prove that `fetch()` is
 * intercepted by the proxy while `createHexClient` reaches `127.0.0.1` directly
 * and rejects 3xx HTTP redirects.
 */
async function checkLoopbackClientIsolation(): Promise<void> {
  const loopbackServer = createServer((req, res) => {
    if (req.url === "/health" && req.headers.authorization === "Bearer tok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "3.4.0-direct", apiVersion: "2" }));
      return;
    }
    res.writeHead(302, { location: "http://example.com/" });
    res.end();
  });
  await new Promise<void>((resolveListen) =>
    loopbackServer.listen(0, "127.0.0.1", resolveListen),
  );

  const probeSource = `
    import assert from "node:assert/strict";
    import { createHexClient } from ${JSON.stringify(HEX_CLIENT_MODULE_URL)};
    import { HexVoiceError } from ${JSON.stringify(HEX_ERRORS_MODULE_URL)};
    const port = Number(process.env.PROBE_PORT);
    await assert.rejects(() => fetch(\`http://127.0.0.1:\${port}/health\`));
    const client = createHexClient(
      { port, token: "tok", apiVersion: "2", pid: process.pid },
      new AbortController().signal,
    );
    const health = await client.health();
    assert.equal(health.version, "3.4.0-direct");
    await assert.rejects(
      () => client.models(),
      (err) => err instanceof HexVoiceError && err.code === "request_failed",
    );
  `;

  try {
    const { port } = loopbackServer.address() as AddressInfo;
    await execFileAsync(
      process.execPath,
      ["--use-env-proxy", "--input-type=module", "-e", probeSource],
      {
        timeout: MARKER_TIMEOUT_MS,
        env: {
          PATH: process.env.PATH ?? "",
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: "http://127.0.0.1:1",
          http_proxy: "http://127.0.0.1:1",
          PROBE_PORT: String(port),
        },
      },
    );
  } finally {
    await new Promise<void>((resolveClose) =>
      loopbackServer.close(() => resolveClose()),
    );
  }
}

/**
 * Generates real `mp4` (iOS) and `webm` (Mac) fixtures, verifies transcoding,
 * and confirms `ffmpeg` rejects `ffconcat` demuxer payloads.
 */
async function checkFfmpegTranscoding(
  ffmpegPath: string,
): Promise<{ readonly mp4File: File; readonly webmFile: File }> {
  const scratch = await mkdtemp(join(tmpdir(), "bb-hex-voice-smoke-"));
  try {
    const mp4Path = join(scratch, "ios-sample.mp4");
    const webmPath = join(scratch, "mac-sample.webm");
    const toneArgs = ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"];
    encodeAudioFixture(ffmpegPath, toneArgs, "aac", "mp4", mp4Path);
    encodeAudioFixture(ffmpegPath, toneArgs, "libopus", "webm", webmPath);

    const mp4File = new File([await readFile(mp4Path)], "ios-sample.mp4", {
      type: "audio/mp4",
    });
    const webmFile = new File([await readFile(webmPath)], "mac-sample.webm", {
      type: "audio/webm;codecs=opus",
    });

    const mp4Wav = await transcodeToWav(mp4File, { ffmpegPath });
    assert.equal(
      Buffer.from(new Uint8Array(mp4Wav.wav, 0, 4)).toString("ascii"),
      "RIFF",
    );
    const webmWav = await transcodeToWav(webmFile, { ffmpegPath });
    assert.equal(
      Buffer.from(new Uint8Array(webmWav.wav, 0, 4)).toString("ascii"),
      "RIFF",
    );

    const ffconcatPayload = new File(
      ["ffconcat version 1.0\nfile /etc/hosts\n"],
      "spoof.mp4",
      { type: "audio/mp4" },
    );
    await assert.rejects(
      () => transcodeToWav(ffconcatPayload, { ffmpegPath }),
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "transcode_failed",
    );

    return { mp4File, webmFile };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Exercises daemon startup, FIFO queue mutual exclusion when a queued waiter
 * aborts, and deterministic cancellation PID recycling.
 */
async function checkSupervisorLifecycle(
  ffmpegPath: string,
  mp4File: File,
  webmFile: File,
): Promise<void> {
  const markerDir = await mkdtemp(join(tmpdir(), "bb-hex-marker-"));
  const markerPath = join(markerDir, "in-flight");
  const settings: HexVoiceRuntimeSettings = {
    hexBinaryPath: process.execPath,
    ffmpegBinaryPath: ffmpegPath,
    model: "auto",
    language: "auto",
  };
  const manager = createHexServiceManager({
    logger: SILENT_LOGGER,
    hexArgs: [MOCK_SERVER_SCRIPT, "--slow-marker", markerPath],
    readHexPrefs: async () => ({
      model: "parakeet_unified_en",
      language: "en",
    }),
  });

  try {
    const status = await manager.getStatus(settings);
    assert.equal(status.ready, true);
    const firstPid = status.daemonPid;
    assert.ok(typeof firstPid === "number" && firstPid > 0);
    await manager.prewarm(settings);

    // Start slow T1, enqueue T2 + T3 directly into serializeWork via prewarm,
    // abort T2 while queued, and confirm T3 remains blocked until T1 releases the mutex.
    const t1Abort = new AbortController();
    const t2Abort = new AbortController();
    let t3Settled = false;
    const t1 = manager.transcribe(mp4File, settings, t1Abort.signal);
    await waitForMarkerFile(markerPath);
    const t2 = manager.prewarm(settings, t2Abort.signal);
    const t3 = manager.prewarm(settings).then((value) => {
      t3Settled = true;
      return value;
    });
    t2Abort.abort();
    await assert.rejects(
      () => t2,
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "cancelled",
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    assert.equal(
      t3Settled,
      false,
      "queued T3 must remain blocked while T1 holds the Metal mutex",
    );

    // Cancel T1, verify PID recycle, and confirm T3 + follow-up transcription succeed on the new daemon.
    t1Abort.abort();
    await assert.rejects(
      () => t1,
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "cancelled",
    );
    const t3Resolved = await t3;
    assert.equal(t3Resolved.model.id, "parakeet_unified_en");
    const followUp = await manager.transcribe(webmFile, settings);
    assert.match(followUp, /^mock:parakeet_unified_en:en:\d+$/);
    const afterStatus = await manager.getStatus(settings);
    assert.notEqual(afterStatus.daemonPid, firstPid);
  } finally {
    await manager.dispose();
    await rm(markerDir, { recursive: true, force: true });
  }
}

/**
 * Verifies `dispose()` aborts an in-flight slow request promptly rather than
 * waiting for its 10-second inference delay.
 */
async function checkFastDispose(
  ffmpegPath: string,
  mp4File: File,
): Promise<void> {
  const disposeDir = await mkdtemp(join(tmpdir(), "bb-hex-dispose-"));
  const disposeMarker = join(disposeDir, "in-flight");
  const settings: HexVoiceRuntimeSettings = {
    hexBinaryPath: process.execPath,
    ffmpegBinaryPath: ffmpegPath,
    model: "auto",
    language: "auto",
  };
  const fastManager = createHexServiceManager({
    logger: SILENT_LOGGER,
    hexArgs: [MOCK_SERVER_SCRIPT, "--slow-marker", disposeMarker],
    readHexPrefs: async () => ({
      model: "parakeet_unified_en",
      language: "en",
    }),
  });
  try {
    const slowReq = fastManager.transcribe(mp4File, settings);
    await waitForMarkerFile(disposeMarker);
    const t0 = Date.now();
    await fastManager.dispose();
    const elapsed = Date.now() - t0;
    assert.ok(
      elapsed < FAST_DISPOSE_BUDGET_MS,
      `dispose() took ${elapsed}ms (expected < ${FAST_DISPOSE_BUDGET_MS}ms)`,
    );
    await assert.rejects(
      () => slowReq,
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "service_exited",
    );
  } finally {
    await fastManager.dispose();
    await rm(disposeDir, { recursive: true, force: true });
  }
}

/**
 * Runs a real macOS speech -> MP4/WebM -> local Hex embedded smoke check when
 * Hex.app and `say` are available on the host.
 */
async function checkLiveLocalHex(ffmpegPath: string): Promise<void> {
  if (process.platform !== "darwin" || !existsSync(LIVE_HEX_PATH)) {
    console.log("smoke: skipping live Hex check (Hex.app not installed)");
    return;
  }
  const scratch = await mkdtemp(join(tmpdir(), "bb-hex-voice-live-"));
  const manager = createHexServiceManager({ logger: SILENT_LOGGER });
  const settings: HexVoiceRuntimeSettings = {
    hexBinaryPath: LIVE_HEX_PATH,
    ffmpegBinaryPath: ffmpegPath,
    model: "auto",
    language: "auto",
  };

  try {
    const status = await manager.getStatus(settings);
    if (!status.ready) {
      throw new Error(`Live Hex not ready: ${status.message ?? "unknown"}`);
    }
    const aiffPath = join(scratch, "phrase.aiff");
    const mp4Path = join(scratch, "phrase.mp4");
    const webmPath = join(scratch, "phrase.webm");
    execFileSync("say", ["-o", aiffPath, LIVE_PHRASE]);
    encodeAudioFixture(ffmpegPath, ["-i", aiffPath], "aac", "mp4", mp4Path);
    encodeAudioFixture(
      ffmpegPath,
      ["-i", aiffPath],
      "libopus",
      "webm",
      webmPath,
    );

    const mp4Transcript = await manager.transcribe(
      new File([await readFile(mp4Path)], "phrase.mp4", { type: "audio/mp4" }),
      settings,
    );
    const webmTranscript = await manager.transcribe(
      new File([await readFile(webmPath)], "phrase.webm", {
        type: "audio/webm",
      }),
      settings,
    );
    assert.match(mp4Transcript.toLowerCase(), /voice/);
    assert.match(webmTranscript.toLowerCase(), /voice/);
    console.log(
      `smoke: live Hex OK (model=${status.selectedModel} mp4="${mp4Transcript}" webm="${webmTranscript}")`,
    );
  } finally {
    await manager.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await checkProtocolAndSettings();
  await checkPrefsAndAudioBoundaries();
  await checkLoopbackClientIsolation();
  const ffmpegPath = await resolveFfmpegBinary("");
  const { mp4File, webmFile } = await checkFfmpegTranscoding(ffmpegPath);
  await checkSupervisorLifecycle(ffmpegPath, mp4File, webmFile);
  await checkFastDispose(ffmpegPath, mp4File);
  await checkLiveLocalHex(ffmpegPath);
  console.log("All Hex Voice smoke scenarios passed.");
}

await main();
