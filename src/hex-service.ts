/**
 * Lifecycle supervisor for the warm embedded `hex service --embedded` daemon.
 *
 * Serializes Metal model preparation and transcription, recovers cleanly from
 * crashes or aborted native inference, and stops the child process immediately
 * when the plugin unloads or reloads.
 */

import { spawn } from "node:child_process";
import { resolveFfmpegBinary, resolveHexBinary } from "./binaries.ts";
import {
  HEX_EMBEDDED_ARGS,
  HEX_PREPARE_TIMEOUT_MS,
  HEX_STARTUP_TIMEOUT_MS,
  HEX_TRANSCRIBE_TIMEOUT_MS,
  WAV_MIME_TYPE,
} from "./constants.ts";
import { HexVoiceError, isAbortError, toErrorMessage } from "./errors.ts";
import {
  type ActiveDaemon,
  fetchHexCatalog,
  fetchHexHealth,
  readReadyLine,
  requestHex,
  toExactArrayBuffer,
} from "./hex-client.ts";
import {
  consumePrepareSse,
  decodeReadyHandshake,
  decodeTranscriptionResponse,
  type HexModelInfo,
  type ResolvedHexModel,
  readBoundedJson,
  resolveTargetModel,
} from "./hex-protocol.ts";
import {
  type HexUserPreferences,
  readHexUserPreferences,
} from "./hex-settings.ts";
import { stopChildProcess } from "./process-stop.ts";
import { transcodeToWav } from "./transcode.ts";

export interface HexVoiceRuntimeSettings {
  readonly hexBinaryPath: string;
  readonly ffmpegBinaryPath: string;
  readonly model: string;
  readonly language: string;
  readonly prewarmOnStart: boolean;
}

export interface HexVoiceLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface HexServiceDeps {
  readonly logger: HexVoiceLogger;
  readonly spawnImpl?: typeof spawn;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly readHexPrefs?: () => Promise<HexUserPreferences>;
  readonly hexArgs?: readonly string[];
  readonly startupTimeoutMs?: number;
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

interface SupervisorState {
  active: ActiveDaemon | null;
  starting: Promise<ActiveDaemon> | null;
  workQueue: Promise<unknown>;
  readonly disposeController: AbortController;
  readonly logger: HexVoiceLogger;
  readonly spawnImpl: typeof spawn;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly readHexPrefs: () => Promise<HexUserPreferences>;
  readonly hexArgs: readonly string[];
  readonly startupTimeoutMs: number;
}

/**
 * Stops one embedded daemon instance and clears it if still current.
 */
async function stopDaemon(
  state: SupervisorState,
  target: ActiveDaemon,
): Promise<void> {
  if (state.active === target) {
    state.active = null;
  }
  if (!target.lifetime.signal.aborted) {
    target.lifetime.abort(
      new HexVoiceError("service_exited", "Embedded Hex service stopped"),
    );
  }
  await stopChildProcess(target.child, { closeStdin: true });
}

/**
 * Spawns `hex service --embedded`, verifies its ready handshake, and attaches
 * unexpected-exit cleanup so crashes invalidate the cached handle immediately.
 */
async function launchDaemon(
  state: SupervisorState,
  binaryPath: string,
  callerSignal?: AbortSignal,
): Promise<ActiveDaemon> {
  if (state.disposeController.signal.aborted) {
    throw new HexVoiceError("service_exited", "Hex Voice plugin is disposed");
  }
  const child = state.spawnImpl(binaryPath, [...state.hexArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  // Drain stderr silently so the buffer never blocks and local paths stay out of logs.
  child.stderr?.resume();

  const startSignal = callerSignal
    ? AbortSignal.any([state.disposeController.signal, callerSignal])
    : state.disposeController.signal;

  try {
    const line = await readReadyLine(
      child,
      state.startupTimeoutMs,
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
    const daemon: ActiveDaemon = { binaryPath, child, endpoint, lifetime };
    child.once("exit", (code, exitSignal) => {
      if (state.active === daemon) {
        state.active = null;
      }
      if (!lifetime.signal.aborted) {
        lifetime.abort(
          new HexVoiceError(
            "service_exited",
            `Embedded Hex exited (${code ?? exitSignal ?? "unknown"})`,
          ),
        );
        state.logger.warn(
          `Embedded Hex exited unexpectedly (pid=${endpoint.pid} code=${code ?? "null"} signal=${exitSignal ?? "none"})`,
        );
      }
    });

    if (state.disposeController.signal.aborted) {
      await stopDaemon(state, daemon);
      throw new HexVoiceError(
        "service_exited",
        "Hex Voice plugin was disposed during startup",
      );
    }
    state.active = daemon;
    state.logger.info(`Started embedded Hex daemon (pid=${endpoint.pid})`);
    return daemon;
  } catch (error) {
    await stopChildProcess(child, { closeStdin: true });
    throw error;
  }
}

/**
 * Returns the live embedded daemon for `binaryPath`, coalescing concurrent
 * cold-start requests into a single child spawn.
 */
async function ensureDaemon(
  state: SupervisorState,
  binaryPath: string,
  callerSignal?: AbortSignal,
): Promise<ActiveDaemon> {
  if (state.disposeController.signal.aborted) {
    throw new HexVoiceError("service_exited", "Hex Voice plugin is disposed");
  }
  if (
    state.active &&
    state.active.binaryPath === binaryPath &&
    !state.active.lifetime.signal.aborted
  ) {
    return state.active;
  }
  if (state.active && state.active.binaryPath !== binaryPath) {
    await stopDaemon(state, state.active);
  }
  if (state.starting) {
    return state.starting;
  }
  const promise = launchDaemon(state, binaryPath, callerSignal).finally(() => {
    if (state.starting === promise) {
      state.starting = null;
    }
  });
  state.starting = promise;
  return promise;
}

/**
 * Serializes Metal inference and model preparation calls so concurrent Mac and
 * iOS requests do not fight over a single daemon or cancel each other's worker.
 */
function serializeWork<T>(
  state: SupervisorState,
  task: () => Promise<T>,
): Promise<T> {
  const run = state.workQueue.then(task, task);
  state.workQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Queries Hex's `/models` catalog and resolves the effective installed model
 * and language from plugin settings plus Hex's user preferences.
 */
async function resolveDaemonModel(
  state: SupervisorState,
  daemon: ActiveDaemon,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<{
  readonly catalog: readonly HexModelInfo[];
  readonly resolved: ResolvedHexModel;
}> {
  const [catalog, hexPrefs] = await Promise.all([
    fetchHexCatalog(state.fetchImpl, daemon, callerSignal),
    state.readHexPrefs(),
  ]);
  const resolved = resolveTargetModel({
    configuredModel: settings.model,
    configuredLanguage: settings.language,
    hexPrefs,
    catalog,
  });
  return { catalog, resolved };
}

/**
 * Runs a live readiness check covering binary resolution, daemon health, and
 * verified model availability.
 */
async function readStatusReport(
  state: SupervisorState,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<HexStatusReport> {
  let hexBinaryPath: string | null = null;
  let ffmpegBinaryPath: string | null = null;
  try {
    hexBinaryPath = await resolveHexBinary(settings.hexBinaryPath);
    ffmpegBinaryPath = await resolveFfmpegBinary(settings.ffmpegBinaryPath);
    const daemon = await ensureDaemon(state, hexBinaryPath, callerSignal);
    const health = await fetchHexHealth(state.fetchImpl, daemon, callerSignal);
    const { catalog, resolved } = await resolveDaemonModel(
      state,
      daemon,
      settings,
      callerSignal,
    );
    return {
      ready: true,
      message: null,
      hexBinaryPath,
      ffmpegBinaryPath,
      hexVersion: health.version,
      daemonPid: daemon.endpoint.pid,
      selectedModel: resolved.model.id,
      selectedLanguage: resolved.language,
      installedModels: catalog
        .filter((entry) => entry.installed && entry.verified)
        .map((entry) => entry.id),
    };
  } catch (error) {
    return {
      ready: false,
      message: toErrorMessage(error),
      hexBinaryPath,
      ffmpegBinaryPath,
      hexVersion: null,
      daemonPid: state.active?.endpoint.pid ?? null,
      selectedModel: null,
      selectedLanguage: null,
      installedModels: [],
    };
  }
}

/**
 * Runs model preparation (`POST /models/:id/prepare`) to load the active
 * installed model into Metal memory before the user's first voice tap.
 */
async function runPrewarm(
  state: SupervisorState,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<ResolvedHexModel> {
  const hexPath = await resolveHexBinary(settings.hexBinaryPath);
  const daemon = await ensureDaemon(state, hexPath, callerSignal);
  const { resolved } = await resolveDaemonModel(
    state,
    daemon,
    settings,
    callerSignal,
  );
  const query = new URLSearchParams({ language: resolved.language });
  const path = `/models/${encodeURIComponent(resolved.model.id)}/prepare?${query}`;
  const startedAt = Date.now();
  try {
    const response = await requestHex(state.fetchImpl, daemon, path, {
      method: "POST",
      timeoutMs: HEX_PREPARE_TIMEOUT_MS,
      callerSignal,
    });
    await consumePrepareSse(response, callerSignal);
    state.logger.info(
      `Prewarmed Hex model=${resolved.model.id} language=${resolved.language} elapsedMs=${Date.now() - startedAt}`,
    );
    return resolved;
  } catch (error) {
    if (isAbortError(error, callerSignal)) {
      await stopDaemon(state, daemon);
    }
    throw error;
  }
}

/**
 * Validates, transcodes, and transcribes one browser or iOS audio clip through
 * the warm embedded Hex service.
 */
async function runTranscription(
  state: SupervisorState,
  audio: File,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<string> {
  const startedAt = Date.now();
  const [hexPath, ffmpegPath] = await Promise.all([
    resolveHexBinary(settings.hexBinaryPath),
    resolveFfmpegBinary(settings.ffmpegBinaryPath),
  ]);
  const { wav, input } = await transcodeToWav(audio, {
    ffmpegPath,
    signal: callerSignal,
    spawnImpl: state.spawnImpl,
  });
  const daemon = await ensureDaemon(state, hexPath, callerSignal);
  const { resolved } = await resolveDaemonModel(
    state,
    daemon,
    settings,
    callerSignal,
  );
  const query = new URLSearchParams({
    model: resolved.model.id,
    language: resolved.language,
  });

  try {
    const response = await requestHex(
      state.fetchImpl,
      daemon,
      `/transcriptions?${query}`,
      {
        method: "POST",
        contentType: WAV_MIME_TYPE,
        body: toExactArrayBuffer(wav),
        timeoutMs: HEX_TRANSCRIBE_TIMEOUT_MS,
        callerSignal,
      },
    );
    const decoded = decodeTranscriptionResponse(
      await readBoundedJson(response, callerSignal),
    );
    state.logger.info(
      `Transcribed clip format=${input.extension} inputBytes=${input.bytes} wavBytes=${wav.byteLength} model=${resolved.model.id} audioMs=${Math.round(decoded.durationMs)} elapsedMs=${Date.now() - startedAt}`,
    );
    return decoded.transcript.trim();
  } catch (error) {
    // Socket cancellation alone cannot interrupt native Metal inference; recycle the helper.
    if (
      isAbortError(error, callerSignal) ||
      (error instanceof HexVoiceError && error.code === "service_exited")
    ) {
      await stopDaemon(state, daemon);
    }
    throw error;
  }
}

/**
 * Creates a self-contained Hex embedded service supervisor shared by the BB AI
 * service registration, CLI commands, and automated smoke harness.
 */
export function createHexServiceManager(deps: HexServiceDeps) {
  const state: SupervisorState = {
    active: null,
    starting: null,
    workQueue: Promise.resolve(),
    disposeController: new AbortController(),
    logger: deps.logger,
    spawnImpl: deps.spawnImpl ?? spawn,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    readHexPrefs: deps.readHexPrefs ?? (() => readHexUserPreferences()),
    hexArgs: deps.hexArgs ?? HEX_EMBEDDED_ARGS,
    startupTimeoutMs: deps.startupTimeoutMs ?? HEX_STARTUP_TIMEOUT_MS,
  };

  return {
    getStatus: (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => readStatusReport(state, settings, callerSignal),

    listModels: async (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => {
      const hexPath = await resolveHexBinary(settings.hexBinaryPath);
      const daemon = await ensureDaemon(state, hexPath, callerSignal);
      const [models, hexPrefs] = await Promise.all([
        fetchHexCatalog(state.fetchImpl, daemon, callerSignal),
        state.readHexPrefs(),
      ]);
      let selected: ResolvedHexModel | null = null;
      try {
        selected = resolveTargetModel({
          configuredModel: settings.model,
          configuredLanguage: settings.language,
          hexPrefs,
          catalog: models,
        });
      } catch {
        selected = null;
      }
      return { models, selected };
    },

    prewarm: (settings: HexVoiceRuntimeSettings, callerSignal?: AbortSignal) =>
      serializeWork(state, () => runPrewarm(state, settings, callerSignal)),

    transcribe: (
      audio: File,
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) =>
      serializeWork(state, () =>
        runTranscription(state, audio, settings, callerSignal),
      ),

    restart: async (): Promise<void> => {
      if (state.active) {
        await stopDaemon(state, state.active);
      }
    },

    dispose: async (): Promise<void> => {
      state.disposeController.abort(
        new HexVoiceError("service_exited", "Hex Voice plugin disposed"),
      );
      const pending = state.starting;
      if (pending) {
        const started = await pending.catch(() => null);
        if (started) {
          await stopDaemon(state, started);
        }
      }
      if (state.active) {
        await stopDaemon(state, state.active);
      }
    },
  };
}

export type HexServiceManager = ReturnType<typeof createHexServiceManager>;
