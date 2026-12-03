/**
 * Agent- and operator-facing `bb hex-voice` CLI subcommand registration.
 *
 * Exposes status diagnostics, model catalog inspection, and manual Metal
 * prewarming with structured `--json` output matching bb CLI contracts.
 */

import {
  type BbPluginApi,
  cliCommand,
  defineCli,
  PluginCliError,
} from "@get-bb/plugin-sdk";
import { CLI_COMMAND_NAME } from "./constants.ts";
import { toErrorMessage } from "./errors.ts";
import type { HexServiceManager, HexStatusReport } from "./hex-service.ts";
import {
  type HexVoiceSettingsHandle,
  readRuntimeSettings,
} from "./settings.ts";

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

/**
 * Formats a concise human-readable status summary for terminal use.
 */
function formatStatus(report: HexStatusReport): string {
  const lines = [
    `Status: ${report.ready ? "Ready" : `Not ready (${report.message ?? "unknown"})`}`,
    `Hex binary: ${report.hexBinaryPath ?? "missing"}`,
    `ffmpeg binary: ${report.ffmpegBinaryPath ?? "missing"}`,
    `Hex version: ${report.hexVersion ?? "unavailable"}`,
    `Daemon PID: ${report.daemonPid ?? "stopped"}`,
    `Active model: ${report.selectedModel ?? "none"} (${report.selectedLanguage ?? "-"})`,
    `Installed models: ${report.installedModels.length > 0 ? report.installedModels.join(", ") : "none"}`,
  ];
  return lines.join("\n");
}

/**
 * Registers the `bb hex-voice` CLI command tree (`status`, `models`, `prewarm`).
 */
export function registerHexVoiceCli(
  bb: BbPluginApi,
  service: HexServiceManager,
  settings: HexVoiceSettingsHandle,
): void {
  bb.cli.register(
    defineCli({
      name: CLI_COMMAND_NAME,
      summary: "Inspect and prewarm local Hex voice transcription",
      description:
        "Manage the local embedded Hex transcription service backing BB voice input on Mac and iOS.",
      commands: {
        status: cliCommand({
          summary:
            "Show Hex binary, ffmpeg, embedded daemon, and active model status",
          options: { json: JSON_OPTION },
          async run(input, ctx) {
            const config = await readRuntimeSettings(settings);
            const report = await service.getStatus(config, ctx.signal);
            return {
              exitCode: report.ready ? 0 : 1,
              stdout: input.options.json
                ? JSON.stringify(report)
                : formatStatus(report),
            };
          },
        }),
        models: cliCommand({
          summary: "List speech models reported by the embedded Hex daemon",
          options: { json: JSON_OPTION },
          async run(input, ctx) {
            const config = await readRuntimeSettings(settings);
            try {
              const result = await service.listModels(config, ctx.signal);
              if (input.options.json) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    selectedModel: result.selected?.model.id ?? null,
                    selectedLanguage: result.selected?.language ?? null,
                    models: result.models,
                  }),
                };
              }
              const rows = result.models.map((entry) => {
                const state =
                  entry.installed && entry.verified
                    ? entry.id === result.selected?.model.id
                      ? "active"
                      : "installed"
                    : "available";
                return `${entry.id.padEnd(28)} ${state.padEnd(10)} ${entry.name}`;
              });
              return { exitCode: 0, stdout: rows.join("\n") };
            } catch (error) {
              throw new PluginCliError(toErrorMessage(error), {
                code: "hex_models_failed",
                hint: "Run `bb hex-voice status` to inspect Hex binary and daemon health.",
              });
            }
          },
        }),
        prewarm: cliCommand({
          summary:
            "Start the embedded Hex daemon and load the active speech model into memory",
          options: { json: JSON_OPTION },
          async run(input, ctx) {
            const config = await readRuntimeSettings(settings);
            try {
              const resolved = await service.prewarm(config, ctx.signal);
              const payload = {
                ok: true,
                model: resolved.model.id,
                language: resolved.language,
              };
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify(payload)
                  : `Prewarmed ${resolved.model.id} (${resolved.language}).`,
              };
            } catch (error) {
              throw new PluginCliError(toErrorMessage(error), {
                code: "hex_prewarm_failed",
                hint: "Verify that a Hex model is installed and run `bb hex-voice status`.",
              });
            }
          },
        }),
      },
    }),
  );
}
