/**
 * Shared mock catalog fixtures imported by both the loopback mock daemon and
 * smoke test assertions to keep test data single-sourced.
 */

import type { HexModelInfo } from "../src/hex-protocol.ts";

export const SAMPLE_HEX_MODELS: readonly HexModelInfo[] = [
  {
    id: "parakeet_unified_en",
    name: "Parakeet Unified English",
    installed: true,
    verified: true,
    managed: false,
    downloadBytes: 731_357_568,
    languages: ["en"],
    supportsLanguageDetection: false,
    source: "hex",
  },
  {
    id: "whisper_large_v3_turbo",
    name: "Whisper large-v3-turbo",
    installed: false,
    verified: false,
    managed: false,
    downloadBytes: 886_381_824,
    languages: ["*", "auto"],
    supportsLanguageDetection: true,
    source: "download",
  },
];
