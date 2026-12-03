/**
 * BB server entry point for the Hex Voice plugin.
 *
 * Registers the `hex` voice AI service, exposes `bb hex-voice` operational CLI
 * commands, warms the embedded Hex daemon through a post-commit background
 * service so reload generations never overlap, and cancels superseded setting
 * reconciliations cleanly on updates or disposal.
 */

import type { BbPluginApi, PluginAiServiceStatus } from "@get-bb/plugin-sdk";
import { registerHexVoiceCli } from "./src/cli.ts";
import {
  AI_SERVICE_DISPLAY_NAME,
  AI_SERVICE_ID,
  PLUGIN_ID,
  PREWARM_SERVICE_NAME,
} from "./src/constants.ts";
import { HexVoiceError, isAbortError, toErrorMessage } from "./src/errors.ts";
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
 * Warms the configured Hex speech model in the background while ignoring
 * expected aborts caused by superseded settings updates or plugin disposal.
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
    const isExpectedStop =
      signal.aborted ||
      isAbortError(error, signal) ||
      (error instanceof HexVoiceError && error.code === "service_exited");
    if (!isExpectedStop) {
      bb.log.warn(`Background Hex prewarm skipped: ${toErrorMessage(error)}`);
    }
  }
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
      const signal = AbortSignal.any([disposeController.signal, serviceSignal]);
      await runPrewarmBestEffort(bb, service, settings, signal);
    },
  });

  settings.onChange((rawNext, rawPrev) => {
    if (disposeController.signal.aborted) {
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
      return;
    }

    reconcileController?.abort();
    const current = new AbortController();
    reconcileController = current;
    const signal = AbortSignal.any([disposeController.signal, current.signal]);

    void (async () => {
      try {
        if (binaryChanged) {
          await service.restart();
        }
        if (prewarmNeeded && !signal.aborted) {
          await runPrewarmBestEffort(bb, service, settings, signal);
        }
      } catch (error) {
        if (!signal.aborted) {
          bb.log.warn(
            `Hex settings reconcile failed: ${toErrorMessage(error)}`,
          );
        }
      }
    })();
  });

  bb.onDispose(async () => {
    disposeController.abort();
    reconcileController?.abort();
    await service.dispose();
  });
}
