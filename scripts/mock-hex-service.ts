/**
 * Minimal loopback mock of `hex service --embedded` for automated smoke tests.
 *
 * Implements Hex local API v2 (`ready` handshake on stdout, bearer-token auth,
 * `/health`, `/models`, SSE `/models/:id/prepare`, `/transcriptions`, and clean
 * stdin-EOF shutdown) with an optional deterministic slow-request marker for
 * cancellation-recycling assertions.
 */

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { SAMPLE_HEX_MODELS } from "./smoke-fixtures.ts";

const MOCK_VERSION = "3.4.0-mock";
const MOCK_API_VERSION = "2";
const SLOW_TRANSCRIBE_DELAY_MS = 10_000;
const LOOPBACK_HOST = "127.0.0.1";
const BEARER_TOKEN = randomBytes(24).toString("hex");
const SLOW_MARKER_INDEX = process.argv.indexOf("--slow-marker");
const SLOW_MARKER_PATH =
  SLOW_MARKER_INDEX >= 0 ? (process.argv[SLOW_MARKER_INDEX + 1] ?? null) : null;
let slowTriggered = false;

/**
 * Buffers an incoming HTTP request body so `/transcriptions` can verify real
 * RIFF/WAVE bytes arrived over loopback.
 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}

/**
 * Sends a JSON response with explicit status and content type.
 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/**
 * Handles `POST /transcriptions`, validating RIFF WAV bytes and optionally
 * writing a marker file and pausing once so smoke tests can cancel
 * deterministically while inference is in flight.
 */
async function handleTranscription(
  req: IncomingMessage,
  res: ServerResponse,
  parsed: URL,
): Promise<void> {
  const body = await readBody(req);
  const model = parsed.searchParams.get("model") ?? "unknown";
  const language = parsed.searchParams.get("language") ?? "unknown";
  if (SLOW_MARKER_PATH !== null && !slowTriggered) {
    slowTriggered = true;
    writeFileSync(SLOW_MARKER_PATH, String(process.pid), "utf8");
    await new Promise((resolve) =>
      setTimeout(resolve, SLOW_TRANSCRIBE_DELAY_MS),
    );
  }
  const hasRiff =
    body.byteLength >= 44 && body.subarray(0, 4).toString("ascii") === "RIFF";
  if (!hasRiff) {
    sendJson(res, 400, { code: "invalid_audio", message: "expected WAV" });
    return;
  }
  sendJson(res, 200, {
    transcript: `mock:${model}:${language}:${body.byteLength}`,
    durationMs: 1200,
  });
}

/**
 * Handles one authenticated request matching Hex's embedded local API v2 routes.
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.headers.authorization !== `Bearer ${BEARER_TOKEN}`) {
    sendJson(res, 401, { code: "unauthorized", message: "missing token" });
    return;
  }
  const parsed = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
  if (req.method === "GET" && parsed.pathname === "/health") {
    sendJson(res, 200, { version: MOCK_VERSION, apiVersion: MOCK_API_VERSION });
    return;
  }
  if (req.method === "GET" && parsed.pathname === "/models") {
    sendJson(res, 200, SAMPLE_HEX_MODELS);
    return;
  }
  if (
    req.method === "POST" &&
    parsed.pathname === "/models/parakeet_unified_en/prepare"
  ) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"loading"}\n\ndata: {"type":"ok"}\n\n');
    res.end();
    return;
  }
  if (req.method === "POST" && parsed.pathname === "/transcriptions") {
    await handleTranscription(req, res, parsed);
    return;
  }
  sendJson(res, 404, { code: "not_found", message: "unknown route" });
}

const server = createServer((req, res) => {
  void handleRequest(req, res);
});

server.listen(0, LOOPBACK_HOST, () => {
  const address = server.address() as AddressInfo;
  const ready = {
    type: "ready",
    url: `http://${LOOPBACK_HOST}:${address.port}`,
    token: BEARER_TOKEN,
    apiVersion: MOCK_API_VERSION,
    pid: process.pid,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
};

process.stdin.resume();
process.stdin.once("end", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
