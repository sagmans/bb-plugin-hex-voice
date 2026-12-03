/**
 * Service orchestration layer for Hex Voice.
 *
 * Coordinates binary discovery, off-queue `ffmpeg` transcoding, a FIFO
 * abortable Metal work mutex, daemon crash/timeout recycling across both read
 * and Metal calls, non-lossy status reporting, and fast plugin disposal
 * without directly touching child processes or daemon credentials.
 */

import { resolveFfmpegBinary, resolveHexBinary } from "./binaries.ts";
import {
  assertNotAborted,
  combineSignals,
  HexVoiceError,
  isAbortError,
  raceWithSignals,
  toErrorMessage,
} from "./errors.ts";
import {
  createHexDaemonController,
  type DaemonHandle,
  type DaemonLogger,
  type HexDaemonController,
} from "./hex-daemon.ts";
import {
  type HexModelInfo,
  isReadyHexModel,
  type ResolvedHexModel,
  resolveTargetModel,
} from "./hex-protocol.ts";
import {
  type HexUserPreferences,
  readHexUserPreferences,
} from "./hex-settings.ts";
import type { HexVoiceRuntimeSettings } from "./settings.ts";
import { transcodeToWav } from "./transcode.ts";

export type HexVoiceLogger = DaemonLogger;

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

interface ServiceContext {
  workQueue: Promise<void>;
  readonly activeTranscodes: Set<Promise<void>>;
  readonly disposeController: AbortController;
  readonly daemon: HexDaemonController;
  readonly logger: HexVoiceLogger;
  readonly readHexPrefs: () => Promise<HexUserPreferences>;
}

/**
 * Registers an in-flight async operation in `active` until it settles so
 * `dispose()` can await cleanup without swallowing the caller's result or error.
 */
async function trackActivity<T>(
  active: Set<Promise<void>>,
  work: () => Promise<T>,
): Promise<T> {
  const promise = work();
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  active.add(settled);
  try {
    return await promise;
  } finally {
    active.delete(settled);
  }
}

/**
 * Serializes Metal preparation and inference calls in strict FIFO order.
 * If a queued caller aborts before acquiring the mutex, its own promise rejects
 * immediately while the successor's gate remains chained to the active holder.
 */
function serializeWork<T>(
  ctx: ServiceContext,
  callerSignal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  assertNotAborted(ctx.disposeController.signal, callerSignal);
  const previous = ctx.workQueue;
  let releaseTurn: () => void = () => {};
  ctx.workQueue = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });

  return (async () => {
    let acquired = false;
    try {
      await raceWithSignals(
        previous,
        ctx.disposeController.signal,
        callerSignal,
      );
      acquired = true;
      assertNotAborted(ctx.disposeController.signal, callerSignal);
      return await task();
    } finally {
      if (acquired) {
        releaseTurn();
      } else {
        void previous.then(releaseTurn, releaseTurn);
      }
    }
  })();
}

/**
 * Executes a daemon RPC and recycles `daemon` when a timeout or unexpected
 * exit indicates a wedged process. Metal operations also recycle on caller
 * abort, while read-only calls avoid killing a live daemon when a caller
 * cancels a status or catalog check.
 */
async function runWithDaemonRecovery<T>(
  daemon: DaemonHandle,
  callerSignal: AbortSignal | undefined,
  options: { readonly recycleOnAbort: boolean },
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const callerAborted = isAbortError(error, callerSignal);
    const daemonWedged =
      !callerAborted &&
      error instanceof HexVoiceError &&
      (error.code === "timeout" || error.code === "service_exited");
    if (daemonWedged || (options.recycleOnAbort && callerAborted)) {
      await daemon.stop();
    }
    throw error;
  }
}

/**
 * Loads Hex's `/models` catalog and persisted user preferences in parallel,
 * recycling a wedged daemon if `/models` times out or crashes.
 */
async function loadCatalogAndPrefs(
  ctx: ServiceContext,
  daemon: DaemonHandle,
  callerSignal?: AbortSignal,
): Promise<{
  readonly catalog: readonly HexModelInfo[];
  readonly hexPrefs: HexUserPreferences;
}> {
  const [catalog, hexPrefs] = await Promise.all([
    runWithDaemonRecovery(daemon, callerSignal, { recycleOnAbort: false }, () =>
      daemon.client.models(callerSignal),
    ),
    ctx.readHexPrefs(),
  ]);
  return { catalog, hexPrefs };
}

/**
 * Ensures the embedded daemon for `hexPath` is ready and resolves the active
 * verified Hex model and language.
 */
async function resolveDaemonTarget(
  ctx: ServiceContext,
  hexPath: string,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<{
  readonly daemon: DaemonHandle;
  readonly resolved: ResolvedHexModel;
}> {
  const daemon = await ctx.daemon.ensure(hexPath, callerSignal);
  const { catalog, hexPrefs } = await loadCatalogAndPrefs(
    ctx,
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
 * Runs parallel, non-lossy status checks so binary paths, Hex version, and
 * installed models stay visible even if `ffmpeg` or model selection fails.
 */
async function readStatusReport(
  ctx: ServiceContext,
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
      const daemon = await ctx.daemon.ensure(hexBinaryPath, callerSignal);
      const [health, { catalog, hexPrefs }] = await Promise.all([
        runWithDaemonRecovery(
          daemon,
          callerSignal,
          { recycleOnAbort: false },
          () => daemon.client.health(callerSignal),
        ),
        loadCatalogAndPrefs(ctx, daemon, callerSignal),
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
    daemonPid: ctx.daemon.currentPid(),
    selectedModel,
    selectedLanguage,
    installedModels,
  };
}

/**
 * Lists all Hex catalog models alongside the active verified model if any.
 */
async function listDaemonModels(
  ctx: ServiceContext,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<{
  readonly models: readonly HexModelInfo[];
  readonly selected: ResolvedHexModel | null;
}> {
  const hexPath = await resolveHexBinary(settings.hexBinaryPath);
  const daemon = await ctx.daemon.ensure(hexPath, callerSignal);
  const { catalog, hexPrefs } = await loadCatalogAndPrefs(
    ctx,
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
 * Prewarms the active installed Hex model under the serialized Metal mutex.
 */
function runPrewarm(
  ctx: ServiceContext,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<ResolvedHexModel> {
  return serializeWork(ctx, callerSignal, async () => {
    const hexPath = await resolveHexBinary(settings.hexBinaryPath);
    const { daemon, resolved } = await resolveDaemonTarget(
      ctx,
      hexPath,
      settings,
      callerSignal,
    );
    const startedAt = Date.now();
    await runWithDaemonRecovery(
      daemon,
      callerSignal,
      { recycleOnAbort: true },
      () =>
        daemon.client.prepareModel(
          resolved.model.id,
          resolved.language,
          callerSignal,
        ),
    );
    ctx.logger.info(
      `Prewarmed Hex model=${resolved.model.id} language=${resolved.language} elapsedMs=${Date.now() - startedAt}`,
    );
    return resolved;
  });
}

/**
 * Validates and transcodes a clip outside the Metal mutex (while tracking the
 * `ffmpeg` promise so `dispose()` waits for temp cleanup), then transcribes it
 * against the warm embedded Hex daemon.
 */
async function runTranscription(
  ctx: ServiceContext,
  audio: File,
  settings: HexVoiceRuntimeSettings,
  callerSignal?: AbortSignal,
): Promise<string> {
  const startedAt = Date.now();
  assertNotAborted(ctx.disposeController.signal, callerSignal);
  const transcodeSignal = combineSignals(
    ctx.disposeController.signal,
    callerSignal,
  );

  const [hexPath, ffmpegPath] = await Promise.all([
    resolveHexBinary(settings.hexBinaryPath),
    resolveFfmpegBinary(settings.ffmpegBinaryPath),
  ]);

  const { wav, input } = await trackActivity(ctx.activeTranscodes, () =>
    transcodeToWav(audio, { ffmpegPath, signal: transcodeSignal }),
  ).catch((error) => {
    // Re-normalize plugin disposal aborts to `"service_exited"` consistently across all phases.
    assertNotAborted(ctx.disposeController.signal, callerSignal);
    throw error;
  });

  return serializeWork(ctx, callerSignal, async () => {
    const { daemon, resolved } = await resolveDaemonTarget(
      ctx,
      hexPath,
      settings,
      callerSignal,
    );
    const decoded = await runWithDaemonRecovery(
      daemon,
      callerSignal,
      { recycleOnAbort: true },
      () =>
        daemon.client.transcribe(
          wav,
          resolved.model.id,
          resolved.language,
          callerSignal,
        ),
    );
    ctx.logger.info(
      `Transcribed clip format=${input.extension} inputBytes=${input.bytes} wavBytes=${wav.byteLength} model=${resolved.model.id} audioMs=${Math.round(decoded.durationMs)} elapsedMs=${Date.now() - startedAt}`,
    );
    return decoded.transcript.trim();
  });
}

/**
 * Creates the Hex Voice service manager backing BB's voice AI service, CLI
 * commands, and automated smoke harness.
 */
export function createHexServiceManager(deps: HexServiceDeps) {
  const disposeController = new AbortController();
  const ctx: ServiceContext = {
    workQueue: Promise.resolve(),
    activeTranscodes: new Set(),
    disposeController,
    daemon: createHexDaemonController({
      logger: deps.logger,
      disposeSignal: disposeController.signal,
      hexArgs: deps.hexArgs,
    }),
    logger: deps.logger,
    readHexPrefs: deps.readHexPrefs ?? (() => readHexUserPreferences()),
  };

  return {
    getStatus: (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => readStatusReport(ctx, settings, callerSignal),
    listModels: (
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => listDaemonModels(ctx, settings, callerSignal),
    prewarm: (settings: HexVoiceRuntimeSettings, callerSignal?: AbortSignal) =>
      runPrewarm(ctx, settings, callerSignal),
    transcribe: (
      audio: File,
      settings: HexVoiceRuntimeSettings,
      callerSignal?: AbortSignal,
    ) => runTranscription(ctx, audio, settings, callerSignal),
    restart: () => ctx.daemon.stopCurrent(),
    dispose: async (): Promise<void> => {
      disposeController.abort();
      // Stop the daemon first so in-flight HTTP/SSE calls abort promptly instead of stalling workQueue.
      await ctx.daemon.stopCurrent();
      await Promise.allSettled([ctx.workQueue, ...ctx.activeTranscodes]);
    },
  };
}

export type HexServiceManager = ReturnType<typeof createHexServiceManager>;
