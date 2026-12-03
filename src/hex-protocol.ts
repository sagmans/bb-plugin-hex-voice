/**
 * Wire-protocol schemas, response decoders, and model-selection policy for
 * Hex's embedded local HTTP API (version 2).
 *
 * Strictly validates every boundary payload from the child process so malformed
 * handshakes, non-loopback endpoints, or unexpected JSON never bypass trust
 * boundaries.
 */

import { z } from "zod";
import {
  AUTO_SETTING,
  HEX_API_VERSION,
  HEX_DEFAULT_LANGUAGE,
  HEX_HTTP_PROTOCOL,
  HEX_LOOPBACK_HOST,
  MAX_HEX_RESPONSE_BYTES,
} from "./constants.ts";
import { HexVoiceError, isAbortError } from "./errors.ts";
import type { HexUserPreferences } from "./hex-settings.ts";

export interface HexEndpoint {
  readonly url: string;
  readonly token: string;
  readonly apiVersion: typeof HEX_API_VERSION;
  readonly pid: number;
}

export interface HexHealth {
  readonly version: string;
  readonly apiVersion: typeof HEX_API_VERSION;
}

export interface HexModelInfo {
  readonly id: string;
  readonly name: string;
  readonly installed: boolean;
  readonly verified: boolean;
  readonly managed: boolean;
  readonly downloadBytes: number | null;
  readonly languages: readonly string[];
  readonly supportsLanguageDetection: boolean;
  readonly source: string | null;
}

export interface HexTranscriptionResult {
  readonly transcript: string;
  readonly durationMs: number;
}

export interface ResolvedHexModel {
  readonly model: HexModelInfo;
  readonly language: string;
}

const readyHandshakeSchema = z.object({
  type: z.literal("ready"),
  url: z.string().min(1),
  token: z.string().min(1),
  apiVersion: z.literal(HEX_API_VERSION),
  pid: z.number().int().positive(),
});

const healthSchema = z.object({
  version: z.string().min(1),
  apiVersion: z.literal(HEX_API_VERSION),
});

const modelInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  installed: z.boolean(),
  verified: z.boolean(),
  managed: z.boolean(),
  downloadBytes: z.number().nonnegative().nullable(),
  languages: z.array(z.string().min(1)),
  supportsLanguageDetection: z.boolean(),
  source: z.string().nullable().optional(),
});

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

/**
 * Validates that the embedded Hex service announced a strictly loopback HTTP
 * endpoint bound to the exact child PID that we spawned.
 */
export function decodeReadyHandshake(
  line: string,
  expectedPid: number,
): HexEndpoint {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (cause) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex returned malformed startup handshake JSON",
      { cause },
    );
  }
  const parsed = readyHandshakeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex returned an incompatible or incomplete startup handshake",
    );
  }
  if (parsed.data.pid !== expectedPid) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex handshake PID did not match the spawned child process",
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(parsed.data.url);
  } catch (cause) {
    throw new HexVoiceError(
      "invalid_handshake",
      "Hex handshake returned an invalid service URL",
      { cause },
    );
  }

  const normalizedPath = parsedUrl.pathname;
  if (
    parsedUrl.protocol !== HEX_HTTP_PROTOCOL ||
    parsedUrl.hostname !== HEX_LOOPBACK_HOST ||
    parsedUrl.port.length === 0 ||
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
    token: parsed.data.token,
    apiVersion: HEX_API_VERSION,
    pid: parsed.data.pid,
  };
}

/**
 * Reads a bounded UTF-8 text body from a Hex HTTP response so oversized
 * responses cannot exhaust server memory.
 */
export async function readBoundedResponseText(
  response: Response,
  signal?: AbortSignal,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > MAX_HEX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new HexVoiceError(
          "invalid_response",
          "Hex response exceeded maximum allowed size",
        );
      }
      parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (cause) {
    if (cause instanceof HexVoiceError) {
      throw cause;
    }
    if (isAbortError(cause, signal)) {
      throw new HexVoiceError("cancelled", "Hex request was cancelled", {
        cause,
      });
    }
    throw new HexVoiceError(
      "invalid_response",
      "Failed while reading Hex response body",
      { cause },
    );
  }
}

/**
 * Parses a bounded JSON body from Hex with typed domain errors.
 */
export async function readBoundedJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  const text = await readBoundedResponseText(response, signal);
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned malformed JSON payload",
      { cause },
    );
  }
}

/**
 * Decodes `/health` responses and enforces Hex local API v2 compatibility.
 */
export function decodeHealthResponse(body: unknown): HexHealth {
  const parsed = healthSchema.safeParse(body);
  if (!parsed.success) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned an invalid /health payload",
    );
  }
  return parsed.data;
}

/**
 * Decodes `/models` catalog entries exposed by the embedded Hex service.
 */
export function decodeModelsResponse(body: unknown): readonly HexModelInfo[] {
  const parsed = z.array(modelInfoSchema).safeParse(body);
  if (!parsed.success) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned an invalid /models catalog payload",
    );
  }
  return parsed.data.map((entry) => ({
    ...entry,
    source: entry.source ?? null,
  }));
}

/**
 * Decodes `/transcriptions` replies into transcript text and audio duration.
 */
export function decodeTranscriptionResponse(
  body: unknown,
): HexTranscriptionResult {
  const parsed = transcriptionSchema.safeParse(body);
  if (!parsed.success) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned an invalid /transcriptions payload",
    );
  }
  return parsed.data;
}

/**
 * Extracts a structured Hex error code/message from non-2xx HTTP responses.
 */
export function decodeRemoteError(
  body: unknown,
  status: number,
): { readonly message: string; readonly remoteCode?: string } {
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
 * Processes one SSE data frame from `POST /models/:id/prepare`, returning true
 * once the model is ready and throwing on explicit service errors.
 */
function handlePrepareFrame(data: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch (cause) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned malformed model-prepare event JSON",
      { cause },
    );
  }
  const parsed = prepareEventSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HexVoiceError(
      "invalid_response",
      "Hex returned an unknown model-prepare event",
    );
  }
  if (parsed.data.type === "ok") {
    return true;
  }
  if (parsed.data.type === "error") {
    const detail =
      parsed.data.error?.message ??
      parsed.data.error?.code ??
      "Hex could not prepare the model";
    throw new HexVoiceError("model_unavailable", detail, {
      remoteCode: parsed.data.error?.code,
    });
  }
  return false;
}

/**
 * Consumes the SSE stream from `POST /models/:id/prepare` until Hex emits
 * `{"type":"ok"}`, ensuring the model is loaded and warm in Metal memory.
 */
export async function consumePrepareSse(
  response: Response,
  signal?: AbortSignal,
): Promise<void> {
  const text = await readBoundedResponseText(response, signal);
  const blocks = text.split(/\r?\n\r?\n/);
  let completed = false;

  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) {
      continue;
    }
    const payload = dataLines.join("\n");
    if (payload.length === 0) {
      continue;
    }
    if (handlePrepareFrame(payload)) {
      completed = true;
    }
  }

  if (!completed) {
    throw new HexVoiceError(
      "model_unavailable",
      "Hex model preparation ended without a completion confirmation",
    );
  }
}

/**
 * Checks whether a model declares support for a specific language code.
 */
function supportsLanguage(model: HexModelInfo, language: string): boolean {
  if (model.languages.includes("*")) {
    return true;
  }
  if (language === AUTO_SETTING) {
    return (
      model.supportsLanguageDetection && model.languages.includes(AUTO_SETTING)
    );
  }
  return model.languages.includes(language);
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
  if (explicit.length > 0 && explicit !== AUTO_SETTING) {
    if (!supportsLanguage(model, explicit)) {
      throw new HexVoiceError(
        "invalid_setting",
        `Hex model "${model.id}" does not support language "${explicit}"`,
      );
    }
    return explicit;
  }
  if (hexPrefs.language && supportsLanguage(model, hexPrefs.language)) {
    return hexPrefs.language;
  }
  if (supportsLanguage(model, AUTO_SETTING)) {
    return AUTO_SETTING;
  }
  if (supportsLanguage(model, HEX_DEFAULT_LANGUAGE)) {
    return HEX_DEFAULT_LANGUAGE;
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
  const readyModels = args.catalog.filter(
    (entry) => entry.installed && entry.verified,
  );
  const explicitModel = args.configuredModel.trim();

  let selected: HexModelInfo | undefined;
  if (explicitModel.length > 0 && explicitModel !== AUTO_SETTING) {
    const match = args.catalog.find((entry) => entry.id === explicitModel);
    if (!match) {
      throw new HexVoiceError(
        "model_unavailable",
        `Configured Hex model "${explicitModel}" is not in Hex's catalog`,
      );
    }
    if (!match.installed || !match.verified) {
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
