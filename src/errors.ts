/**
 * Domain error type and error-classification helpers for Hex Voice.
 *
 * Keeps operational failures typed and preserves cause chains without leaking
 * sensitive tokens or raw speech payloads into caller-facing messages.
 */

export type HexVoiceErrorCode =
  | "binary_not_found"
  | "invalid_setting"
  | "invalid_audio"
  | "transcode_failed"
  | "startup_failed"
  | "invalid_handshake"
  | "invalid_response"
  | "model_unavailable"
  | "request_failed"
  | "timeout"
  | "cancelled"
  | "service_exited";

export interface HexVoiceErrorOptions {
  readonly cause?: unknown;
  readonly status?: number;
  readonly remoteCode?: string;
}

/**
 * Typed domain failure thrown across Hex binary discovery, transcoding, and
 * embedded local-API calls so callers can distinguish configuration issues from
 * transient runtime or cancellation failures.
 */
export class HexVoiceError extends Error {
  readonly code: HexVoiceErrorCode;
  readonly status?: number;
  readonly remoteCode?: string;

  constructor(
    code: HexVoiceErrorCode,
    message: string,
    options: HexVoiceErrorOptions = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "HexVoiceError";
    this.code = code;
    this.status = options.status;
    this.remoteCode = options.remoteCode;
  }
}

/**
 * Extracts a concise, non-empty error summary for user-facing diagnostics and
 * structured log fields without dumping raw objects.
 */
export function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return "Unknown Hex Voice failure";
}

/**
 * Recognizes caller or timeout aborts across Node fetch and subprocess APIs so
 * cancellations propagate cleanly instead of looking like daemon crashes.
 */
export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof HexVoiceError) {
    return error.code === "cancelled";
  }
  return error instanceof Error && error.name === "AbortError";
}
