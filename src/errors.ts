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
 * Classifies explicit caller cancellations across Node HTTP and subprocess
 * APIs (distinct from operation timeouts and daemon exits).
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

/**
 * Combines a mandatory lifecycle signal with an optional caller signal so
 * operations react to either termination source without manual listener wiring.
 */
export function combineSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): AbortSignal {
  return secondary ? AbortSignal.any([primary, secondary]) : primary;
}

/**
 * Builds the canonical abort failure, distinguishing plugin disposal
 * (`"service_exited"`) from caller cancellation (`"cancelled"`).
 */
function createAbortError(disposeSignal: AbortSignal): HexVoiceError {
  return disposeSignal.aborted
    ? new HexVoiceError("service_exited", "Hex Voice plugin is disposed")
    : new HexVoiceError("cancelled", "Hex request was cancelled");
}

/**
 * Throws a typed disposal or cancellation error immediately if either signal
 * has already fired.
 */
export function assertNotAborted(
  disposeSignal: AbortSignal,
  callerSignal?: AbortSignal,
): void {
  if (disposeSignal.aborted || callerSignal?.aborted) {
    throw createAbortError(disposeSignal);
  }
}

/**
 * Races `promise` against disposal and an optional caller `AbortSignal`,
 * classifying disposal as `"service_exited"` and caller aborts as `"cancelled"`.
 */
export function raceWithSignals<T>(
  promise: Promise<T>,
  disposeSignal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<T> {
  assertNotAborted(disposeSignal, callerSignal);
  const combined = combineSignals(disposeSignal, callerSignal);

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(disposeSignal));
    };
    combined.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        combined.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        combined.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
