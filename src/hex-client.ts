/**
 * Low-level HTTP transport and process-startup handshake helpers for Hex's
 * embedded local API (version 2).
 *
 * Keeps network framing, deadline propagation, and stdout handshake parsing
 * separate from daemon lifecycle coordination so each function stays small and
 * independently testable.
 */

import type { ChildProcess } from "node:child_process";
import {
  HEX_HEALTH_TIMEOUT_MS,
  HEX_MODELS_TIMEOUT_MS,
  MAX_HEX_HANDSHAKE_LINE_BYTES,
} from "./constants.ts";
import { HexVoiceError } from "./errors.ts";
import {
  decodeHealthResponse,
  decodeModelsResponse,
  decodeRemoteError,
  type HexEndpoint,
  type HexHealth,
  type HexModelInfo,
  readBoundedJson,
} from "./hex-protocol.ts";

export interface ActiveDaemon {
  readonly binaryPath: string;
  readonly child: ChildProcess;
  readonly endpoint: HexEndpoint;
  readonly lifetime: AbortController;
}

export interface HexRequestOptions {
  readonly method?: "GET" | "POST";
  readonly contentType?: string;
  readonly body?: ArrayBuffer;
  readonly timeoutMs: number;
  readonly callerSignal?: AbortSignal;
}

/**
 * Combines a daemon lifetime signal, an operation deadline, and an optional
 * caller signal so fetch requests abort cleanly on any termination cause.
 */
export function createOperationSignal(args: {
  readonly lifetime: AbortSignal;
  readonly timeoutMs: number;
  readonly callerSignal?: AbortSignal;
}): {
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly cleanup: () => void;
} {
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

  const signals: AbortSignal[] = [args.lifetime, timeoutController.signal];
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
 * Normalizes a `Uint8Array` view into an exact `ArrayBuffer` slice so `fetch`
 * never transmits unrelated bytes from a shared backing buffer.
 */
export function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Reads the single JSON ready line written to stdout by
 * `hex service --embedded`, enforcing both byte and startup time bounds.
 */
export function readReadyLine(
  child: ChildProcess,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout = child.stdout;
    if (!stdout) {
      reject(
        new HexVoiceError("startup_failed", "Hex process has no stdout pipe"),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      stdout.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      callerSignal?.removeEventListener("abort", onAbort);
    };

    const fail = (error: HexVoiceError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const onAbort = (): void => {
      fail(new HexVoiceError("cancelled", "Hex startup was cancelled"));
    };
    const onError = (cause: Error): void => {
      fail(
        new HexVoiceError("startup_failed", "Failed to launch Hex binary", {
          cause,
        }),
      );
    };
    const onExit = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      fail(
        new HexVoiceError(
          "startup_failed",
          `Hex exited before becoming ready (${code ?? exitSignal ?? "unknown"})`,
        ),
      );
    };
    const onData = (chunk: Buffer): void => {
      const newlineIndex = chunk.indexOf(0x0a);
      const slice = newlineIndex >= 0 ? chunk.subarray(0, newlineIndex) : chunk;
      totalBytes += slice.byteLength;
      if (totalBytes > MAX_HEX_HANDSHAKE_LINE_BYTES) {
        fail(
          new HexVoiceError(
            "invalid_handshake",
            "Hex startup handshake exceeded maximum allowed line size",
          ),
        );
        return;
      }
      chunks.push(slice);
      if (newlineIndex >= 0) {
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks).toString("utf8").trim());
      }
    };

    const timer = setTimeout(() => {
      fail(
        new HexVoiceError(
          "timeout",
          `Hex did not become ready within ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    if (callerSignal?.aborted) {
      onAbort();
      return;
    }
    callerSignal?.addEventListener("abort", onAbort, { once: true });
    stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

/**
 * Executes one authenticated HTTP request against the active embedded Hex
 * loopback server, mapping timeouts, aborts, and remote error payloads into
 * typed `HexVoiceError` instances.
 */
export async function requestHex(
  fetchImpl: typeof globalThis.fetch,
  daemon: ActiveDaemon,
  path: string,
  options: HexRequestOptions,
): Promise<Response> {
  const op = createOperationSignal({
    lifetime: daemon.lifetime.signal,
    timeoutMs: options.timeoutMs,
    callerSignal: options.callerSignal,
  });
  try {
    const headers = new Headers();
    headers.set("authorization", `Bearer ${daemon.endpoint.token}`);
    if (options.contentType) {
      headers.set("content-type", options.contentType);
    }
    const response = await fetchImpl(`${daemon.endpoint.url}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      signal: op.signal,
    });
    if (!response.ok) {
      const body = await readBoundedJson(response, op.signal).catch(() => null);
      const remote = decodeRemoteError(body, response.status);
      throw new HexVoiceError(
        "request_failed",
        `Hex rejected ${path}: ${remote.message}`,
        { status: response.status, remoteCode: remote.remoteCode },
      );
    }
    return response;
  } catch (cause) {
    if (cause instanceof HexVoiceError) {
      throw cause;
    }
    if (op.timedOut()) {
      throw new HexVoiceError(
        "timeout",
        `Hex request ${path} timed out after ${options.timeoutMs}ms`,
        { cause },
      );
    }
    if (options.callerSignal?.aborted) {
      throw new HexVoiceError("cancelled", "Hex request was cancelled", {
        cause,
      });
    }
    if (daemon.lifetime.signal.aborted) {
      throw new HexVoiceError(
        "service_exited",
        "Embedded Hex exited during request",
        { cause },
      );
    }
    throw new HexVoiceError(
      "request_failed",
      `Could not reach embedded Hex at ${path}`,
      { cause },
    );
  } finally {
    op.cleanup();
  }
}

/**
 * Fetches and validates `/health` from an active embedded Hex daemon.
 */
export async function fetchHexHealth(
  fetchImpl: typeof globalThis.fetch,
  daemon: ActiveDaemon,
  callerSignal?: AbortSignal,
): Promise<HexHealth> {
  const response = await requestHex(fetchImpl, daemon, "/health", {
    timeoutMs: HEX_HEALTH_TIMEOUT_MS,
    callerSignal,
  });
  return decodeHealthResponse(await readBoundedJson(response, callerSignal));
}

/**
 * Fetches and validates `/models` from an active embedded Hex daemon.
 */
export async function fetchHexCatalog(
  fetchImpl: typeof globalThis.fetch,
  daemon: ActiveDaemon,
  callerSignal?: AbortSignal,
): Promise<readonly HexModelInfo[]> {
  const response = await requestHex(fetchImpl, daemon, "/models", {
    timeoutMs: HEX_MODELS_TIMEOUT_MS,
    callerSignal,
  });
  return decodeModelsResponse(await readBoundedJson(response, callerSignal));
}
