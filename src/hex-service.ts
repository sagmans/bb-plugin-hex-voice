/**
 * Lifecycle supervisor for the warm embedded `hex service --embedded` daemon.
 *
 * Uses an explicit daemon state machine (`idle | starting | ready | disposed`)
 * plus a tracked `stopping` set so concurrent callers, binary switches, aborts,
 * timeouts, and plugin reloads never poison sibling calls or orphan child
 * processes. Runs `ffmpeg` transcoding before acquiring the Metal work queue so
 * invalid clips fail fast and decoding overlaps daemon startup.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { resolveFfmpegBinary, resolveHexBinary } from "./binaries.ts";
import {
  HEX_EMBEDDED_ARGS,
  HEX_STARTUP_TIMEOUT_MS,
  MAX_HEX_HANDSHAKE_LINE_BYTES,
} from "./constants.ts";
import { HexVoiceError, isAbortError, toErrorMessage } from "./errors.ts";
import { createHexClient, type HexClient } from "./hex-client.ts";
import {
  decodeReadyHandshake,
  type HexEndpoint,
  type HexModelInfo,
  isReadyHexModel,
  type ResolvedHexModel,
  resolveTargetModel,
} from "./hex-protocol.ts";
import {
  type HexUserPreferences,
  readHexUserPreferences,
} from "./hex-settings.ts";
import { stopChildProcess } from "./process-stop.ts";
import type { HexVoiceRuntimeSettings } from "./settings.ts";
import { transcodeToWav } from "./transcode.ts";

export interface HexVoiceLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface HexServiceDeps {
  readonly logger: HexVoiceLogger;
  readonly readHexPrefs?: () => Promise<HexUserPreferences>;
  readonly hexArgs?: readonly string[];
}

export interface HexStatusReport {
  readonly ready: boolean;
  readonly message: string | null;
  readonly hexBinaryPath: string | null;
  readonly ffmpegBinaryPath: string | null;
  readonly hexVersion: string | null;
  readonly daemonPid: number | null;
  readonly selectedModel: string | null;
  readonly selectedLanguage: string | null;
  readonly installedModels: readonly string[];
}

interface ActiveDaemon {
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
  | { readonly kind: "disposed" };

interface SupervisorState {
  daemonState: DaemonState;
  workQueue: Promise<unknown>;
  readonly stopping: Set<Promise<void>>;
  readonly disposeController: AbortController;
  readonly logger: HexVoiceLogger;
  readonly readHexPrefs: () => Promise<HexUserPreferences>;
  readonly hexArgs: readonly string[];
}

/**
 * Throws a cancellation or disposal error immediately when a signal has already
 * fired before starting work.
 */
function assertNotAborted(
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
 * Combines the plugin disposal signal with an optional caller signal.
 */
function combineWithDispose(
  disposeSignal: AbortSignal,
  callerSignal?: AbortSignal,
): AbortSignal {
  return callerSignal
    ? AbortSignal.any([disposeSignal, callerSignal])
    : disposeSignal;
}

/**
 * Races an awaited promise against an optional caller `AbortSignal` so waiting
 * callers abort promptly without cancelling shared startup work owned by the
 * supervisor.
 */
function raceWithAbort<T>(
  promise: Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (!callerSignal) {
    return promise;
  }
  if (callerSignal.aborted) {
    return Promise.reject(
      new HexVoiceError("cancelled", "Hex request was cancelled"),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new HexVoiceError("cancelled", "Hex request was cancelled"));
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        callerSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        callerSignal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Reads the single JSON ready line emitted on stdout by `hex service --embedded`
 * under strict line-length and startup timeout bounds.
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
 * Stops one embedded daemon and tracks the teardown promise in `state.stopping`
 * so `restart()` and `dispose()` never return while an old child holds Metal.
 */
function stopDaemon(
  state: SupervisorState,
  target: ActiveDaemon,
): Promise<void> {
  if (
    state.daemonState.kind === "ready" &&
    state.daemonState.daemon === target
  ) {
    state.daemonState = state.disposeController.signal.aborted
      ? { kind: "disposed" }
      : { kind: "idle" };
  }
  if (!target.lifetime.signal.aborted) {
    target.lifetime.abort(
      new HexVoiceError("service_exited", "Embedded Hex service stopped"),
    );
  }
  const tracked = stopChildProcess(target.child, { closeStdin: true }).finally(
    () => {
      state.stopping.delete(tracked);
    },
  );
  state.stopping.add(tracked);
  return tracked;
}

/**
 * Attaches unexpected-exit monitoring to a live embedded daemon so crashes
 * clear `daemonState` and abort in-flight requests immediately.
 */
function attachDaemonExitHandler(
  state: SupervisorState,
  daemon: ActiveDaemon,
): void {
  daemon.child.once("exit", (code, exitSignal) => {
    if (
      state.daemonState.kind === "ready" &&
      state.daemonState.daemon === daemon
    ) {
      state.daemonState = state.disposeController.signal.aborted
        ? { kind: "disposed" }
        : { kind: "idle" };
    }
    if (!daemon.lifetime.signal.aborted) {
      daemon.lifetime.abort(
        new HexVoiceError(
          "service_exited",
          `Embedded Hex exited (${code ?? exitSignal ?? "unknown"})`,
        ),
      );
      state.logger.warn(
        `Embedded Hex exited unexpectedly (pid=${daemon.endpoint.pid} code=${code ?? "null"} signal=${exitSignal ?? "none"})`,
      );
    }
  });
}

/**
 * Spawns `hex service --embedded` owned solely by the supervisor's start
 * controller (never a single caller's signal) and transitions `daemonState`
 * atomically once verified.
 */
async function launchDaemon(
  state: SupervisorState,
  binaryPath: string,
  startController: AbortController,
): Promise<ActiveDaemon> {
  const startSignal = AbortSignal.any([
    state.disposeController.signal,
    startController.signal,
  ]);
  const child = spawn(binaryPath, [...state.hexArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  // Drain stderr silently so pipes never stall and local host paths never leak.
  child.stderr?.resume();

  try {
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
    child.stdout?.resume();

    const lifetime = new AbortController();
    const daemon: ActiveDaemon = {
      binaryPath,
      child,
      endpoint,
      lifetime,
      client: createHexClient(endpoint, lifetime.signal),
    };
    attachDaemonExitHandler(state, daemon);

    if (
      startSignal.aborted ||
      state.daemonState.kind !== "starting" ||
      state.daemonState.controller !== startController
    ) {
      await stopDaemon(state, daemon);
      throw new HexVoiceError(
        "service_exited",
        "Hex startup was superseded or disposed",
      );
    }

    state.daemonState = { kind: "ready", daemon };
    state.logger.info(`Started embedded Hex daemon (pid=${endpoint.pid})`);
    return daemon;
  } catch (error) {
    if (
      state.daemonState.kind === "starting" &&
      state.daemonState.controller === startController
    ) {
      state.daemonState = state.disposeController.signal.aborted
        ? { kind: "disposed" }
        : { kind: "idle" };
    }
    const cleanup = stopChildProcess(child, { closeStdin: true }).finally(
      () => {
        state.stopping.delete(cleanup);
      },
    );
    state.stopping.add(cleanup);
    await cleanup;
    throw error;
  }
}

/**
 * Returns the active embedded daemon matching `binaryPath`, looping after every
 * state transition so concurrent binary switches or restarts never race or
 * orphan processes.
 */
async function ensureDaemon(
  state: SupervisorState,
  binaryPath: string,
  callerSignal?: AbortSignal,
): Promise<ActiveDaemon> {
  while (true) {
    assertNotAborted(state.disposeController.signal, callerSignal);
    const current = state.daemonState;
    if (current.kind === "disposed") {
      throw new HexVoiceError("service_exited", "Hex Voice plugin is disposed");
    }
    if (current.kind === "ready") {
      if (
        current.daemon.binaryPath === binaryPath &&
        !current.daemon.lifetime.signal.aborted
      ) {
        return current.daemon;
      }
      await raceWithAbort(stopDaemon(state, current.daemon), callerSignal);
      continue;
    }
    if (current.kind === "starting") {
      if (current.binaryPath === binaryPath) {
        return raceWithAbort(current.promise, callerSignal);
      }
      current.controller.abort();
      await raceWithAbort(
        current.promise.catch(() => undefined),
        callerSignal,
      );
      continue;
    }

    const controller = new AbortController();
    const promise = launchDaemon(state, binaryPath, controller);
    state.daemonState = { kind: "starting", binaryPath, controller, promise };
    return raceWithAbort(promise, callerSignal);
  }
}

/**
 * Serializes Metal preparation and inference calls while allowing queued
 * callers to cancel immediately without running ahead-of-line work.
 */
function serializeWork<T>(
  state: SupervisorState,
  callerSignal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  assertNotAborted(state.disposeController.signal, callerSignal);
  const previous = state.workQueue;
  let releaseTurn: () => void = () => {};
  state.workQueue = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });

  const combined = combineWithDispose(
    state.disposeController.signal,
    callerSignal,
  );
  return (async () => {
    try {
      await raceWithAbort(previous, combined);
      assertNotAborted(state.disposeController.signal, callerSignal);
      return await task();
    } finally {
      releaseTurn();
    }
  })();
}

/**
 * Fetches Hex's model catalog and user preferences in parallel.
 */
async function loadCatalogAndPrefs(
  state: SupervisorState,
  daemon: ActiveDaemon,
  callerSignal?: AbortSignal,
): Promise<{
  readonly catalog: readonly HexModelInfo[];
  readonly hexPrefs: HexUserPreferences;
}> {
  const [catalog, hexPrefs] = await Promise.all([
    daemon.client.models(callerSignal),
    state.readHexPrefs(),
  ]);
  return { catalog, hexPrefs };
}

/**
 * Ensures the embedded daemon for `hexPath` is running and resolves the active
 * installed Hex model and language in one step.
 */
async function resolveDaemonTarget(
  state: SupervisorState,
  hexPath: string,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<{
  readonly daemon: ActiveDaemon;
  readonly resolved: ResolvedHexModel;
}> {
  const daemon = await ensureDaemon(state, hexPath, callerSignal);
  const { catalog, hexPrefs } = await loadCatalogAndPrefs(
    state,
    daemon,
    callerSignal,
  );
  const resolved = resolveTargetModel({
    configuredModel: settings.model,
    configuredLanguage: settings.language,
    hexPrefs,
    catalog,
  });
  return { daemon, resolved };
}

/**
 * Executes a Metal operation against `daemon` and recycles the embedded process
 * whenever cancellation, timeout, or unexpected exit could leave native work
 * wedged inside Hex.
 */
async function runWithDaemonRecovery<T>(
  state: SupervisorState,
  daemon: ActiveDaemon,
  callerSignal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const shouldRecycle =
      isAbortError(error, callerSignal) ||
      (error instanceof HexVoiceError &&
        (error.code === "timeout" || error.code === "service_exited"));
    if (shouldRecycle) {
      await stopDaemon(state, daemon);
    }
    throw error;
  }
}

/**
 * Runs a parallel, non-lossy status check so `bb hex-voice status` preserves
 * discovered binary paths, Hex version, and installed models even when one
 * downstream check (such as `ffmpeg` or model selection) fails.
 */
async function readStatusReport(
  state: SupervisorState,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<HexStatusReport> {
  const [hexResult, ffmpegResult] = await Promise.allSettled([
    resolveHexBinary(settings.hexBinaryPath),
    resolveFfmpegBinary(settings.ffmpegBinaryPath),
  ]);
  const hexBinaryPath =
    hexResult.status === "fulfilled" ? hexResult.value : null;
  const ffmpegBinaryPath =
    ffmpegResult.status === "fulfilled" ? ffmpegResult.value : null;

  let hexVersion: string | null = null;
  let daemonPid: number | null =
    state.daemonState.kind === "ready"
      ? state.daemonState.daemon.endpoint.pid
      : null;
  let installedModels: readonly string[] = [];
  let selectedModel: string | null = null;
  let selectedLanguage: string | null = null;
  const errors: string[] = [];

  if (hexResult.status === "rejected") {
    errors.push(toErrorMessage(hexResult.reason));
  }
  if (ffmpegResult.status === "rejected") {
    errors.push(toErrorMessage(ffmpegResult.reason));
  }

  if (hexBinaryPath !== null) {
    try {
      const daemon = await ensureDaemon(state, hexBinaryPath, callerSignal);
      daemonPid = daemon.endpoint.pid;
      const [health, { catalog, hexPrefs }] = await Promise.all([
        daemon.client.health(callerSignal),
        loadCatalogAndPrefs(state, daemon, callerSignal),
      ]);
      hexVersion = health.version;
      installedModels = catalog.filter(isReadyHexModel).map((m) => m.id);
      const resolved = resolveTargetModel({
        configuredModel: settings.model,
        configuredLanguage: settings.language,
        hexPrefs,
        catalog,
      });
      selectedModel = resolved.model.id;
      selectedLanguage = resolved.language;
    } catch (error) {
      errors.push(toErrorMessage(error));
    }
  }

  return {
    ready: errors.length === 0,
    message: errors.length > 0 ? errors.join("; ") : null,
    hexBinaryPath,
    ffmpegBinaryPath,
    hexVersion,
    daemonPid,
    selectedModel,
    selectedLanguage,
    installedModels,
  };
}

/**
 * Stops any starting or active daemon and awaits all in-flight child teardowns.
 */
async function stopAllDaemons(state: SupervisorState): Promise<void> {
  const current = state.daemonState;
  if (current.kind === "starting") {
    current.controller.abort();
    const started = await current.promise.catch(() => null);
    if (started) {
      await stopDaemon(state, started);
    }
  } else if (current.kind === "ready") {
    await stopDaemon(state, current.daemon);
  }
  if (state.stopping.size > 0) {
    await Promise.allSettled([...state.stopping]);
  }
}

/**
 * Lists all Hex catalog models along with the resolved active selection if an
 * installed verified model matches current settings.
 */
async function listDaemonModels(
  state: SupervisorState,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<{
  readonly models: readonly HexModelInfo[];
  readonly selected: ResolvedHexModel | null;
}> {
  const hexPath = await resolveHexBinary(settings.hexBinaryPath);
  const daemon = await ensureDaemon(state, hexPath, callerSignal);
  const { catalog, hexPrefs } = await loadCatalogAndPrefs(
    state,
    daemon,
    callerSignal,
  );
  let selected: ResolvedHexModel | null = null;
  try {
    selected = resolveTargetModel({
      configuredModel: settings.model,
      configuredLanguage: settings.language,
      hexPrefs,
      catalog,
    });
  } catch {
    selected = null;
  }
  return { models: catalog, selected };
}

/**
 * Loads the active installed Hex model into Metal memory under the serialized
 * work queue.
 */
function runPrewarm(
  state: SupervisorState,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<ResolvedHexModel> {
  return serializeWork(state, callerSignal, async () => {
    const hexPath = await resolveHexBinary(settings.hexBinaryPath);
    const { daemon, resolved } = await resolveDaemonTarget(
      state,
      hexPath,
      settings,
      callerSignal,
    );
    const startedAt = Date.now();
    await runWithDaemonRecovery(state, daemon, callerSignal, () =>
      daemon.client.prepareModel(
        resolved.model.id,
        resolved.language,
        callerSignal,
      ),
    );
    state.logger.info(
      `Prewarmed Hex model=${resolved.model.id} language=${resolved.language} elapsedMs=${Date.now() - startedAt}`,
    );
    return resolved;
  });
}

/**
 * Validates and transcodes a clip outside the Metal queue, then transcribes it
 * against the warm embedded Hex daemon with automatic crash/timeout recovery.
 */
async function runTranscription(
  state: SupervisorState,
  audio: File,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<string> {
  const startedAt = Date.now();
  assertNotAborted(state.disposeController.signal, callerSignal);
  const combinedSignal = combineWithDispose(
    state.disposeController.signal,
    callerSignal,
  );
  const [hexPath, ffmpegPath] = await Promise.all([
    resolveHexBinary(settings.hexBinaryPath),
    resolveFfmpegBinary(settings.ffmpegBinaryPath),
  ]);
  // Stage and decode before entering the Metal queue so invalid clips fail fast
  // and ffmpeg overlaps cold daemon startup or model prewarming.
  const { wav, input } = await transcodeToWav(audio, {
    ffmpegPath,
    signal: combinedSignal,
  });

  return serializeWork(state, callerSignal, async () => {
    const { daemon, resolved } = await resolveDaemonTarget(
      state,
      hexPath,
      settings,
      callerSignal,
    );
    const decoded = await runWithDaemonRecovery(
      state,
      daemon,
      callerSignal,
      () =>
        daemon.client.transcribe(
          wav,
          resolved.model.id,
          resolved.language,
          callerSignal,
        ),
    );
    state.logger.info(
      `Transcribed clip format=${input.extension} inputBytes=${input.bytes} wavBytes=${wav.byteLength} model=${resolved.model.id} audioMs=${Math.round(decoded.durationMs)} elapsedMs=${Date.now() - startedAt}`,
    );
    return decoded.transcript.trim();
  });
}

/**
 * Creates a self-contained Hex embedded service supervisor shared by the BB AI
 * service registration, CLI commands, and automated smoke harness.
 */
export function createHexServiceManager(deps: HexServiceDeps) {
  const state: SupervisorState = {
    daemonState: { kind: "idle" },
    workQueue: Promise.resolve(),
    stopping: new Set(),
    disposeController: new AbortController(),
    logger: deps.logger,
    readHexPrefs: deps.readHexPrefs ?? (() => readHexUserPreferences()),
    hexArgs: deps.hexArgs ?? HEX_EMBEDDED_ARGS,
  };

  return {
    getStatus: (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => readStatusReport(state, settings, callerSignal),
    listModels: (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => listDaemonModels(state, settings, callerSignal),
    prewarm: (settings: HexVoiceRuntimeSettings, callerSignal?: AbortSignal) =>
      runPrewarm(state, settings, callerSignal),
    transcribe: (
      audio: File,
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => runTranscription(state, audio, settings, callerSignal),
    restart: () => stopAllDaemons(state),
    dispose: async (): Promise<void> => {
      state.disposeController.abort(
        new HexVoiceError("service_exited", "Hex Voice plugin disposed"),
      );
      await state.workQueue.catch(() => undefined);
      await stopAllDaemons(state);
      state.daemonState = { kind: "disposed" };
    },
  };
}

export type HexServiceManager = ReturnType<typeof createHexServiceManager>;
