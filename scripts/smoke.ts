/**
 * End-to-end smoke suite for bb-plugin-hex-voice.
 *
 * Exercises handshake and schema boundaries, nullable Hex preferences, real
 * `ffmpeg` transcoding and demuxer-whitelist rejection for iOS `audio/mp4` and
 * Mac `audio/webm`, deterministic cancellation recycling against a real mock
 * child process, and live local Hex transcription when Hex.app is installed.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveFfmpegBinary, resolveHexBinary } from "../src/binaries.ts";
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
import { readHexUserPreferences } from "../src/hex-settings.ts";
import {
  type HexVoiceRuntimeSettings,
  settingSchemas,
} from "../src/settings.ts";
import { transcodeToWav, validateAudioInput } from "../src/transcode.ts";
import { SAMPLE_HEX_MODELS } from "./smoke-fixtures.ts";

const MOCK_SERVER_SCRIPT = resolve("scripts/mock-hex-service.ts");
const LIVE_HEX_PATH = DEFAULT_HEX_CANDIDATES[0];
const LIVE_PHRASE = "Testing Hex voice input on Mac and iOS.";
const MARKER_POLL_MS = 25;
const MARKER_TIMEOUT_MS = 5_000;
const SILENT_LOGGER: HexVoiceLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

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
 * Verifies handshake bounds, model/language policy, non-transforming settings
 * schemas, nullable Hex preferences, and audio/binary validation.
 */
async function checkProtocolAndBoundaries(): Promise<void> {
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
  assert.equal(valid.url, "http://127.0.0.1:45555");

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

  // Settings schemas must validate without transforming input values.
  const paddedModel = " parakeet_unified_en ";
  assert.equal(settingSchemas.model.parse(paddedModel), paddedModel);
  const paddedLang = " EN ";
  assert.equal(settingSchemas.language.parse(paddedLang), paddedLang);

  // Uppercase language settings must match lowercase catalog codes.
  const caseResolved = resolveTargetModel({
    configuredModel: "auto",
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
 * Verifies nullable Hex settings parsing, audio extension/MIME gating, and
 * binary override rejection rules.
 */
async function checkPrefsAndAudioBoundaries(): Promise<void> {
  // Nullable fields in Hex settings.json must not discard sibling preferences.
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

  // Audio validation rejects empty, non-audio MIME, and dotless names.
  assert.throws(
    () =>
      validateAudioInput(new File([], "empty.webm", { type: "audio/webm" })),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_audio",
  );
  assert.throws(
    () =>
      validateAudioInput(new File(["hello"], "mp4", { type: "text/plain" })),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_audio",
  );
  assert.throws(
    () => validateAudioInput(new File(["hello"], "mp4", { type: "" })),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_audio",
  );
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
}

/**
 * Generates real `mp4` (iOS) and `webm` (Mac) fixtures, verifies transcoding,
 * and confirms `ffmpeg` rejects corrupt files and `ffconcat` demuxer payloads.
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
 * Exercises daemon startup, status, prewarm, deterministic cancellation
 * recycling, and clean disposal against the real loopback mock child process.
 */
async function checkSupervisorLifecycle(
  ffmpegPath: string,
  mp4File: File,
  webmFile: File,
): Promise<void> {
  const markerDir = await mkdtemp(join(tmpdir(), "bb-hex-marker-"));
  const markerPath = join(markerDir, "in-flight");
  const manager = createHexServiceManager({
    logger: SILENT_LOGGER,
    hexArgs: [MOCK_SERVER_SCRIPT, "--slow-marker", markerPath],
    readHexPrefs: async () => ({
      model: "parakeet_unified_en",
      language: "en",
    }),
  });
  const settings: HexVoiceRuntimeSettings = {
    hexBinaryPath: process.execPath,
    ffmpegBinaryPath: ffmpegPath,
    model: "auto",
    language: "auto",
  };

  try {
    const status = await manager.getStatus(settings);
    assert.equal(status.ready, true);
    assert.equal(status.selectedModel, "parakeet_unified_en");
    const firstPid = status.daemonPid;
    assert.ok(typeof firstPid === "number" && firstPid > 0);

    const prewarmed = await manager.prewarm(settings);
    assert.equal(prewarmed.model.id, "parakeet_unified_en");

    // Trigger abort only after the mock server confirms /transcriptions is in flight.
    const abortController = new AbortController();
    const inFlight = manager.transcribe(
      mp4File,
      settings,
      abortController.signal,
    );
    await waitForMarkerFile(markerPath);
    abortController.abort();
    await assert.rejects(
      () => inFlight,
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "cancelled",
    );

    const transcript = await manager.transcribe(webmFile, settings);
    assert.match(transcript, /^mock:parakeet_unified_en:en:\d+$/);

    const afterStatus = await manager.getStatus(settings);
    assert.equal(afterStatus.ready, true);
    assert.notEqual(afterStatus.daemonPid, firstPid);
  } finally {
    await manager.dispose();
    await rm(markerDir, { recursive: true, force: true });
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
  await checkProtocolAndBoundaries();
  await checkPrefsAndAudioBoundaries();
  const ffmpegPath = await resolveFfmpegBinary("");
  const { mp4File, webmFile } = await checkFfmpegTranscoding(ffmpegPath);
  await checkSupervisorLifecycle(ffmpegPath, mp4File, webmFile);
  await checkLiveLocalHex(ffmpegPath);
  console.log("All Hex Voice smoke scenarios passed.");
}

await main();
