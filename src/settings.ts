/**
 * Plugin settings definition, owned runtime config types, and non-transforming
 * validation schemas for Hex Voice.
 *
 * Keeps `experimental_schema` strictly non-transforming as required by the BB
 * Plugin SDK host policy while trimming values once in `normalizeSettings`.
 */

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isValidExecutableOverridePath } from "./binaries.ts";
import {
  AUTO_SETTING,
  HEX_LANGUAGE_PATTERN,
  HEX_MODEL_ID_PATTERN,
} from "./constants.ts";

export interface HexVoiceRuntimeSettings {
  readonly hexBinaryPath: string;
  readonly ffmpegBinaryPath: string;
  readonly model: string;
  readonly language: string;
}

export interface HexVoiceSettings extends HexVoiceRuntimeSettings {
  readonly prewarmOnStart: boolean;
}

const binaryPathSchema = z
  .string()
  .refine(
    isValidExecutableOverridePath,
    "Leave empty for auto-detection or provide an absolute path without control characters",
  );

const modelSettingSchema = z.string().refine((value) => {
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === AUTO_SETTING) {
    return true;
  }
  return (
    trimmed !== "." && trimmed !== ".." && HEX_MODEL_ID_PATTERN.test(trimmed)
  );
}, 'Use "auto" or a valid Hex model id');

const languageSettingSchema = z.string().refine((value) => {
  const trimmed = value.trim();
  return (
    trimmed.toLowerCase() === AUTO_SETTING || HEX_LANGUAGE_PATTERN.test(trimmed)
  );
}, 'Use "auto" or a BCP-47 language code such as "en" or "tr"');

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
 * Normalizes raw setting values into trimmed runtime fields so equality diffs
 * in `onChange` and service calls operate on the exact same representation.
 */
export function normalizeSettings(raw: HexVoiceSettings): HexVoiceSettings {
  const model = raw.model.trim();
  const language = raw.language.trim();
  return {
    hexBinaryPath: raw.hexBinaryPath.trim(),
    ffmpegBinaryPath: raw.ffmpegBinaryPath.trim(),
    model:
      model.length === 0 || model.toLowerCase() === AUTO_SETTING
        ? AUTO_SETTING
        : model,
    language:
      language.length === 0 || language.toLowerCase() === AUTO_SETTING
        ? AUTO_SETTING
        : language,
    prewarmOnStart: raw.prewarmOnStart,
  };
}

/**
 * Reads and normalizes the current effective plugin settings.
 */
export async function readSettings(
  handle: HexVoiceSettingsHandle,
): Promise<HexVoiceSettings> {
  return normalizeSettings(await handle.get());
}
