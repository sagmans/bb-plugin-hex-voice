/**
 * Plugin settings definition and runtime validation for Hex Voice.
 *
 * Uses strict Zod schemas so invalid paths, model ids, or language tags are
 * rejected at the BB settings boundary before reaching subprocesses.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  AUTO_SETTING,
  HEX_LANGUAGE_PATTERN,
  HEX_MODEL_ID_PATTERN,
  MAX_SETTING_PATH_LENGTH,
} from "./constants.ts";
import type { HexVoiceRuntimeSettings } from "./hex-service.ts";

const binaryPathSchema = z
  .string()
  .max(
    MAX_SETTING_PATH_LENGTH,
    `Path must be at most ${MAX_SETTING_PATH_LENGTH} characters`,
  )
  .refine(
    (value) => !/[\0\r\n]/.test(value),
    "Path must not contain control characters",
  )
  .refine(
    (value) => value.trim().length === 0 || value.trim().startsWith("/"),
    "Leave empty for auto-detection or provide an absolute path",
  );

const modelSettingSchema = z
  .string()
  .trim()
  .refine(
    (value) => value === AUTO_SETTING || HEX_MODEL_ID_PATTERN.test(value),
    'Use "auto" or a valid Hex model id (lowercase letters, digits, "_" or "-")',
  );

const languageSettingSchema = z
  .string()
  .trim()
  .refine(
    (value) => value === AUTO_SETTING || HEX_LANGUAGE_PATTERN.test(value),
    'Use "auto" or a BCP-47 language code such as "en" or "tr"',
  );

/**
 * Registers the single settings schema for Hex Voice so values can be edited
 * in Settings → Installed plugins or with `bb plugin config hex-voice`.
 */
export function defineHexVoiceSettings(bb: BbPluginApi) {
  return bb.settings.define({
    hexBinaryPath: {
      type: "string",
      label: "Hex binary path",
      description:
        "Optional absolute path to the hex executable. Leave empty to auto-detect Hex.app or PATH.",
      experimental_schema: binaryPathSchema,
      default: "",
    },
    ffmpegBinaryPath: {
      type: "string",
      label: "ffmpeg binary path",
      description:
        "Optional absolute path to ffmpeg for transcoding Mac webm and iOS mp4 clips. Leave empty for PATH/Homebrew.",
      experimental_schema: binaryPathSchema,
      default: "",
    },
    model: {
      type: "string",
      label: "Hex model",
      description:
        'Model id from `bb hex-voice models`, or "auto" to use Hex\'s selected installed model.',
      experimental_schema: modelSettingSchema,
      default: AUTO_SETTING,
    },
    language: {
      type: "string",
      label: "Language",
      description:
        'Language code such as "en", or "auto" to follow Hex\'s preference and model defaults.',
      experimental_schema: languageSettingSchema,
      default: AUTO_SETTING,
    },
    prewarmOnStart: {
      type: "boolean",
      label: "Prewarm model on startup",
      description:
        "Start the embedded Hex daemon and load the active speech model into Metal memory on plugin load.",
      default: true,
    },
  });
}

export type HexVoiceSettingsHandle = ReturnType<typeof defineHexVoiceSettings>;

/**
 * Reads the current effective plugin settings into a plain immutable runtime
 * snapshot passed into Hex service operations.
 */
export async function readRuntimeSettings(
  handle: HexVoiceSettingsHandle,
): Promise<HexVoiceRuntimeSettings> {
  const current = await handle.get();
  return {
    hexBinaryPath: current.hexBinaryPath.trim(),
    ffmpegBinaryPath: current.ffmpegBinaryPath.trim(),
    model: current.model.trim() || AUTO_SETTING,
    language: current.language.trim() || AUTO_SETTING,
    prewarmOnStart: current.prewarmOnStart,
  };
}
