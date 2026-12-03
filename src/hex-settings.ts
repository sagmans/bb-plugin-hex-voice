/**
 * Read-only loader for Hex's own user settings file.
 *
 * Allows `model: "auto"` and `language: "auto"` to follow the model and
 * language the user already chose in Hex.app without coupling to Hex GUI state.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { MAX_HEX_SETTINGS_BYTES } from "./constants.ts";

export interface HexUserPreferences {
  readonly model: string | null;
  readonly language: string | null;
}

const EMPTY_PREFERENCES: HexUserPreferences = {
  model: null,
  language: null,
};

const hexSettingsSchema = z.object({
  transcription: z
    .object({
      model: z.string().trim().min(1).optional(),
      language: z.string().trim().min(1).optional(),
    })
    .optional(),
});

/**
 * Computes Hex's platform Application Support directory matching Anomaly's Hex
 * layout (`dirs::data_dir()/hex`) with optional `HEX_APPLICATION_SUPPORT_DIR`.
 */
export function resolveHexSupportDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = homedir(),
): string {
  const override = env.HEX_APPLICATION_SUPPORT_DIR?.trim();
  if (override && isAbsolute(override) && !override.includes("\0")) {
    return override;
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "hex");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    const base =
      appData && isAbsolute(appData)
        ? appData
        : join(homeDir, "AppData", "Roaming");
    return join(base, "hex");
  }
  const xdgData = env.XDG_DATA_HOME?.trim();
  const base =
    xdgData && isAbsolute(xdgData) ? xdgData : join(homeDir, ".local", "share");
  return join(base, "hex");
}

/**
 * Reads Hex's persisted transcription model and language preferences if present.
 * Missing, oversized, or malformed files return empty preferences so plugin
 * operation degrades cleanly to catalog discovery.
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
    if (!parsed.success || parsed.data.transcription === undefined) {
      return EMPTY_PREFERENCES;
    }
    return {
      model: parsed.data.transcription.model ?? null,
      language: parsed.data.transcription.language ?? null,
    };
  } catch {
    return EMPTY_PREFERENCES;
  }
}
