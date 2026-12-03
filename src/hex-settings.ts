/**
 * Read-only loader for Hex's own user settings file.
 *
 * Allows `model: "auto"` and `language: "auto"` to follow the model and
 * language already configured in Hex.app, tolerating nullable Option fields
 * independently so one unset field never discards the other.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { CONTROL_CHAR_PATTERN, MAX_HEX_SETTINGS_BYTES } from "./constants.ts";

export interface HexUserPreferences {
  readonly model: string | null;
  readonly language: string | null;
}

const EMPTY_PREFERENCES: HexUserPreferences = {
  model: null,
  language: null,
};

const optionalNullableString = z.string().nullable().optional();

const hexSettingsSchema = z.object({
  transcription: z
    .object({
      model: optionalNullableString,
      language: optionalNullableString,
    })
    .nullable()
    .optional(),
});

/**
 * Normalizes an optional nullable Hex string preference into a trimmed non-empty
 * string or `null`.
 */
function normalizeOptionalText(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Validates an environment directory path before trimming so embedded or
 * trailing control characters are never silently accepted.
 */
function readCleanAbsoluteEnvPath(value: string | undefined): string | null {
  if (typeof value !== "string" || CONTROL_CHAR_PATTERN.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && isAbsolute(trimmed) ? trimmed : null;
}

/**
 * Computes Hex's platform Application Support directory matching Anomaly's Hex
 * layout (`dirs::data_dir()/hex`) with optional `HEX_APPLICATION_SUPPORT_DIR`.
 */
export function resolveHexSupportDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = homedir(),
): string {
  const override = readCleanAbsoluteEnvPath(env.HEX_APPLICATION_SUPPORT_DIR);
  if (override !== null) {
    return override;
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "hex");
  }
  if (platform === "win32") {
    const base =
      readCleanAbsoluteEnvPath(env.APPDATA) ??
      join(homeDir, "AppData", "Roaming");
    return join(base, "hex");
  }
  const base =
    readCleanAbsoluteEnvPath(env.XDG_DATA_HOME) ??
    join(homeDir, ".local", "share");
  return join(base, "hex");
}

/**
 * Reads Hex's persisted transcription model and language preferences if present.
 * Missing, oversized, or malformed files degrade cleanly to empty preferences.
 */
export async function readHexUserPreferences(
  supportDir = resolveHexSupportDir(),
): Promise<HexUserPreferences> {
  const settingsPath = join(supportDir, "settings.json");
  try {
    const info = await stat(settingsPath);
    if (!info.isFile() || info.size > MAX_HEX_SETTINGS_BYTES) {
      return EMPTY_PREFERENCES;
    }
    const raw = await readFile(settingsPath, "utf8");
    const parsed = hexSettingsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || !parsed.data.transcription) {
      return EMPTY_PREFERENCES;
    }
    return {
      model: normalizeOptionalText(parsed.data.transcription.model),
      language: normalizeOptionalText(parsed.data.transcription.language),
    };
  } catch {
    return EMPTY_PREFERENCES;
  }
}
