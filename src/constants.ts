/**
 * Shared immutable constants for the Hex Voice bb plugin.
 *
 * Centralizes identifiers, executable probe paths, media allowlists, size caps,
 * and timeout budgets so no module hardcodes operational limits inline.
 */

export const PLUGIN_ID = "hex-voice";
export const AI_SERVICE_ID = "hex";
export const AI_SERVICE_DISPLAY_NAME = "Hex";
export const CLI_COMMAND_NAME = "hex-voice";
export const PREWARM_SERVICE_NAME = "prewarm";

export const AUTO_SETTING = "auto";
export const HEX_API_VERSION = "2";
export const HEX_EMBEDDED_ARGS = ["service", "--embedded"] as const;
export const HEX_LOOPBACK_HOST = "127.0.0.1";
export const HEX_HTTP_PROTOCOL = "http:";
export const HEX_DEFAULT_LANGUAGE = "en";
export const HEX_COMMAND_NAME = "hex";
export const FFMPEG_COMMAND_NAME = "ffmpeg";
export const MIN_PORT = 1;
export const MAX_PORT = 65_535;

export const DEFAULT_HEX_CANDIDATES = [
  "/Applications/Hex.app/Contents/MacOS/hex",
  "/opt/homebrew/bin/hex",
  "/usr/local/bin/hex",
] as const;

export const DEFAULT_FFMPEG_CANDIDATES = [
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/usr/bin/ffmpeg",
] as const;

export const MAX_AUDIO_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_TRANSCODED_WAV_BYTES = 128 * 1024 * 1024;
export const MAX_HEX_HANDSHAKE_LINE_BYTES = 16 * 1024;
export const MAX_HEX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_HEX_SETTINGS_BYTES = 512 * 1024;
export const MAX_STDERR_BYTES = 4 * 1024;
export const MAX_FFMPEG_ERROR_CHARS = 200;
export const MAX_SETTING_PATH_LENGTH = 1024;

export const HEX_STARTUP_TIMEOUT_MS = 10_000;
export const HEX_HEALTH_TIMEOUT_MS = 3_000;
export const HEX_MODELS_TIMEOUT_MS = 5_000;
export const HEX_PREPARE_TIMEOUT_MS = 60_000;
export const HEX_TRANSCRIBE_TIMEOUT_MS = 60_000;
export const HEX_SHUTDOWN_GRACE_MS = 3_000;
export const HEX_FORCE_KILL_GRACE_MS = 1_500;
export const FFMPEG_TIMEOUT_MS = 30_000;

export const FFMPEG_SAMPLE_RATE = "16000";
export const FFMPEG_CHANNELS = "1";
export const FFMPEG_CODEC = "pcm_s16le";
export const FFMPEG_OUTPUT_FORMAT = "wav";
export const FFMPEG_PROTOCOL_WHITELIST = "file";
export const FFMPEG_FORMAT_WHITELIST =
  "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,mp3,wav,flac,aac";
export const WAV_MIME_TYPE = "audio/wav";
export const WAV_HEADER_MIN_BYTES = 44;

export const TEMP_DIR_PREFIX = "bb-hex-voice-";
export const TEMP_DIR_MODE = 0o700;
export const TEMP_FILE_MODE = 0o600;

export const GENERIC_BINARY_MIME = "application/octet-stream";

export const AUDIO_EXTENSION_BY_MIME: ReadonlyMap<string, string> = new Map([
  ["audio/webm", "webm"],
  ["video/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/mp4", "mp4"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/aac", "aac"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
]);

export const ALLOWED_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  "webm",
  "ogg",
  "oga",
  "opus",
  "mp4",
  "m4a",
  "aac",
  "mp3",
  "wav",
  "flac",
]);

export const HEX_MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const HEX_LANGUAGE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/;
export const CONTROL_CHAR_PATTERN = /[\p{Cc}]/gu;
export const WHITESPACE_OR_CONTROL_PATTERN = /[\s\p{Cc}]/u;
export const ANSI_ESCAPE_PATTERN = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);
