export const VERSION = '0.2.0';
export const PERMISSIONS = Object.freeze({ READ: 'read', WRITE: 'write', DELETE: 'delete' });
export const READ_ONLY_PERMISSIONS = Object.freeze([PERMISSIONS.READ]);
export const CONNECTION_STATE = Object.freeze({ DISCONNECTED: 'disconnected', CONNECTING: 'connecting', READY: 'ready', CLOSING: 'closing' });
export const TOOL = Object.freeze({
  MOUNTS: 'list_mounts', DIRECTORY: 'list_directory', STAT: 'stat_file', READ: 'read_file', TAIL: 'tail_file', SEARCH: 'search_files',
  WRITE: 'write_file', MKDIR: 'create_directory', MOVE: 'move_path', DELETE: 'delete_path', ARCHIVE: 'read_archive', EXTRACT: 'extract_archive'
});
export const MUTATING_TOOLS = new Set([TOOL.WRITE, TOOL.MKDIR, TOOL.MOVE, TOOL.DELETE, TOOL.EXTRACT]);
export const REASON = Object.freeze({
  READ: 'read_limit', RESULTS: 'result_limit', ENTRIES: 'entry_limit',
  SCAN: 'scan_bytes_limit', DEPTH: 'depth_limit', LINE: 'line_limit', CHANGED: 'file_changed',
  SKIPPED: 'skipped_error', OUTPUT: 'output_limit', TIME: 'time_limit', CONNECTION: 'connection_lost',
  TIME_ORDER: 'time_order', NO_TIMESTAMP: 'no_timestamp'
});
export const DEFAULTS = Object.freeze({
  followSymlinks: false,
  maxReadBytes: 4194304,
  maxWriteBytes: 16777216,
  maxSearchResults: 1000,
  maxScanBytes: 1073741824,
  maxSearchDepth: 16,
  maxDirectoryEntries: 10000,
  maxOperationEntries: 100000,
  maxArchiveBytes: 134217728,
  maxExtractBytes: 268435456,
  maxLineBytes: 1048576,
  connectionTimeoutMs: 10000,
  operationTimeoutMs: 60000,
  maxConcurrentOperations: 4
});
// Default response sizes target an agent context window; MCP clients commonly
// cap tool output near 25k tokens, so larger defaults get silently truncated.
export const RESPONSE = Object.freeze({
  READ_BYTES: 65536, TAIL_BYTES: 65536, TAIL_LINES: 100, MATCHES: 50, ENTRIES: 200,
  MATCH_TEXT: 512, RECORD_TEXT: 2048, TIMELINE_BUCKETS: 120
});
export const IO = Object.freeze({
  // Fallback when the SFTP layer does not report its negotiated read size.
  READ_CHUNK: 32768,
  MAX_READ_CHUNK: 261120,
  WRITE_CHUNK: 32768,
  // In-flight bytes per pipelined reader/writer; bounded by the SSH channel window.
  READ_WINDOW: 4194304,
  WRITE_WINDOW: 2097152,
  SCAN_BLOCK: 1048576,
  FILE_CONCURRENCY: 4,
  DIRECTORY_CONCURRENCY: 8,
  LSTAT_CONCURRENCY: 32,
  // READDIR requests kept in flight per directory handle.
  READDIR_PIPELINE: 8,
  BINARY_SNIFF: 8192,
  FINGERPRINT: 64,
  KEEPALIVE_MS: 10000,
  KEEPALIVE_COUNT: 3,
  DRAIN_MS: 2000
});
export const TIME = Object.freeze({
  // Records may appear up to this much earlier than a preceding record
  // (async appenders, several writers). Bisection and early stops rely on it.
  SKEW_MS: 60000,
  PROBE_BYTES: 65536,
  MAX_PROBE_BYTES: 1048576,
  SAMPLE_BYTES: 65536,
  SAMPLE_LINES: 2000,
  HEADER_LOOKBACK: 65536,
  // Leave this share of the operation deadline for an orderly partial result.
  SOFT_DEADLINE_RATIO: 0.85
});
export const LIMIT = Object.freeze({
  CONFIG: 1048576, KEY: 1048576, SSH_CONFIG: 262144, KNOWN_HOSTS: 4194304,
  PATH_BYTES: 4096,
  READ_BYTES: 16777216, WRITE_BYTES: 1073741824, SCAN_BYTES: 8589934592, ARCHIVE_BYTES: 1073741824, EXTRACT_BYTES: 2147483648,
  KEYWORD: 4096, KEYWORDS: 8, CURSOR: 8192,
  RESULT: 67108864, QUEUE: 64, TAIL_LINES: 100000, EXIT_MS: 2000
});
