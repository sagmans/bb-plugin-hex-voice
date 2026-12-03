/**
 * Audio boundary validation and `ffmpeg` transcoding to 16 kHz mono PCM WAV.
 *
 * Stages both the input clip and WAV output inside an owner-only per-request
 * temporary directory so non-fragmented iOS `audio/mp4` clips seek cleanly and
 * `ffmpeg` writes exact RIFF/data lengths for Hex's WAV parser. Restricts
 * `ffmpeg` to local file protocol and audio container demuxers only, attaches a
 * persistent child error sink, and awaits child exit before removing `tempDir`.
 */

import { type ChildProcess, spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  ALLOWED_AUDIO_EXTENSIONS,
  AUDIO_EXTENSION_BY_MIME,
  FFMPEG_CHANNELS,
  FFMPEG_CODEC,
  FFMPEG_FORMAT_WHITELIST,
  FFMPEG_OUTPUT_FORMAT,
  FFMPEG_PROTOCOL_WHITELIST,
  FFMPEG_SAMPLE_RATE,
  FFMPEG_TIMEOUT_MS,
  GENERIC_BINARY_MIME,
  MAX_AUDIO_INPUT_BYTES,
  MAX_FFMPEG_ERROR_CHARS,
  MAX_STDERR_BYTES,
  MAX_TRANSCODED_WAV_BYTES,
  TEMP_DIR_MODE,
  TEMP_DIR_PREFIX,
  TEMP_FILE_MODE,
  WAV_HEADER_MIN_BYTES,
} from "./constants.ts";
import { HexVoiceError, isAbortError } from "./errors.ts";
import { stopChildProcess } from "./process-stop.ts";

// Global regexes stay private to `.replace()` sanitization here and are never passed to `.test()`.
const CONTROL_CHAR_STRIP_PATTERN = /[\p{Cc}]/gu;
const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

export interface ValidatedAudioInput {
  readonly extension: string;
  readonly mimeType: string;
  readonly bytes: number;
}

export interface TranscodeToWavOptions {
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
}

/**
 * Validates size and container format at the trust boundary before touching
 * disk or spawning `ffmpeg`. Uses `Map.get` (immune to prototype keys) and
 * falls back to the filename extension only when MIME is absent or generic.
 */
export function validateAudioInput(audio: File): ValidatedAudioInput {
  if (audio.size <= 0) {
    throw new HexVoiceError("invalid_audio", "Audio recording is empty");
  }
  if (audio.size > MAX_AUDIO_INPUT_BYTES) {
    throw new HexVoiceError(
      "invalid_audio",
      `Audio recording exceeds the ${MAX_AUDIO_INPUT_BYTES / (1024 * 1024)} MiB limit`,
    );
  }

  const normalizedMime = audio.type.split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeExtension = AUDIO_EXTENSION_BY_MIME.get(normalizedMime);
  if (mimeExtension !== undefined) {
    return {
      extension: mimeExtension,
      mimeType: normalizedMime,
      bytes: audio.size,
    };
  }

  if (normalizedMime === "" || normalizedMime === GENERIC_BINARY_MIME) {
    const ext = extname(audio.name).slice(1).trim().toLowerCase();
    if (ext.length > 0 && ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
      return {
        extension: ext,
        mimeType: `audio/${ext}`,
        bytes: audio.size,
      };
    }
  }

  throw new HexVoiceError(
    "invalid_audio",
    "Unsupported audio format; expected WebM, MP4/M4A, Ogg, WAV, MP3, FLAC, or AAC",
  );
}

/**
 * Verifies the minimal RIFF/WAVE header and non-placeholder chunk size so
 * truncated or streaming-header outputs fail before reaching Hex inference.
 */
function assertValidWavBuffer(wav: Uint8Array): void {
  if (wav.byteLength < WAV_HEADER_MIN_BYTES) {
    throw new HexVoiceError(
      "transcode_failed",
      "ffmpeg produced an empty or truncated WAV file",
    );
  }
  const riff = String.fromCharCode(wav[0], wav[1], wav[2], wav[3]);
  const wave = String.fromCharCode(wav[8], wav[9], wav[10], wav[11]);
  const riffSize = new DataView(
    wav.buffer,
    wav.byteOffset,
    wav.byteLength,
  ).getUint32(4, true);
  if (riff !== "RIFF" || wave !== "WAVE" || riffSize === 0xffffffff) {
    throw new HexVoiceError(
      "transcode_failed",
      "ffmpeg output did not contain a valid seekable RIFF/WAVE header",
    );
  }
}

/**
 * Strips temporary directory paths, ANSI escapes, and control characters from
 * `ffmpeg` stderr so caller-facing errors stay safe and concise.
 */
function sanitizeFfmpegError(
  stderrChunks: readonly Buffer[],
  tempDir: string,
): string {
  return Buffer.concat(stderrChunks)
    .toString("utf8")
    .split(tempDir)
    .join("<temp>")
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHAR_STRIP_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FFMPEG_ERROR_CHARS);
}

/**
 * Waits for `ffmpeg` to exit within its timeout budget, detaching all stream
 * and process listeners on every outcome. Teardown of a still-running child is
 * awaited by the caller's `finally` block before removing `tempDir`.
 */
function waitForFfmpeg(
  child: ChildProcess,
  options: {
    readonly timeoutMs: number;
    readonly tempDir: string;
    readonly signal?: AbortSignal;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;

    const onStderr = (chunk: Buffer): void => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const slice = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const fail = (error: HexVoiceError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      fail(new HexVoiceError("cancelled", "Audio transcoding was cancelled"));
    };
    const onError = (cause: Error): void => {
      fail(
        new HexVoiceError("transcode_failed", "Failed to start ffmpeg", {
          cause,
        }),
      );
    };
    const onClose = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        const detail = sanitizeFfmpegError(stderrChunks, options.tempDir);
        const suffix = detail.length > 0 ? `: ${detail}` : "";
        reject(
          new HexVoiceError(
            "transcode_failed",
            `ffmpeg exited with ${code ?? exitSignal ?? "error"}${suffix}`,
          ),
        );
        return;
      }
      resolve();
    };

    const timer = setTimeout(() => {
      fail(
        new HexVoiceError(
          "timeout",
          `Audio transcoding timed out after ${options.timeoutMs}ms`,
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("close", onClose);
  });
}

/**
 * Returns an exact standalone `ArrayBuffer` for `buffer`, avoiding a copy when
 * `readFile` already allocated an unpooled exact-length backing buffer.
 */
function toStandaloneArrayBuffer(buffer: Buffer): ArrayBuffer {
  if (
    buffer.buffer instanceof ArrayBuffer &&
    buffer.byteOffset === 0 &&
    buffer.byteLength === buffer.buffer.byteLength
  ) {
    return buffer.buffer;
  }
  const copy = new Uint8Array(buffer.byteLength);
  copy.set(buffer);
  return copy.buffer;
}

/**
 * Builds the restricted `ffmpeg` argument array allowing only local file I/O
 * and audio container demuxers while enforcing the WAV output byte cap.
 */
function buildFfmpegArgs(inputPath: string, outputPath: string): string[] {
  return [
    "-y",
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    FFMPEG_PROTOCOL_WHITELIST,
    "-format_whitelist",
    FFMPEG_FORMAT_WHITELIST,
    "-i",
    inputPath,
    "-vn",
    "-sn",
    "-dn",
    "-ar",
    FFMPEG_SAMPLE_RATE,
    "-ac",
    FFMPEG_CHANNELS,
    "-c:a",
    FFMPEG_CODEC,
    "-fs",
    String(MAX_TRANSCODED_WAV_BYTES),
    "-f",
    FFMPEG_OUTPUT_FORMAT,
    outputPath,
  ];
}

/**
 * Fails immediately with `"cancelled"` when the caller or disposal signal has
 * already aborted before or between async transcode steps.
 */
function assertTranscodeActive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HexVoiceError("cancelled", "Audio transcoding was cancelled");
  }
}

/**
 * Transcodes a validated browser or mobile audio clip into a seekable 16 kHz
 * mono 16-bit PCM WAV `ArrayBuffer` ready for Hex's `/transcriptions` endpoint.
 */
export async function transcodeToWav(
  audio: File,
  options: TranscodeToWavOptions,
): Promise<{
  readonly wav: ArrayBuffer;
  readonly input: ValidatedAudioInput;
}> {
  assertTranscodeActive(options.signal);
  const input = validateAudioInput(audio);
  const tempDir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
  let child: ChildProcess | null = null;

  try {
    await chmod(tempDir, TEMP_DIR_MODE);
    const inputPath = join(tempDir, `clip.${input.extension}`);
    const outputPath = join(tempDir, "output.wav");
    const rawBytes = new Uint8Array(await audio.arrayBuffer());
    assertTranscodeActive(options.signal);
    await writeFile(inputPath, rawBytes, {
      mode: TEMP_FILE_MODE,
      signal: options.signal,
    });
    assertTranscodeActive(options.signal);

    child = spawn(options.ffmpegPath, buildFfmpegArgs(inputPath, outputPath), {
      stdio: ["ignore", "ignore", "pipe"],
      shell: false,
    });
    // Keep a persistent sink so async spawn failures after abort never crash Node.
    child.on("error", () => {});

    await waitForFfmpeg(child, {
      timeoutMs: FFMPEG_TIMEOUT_MS,
      tempDir,
      signal: options.signal,
    });

    const outStat = await stat(outputPath);
    if (outStat.size > MAX_TRANSCODED_WAV_BYTES) {
      throw new HexVoiceError(
        "transcode_failed",
        "Transcoded WAV exceeded maximum allowed size",
      );
    }
    const buf = await readFile(outputPath, { signal: options.signal });
    assertValidWavBuffer(buf);
    return { wav: toStandaloneArrayBuffer(buf), input };
  } catch (cause) {
    if (cause instanceof HexVoiceError) {
      throw cause;
    }
    if (isAbortError(cause, options.signal)) {
      throw new HexVoiceError("cancelled", "Audio transcoding was cancelled", {
        cause,
      });
    }
    throw new HexVoiceError(
      "transcode_failed",
      "Failed to prepare audio recording for Hex",
      { cause },
    );
  } finally {
    if (child !== null) {
      await stopChildProcess(child);
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
