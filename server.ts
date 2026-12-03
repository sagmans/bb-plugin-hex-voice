/**
 * BB server-plugin entrypoint for Hex Voice.
 *
 * Registers the local-only `hex` voice AI service backed by Anomaly's embedded
 * Hex daemon (`hex service --embedded`), exposes `bb hex-voice` operational
 * commands, prewarms the active Metal model inside a reload-safe BB background
 * service, and coordinates latest-wins settings reconciliation with disposal.
 */

import type { BbPluginApi, PluginAiServiceStatus } from "@get-bb/plugin-sdk";
import { registerHexVoiceCli } from "./src/cli.ts";
import {
  AI_SERVICE_DISPLAY_NAME,
  AI_SERVICE_ID,
  PLUGIN_ID,
  PREWARM_SERVICE_NAME,
} from "./src/constants.ts";
import { isAbortError, toErrorMessage } from "./src/errors.ts";
import {
  createHexServiceManager,
  type HexServiceManager,
} from "./src/hex-service.ts";
import {
  defineHexVoiceSettings,
  type HexVoiceSettingsHandle,
  normalizeSettings,
  readSettings,
} from "./src/settings.ts";

/**
 * Warms the active verified Hex model best-effort without throwing during
 * startup or settings reconciliation, logging unexpected runtime crashes while
 * keeping intentional disposal or supersession aborts silent.
 */
async function runPrewarmBestEffort(
  bb: BbPluginApi,
  service: HexServiceManager,
  settings: HexVoiceSettingsHandle,
  signal: AbortSignal,
): Promise<void> {
  try {
    const config = await readSettings(settings);
    if (!config.prewarmOnStart || signal.aborted) {
      return;
    }
    await service.prewarm(config, signal);
  } catch (error) {
    if (!isAbortError(error, signal)) {
      bb.log.warn(`Background Hex prewarm skipped: ${toErrorMessage(error)}`);
    }
  }
}

/**
 * Subscribes to plugin settings edits, cancelling any obsolete startup prewarm
 * or earlier reconcile and restarting/prewarming when runtime config changes.
 */
function registerSettingsReconciler(args: {
  readonly bb: BbPluginApi;
  readonly service: HexServiceManager;
  readonly settings: HexVoiceSettingsHandle;
  readonly disposeSignal: AbortSignal;
  readonly beginReconcile: () => AbortSignal;
  readonly cancelReconcile: () => void;
}): void {
  args.settings.onChange((rawNext, rawPrev) => {
    if (args.disposeSignal.aborted) {
      return;
    }
    const next = normalizeSettings(rawNext);
    const prev = normalizeSettings(rawPrev);
    const binaryChanged = next.hexBinaryPath !== prev.hexBinaryPath;
    const prewarmNeeded =
      next.prewarmOnStart &&
      (binaryChanged ||
        next.model !== prev.model ||
        next.language !== prev.language ||
        !prev.prewarmOnStart);

    if (!binaryChanged && !prewarmNeeded) {
      if (!next.prewarmOnStart) {
        args.cancelReconcile();
      }
      return;
    }

    const signal = args.beginReconcile();
    void (async () => {
      try {
        if (binaryChanged) {
          await args.service.restart();
        }
        if (prewarmNeeded && !signal.aborted) {
          await runPrewarmBestEffort(
            args.bb,
            args.service,
            args.settings,
            signal,
          );
        }
      } catch (error) {
        if (!signal.aborted) {
          args.bb.log.warn(
            `Hex settings reconcile failed: ${toErrorMessage(error)}`,
          );
        }
      }
    })();
  });
}

/**
 * Initializes the Hex Voice plugin inside the BB server runtime.
 */
export default async function plugin(bb: BbPluginApi): Promise<void> {
  if (bb.pluginId !== PLUGIN_ID) {
    bb.log.warn(
      `Loaded with pluginId="${bb.pluginId}" instead of expected "${PLUGIN_ID}"`,
    );
  }

  const settings = defineHexVoiceSettings(bb);
  const service = createHexServiceManager({ logger: bb.log });
  const disposeController = new AbortController();
  let reconcileController: AbortController | null = null;

  const beginReconcile = (extraSignal?: AbortSignal): AbortSignal => {
    reconcileController?.abort();
    const current = new AbortController();
    reconcileController = current;
    const signals: AbortSignal[] = [disposeController.signal, current.signal];
    if (extraSignal) {
      signals.push(extraSignal);
    }
    return AbortSignal.any(signals);
  };

  bb.experimental_aiServices.register({
    id: AI_SERVICE_ID,
    displayName: AI_SERVICE_DISPLAY_NAME,
    async transcribe(audio, { signal }) {
      const config = await readSettings(settings);
      return service.transcribe(audio, config, signal);
    },
    async status(): Promise<PluginAiServiceStatus> {
      const config = await readSettings(settings);
      const report = await service.getStatus(config);
      return report.ready
        ? { ready: true }
        : {
            ready: false,
            message: report.message ?? "Hex voice service is not ready",
          };
    },
  });

  registerHexVoiceCli(bb, service, settings);

  // Run startup prewarming inside a BB background service so candidate reloads
  // wait until the previous generation's daemon has been disposed.
  bb.background.service(PREWARM_SERVICE_NAME, {
    async start(serviceSignal) {
      const signal = beginReconcile(serviceSignal);
      await runPrewarmBestEffort(bb, service, settings, signal);
    },
  });

  registerSettingsReconciler({
    bb,
    service,
    settings,
    disposeSignal: disposeController.signal,
    beginReconcile,
    cancelReconcile: () => reconcileController?.abort(),
  });

  bb.onDispose(async () => {
    disposeController.abort();
    reconcileController?.abort();
    await service.dispose();
  });
}
