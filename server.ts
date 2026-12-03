/**
 * BB server entry point for the Hex Voice plugin.
 *
 * Registers the `hex` voice AI service, exposes `bb hex-voice` operational CLI
 * commands, warms the embedded Hex daemon through a post-commit background
 * service so reload generations never overlap, and disposes cleanly on unload.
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
import { createHexServiceManager } from "./src/hex-service.ts";
import {
  defineHexVoiceSettings,
  normalizeSettings,
  readSettings,
} from "./src/settings.ts";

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
  let disposed = false;

  const triggerBackgroundPrewarm = async (
    signal?: AbortSignal,
  ): Promise<void> => {
    if (disposed || signal?.aborted) {
      return;
    }
    try {
      const config = await readSettings(settings);
      if (!config.prewarmOnStart || disposed || signal?.aborted) {
        return;
      }
      await service.prewarm(config, signal);
    } catch (error) {
      if (disposed || isAbortError(error, signal)) {
        return;
      }
      bb.log.warn(`Background Hex prewarm skipped: ${toErrorMessage(error)}`);
    }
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
    async start(signal) {
      await triggerBackgroundPrewarm(signal);
    },
  });

  settings.onChange((rawNext, rawPrev) => {
    if (disposed) {
      return;
    }
    const next = normalizeSettings(rawNext);
    const prev = normalizeSettings(rawPrev);
    if (next.hexBinaryPath !== prev.hexBinaryPath) {
      void (async () => {
        try {
          await service.restart();
          await triggerBackgroundPrewarm();
        } catch (error) {
          if (!disposed) {
            bb.log.warn(`Hex daemon restart failed: ${toErrorMessage(error)}`);
          }
        }
      })();
      return;
    }
    if (
      next.prewarmOnStart &&
      (next.model !== prev.model ||
        next.language !== prev.language ||
        !prev.prewarmOnStart)
    ) {
      void triggerBackgroundPrewarm();
    }
  });

  bb.onDispose(async () => {
    disposed = true;
    await service.dispose();
  });
}
