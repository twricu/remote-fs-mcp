export function metadata(attrs, relative) {
  let type = 'file';
  if (attrs.isDirectory()) type = 'directory';
  let size = null;
  if (Number.isSafeInteger(attrs.size) && attrs.size >= 0) size = attrs.size;
  let mtime = null;
  if (Number.isFinite(attrs.mtime) && Math.abs(attrs.mtime * 1000) <= 8640000000000000) mtime = new Date(attrs.mtime * 1000).toISOString();
  return { path: relative, type, size, mtime };
}
export function newMeta() { return { truncated: false, reasons: [], bytesRead: 0, skipped: {} }; }
export function mark(meta, reason) { meta.truncated = true; if (!meta.reasons.includes(reason)) meta.reasons.push(reason); }
export function skip(meta, reason, count = 1) { meta.skipped[reason] = (meta.skipped[reason] ?? 0) + count; }
