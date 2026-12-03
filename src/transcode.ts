/**
 * Audio boundary validation and `ffmpeg` transcoding to 16 kHz mono PCM WAV.
 *
 * Stages both the input clip and WAV output inside an owner-only per-request
 * temporary directory so (1) non-fragmented iOS `audio/mp4` clips seek cleanly
 * and (2) `ffmpeg` writes exact RIFF/data chunk sizes instead of streaming
 * `0xFFFFFFFF` placeholder lengths that Hex's WAV parser rejects.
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
import { join } from "node:path";
import {
  ALLOWED_AUDIO_EXTENSIONS,
  AUDIO_EXTENSION_BY_MIME,
  FFMPEG_CHANNELS,
  FFMPEG_CODEC,
  FFMPEG_OUTPUT_FORMAT,
  FFMPEG_SAMPLE_RATE,
  FFMPEG_TIMEOUT_MS,
  MAX_AUDIO_INPUT_BYTES,
  MAX_STDERR_BYTES,
  MAX_TRANSCODED_WAV_BYTES,
  TEMP_DIR_MODE,
  TEMP_DIR_PREFIX,
  TEMP_FILE_MODE,
  WAV_HEADER_MIN_BYTES,
} from "./constants.ts";
import { HexVoiceError, isAbortError } from "./errors.ts";
import { stopChildProcess } from "./process-stop.ts";

export interface ValidatedAudioInput {
  readonly extension: string;
  readonly mimeType: string;
  readonly bytes: number;
}

export interface TranscodeToWavOptions {
  readonly ffmpegPath: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly spawnImpl?: typeof spawn;
}

/**
 * Validates size and container format at the trust boundary before touching
 * disk or spawning `ffmpeg`.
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
  const mimeExtension = AUDIO_EXTENSION_BY_MIME[normalizedMime];
  if (mimeExtension !== undefined) {
    return {
      extension: mimeExtension,
      mimeType: normalizedMime,
      bytes: audio.size,
    };
  }

  const fileExtension = audio.name.split(".").pop()?.trim().toLowerCase() ?? "";
  if (ALLOWED_AUDIO_EXTENSIONS.has(fileExtension)) {
    return {
      extension: fileExtension,
      mimeType: normalizedMime || `audio/${fileExtension}`,
      bytes: audio.size,
    };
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
 * Strips temporary directory paths and control characters from `ffmpeg` stderr
 * so caller-facing errors stay concise and never expose host filesystem paths.
 */
function sanitizeFfmpegError(
  stderrChunks: readonly Buffer[],
  tempDir: string,
): string {
  const raw = Buffer.concat(stderrChunks)
    .toString("utf8")
    .split(tempDir)
    .join("<temp>")
    .replace(/\s+/g, " ")
    .trim();
  return raw.slice(0, 200);
}

/**
 * Waits for `ffmpeg` to exit within its timeout budget, capturing bounded
 * stderr diagnostics and enforcing caller cancellation.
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

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: HexVoiceError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void stopChildProcess(child);
      reject(error);
    };
    const onAbort = (): void => {
      fail(new HexVoiceError("cancelled", "Audio transcoding was cancelled"));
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

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const slice = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });
    child.once("error", (cause) =>
      fail(
        new HexVoiceError("transcode_failed", "Failed to start ffmpeg", {
          cause,
        }),
      ),
    );
    child.once("close", (code, exitSignal) => {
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
    });
  });
}

/**
 * Transcodes any validated browser or mobile audio recording into a clean,
 * seekable 16 kHz mono 16-bit PCM WAV buffer suitable for Hex's `/transcriptions`
 * endpoint.
 */
export async function transcodeToWav(
  audio: File,
  options: TranscodeToWavOptions,
): Promise<{
  readonly wav: Uint8Array;
  readonly input: ValidatedAudioInput;
}> {
  if (options.signal?.aborted) {
    throw new HexVoiceError("cancelled", "Audio transcoding was cancelled");
  }
  const input = validateAudioInput(audio);
  const timeoutMs = options.timeoutMs ?? FFMPEG_TIMEOUT_MS;
  const spawnImpl = options.spawnImpl ?? spawn;

  const tempDir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
  await chmod(tempDir, TEMP_DIR_MODE);
  const inputPath = join(tempDir, `clip.${input.extension}`);
  const outputPath = join(tempDir, "output.wav");

  try {
    const rawBytes = new Uint8Array(await audio.arrayBuffer());
    await writeFile(inputPath, rawBytes, { mode: TEMP_FILE_MODE });
    const child = spawnImpl(
      options.ffmpegPath,
      [
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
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
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
      },
    );
    await waitForFfmpeg(child, { timeoutMs, tempDir, signal: options.signal });

    const outStat = await stat(outputPath);
    if (outStat.size > MAX_TRANSCODED_WAV_BYTES) {
      throw new HexVoiceError(
        "transcode_failed",
        "Transcoded WAV exceeded maximum allowed size",
      );
    }
    const buf = await readFile(outputPath);
    const wav = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    assertValidWavBuffer(wav);
    return { wav, input };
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
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
