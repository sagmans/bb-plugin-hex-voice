/**
 * Single-process lifecycle controller for `hex service --embedded`.
 *
 * Enforces an explicit four-state machine (`idle | starting | ready | stopping`)
 * so at most one Hex child process ever exists or holds Metal weights at once.
 * Startup and teardown lifetimes belong exclusively to this controller; callers
 * race waiting on transitions against their own `AbortSignal` without poisoning
 * sibling requests.
 */

import { type ChildProcess, spawn } from "node:child_process";
import {
  HEX_EMBEDDED_ARGS,
  HEX_STARTUP_TIMEOUT_MS,
  MAX_HEX_HANDSHAKE_LINE_BYTES,
} from "./constants.ts";
import { HexVoiceError } from "./errors.ts";
import { createHexClient, type HexClient } from "./hex-client.ts";
import { decodeReadyHandshake, type HexEndpoint } from "./hex-protocol.ts";
import { stopChildProcess } from "./process-stop.ts";

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ActiveDaemon {
  readonly binaryPath: string;
  readonly child: ChildProcess;
  readonly endpoint: HexEndpoint;
  readonly lifetime: AbortController;
  readonly client: HexClient;
}

type DaemonState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "starting";
      readonly binaryPath: string;
      readonly controller: AbortController;
      readonly promise: Promise<ActiveDaemon>;
    }
  | { readonly kind: "ready"; readonly daemon: ActiveDaemon }
  | {
      readonly kind: "stopping";
      readonly daemon: ActiveDaemon;
      readonly promise: Promise<void>;
    };

export interface HexDaemonControllerOptions {
  readonly logger: DaemonLogger;
  readonly disposeSignal: AbortSignal;
  readonly hexArgs?: readonly string[];
}

interface ControllerInternal {
  state: DaemonState;
  readonly logger: DaemonLogger;
  readonly disposeSignal: AbortSignal;
  readonly hexArgs: readonly string[];
}

/**
 * Throws a typed disposal or cancellation error immediately if either signal
 * has already fired.
 */
export function assertNotAborted(
  disposeSignal: AbortSignal,
  callerSignal?: AbortSignal,
): void {
  if (disposeSignal.aborted) {
    throw new HexVoiceError("service_exited", "Hex Voice plugin is disposed");
  }
  if (callerSignal?.aborted) {
    throw new HexVoiceError("cancelled", "Hex request was cancelled");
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
  const combined = callerSignal
    ? AbortSignal.any([disposeSignal, callerSignal])
    : disposeSignal;

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(
        disposeSignal.aborted
          ? new HexVoiceError("service_exited", "Hex Voice plugin is disposed")
          : new HexVoiceError("cancelled", "Hex request was cancelled"),
      );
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

/**
 * Reads the single JSON ready line emitted on stdout by `hex service --embedded`
 * under strict byte-length and startup timeout bounds.
 */
function readReadyLine(
  child: ChildProcess,
  timeoutMs: number,
  startSignal: AbortSignal,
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
      startSignal.removeEventListener("abort", onAbort);
    };
    const fail = (error: HexVoiceError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void =>
      fail(new HexVoiceError("service_exited", "Hex startup was aborted"));
    const onError = (cause: Error): void =>
      fail(
        new HexVoiceError("startup_failed", "Failed to launch Hex binary", {
          cause,
        }),
      );
    const onExit = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void =>
      fail(
        new HexVoiceError(
          "startup_failed",
          `Hex exited before becoming ready (${code ?? exitSignal ?? "unknown"})`,
        ),
      );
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

    if (startSignal.aborted) {
      onAbort();
      return;
    }
    startSignal.addEventListener("abort", onAbort, { once: true });
    stdout.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

/**
 * Transitions a `ready` daemon to `stopping`, deduplicating concurrent stop
 * calls on the same daemon and returning to `idle` only after the child exits.
 */
function stopDaemon(
  ctrl: ControllerInternal,
  target: ActiveDaemon,
): Promise<void> {
  if (ctrl.state.kind === "stopping" && ctrl.state.daemon === target) {
    return ctrl.state.promise;
  }
  if (!target.lifetime.signal.aborted) {
    target.lifetime.abort();
  }
  const promise = stopChildProcess(target.child, { closeStdin: true }).finally(
    () => {
      if (ctrl.state.kind === "stopping" && ctrl.state.daemon === target) {
        ctrl.state = { kind: "idle" };
      }
    },
  );
  if (ctrl.state.kind === "ready" && ctrl.state.daemon === target) {
    ctrl.state = { kind: "stopping", daemon: target, promise };
  }
  return promise;
}

/**
 * Attaches unexpected-exit handling to a live `ready` daemon so crashes abort
 * in-flight requests and return the controller to `idle`.
 */
function attachExitHandler(
  ctrl: ControllerInternal,
  daemon: ActiveDaemon,
): void {
  daemon.child.once("exit", (code, exitSignal) => {
    if (ctrl.state.kind === "ready" && ctrl.state.daemon === daemon) {
      ctrl.state = { kind: "idle" };
    }
    if (!daemon.lifetime.signal.aborted) {
      daemon.lifetime.abort();
      ctrl.logger.warn(
        `Embedded Hex exited unexpectedly (pid=${daemon.endpoint.pid} code=${code ?? "null"} signal=${exitSignal ?? "none"})`,
      );
    }
  });
}

/**
 * Spawns and handshakes one `hex service --embedded` process. Keeps `state` in
 * `starting` until any failed child finishes exiting so no second process can
 * spawn before teardown completes.
 */
async function launchDaemon(
  ctrl: ControllerInternal,
  binaryPath: string,
  startController: AbortController,
): Promise<ActiveDaemon> {
  const startSignal = AbortSignal.any([
    ctrl.disposeSignal,
    startController.signal,
  ]);
  let child: ChildProcess | null = null;

  try {
    if (startSignal.aborted) {
      throw new HexVoiceError("service_exited", "Hex startup was aborted");
    }
    child = spawn(binaryPath, [...ctrl.hexArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    // Persistent sink prevents unhandled 'error' crashes if spawn fails after abort.
    child.on("error", () => {});
    child.stderr?.resume();

    const line = await readReadyLine(
      child,
      HEX_STARTUP_TIMEOUT_MS,
      startSignal,
    );
    const childPid = child.pid;
    if (typeof childPid !== "number" || childPid <= 0) {
      throw new HexVoiceError(
        "startup_failed",
        "Spawned Hex process has no valid PID",
      );
    }
    const endpoint = decodeReadyHandshake(line, childPid);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new HexVoiceError(
        "service_exited",
        "Hex exited immediately after ready handshake",
      );
    }
    if (
      startSignal.aborted ||
      ctrl.state.kind !== "starting" ||
      ctrl.state.controller !== startController
    ) {
      throw new HexVoiceError(
        "service_exited",
        "Hex startup was superseded or disposed",
      );
    }

    child.stdout?.resume();
    const lifetime = new AbortController();
    const daemon: ActiveDaemon = {
      binaryPath,
      child,
      endpoint,
      lifetime,
      client: createHexClient(endpoint, lifetime.signal),
    };
    attachExitHandler(ctrl, daemon);
    ctrl.state = { kind: "ready", daemon };
    ctrl.logger.info(`Started embedded Hex daemon (pid=${endpoint.pid})`);
    return daemon;
  } catch (error) {
    if (child !== null) {
      await stopChildProcess(child, { closeStdin: true });
    }
    if (
      ctrl.state.kind === "starting" &&
      ctrl.state.controller === startController
    ) {
      ctrl.state = { kind: "idle" };
    }
    throw error;
  }
}

/**
 * Ensures a live `ready` daemon for `binaryPath`, serializing through every
 * `stopping` or mismatched `starting` transition so two Hex daemons never run
 * concurrently.
 */
async function ensureDaemon(
  ctrl: ControllerInternal,
  binaryPath: string,
  callerSignal?: AbortSignal,
): Promise<ActiveDaemon> {
  while (true) {
    assertNotAborted(ctrl.disposeSignal, callerSignal);
    const current = ctrl.state;
    if (current.kind === "ready") {
      if (
        current.daemon.binaryPath === binaryPath &&
        !current.daemon.lifetime.signal.aborted
      ) {
        return current.daemon;
      }
      await raceWithSignals(
        stopDaemon(ctrl, current.daemon),
        ctrl.disposeSignal,
        callerSignal,
      );
      continue;
    }
    if (current.kind === "stopping") {
      await raceWithSignals(current.promise, ctrl.disposeSignal, callerSignal);
      continue;
    }
    if (current.kind === "starting") {
      if (current.binaryPath === binaryPath) {
        return raceWithSignals(
          current.promise,
          ctrl.disposeSignal,
          callerSignal,
        );
      }
      current.controller.abort();
      await raceWithSignals(
        current.promise.catch(() => undefined),
        ctrl.disposeSignal,
        callerSignal,
      );
      continue;
    }

    const controller = new AbortController();
    // Defer launch one microtask so `ctrl.state` is guaranteed `starting` before spawn runs.
    const promise = Promise.resolve().then(() =>
      launchDaemon(ctrl, binaryPath, controller),
    );
    ctrl.state = { kind: "starting", binaryPath, controller, promise };
    return raceWithSignals(promise, ctrl.disposeSignal, callerSignal);
  }
}

/**
 * Stops any starting, ready, or stopping daemon and loops until `ctrl.state`
 * settles at `idle`.
 */
async function stopAllDaemons(ctrl: ControllerInternal): Promise<void> {
  while (ctrl.state.kind !== "idle") {
    const current = ctrl.state;
    if (current.kind === "starting") {
      current.controller.abort();
      await current.promise.catch(() => undefined);
    } else if (current.kind === "ready") {
      await stopDaemon(ctrl, current.daemon);
    } else {
      await current.promise;
    }
  }
}

/**
 * Creates a single-process embedded Hex daemon controller.
 */
export function createHexDaemonController(options: HexDaemonControllerOptions) {
  const ctrl: ControllerInternal = {
    state: { kind: "idle" },
    logger: options.logger,
    disposeSignal: options.disposeSignal,
    hexArgs: options.hexArgs ?? HEX_EMBEDDED_ARGS,
  };

  return {
    ensure: (binaryPath: string, callerSignal?: AbortSignal) =>
      ensureDaemon(ctrl, binaryPath, callerSignal),
    stop: (target: ActiveDaemon) => stopDaemon(ctrl, target),
    stopAll: () => stopAllDaemons(ctrl),
    currentPid: (): number | null =>
      ctrl.state.kind === "ready" ? ctrl.state.daemon.endpoint.pid : null,
  };
}

export type HexDaemonController = ReturnType<typeof createHexDaemonController>;
