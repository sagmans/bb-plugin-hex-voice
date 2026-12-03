/**
 * End-to-end smoke suite for bb-plugin-hex-voice.
 *
 * Exercises protocol validation, binary/audio boundary guards, real `ffmpeg`
 * transcoding for iOS `audio/mp4` and Mac `audio/webm`, mocked embedded-daemon
 * supervision (including cancellation recovery and teardown), and live local
 * Hex transcription when Hex.app is installed.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveFfmpegBinary, resolveHexBinary } from "../src/binaries.ts";
import { DEFAULT_HEX_CANDIDATES } from "../src/constants.ts";
import { HexVoiceError } from "../src/errors.ts";
import {
  decodeReadyHandshake,
  resolveTargetModel,
} from "../src/hex-protocol.ts";
import {
  createHexServiceManager,
  type HexVoiceLogger,
  type HexVoiceRuntimeSettings,
} from "../src/hex-service.ts";
import { transcodeToWav, validateAudioInput } from "../src/transcode.ts";
import { SAMPLE_HEX_MODELS } from "./smoke-fixtures.ts";

const MOCK_SERVER_SCRIPT = resolve("scripts/mock-hex-service.ts");
const LIVE_HEX_PATH = DEFAULT_HEX_CANDIDATES[0];
const LIVE_PHRASE = "Testing Hex voice input on Mac and iOS.";
const SILENT_LOGGER: HexVoiceLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Verifies handshake, model selection, audio validation, and binary guard rails.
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

  assert.throws(
    () =>
      decodeReadyHandshake(
        JSON.stringify({
          type: "ready",
          url: "http://example.com:45555",
          token: "secret-token",
          apiVersion: "2",
          pid: 42,
        }),
        42,
      ),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_handshake",
  );

  assert.throws(
    () =>
      decodeReadyHandshake(
        JSON.stringify({
          type: "ready",
          url: "http://127.0.0.1:45555",
          token: "secret-token",
          apiVersion: "2",
          pid: 99,
        }),
        42,
      ),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_handshake",
  );

  const autoResolved = resolveTargetModel({
    configuredModel: "auto",
    configuredLanguage: "auto",
    hexPrefs: { model: "whisper_large_v3_turbo", language: "en" },
    catalog: SAMPLE_HEX_MODELS,
  });
  assert.equal(autoResolved.model.id, "parakeet_unified_en");
  assert.equal(autoResolved.language, "en");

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

  assert.throws(
    () =>
      validateAudioInput(new File([], "empty.webm", { type: "audio/webm" })),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_audio",
  );
  assert.throws(
    () =>
      validateAudioInput(
        new File(["hello"], "note.txt", { type: "text/plain" }),
      ),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_audio",
  );

  const mp4 = validateAudioInput(
    new File([new Uint8Array([1, 2, 3])], "recording.mp4", {
      type: "audio/mp4",
    }),
  );
  assert.equal(mp4.extension, "mp4");

  await assert.rejects(
    () => resolveHexBinary("relative/hex"),
    (err: unknown) =>
      err instanceof HexVoiceError && err.code === "invalid_setting",
  );
}

/**
 * Generates real `mp4` (iOS) and `webm` (Mac) audio fixtures using `ffmpeg`
 * and verifies transcoding and error handling on corrupt input.
 */
async function checkFfmpegTranscoding(
  ffmpegPath: string,
): Promise<{ readonly mp4File: File; readonly webmFile: File }> {
  const scratch = await mkdtemp(join(tmpdir(), "bb-hex-voice-smoke-"));
  try {
    const mp4Path = join(scratch, "ios-sample.mp4");
    const webmPath = join(scratch, "mac-sample.webm");
    execFileSync(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:a",
      "aac",
      "-f",
      "mp4",
      mp4Path,
    ]);
    execFileSync(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:a",
      "libopus",
      "-f",
      "webm",
      webmPath,
    ]);

    const mp4File = new File([await readFile(mp4Path)], "ios-sample.mp4", {
      type: "audio/mp4",
    });
    const webmFile = new File([await readFile(webmPath)], "mac-sample.webm", {
      type: "audio/webm;codecs=opus",
    });

    const mp4Wav = await transcodeToWav(mp4File, { ffmpegPath });
    assert.equal(
      Buffer.from(mp4Wav.wav.subarray(0, 4)).toString("ascii"),
      "RIFF",
    );
    const webmWav = await transcodeToWav(webmFile, { ffmpegPath });
    assert.equal(
      Buffer.from(webmWav.wav.subarray(0, 4)).toString("ascii"),
      "RIFF",
    );

    const corrupt = new File(
      [new Uint8Array([0x00, 0x01, 0x02, 0x03])],
      "broken.mp4",
      { type: "audio/mp4" },
    );
    await assert.rejects(
      () => transcodeToWav(corrupt, { ffmpegPath }),
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "transcode_failed",
    );

    return { mp4File, webmFile };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Exercises daemon startup, status, prewarm, transcription, cancellation
 * recycling, and disposal against the real loopback mock child process.
 */
async function checkSupervisorLifecycle(
  ffmpegPath: string,
  mp4File: File,
  webmFile: File,
): Promise<void> {
  const manager = createHexServiceManager({
    logger: SILENT_LOGGER,
    hexArgs: [MOCK_SERVER_SCRIPT, "--slow-once"],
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
    prewarmOnStart: false,
  };

  try {
    const status = await manager.getStatus(settings);
    assert.equal(status.ready, true);
    assert.equal(status.selectedModel, "parakeet_unified_en");
    const firstPid = status.daemonPid;
    assert.ok(typeof firstPid === "number" && firstPid > 0);

    const prewarmed = await manager.prewarm(settings);
    assert.equal(prewarmed.model.id, "parakeet_unified_en");

    // Cancel an in-flight slow request and confirm the supervisor recycles the helper.
    const abortController = new AbortController();
    const cancelTimer = setTimeout(() => abortController.abort(), 150);
    await assert.rejects(
      () => manager.transcribe(mp4File, settings, abortController.signal),
      (err: unknown) =>
        err instanceof HexVoiceError && err.code === "cancelled",
    );
    clearTimeout(cancelTimer);

    const transcript = await manager.transcribe(webmFile, settings);
    assert.match(transcript, /^mock:parakeet_unified_en:en:\d+$/);

    const afterStatus = await manager.getStatus(settings);
    assert.equal(afterStatus.ready, true);
    assert.notEqual(afterStatus.daemonPid, firstPid);
  } finally {
    await manager.dispose();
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
    prewarmOnStart: false,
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
    execFileSync(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      aiffPath,
      "-c:a",
      "aac",
      "-f",
      "mp4",
      mp4Path,
    ]);
    execFileSync(ffmpegPath, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      aiffPath,
      "-c:a",
      "libopus",
      "-f",
      "webm",
      webmPath,
    ]);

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
  const ffmpegPath = await resolveFfmpegBinary("");
  const { mp4File, webmFile } = await checkFfmpegTranscoding(ffmpegPath);
  await checkSupervisorLifecycle(ffmpegPath, mp4File, webmFile);
  await checkLiveLocalHex(ffmpegPath);
  console.log("All Hex Voice smoke scenarios passed.");
}

await main();
