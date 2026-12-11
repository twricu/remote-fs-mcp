import path from 'node:path';
import { CODE, FsError } from '../common/errors.js';
import { IO, REASON } from '../common/constants.js';
import { inspectPath, safeName } from '../security/path-policy.js';
import { matchesPattern } from '../logs/pattern.js';
import { metadata, newMeta, mark, skip } from './meta.js';

export function compareNames(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
export function entryType(attrs) {
  if (attrs.mode === undefined) return 'unknown';
  if (attrs.isSymbolicLink()) return 'symlink';
  if (attrs.isDirectory()) return 'directory';
  if (attrs.isFile()) return 'file';
  return 'special';
}

// Reads a whole directory. Entry types come from READDIR attributes (lstat
// semantics on OpenSSH), so listing needs no per-entry round trips. Callers
// still verify the full path before opening or descending into an entry.
// READDIR requests are pipelined: a server answers them in turn with the
// next batch and then end-of-directory, so a large directory costs a few round
// trips instead of one per batch. Batch order does not matter (names are
// sorted afterwards).
export async function readDirectory(io, absolute, { maxEntries, budget, meta }) {
  const handle = await io.open(absolute, true);
  const entries = [];
  let truncated = false;
  const request = () => {
    const pending = io.call('readdir', handle, { full: true });
    pending.catch(() => {});
    return pending;
  };
  try {
    const queue = [];
    for (let index = 0; index < IO.READDIR_PIPELINE; index++) queue.push(request());
    let done = false;
    while (queue.length) {
      const batch = await queue.shift();
      if (done) continue;
      if (batch === false) { done = true; continue; }
      if (!Array.isArray(batch) || !batch.length) throw new FsError(CODE.REMOTE_ERROR);
      for (const entry of batch) {
        if (entry.filename === '.' || entry.filename === '..') continue;
        if (entries.length >= maxEntries) { truncated = true; break; }
        if (budget && ++budget.entries > budget.maximum) { budget.exceeded = true; truncated = true; break; }
        if (!safeName(entry.filename)) { if (meta) skip(meta, 'invalidName'); continue; }
        entries.push({ name: entry.filename, attrs: entry.attrs });
      }
      if (truncated) done = true;
      else queue.push(request());
    }
  } finally { await io.closeHandle(handle); }
  // Servers that omit the type in READDIR attributes get an explicit lstat.
  const unknown = entries.filter((entry) => entryType(entry.attrs) === 'unknown');
  for (let index = 0; index < unknown.length; index += IO.LSTAT_CONCURRENCY) {
    await Promise.all(unknown.slice(index, index + IO.LSTAT_CONCURRENCY).map(async (entry) => {
      try { entry.attrs = await io.call('lstat', path.posix.join(absolute, entry.name)); }
      catch (error) { if (error.code !== CODE.NOT_FOUND) throw error; entry.gone = true; }
    }));
  }
  entries.sort((a, b) => compareNames(a.name, b.name));
  return { entries: entries.filter((entry) => !entry.gone), truncated };
}

// Names sort ascending by default; mtime and size newest/largest first.
function sorter(sort, order) {
  let direction = 1;
  if (order === 'desc' || (order === undefined && sort !== 'name')) direction = -1;
  return (a, b) => {
    let result = 0;
    if (sort === 'mtime') result = compareNames(a.mtime ?? '', b.mtime ?? '');
    else if (sort === 'size') result = (a.size ?? -1) - (b.size ?? -1);
    if (result === 0) result = compareNames(a.path, b.path);
    return result * direction;
  };
}

export async function listDirectory(io, absolute, args, security) {
  const meta = newMeta();
  const recursive = args.recursive;
  let maxDepth = 0;
  if (recursive) maxDepth = args.maxDepth;
  const budget = { entries: 0, maximum: security.maxOperationEntries, exceeded: false };
  const collected = [];
  let queue = [{ absolute, relative: args.path, depth: 0 }];
  while (queue.length) {
    const level = queue;
    queue = [];
    for (let index = 0; index < level.length; index += IO.DIRECTORY_CONCURRENCY) {
      const batch = level.slice(index, index + IO.DIRECTORY_CONCURRENCY);
      const listings = await Promise.all(batch.map(async (directory) => {
        if (directory.depth > 0) {
          try { await inspectPath(io, directory.absolute, 'directory'); }
          catch (error) {
            if ([CODE.SYMLINK_DENIED, CODE.NOT_DIRECTORY, CODE.NOT_FOUND, CODE.PERMISSION_DENIED].includes(error.code)) { skip(meta, 'unavailable'); return null; }
            throw error;
          }
        }
        try { return { directory, listing: await readDirectory(io, directory.absolute, { maxEntries: security.maxDirectoryEntries, budget: recursive ? budget : null, meta }) }; }
        catch (error) {
          if (directory.depth > 0 && [CODE.NOT_FOUND, CODE.PERMISSION_DENIED].includes(error.code)) { skip(meta, 'unavailable'); mark(meta, REASON.SKIPPED); return null; }
          throw error;
        }
      }));
      for (const item of listings) {
        if (!item) continue;
        if (item.listing.truncated) mark(meta, REASON.ENTRIES);
        for (const entry of item.listing.entries) {
          const type = entryType(entry.attrs);
          const relative = path.posix.join(item.directory.relative, entry.name);
          if (type === 'symlink') { skip(meta, 'symlink'); continue; }
          if (type === 'special' || type === 'unknown') { skip(meta, 'special'); continue; }
          if (type === 'directory') {
            if (item.directory.depth < maxDepth) queue.push({ absolute: path.posix.join(item.directory.absolute, entry.name), relative, depth: item.directory.depth + 1 });
            else if (recursive) mark(meta, REASON.DEPTH);
          }
          if (args.type !== 'any' && args.type !== type) continue;
          if (!matchesPattern(entry.name, args.pattern)) continue;
          collected.push(metadata(entry.attrs, relative));
        }
      }
    }
    if (budget.exceeded) { mark(meta, REASON.ENTRIES); break; }
  }
  collected.sort(sorter(args.sort, args.order));
  const entries = collected.slice(args.offset, args.offset + args.limit);
  let nextOffset = null;
  if (args.offset + entries.length < collected.length) { nextOffset = args.offset + entries.length; mark(meta, REASON.RESULTS); }
  return { data: { path: args.path, total: collected.length, nextOffset, entries }, meta };
}
