/**
 * Service orchestration layer for Hex Voice.
 *
 * Coordinates binary discovery, off-queue `ffmpeg` transcoding, a FIFO
 * abortable Metal work mutex, daemon crash/timeout recycling, non-lossy status
 * reporting, and fast plugin disposal without directly touching child
 * processes.
 */

import { resolveFfmpegBinary, resolveHexBinary } from "./binaries.ts";
import { HexVoiceError, isAbortError, toErrorMessage } from "./errors.ts";
import {
  type ActiveDaemon,
  assertNotAborted,
  createHexDaemonController,
  type DaemonLogger,
  type HexDaemonController,
  raceWithSignals,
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
 * Loads Hex's `/models` catalog and persisted user preferences in parallel.
 */
async function loadCatalogAndPrefs(
  ctx: ServiceContext,
  daemon: ActiveDaemon,
  callerSignal?: AbortSignal,
): Promise<{
  readonly catalog: readonly HexModelInfo[];
  readonly hexPrefs: HexUserPreferences;
}> {
  const [catalog, hexPrefs] = await Promise.all([
    daemon.client.models(callerSignal),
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
  readonly daemon: ActiveDaemon;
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
 * Executes a Metal operation on `daemon`, recycling the process when
 * cancellation, timeout, or unexpected exit could leave native inference wedged.
 */
async function runWithDaemonRecovery<T>(
  ctx: ServiceContext,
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
      await ctx.daemon.stop(daemon);
    }
    throw error;
  }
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
  let daemonPid = ctx.daemon.currentPid();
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
      daemonPid = daemon.endpoint.pid;
      const [health, { catalog, hexPrefs }] = await Promise.all([
        daemon.client.health(callerSignal),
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
    daemonPid,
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
    await runWithDaemonRecovery(ctx, daemon, callerSignal, () =>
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
  const transcodeSignal = callerSignal
    ? AbortSignal.any([ctx.disposeController.signal, callerSignal])
    : ctx.disposeController.signal;

  const [hexPath, ffmpegPath] = await Promise.all([
    resolveHexBinary(settings.hexBinaryPath),
    resolveFfmpegBinary(settings.ffmpegBinaryPath),
  ]);

  const transcodePromise = transcodeToWav(audio, {
    ffmpegPath,
    signal: transcodeSignal,
  });
  const tracked = transcodePromise.then(
    () => undefined,
    () => undefined,
  );
  ctx.activeTranscodes.add(tracked);
  let wav: ArrayBuffer;
  let input: { readonly extension: string; readonly bytes: number };
  try {
    const result = await transcodePromise;
    wav = result.wav;
    input = result.input;
  } finally {
    ctx.activeTranscodes.delete(tracked);
  }

  return serializeWork(ctx, callerSignal, async () => {
    const { daemon, resolved } = await resolveDaemonTarget(
      ctx,
      hexPath,
      settings,
      callerSignal,
    );
    const decoded = await runWithDaemonRecovery(ctx, daemon, callerSignal, () =>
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
    restart: () => ctx.daemon.stopAll(),
    dispose: async (): Promise<void> => {
      disposeController.abort();
      // Stop daemons first so any active HTTP/SSE calls abort immediately instead of stalling workQueue.
      await ctx.daemon.stopAll();
      await Promise.allSettled([ctx.workQueue, ...ctx.activeTranscodes]);
      await ctx.daemon.stopAll();
    },
  };
}

export type HexServiceManager = ReturnType<typeof createHexServiceManager>;
