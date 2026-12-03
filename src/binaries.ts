/**
 * Executable discovery and validation for the local `hex` and `ffmpeg` binaries.
 *
 * Centralizes override path validation so both BB settings schemas and runtime
 * resolution fail closed with identical rules before spawning subprocesses.
 */

import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import {
  CONTROL_CHAR_PATTERN,
  DEFAULT_FFMPEG_CANDIDATES,
  DEFAULT_HEX_CANDIDATES,
  FFMPEG_COMMAND_NAME,
  HEX_COMMAND_NAME,
  MAX_SETTING_PATH_LENGTH,
} from "./constants.ts";
import { HexVoiceError } from "./errors.ts";

export interface ResolveExecutableOptions {
  readonly overridePath: string;
  readonly commandName: string;
  readonly fallbackPaths: readonly string[];
  readonly label: string;
  readonly envPath?: string;
}

/**
 * Validates an optional binary override path string: empty means auto-detect;
 * non-empty must stay within length bounds, contain no control characters, and
 * be an absolute path.
 */
export function isValidExecutableOverridePath(value: string): boolean {
  if (value.length > MAX_SETTING_PATH_LENGTH) {
    return false;
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 || isAbsolute(trimmed);
}

/**
 * Checks that a candidate path points to a regular executable file so directory
 * matches or unreadable paths are rejected before spawning.
 */
export async function isExecutableFile(
  candidatePath: string,
): Promise<boolean> {
  try {
    const info = await stat(candidatePath);
    if (!info.isFile()) {
      return false;
    }
    await access(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the ordered list of candidate executable paths from known macOS/Unix
 * install locations followed by absolute entries from `PATH`.
 */
function collectProbePaths(
  commandName: string,
  fallbackPaths: readonly string[],
  envPath: string,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushUnique = (candidate: string): void => {
    if (candidate.length === 0 || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    ordered.push(candidate);
  };

  for (const fallback of fallbackPaths) {
    pushUnique(fallback);
  }
  for (const dir of envPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length > 0 && isAbsolute(trimmed)) {
      pushUnique(join(trimmed, commandName));
    }
  }
  return ordered;
}

/**
 * Validates an explicit binary override or discovers the first working
 * executable from known install locations and `PATH`.
 */
export async function resolveExecutable(
  options: ResolveExecutableOptions,
): Promise<string> {
  if (!isValidExecutableOverridePath(options.overridePath)) {
    throw new HexVoiceError(
      "invalid_setting",
      `${options.label} path must be an absolute path without control characters`,
    );
  }
  const override = options.overridePath.trim();
  if (override.length > 0) {
    if (!(await isExecutableFile(override))) {
      throw new HexVoiceError(
        "binary_not_found",
        `${options.label} binary at "${override}" is missing or not executable`,
      );
    }
    return override;
  }

  const envPath = options.envPath ?? process.env.PATH ?? "";
  const candidates = collectProbePaths(
    options.commandName,
    options.fallbackPaths,
    envPath,
  );
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }

  throw new HexVoiceError(
    "binary_not_found",
    `Could not find ${options.label} (${options.commandName}); install it or set its path in Hex Voice plugin settings`,
  );
}

/**
 * Resolves the local Hex executable, preferring the bundled macOS app binary
 * and `~/.local/bin/hex` before general `PATH` entries.
 */
export function resolveHexBinary(
  overridePath: string,
  envPath?: string,
  homeDir = homedir(),
): Promise<string> {
  return resolveExecutable({
    overridePath,
    commandName: HEX_COMMAND_NAME,
    fallbackPaths: [
      ...DEFAULT_HEX_CANDIDATES,
      join(homeDir, ".local", "bin", HEX_COMMAND_NAME),
    ],
    label: "Hex",
    envPath,
  });
}

/**
 * Resolves the local `ffmpeg` executable used to transcode browser `webm` and
 * iOS `mp4` clips into 16 kHz mono PCM WAV for Hex.
 */
export function resolveFfmpegBinary(
  overridePath: string,
  envPath?: string,
): Promise<string> {
  return resolveExecutable({
    overridePath,
    commandName: FFMPEG_COMMAND_NAME,
    fallbackPaths: DEFAULT_FFMPEG_CANDIDATES,
    label: "ffmpeg",
    envPath,
  });
}
