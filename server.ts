/**
 * BB server entry point for the Hex Voice plugin.
 *
 * Registers the `hex` voice AI service, exposes `bb hex-voice` operational CLI
 * commands, keeps the embedded Hex daemon warm, and shuts it down cleanly on
 * plugin reload or server exit.
 */

import type { BbPluginApi, PluginAiServiceStatus } from "@get-bb/plugin-sdk";
import { registerHexVoiceCli } from "./src/cli.ts";
import {
  AI_SERVICE_DISPLAY_NAME,
  AI_SERVICE_ID,
  PLUGIN_ID,
  STATUS_CACHE_TTL_MS,
} from "./src/constants.ts";
import { toErrorMessage } from "./src/errors.ts";
import { createHexServiceManager } from "./src/hex-service.ts";
import { defineHexVoiceSettings, readRuntimeSettings } from "./src/settings.ts";

interface CachedStatus {
  readonly expiresAt: number;
  readonly value: PluginAiServiceStatus;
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
  let cachedStatus: CachedStatus | null = null;

  const invalidateStatus = (): void => {
    cachedStatus = null;
  };

  const triggerBackgroundPrewarm = async (): Promise<void> => {
    try {
      const config = await readRuntimeSettings(settings);
      if (!config.prewarmOnStart) {
        return;
      }
      await service.prewarm(config);
      invalidateStatus();
    } catch (error) {
      bb.log.warn(`Background Hex prewarm skipped: ${toErrorMessage(error)}`);
    }
  };

  bb.experimental_aiServices.register({
    id: AI_SERVICE_ID,
    displayName: AI_SERVICE_DISPLAY_NAME,
    async transcribe(audio, { signal }) {
      const config = await readRuntimeSettings(settings);
      return service.transcribe(audio, config, signal);
    },
    async status(): Promise<PluginAiServiceStatus> {
      const now = Date.now();
      if (cachedStatus && now < cachedStatus.expiresAt) {
        return cachedStatus.value;
      }
      const config = await readRuntimeSettings(settings);
      const report = await service.getStatus(config);
      const value: PluginAiServiceStatus = report.ready
        ? { ready: true }
        : {
            ready: false,
            message: report.message ?? "Hex voice service is not ready",
          };
      cachedStatus = { expiresAt: now + STATUS_CACHE_TTL_MS, value };
      return value;
    },
  });

  registerHexVoiceCli(bb, service, settings);

  settings.onChange((next, prev) => {
    invalidateStatus();
    if (next.hexBinaryPath !== prev.hexBinaryPath) {
      void service.restart().then(() => triggerBackgroundPrewarm());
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
    invalidateStatus();
    await service.dispose();
  });

  // Warm the Metal runtime asynchronously so initial plugin load stays instant.
  queueMicrotask(() => {
    void triggerBackgroundPrewarm();
  });
}
