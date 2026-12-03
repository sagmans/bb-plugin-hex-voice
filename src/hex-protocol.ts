/**
 * Pure synchronous wire-protocol decoders and model-selection policy for Hex's
 * embedded local HTTP API (version 2).
 *
 * Strictly validates handshake origins, path-safe model IDs, SSE progress
 * frames, and language compatibility without performing any network or process
 * I/O.
 */

import { z } from "zod";
import {
  AUTO_SETTING,
  HEX_API_VERSION,
  HEX_DEFAULT_LANGUAGE,
  HEX_HTTP_PROTOCOL,
  HEX_LOOPBACK_HOST,
  HEX_MODEL_ID_PATTERN,
  MAX_PORT,
  MIN_PORT,
  WHITESPACE_OR_CONTROL_PATTERN,
} from "./constants.ts";
import { HexVoiceError, type HexVoiceErrorCode } from "./errors.ts";
import type { HexUserPreferences } from "./hex-settings.ts";

const readyHandshakeSchema = z.object({
  type: z.literal("ready"),
  url: z.string().min(1),
  token: z
    .string()
    .min(1)
    .refine((value) => !WHITESPACE_OR_CONTROL_PATTERN.test(value)),
  apiVersion: z.literal(HEX_API_VERSION),
  pid: z.number().int().positive(),
});

const healthSchema = z.object({
  version: z.string().min(1),
  apiVersion: z.literal(HEX_API_VERSION),
});

const safeModelIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value !== "." && value !== ".." && HEX_MODEL_ID_PATTERN.test(value),
  );

const modelInfoSchema = z.object({
  id: safeModelIdSchema,
  name: z.string().min(1),
  installed: z.boolean(),
  verified: z.boolean(),
  managed: z.boolean(),
  downloadBytes: z.number().nonnegative().nullable(),
  languages: z.array(z.string().min(1)),
  supportsLanguageDetection: z.boolean(),
  source: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
});

const modelsCatalogSchema = z.array(modelInfoSchema);

const transcriptionSchema = z.object({
  transcript: z.string(),
  durationMs: z.number().nonnegative(),
});

const errorBodySchema = z.object({
  code: z.string().min(1).optional(),
  message: z.string().min(1).optional(),
});

const prepareEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("downloading"),
    downloadedBytes: z.number().nonnegative(),
    totalBytes: z.number().nonnegative(),
  }),
  z.object({ type: z.literal("verifying") }),
  z.object({ type: z.literal("loading") }),
  z.object({ type: z.literal("ok") }),
  z.object({
    type: z.literal("error"),
    error: z
      .object({
        code: z.string().optional(),
        message: z.string().optional(),
      })
      .optional(),
  }),
]);

export interface HexEndpoint {
  readonly url: string;
  readonly token: string;
  readonly apiVersion: typeof HEX_API_VERSION;
  readonly pid: number;
}

export type HexHealth = Readonly<z.infer<typeof healthSchema>>;
export type HexModelInfo = Readonly<z.infer<typeof modelInfoSchema>>;
export type HexTranscriptionResult = Readonly<
  z.infer<typeof transcriptionSchema>
>;

export interface ResolvedHexModel {
  readonly model: HexModelInfo;
  readonly language: string;
}

/**
 * Parses a JSON text payload into `unknown`, wrapping syntax errors in a typed
 * `HexVoiceError`.
 */
export function parseJsonText(
  text: string,
  code: HexVoiceErrorCode,
  message: string,
): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new HexVoiceError(code, message, { cause });
  }
}

/**
 * Validates an untrusted value against a Zod schema, throwing a typed
 * `HexVoiceError` when the payload does not match.
 */
function parseSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  code: HexVoiceErrorCode,
  message: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new HexVoiceError(code, message);
  }
  return parsed.data;
}

/**
 * Reports whether a catalog model is locally installed and checksum-verified
 * and therefore usable without triggering a network download.
 */
export function isReadyHexModel(model: HexModelInfo): boolean {
  return model.installed && model.verified;
}

/**
 * Validates that the embedded Hex service announced a strictly loopback HTTP
 * origin (`127.0.0.1:1..65535`) bound to the exact child PID we spawned.
 */
export function decodeReadyHandshake(
  line: string,
  expectedPid: number,
): HexEndpoint {
  const raw = parseJsonText(
    line,
    "invalid_handshake",
    "Hex returned malformed startup handshake JSON",
  );
  const data = parseSchema(
    readyHandshakeSchema,
    raw,
    "invalid_handshake",
    "Hex returned an incompatible or incomplete startup handshake",
  );
  if (data.pid !== expectedPid) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex handshake PID did not match the spawned child process",
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(data.url);
  } catch (cause) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex handshake returned an invalid service URL",
      { cause },
    );
  }

  const portNumber = Number(parsedUrl.port);
  const validPort =
    /^\d+$/.test(parsedUrl.port) &&
    Number.isInteger(portNumber) &&
    portNumber >= MIN_PORT &&
    portNumber <= MAX_PORT;
  const normalizedPath = parsedUrl.pathname;
  if (
    parsedUrl.protocol !== HEX_HTTP_PROTOCOL ||
    parsedUrl.hostname !== HEX_LOOPBACK_HOST ||
    !validPort ||
    parsedUrl.username.length > 0 ||
    parsedUrl.password.length > 0 ||
    parsedUrl.search.length > 0 ||
    parsedUrl.hash.length > 0 ||
    (normalizedPath !== "" && normalizedPath !== "/")
  ) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex service URL must be a plain 127.0.0.1 HTTP loopback origin",
    );
  }

  return {
    url: parsedUrl.origin,
    token: data.token,
    apiVersion: HEX_API_VERSION,
    pid: data.pid,
  };
}

/**
 * Decodes `/health` responses and enforces Hex local API v2 compatibility.
 */
export function decodeHealthResponse(body: unknown): HexHealth {
  return parseSchema(
    healthSchema,
    body,
    "invalid_response",
    "Hex returned an invalid /health payload",
  );
}

/**
 * Decodes `/models` catalog entries exposed by the embedded Hex service.
 */
export function decodeModelsResponse(body: unknown): readonly HexModelInfo[] {
  return parseSchema(
    modelsCatalogSchema,
    body,
    "invalid_response",
    "Hex returned an invalid /models catalog payload",
  );
}

/**
 * Decodes `/transcriptions` replies into transcript text and audio duration.
 */
export function decodeTranscriptionResponse(
  body: unknown,
): HexTranscriptionResult {
  return parseSchema(
    transcriptionSchema,
    body,
    "invalid_response",
    "Hex returned an invalid /transcriptions payload",
  );
}

/**
 * Extracts a structured Hex error code/message from raw non-2xx body text.
 */
export function decodeRemoteError(
  rawBody: string,
  status: number,
): { readonly message: string; readonly remoteCode?: string } {
  let body: unknown = null;
  if (rawBody.length > 0) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = null;
    }
  }
  const parsed = errorBodySchema.safeParse(body);
  if (parsed.success && (parsed.data.message || parsed.data.code)) {
    return {
      message: parsed.data.message ?? parsed.data.code ?? `HTTP ${status}`,
      remoteCode: parsed.data.code,
    };
  }
  return { message: `HTTP ${status}` };
}

/**
 * Parses one SSE `data:` payload from `POST /models/:id/prepare`, returning
 * `"ok"` once Metal preparation finishes, `"progress"` for intermediate states,
 * or throwing a typed error on explicit failure events.
 */
export function decodePrepareEvent(data: string): "progress" | "ok" {
  const raw = parseJsonText(
    data,
    "invalid_response",
    "Hex returned malformed model-prepare event JSON",
  );
  const event = parseSchema(
    prepareEventSchema,
    raw,
    "invalid_response",
    "Hex returned an unknown model-prepare event",
  );
  if (event.type === "ok") {
    return "ok";
  }
  if (event.type === "error") {
    const detail =
      event.error?.message ??
      event.error?.code ??
      "Hex could not prepare the model";
    throw new HexVoiceError("model_unavailable", detail, {
      remoteCode: event.error?.code,
    });
  }
  return "progress";
}

/**
 * Resolves a matching language identifier from a model's declared capabilities,
 * checking `auto` before wildcard `"*"` and matching case-insensitively.
 */
function matchModelLanguage(
  model: HexModelInfo,
  candidate: string,
): string | null {
  const normalized = candidate.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized === AUTO_SETTING) {
    return model.supportsLanguageDetection &&
      model.languages.some((lang) => lang.toLowerCase() === AUTO_SETTING)
      ? AUTO_SETTING
      : null;
  }
  const exact = model.languages.find(
    (lang) => lang.toLowerCase() === normalized,
  );
  if (exact !== undefined) {
    return exact;
  }
  if (model.languages.includes("*")) {
    return normalized;
  }
  return null;
}

/**
 * Picks the effective language parameter for a resolved Hex model, honoring an
 * explicit plugin setting first, then Hex's saved preference, then model
 * capability defaults.
 */
function resolveModelLanguage(
  model: HexModelInfo,
  configuredLanguage: string,
  hexPrefs: HexUserPreferences,
): string {
  const explicit = configuredLanguage.trim();
  if (explicit.length > 0 && explicit.toLowerCase() !== AUTO_SETTING) {
    const matched = matchModelLanguage(model, explicit);
    if (matched === null) {
      throw new HexVoiceError(
        "invalid_setting",
        `Hex model "${model.id}" does not support language "${explicit}"`,
      );
    }
    return matched;
  }
  if (hexPrefs.language) {
    const matchedPref = matchModelLanguage(model, hexPrefs.language);
    if (matchedPref !== null) {
      return matchedPref;
    }
  }
  const autoMatch = matchModelLanguage(model, AUTO_SETTING);
  if (autoMatch !== null) {
    return autoMatch;
  }
  const defaultMatch = matchModelLanguage(model, HEX_DEFAULT_LANGUAGE);
  if (defaultMatch !== null) {
    return defaultMatch;
  }
  const fallback = model.languages[0];
  if (!fallback) {
    throw new HexVoiceError(
      "model_unavailable",
      `Hex model "${model.id}" reports no supported languages`,
    );
  }
  return fallback;
}

/**
 * Selects an installed, checksum-verified Hex model and compatible language.
 * Fails closed instead of triggering surprise multi-hundred-megabyte downloads
 * during live voice dictation.
 */
export function resolveTargetModel(args: {
  readonly configuredModel: string;
  readonly configuredLanguage: string;
  readonly hexPrefs: HexUserPreferences;
  readonly catalog: readonly HexModelInfo[];
}): ResolvedHexModel {
  const readyModels = args.catalog.filter(isReadyHexModel);
  const explicitModel = args.configuredModel.trim();
  const useAuto =
    explicitModel.length === 0 || explicitModel.toLowerCase() === AUTO_SETTING;

  let selected: HexModelInfo | undefined;
  if (!useAuto) {
    const match = args.catalog.find((entry) => entry.id === explicitModel);
    if (!match) {
      throw new HexVoiceError(
        "model_unavailable",
        `Configured Hex model "${explicitModel}" is not in Hex's catalog`,
      );
    }
    if (!isReadyHexModel(match)) {
      throw new HexVoiceError(
        "model_unavailable",
        `Configured Hex model "${explicitModel}" is not installed; download it in Hex first`,
      );
    }
    selected = match;
  } else {
    selected =
      (args.hexPrefs.model
        ? readyModels.find((entry) => entry.id === args.hexPrefs.model)
        : undefined) ?? readyModels[0];
  }

  if (!selected) {
    throw new HexVoiceError(
      "model_unavailable",
      "No verified Hex speech model is installed; open Hex and download a model first",
    );
  }

  const language = resolveModelLanguage(
    selected,
    args.configuredLanguage,
    args.hexPrefs,
  );
  return { model: selected, language };
}
