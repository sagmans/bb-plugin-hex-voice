/**
 * Complete, child-process-free HTTP client for Hex's embedded local API (v2).
 *
 * Keeps a single operation deadline alive across both HTTP headers and bounded
 * body / incremental SSE stream consumption, refuses HTTP redirects so local
 * audio can never leave loopback, and maps every transport failure into typed
 * `HexVoiceError` values.
 */

import {
  HEX_HEALTH_TIMEOUT_MS,
  HEX_MODELS_TIMEOUT_MS,
  HEX_PREPARE_TIMEOUT_MS,
  HEX_TRANSCRIBE_TIMEOUT_MS,
  MAX_HEX_RESPONSE_BYTES,
  WAV_MIME_TYPE,
} from "./constants.ts";
import { HexVoiceError } from "./errors.ts";
import {
  decodeHealthResponse,
  decodeModelsResponse,
  decodePrepareEvent,
  decodeRemoteError,
  decodeTranscriptionResponse,
  type HexEndpoint,
  type HexHealth,
  type HexModelInfo,
  type HexTranscriptionResult,
  parseJsonText,
} from "./hex-protocol.ts";

interface OperationDeadline {
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly cleanup: () => void;
}

interface HexRequestInit {
  readonly method?: "GET" | "POST";
  readonly contentType?: string;
  readonly body?: ArrayBuffer;
  readonly timeoutMs: number;
  readonly callerSignal?: AbortSignal;
}

/**
 * Combines daemon lifetime, an operation timeout, and an optional caller abort
 * signal so both headers and response streams abort on any termination cause.
 */
function createOperationDeadline(args: {
  readonly lifetimeSignal: AbortSignal;
  readonly timeoutMs: number;
  readonly callerSignal?: AbortSignal;
}): OperationDeadline {
  const timeoutController = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    timeoutController.abort(
      new HexVoiceError(
        "timeout",
        `Hex operation timed out after ${args.timeoutMs}ms`,
      ),
    );
  }, args.timeoutMs);
  timer.unref();

  const signals: AbortSignal[] = [
    args.lifetimeSignal,
    timeoutController.signal,
  ];
  if (args.callerSignal) {
    signals.push(args.callerSignal);
  }
  return {
    signal: AbortSignal.any(signals),
    timedOut: () => didTimeout,
    cleanup: () => clearTimeout(timer),
  };
}

/**
 * Reads UTF-8 chunks from a response body under a strict byte ceiling and live
 * abort signal, releasing the stream reader lock on every exit path.
 * Returning `true` from `onChunk` stops reading and cancels the remaining stream.
 */
async function consumeBoundedStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  overflowMessage: string,
  onChunk: (decodedChunk: string, done: boolean) => boolean,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;

  const onAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        onChunk(decoder.decode(), true);
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > MAX_HEX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new HexVoiceError("invalid_response", overflowMessage);
      }
      if (onChunk(decoder.decode(chunk.value, { stream: true }), false)) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Streams a full response body under the byte cap and active abort signal.
 */
async function readBoundedText(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) {
    return "";
  }
  const parts: string[] = [];
  await consumeBoundedStream(
    response.body,
    signal,
    "Hex response exceeded maximum allowed size",
    (text) => {
      if (text.length > 0) {
        parts.push(text);
      }
      return false;
    },
  );
  return parts.join("");
}

/**
 * Processes complete SSE event blocks from a rolling text buffer, returning
 * true once Hex emits `{"type":"ok"}` along with the remaining partial tail.
 */
function drainSseBlocks(buffer: string): {
  readonly completed: boolean;
  readonly remainder: string;
} {
  let cursor = buffer;
  let completed = false;
  while (true) {
    const boundary = cursor.search(/\r?\n\r?\n/);
    if (boundary < 0) {
      break;
    }
    const block = cursor.slice(0, boundary);
    const sepLen = cursor.startsWith("\r\n\r\n", boundary) ? 4 : 2;
    cursor = cursor.slice(boundary + sepLen);

    const payload = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (payload.length > 0 && decodePrepareEvent(payload) === "ok") {
      completed = true;
    }
  }
  return { completed, remainder: cursor };
}

/**
 * Streams SSE events from `POST /models/:id/prepare` incrementally under the
 * active operation deadline so `{"type":"ok"}` or `{"type":"error"}` settles
 * immediately without waiting for EOF.
 */
async function readPrepareSse(
  response: Response,
  signal: AbortSignal,
): Promise<void> {
  if (!response.body) {
    throw new HexVoiceError(
      "model_unavailable",
      "Hex model preparation returned an empty response body",
    );
  }
  let pending = "";
  let completed = false;
  await consumeBoundedStream(
    response.body,
    signal,
    "Hex model-prepare stream exceeded maximum allowed size",
    (text, done) => {
      pending += text;
      const drained = drainSseBlocks(done ? `${pending}\n\n` : pending);
      pending = drained.remainder;
      if (drained.completed) {
        completed = true;
        return true;
      }
      return false;
    },
  );

  if (!completed) {
    throw new HexVoiceError(
      "model_unavailable",
      "Hex model preparation ended without a completion confirmation",
    );
  }
}

/**
 * Maps transport/stream rejections consistently across headers and body reads
 * using the operation's deadline and daemon lifetime state.
 */
function classifyRequestFailure(args: {
  readonly cause: unknown;
  readonly path: string;
  readonly timeoutMs: number;
  readonly op: OperationDeadline;
  readonly lifetimeSignal: AbortSignal;
  readonly callerSignal?: AbortSignal;
}): HexVoiceError {
  if (args.cause instanceof HexVoiceError) {
    return args.cause;
  }
  if (args.op.timedOut()) {
    return new HexVoiceError(
      "timeout",
      `Hex request ${args.path} timed out after ${args.timeoutMs}ms`,
      { cause: args.cause },
    );
  }
  if (args.callerSignal?.aborted) {
    return new HexVoiceError("cancelled", "Hex request was cancelled", {
      cause: args.cause,
    });
  }
  if (args.lifetimeSignal.aborted) {
    return new HexVoiceError(
      "service_exited",
      "Embedded Hex exited during request",
      { cause: args.cause },
    );
  }
  return new HexVoiceError(
    "request_failed",
    `Could not reach embedded Hex at ${args.path}`,
    { cause: args.cause },
  );
}

/**
 * Executes one authenticated loopback HTTP request with `redirect: "error"`,
 * keeping the deadline alive across both headers and response consumption.
 */
async function withHexResponse<T>(
  endpoint: HexEndpoint,
  lifetimeSignal: AbortSignal,
  path: string,
  init: HexRequestInit,
  consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const op = createOperationDeadline({
    lifetimeSignal,
    timeoutMs: init.timeoutMs,
    callerSignal: init.callerSignal,
  });
  try {
    const headers = new Headers();
    headers.set("authorization", `Bearer ${endpoint.token}`);
    if (init.contentType) {
      headers.set("content-type", init.contentType);
    }
    const response = await fetch(`${endpoint.url}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      redirect: "error",
      signal: op.signal,
    });
    if (!response.ok) {
      const text = await readBoundedText(response, op.signal).catch(() => "");
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      const remote = decodeRemoteError(parsed, response.status);
      throw new HexVoiceError(
        "request_failed",
        `Hex rejected ${path}: ${remote.message}`,
        { status: response.status, remoteCode: remote.remoteCode },
      );
    }
    return await consume(response, op.signal);
  } catch (cause) {
    throw classifyRequestFailure({
      cause,
      path,
      timeoutMs: init.timeoutMs,
      op,
      lifetimeSignal,
      callerSignal: init.callerSignal,
    });
  } finally {
    op.cleanup();
  }
}

/**
 * Builds an authenticated HTTP client bound to one live embedded Hex daemon.
 */
export function createHexClient(
  endpoint: HexEndpoint,
  lifetimeSignal: AbortSignal,
) {
  const requestJson = (path: string, init: HexRequestInit): Promise<unknown> =>
    withHexResponse(
      endpoint,
      lifetimeSignal,
      path,
      init,
      async (response, signal) =>
        parseJsonText(
          await readBoundedText(response, signal),
          "invalid_response",
          "Hex returned malformed JSON payload",
        ),
    );

  return {
    health: async (callerSignal?: AbortSignal): Promise<HexHealth> =>
      decodeHealthResponse(
        await requestJson("/health", {
          timeoutMs: HEX_HEALTH_TIMEOUT_MS,
          callerSignal,
        }),
      ),

    models: async (
      callerSignal?: AbortSignal,
    ): Promise<readonly HexModelInfo[]> =>
      decodeModelsResponse(
        await requestJson("/models", {
          timeoutMs: HEX_MODELS_TIMEOUT_MS,
          callerSignal,
        }),
      ),

    prepareModel: async (
      modelId: string,
      language: string,
      callerSignal?: AbortSignal,
    ): Promise<void> => {
      const query = new URLSearchParams({ language });
      const path = `/models/${encodeURIComponent(modelId)}/prepare?${query}`;
      await withHexResponse(
        endpoint,
        lifetimeSignal,
        path,
        {
          method: "POST",
          timeoutMs: HEX_PREPARE_TIMEOUT_MS,
          callerSignal,
        },
        readPrepareSse,
      );
    },

    transcribe: async (
      wav: ArrayBuffer,
      modelId: string,
      language: string,
      callerSignal?: AbortSignal,
    ): Promise<HexTranscriptionResult> => {
      const query = new URLSearchParams({ model: modelId, language });
      const body = await requestJson(`/transcriptions?${query}`, {
        method: "POST",
        contentType: WAV_MIME_TYPE,
        body: wav,
        timeoutMs: HEX_TRANSCRIBE_TIMEOUT_MS,
        callerSignal,
      });
      return decodeTranscriptionResponse(body);
    },
  };
}

export type HexClient = ReturnType<typeof createHexClient>;
