/**
 * Bounded graceful child process termination shared by `hex` and `ffmpeg`.
 *
 * Handles failed spawns where `child.pid` is unset without stalling on exit
 * timers, ensuring child helpers never outlive reload, cancel, or timeout.
 */

import type { ChildProcess } from "node:child_process";
import { HEX_FORCE_KILL_GRACE_MS, HEX_SHUTDOWN_GRACE_MS } from "./constants.ts";

export interface StopChildOptions {
  readonly closeStdin?: boolean;
  readonly graceMs?: number;
  readonly forceKillMs?: number;
}

/**
 * Returns true when a child process failed to obtain a PID or has already
 * exited by status code or signal.
 */
function hasExited(child: ChildProcess): boolean {
  return (
    child.pid === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  );
}

/**
 * Resolves once a child terminates or fails to spawn, or after the bounded
 * deadline elapses, detaching listeners on every path.
 */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      child.off("exit", done);
      child.off("error", done);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", done);
      child.off("error", done);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once("exit", done);
    child.once("error", done);
  });
}

/**
 * Sends a signal to a child process while ignoring benign `ESRCH` races when
 * the process already exited.
 */
function tryKill(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // Process exited concurrently between state check and signal delivery.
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
  if (hasExited(child)) {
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
