/**
 * Direct, proxy-immune loopback HTTP client for Hex's embedded local API (v2).
 *
 * Uses `node:http` with `agent: false` targeting `127.0.0.1:<port>` directly so
 * `HTTP_PROXY` / `NODE_USE_ENV_PROXY=1` can never exfiltrate bearer tokens or
 * speech audio off-host. Keeps one operation deadline alive across headers and
 * bounded body or incremental SSE streaming, rejects redirects, and classifies
 * timeouts, caller aborts, and daemon exits cleanly in one place.
 */

import {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  request,
} from "node:http";
import {
  HEX_HEALTH_TIMEOUT_MS,
  HEX_LOOPBACK_HOST,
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

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_REDIRECT_MIN = 300;
const HTTP_REDIRECT_MAX = 399;
const SSE_BLOCK_SEPARATOR = /\r?\n\r?\n/;
const SSE_LINE_SEPARATOR = /\r?\n/;
const SSE_DATA_PREFIX = "data:";

/**
 * Combines daemon lifetime, an operation timeout, and an optional caller abort
 * signal so headers and response streams abort together on any termination
 * cause without shadowing path-aware error classification.
 */
function createOperationDeadline(args: {
  readonly lifetimeSignal: AbortSignal;
  readonly timeoutMs: number;
  readonly callerSignal?: AbortSignal;
}): OperationDeadline {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort();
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
    timedOut: () => timeoutController.signal.aborted,
    cleanup: () => clearTimeout(timer),
  };
}

/**
 * Opens a direct loopback HTTP request without consulting environment HTTP
 * proxies or keeping idle sockets open after completion.
 */
function openLoopbackResponse(
  endpoint: HexEndpoint,
  path: string,
  init: HexRequestInit,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Hex request aborted"));
      return;
    }
    const payload =
      init.body === undefined ? undefined : Buffer.from(init.body);
    const headers: OutgoingHttpHeaders = {
      authorization: `Bearer ${endpoint.token}`,
    };
    if (init.contentType) {
      headers["content-type"] = init.contentType;
    }
    if (payload !== undefined) {
      headers["content-length"] = String(payload.byteLength);
    }

    const req = request({
      host: HEX_LOOPBACK_HOST,
      port: endpoint.port,
      path,
      method: init.method ?? "GET",
      headers,
      agent: false,
      signal,
    });
    let settled = false;

    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const onResponse = (response: IncomingMessage): void => {
      if (settled) {
        response.destroy();
        return;
      }
      settled = true;
      req.off("error", onError);
      // Persistent sink prevents unhandled socket errors between header and body phases.
      response.on("error", () => {});
      resolve(response);
    };

    req.once("error", onError);
    // Persistent sink prevents post-abort or post-header socket errors from crashing Node.
    req.on("error", () => {});
    req.once("response", onResponse);
    req.end(payload);
  });
}

/**
 * Consumes UTF-8 chunks from a loopback `IncomingMessage` under a strict byte
 * ceiling and active abort signal, rejecting premature socket closes and
 * destroying the stream immediately on completion, overflow, or cancellation.
 */
function consumeBoundedStream(
  response: IncomingMessage,
  signal: AbortSignal,
  overflowMessage: string,
  onChunk: (decodedChunk: string, done: boolean) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    let settled = false;

    const settle = (error?: unknown, destroy = false): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      response.off("data", onData);
      response.off("end", onEnd);
      response.off("error", onError);
      response.off("close", onClose);
      if (error !== undefined || destroy) {
        response.destroy();
      }
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const onAbort = (): void =>
      settle(signal.reason ?? new Error("Hex response aborted"));
    const onError = (error: Error): void => settle(error);
    const onData = (chunk: Buffer | string): void => {
      if (signal.aborted) {
        onAbort();
        return;
      }
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_HEX_RESPONSE_BYTES) {
        settle(new HexVoiceError("invalid_response", overflowMessage));
        return;
      }
      try {
        if (onChunk(decoder.decode(bytes, { stream: true }), false)) {
          settle(undefined, true);
        }
      } catch (error) {
        settle(error);
      }
    };
    const onEnd = (): void => {
      if (settled) return;
      if (signal.aborted) {
        onAbort();
        return;
      }
      try {
        onChunk(decoder.decode(), true);
        settle();
      } catch (error) {
        settle(error);
      }
    };
    const onClose = (): void => {
      if (settled) return;
      if (signal.aborted) {
        onAbort();
        return;
      }
      settle(
        new HexVoiceError(
          "request_failed",
          "Embedded Hex closed the response stream prematurely",
        ),
      );
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    if (response.destroyed) {
      onClose();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    response.on("data", onData);
    response.once("end", onEnd);
    response.once("error", onError);
    response.once("close", onClose);
  });
}

/**
 * Streams a full response body under the byte cap and active abort signal.
 */
async function readBoundedText(
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<string> {
  const parts: string[] = [];
  await consumeBoundedStream(
    response,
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
 * immediately once Hex emits `{"type":"ok"}` along with any partial tail.
 */
function drainSseBlocks(buffer: string): {
  readonly completed: boolean;
  readonly remainder: string;
} {
  let cursor = buffer;
  while (true) {
    const match = SSE_BLOCK_SEPARATOR.exec(cursor);
    if (!match) {
      return { completed: false, remainder: cursor };
    }
    const block = cursor.slice(0, match.index);
    cursor = cursor.slice(match.index + match[0].length);

    const payload = block
      .split(SSE_LINE_SEPARATOR)
      .filter((line) => line.startsWith(SSE_DATA_PREFIX))
      .map((line) => line.slice(SSE_DATA_PREFIX.length).trim())
      .join("\n");
    if (payload.length > 0 && decodePrepareEvent(payload) === "ok") {
      return { completed: true, remainder: cursor };
    }
  }
}

/**
 * Streams SSE events from `POST /models/:id/prepare` incrementally under the
 * active operation deadline so `{"type":"ok"}` or `{"type":"error"}` settles
 * immediately without waiting for EOF.
 */
async function readPrepareSse(
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<void> {
  let pending = "";
  let completed = false;
  await consumeBoundedStream(
    response,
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
 * Single authoritative mapper for transport and stream failures across headers
 * and body reads, checking deadline/abort/lifetime signals before passing
 * through domain protocol errors.
 */
function classifyRequestFailure(args: {
  readonly cause: unknown;
  readonly path: string;
  readonly timeoutMs: number;
  readonly op: OperationDeadline;
  readonly lifetimeSignal: AbortSignal;
  readonly callerSignal?: AbortSignal;
}): HexVoiceError {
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
  if (args.cause instanceof HexVoiceError) {
    return args.cause;
  }
  return new HexVoiceError(
    "request_failed",
    `Could not reach embedded Hex at ${args.path}`,
    { cause: args.cause },
  );
}

/**
 * Executes one authenticated direct-loopback HTTP request, rejecting redirects
 * and keeping the deadline alive across both headers and response consumption.
 */
async function withHexResponse<T>(
  endpoint: HexEndpoint,
  lifetimeSignal: AbortSignal,
  path: string,
  init: HexRequestInit,
  consume: (response: IncomingMessage, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const op = createOperationDeadline({
    lifetimeSignal,
    timeoutMs: init.timeoutMs,
    callerSignal: init.callerSignal,
  });
  try {
    const response = await openLoopbackResponse(
      endpoint,
      path,
      init,
      op.signal,
    );
    const status = response.statusCode ?? 0;
    if (status >= HTTP_REDIRECT_MIN && status <= HTTP_REDIRECT_MAX) {
      response.destroy();
      throw new HexVoiceError(
        "request_failed",
        `Hex attempted an unexpected HTTP redirect (${status})`,
        { status },
      );
    }
    if (status < HTTP_OK_MIN || status > HTTP_OK_MAX) {
      let rawError = "";
      try {
        rawError = await readBoundedText(response, op.signal);
      } catch (readError) {
        if (op.signal.aborted) {
          throw readError;
        }
      }
      const remote = decodeRemoteError(rawError, status);
      throw new HexVoiceError(
        "request_failed",
        `Hex rejected ${path}: ${remote.message}`,
        { status, remoteCode: remote.remoteCode },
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
 * Builds an authenticated loopback HTTP client bound to one live embedded Hex
 * daemon.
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
