/**
 * Bounded graceful child process termination shared by `hex` and `ffmpeg`.
 *
 * Ensures stdin-owned helpers and transcoding workers never outlive plugin
 * reload, cancellation, or timeout budgets.
 */

import type { ChildProcess } from "node:child_process";
import { HEX_FORCE_KILL_GRACE_MS, HEX_SHUTDOWN_GRACE_MS } from "./constants.ts";

export interface StopChildOptions {
  readonly closeStdin?: boolean;
  readonly graceMs?: number;
  readonly forceKillMs?: number;
}

/**
 * Resolves once a child exits or after the bounded deadline elapses, avoiding
 * listener leaks on long-lived timers.
 */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once("exit", onExit);
  });
}

/**
 * Sends a signal to a child process while ignoring benign `ESRCH` races when
 * the process already terminated.
 */
function tryKill(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Process exited concurrently between the state check and kill delivery.
  }
}

/**
 * Stops a child process cleanly by closing stdin (when requested), escalating
 * to `SIGTERM`, and finally `SIGKILL` if the process refuses to exit in time.
 */
export async function stopChildProcess(
  child: ChildProcess,
  options: StopChildOptions = {},
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const graceMs = options.graceMs ?? HEX_SHUTDOWN_GRACE_MS;
  const forceKillMs = options.forceKillMs ?? HEX_FORCE_KILL_GRACE_MS;

  if (options.closeStdin && child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.end();
    } catch {
      // Pipe already closed.
    }
    if (await waitForExit(child, graceMs)) {
      return;
    }
  }

  tryKill(child, "SIGTERM");
  if (await waitForExit(child, graceMs)) {
    return;
  }

  tryKill(child, "SIGKILL");
  await waitForExit(child, forceKillMs);
}
