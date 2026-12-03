/**
 * Single-process lifecycle controller for `hex service --embedded`.
 *
 * Enforces an explicit four-state machine (`idle | starting | ready | stopping`)
 * so at most one Hex child process ever exists or holds Metal weights at once.
 * Encapsulates child processes, abort controllers, bearer tokens, and automatic
 * wedged-daemon recycling inside this module, exposing only a self-recovering
 * `HexClient` to callers.
 */

import { type ChildProcess, spawn } from "node:child_process";
import {
  HEX_EMBEDDED_ARGS,
  HEX_STARTUP_TIMEOUT_MS,
  MAX_HEX_HANDSHAKE_LINE_BYTES,
} from "./constants.ts";
import {
  assertNotAborted,
  combineSignals,
  HexVoiceError,
  isAbortError,
  raceWithSignals,
} from "./errors.ts";
import { createHexClient, type HexClient } from "./hex-client.ts";
import { decodeReadyHandshake, type HexEndpoint } from "./hex-protocol.ts";
import { stopChildProcess } from "./process-stop.ts";

export interface DaemonLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface ManagedDaemon {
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
      readonly promise: Promise<ManagedDaemon>;
    }
  | { readonly kind: "ready"; readonly daemon: ManagedDaemon }
  | {
      readonly kind: "stopping";
      readonly daemon: ManagedDaemon;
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
 * Wraps a raw `HexClient` so every RPC automatically recycles the owning daemon
 * on timeout or unexpected exit, while Metal operations (`prepareModel`,
 * `transcribe`) also recycle on caller cancellation to avoid wedged GPU state.
 */
function createRecoveringClient(
  raw: HexClient,
  stopOwner: () => Promise<void>,
): HexClient {
  const withRecovery = async <T>(
    callerSignal: AbortSignal | undefined,
    recycleOnAbort: boolean,
    operation: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      const callerAborted = isAbortError(error, callerSignal);
      const daemonWedged =
        !callerAborted &&
        error instanceof HexVoiceError &&
        (error.code === "timeout" || error.code === "service_exited");
      if (daemonWedged || (recycleOnAbort && callerAborted)) {
        await stopOwner();
      }
      throw error;
    }
  };

  return {
    health: (callerSignal) =>
      withRecovery(callerSignal, false, () => raw.health(callerSignal)),
    models: (callerSignal) =>
      withRecovery(callerSignal, false, () => raw.models(callerSignal)),
    prepareModel: (modelId, language, callerSignal) =>
      withRecovery(callerSignal, true, () =>
        raw.prepareModel(modelId, language, callerSignal),
      ),
    transcribe: (wav, modelId, language, callerSignal) =>
      withRecovery(callerSignal, true, () =>
        raw.transcribe(wav, modelId, language, callerSignal),
      ),
  };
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
 * Transitions a `ready` daemon to `stopping` before aborting its lifetime
 * signal or closing stdin, so observers never see a torn `ready + aborted`
 * state. Deduplicates concurrent stops and returns to `idle` only after exit.
 */
function stopDaemon(
  ctrl: ControllerInternal,
  target: ManagedDaemon,
): Promise<void> {
  if (ctrl.state.kind === "stopping" && ctrl.state.daemon === target) {
    return ctrl.state.promise;
  }

  let finishStop: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  if (ctrl.state.kind === "ready" && ctrl.state.daemon === target) {
    ctrl.state = { kind: "stopping", daemon: target, promise };
  }

  if (!target.lifetime.signal.aborted) {
    target.lifetime.abort();
  }
  void stopChildProcess(target.child, { closeStdin: true }).finally(() => {
    if (ctrl.state.kind === "stopping" && ctrl.state.daemon === target) {
      ctrl.state = { kind: "idle" };
    }
    finishStop();
  });
  return promise;
}

/**
 * Attaches unexpected-exit handling to a live `ready` daemon so crashes return
 * the controller to `idle` before aborting in-flight requests.
 */
function attachExitHandler(
  ctrl: ControllerInternal,
  daemon: ManagedDaemon,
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
): Promise<ManagedDaemon> {
  const startSignal = combineSignals(
    ctrl.disposeSignal,
    startController.signal,
  );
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
    const rawClient = createHexClient(endpoint, lifetime.signal);
    const daemon: ManagedDaemon = {
      binaryPath,
      child,
      endpoint,
      lifetime,
      client: createRecoveringClient(rawClient, () => stopDaemon(ctrl, daemon)),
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
 * `stopping`, mismatched, or aborted `starting` transition so two Hex daemons
 * never run concurrently.
 */
async function ensureDaemon(
  ctrl: ControllerInternal,
  binaryPath: string,
  callerSignal?: AbortSignal,
): Promise<HexClient> {
  while (true) {
    assertNotAborted(ctrl.disposeSignal, callerSignal);
    const current = ctrl.state;
    if (current.kind === "ready") {
      if (current.daemon.binaryPath === binaryPath) {
        return current.daemon.client;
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
      if (
        current.binaryPath === binaryPath &&
        !current.controller.signal.aborted
      ) {
        const daemon = await raceWithSignals(
          current.promise,
          ctrl.disposeSignal,
          callerSignal,
        );
        return daemon.client;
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
    const daemon = await raceWithSignals(
      promise,
      ctrl.disposeSignal,
      callerSignal,
    );
    return daemon.client;
  }
}

/**
 * Stops whichever daemon is currently `starting`, `ready`, or `stopping` in a
 * single pass so `restart()` cannot inadvertently kill a newer request's fresh
 * daemon while `dispose()` still settles cleanly to `idle`.
 */
async function stopCurrentDaemon(ctrl: ControllerInternal): Promise<void> {
  const current = ctrl.state;
  if (current.kind === "starting") {
    current.controller.abort();
    await current.promise.catch(() => undefined);
  } else if (current.kind === "ready") {
    await stopDaemon(ctrl, current.daemon);
  } else if (current.kind === "stopping") {
    await current.promise;
  }
}

/**
 * Creates a single-process embedded Hex daemon lifecycle controller.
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
    stopCurrent: () => stopCurrentDaemon(ctrl),
    currentPid: (): number | null =>
      ctrl.state.kind === "ready" ? ctrl.state.daemon.endpoint.pid : null,
  };
}

export type HexDaemonController = ReturnType<typeof createHexDaemonController>;
