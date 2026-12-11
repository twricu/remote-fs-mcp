import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { CODE, fail } from '../common/errors.js';
import { IO, LIMIT, REASON, RESPONSE, TIME } from '../common/constants.js';
import { inspectPath, resolvePath } from '../security/path-policy.js';
import { matchesPattern } from '../logs/pattern.js';
import { compileQuery } from '../logs/query.js';
import { FileScanner, SKIP, fingerprint } from '../logs/scanner.js';
import { looksBinary } from '../logs/text.js';
import { FORMATS, compareTime, detectFormat, deserializeTime, formatTime, parseQueryTime, serializeTime } from '../logs/time.js';
import { archiveFormat, loadArchive } from './archive.js';
import { compareNames, entryType, readDirectory } from './list.js';
import { mark, newMeta, skip } from './meta.js';
import { detectGzip, openFile, timeContext } from './read.js';
import { Budget, gunzip, readAll, readRange } from './reader.js';
import { firstHeaderIn, outlineTimes, seekSince } from './seek.js';

const ORIGIN = Object.freeze({ offset: 0, line: 1, time: null, previous: Buffer.alloc(0), skip: 0 });

// ---- cursor -----------------------------------------------------------------
// A stateless resume point: the file (in sorted depth-first order), the offset
// of the next unscanned line or record, and a fingerprint of the bytes before
// it, so a file that was rotated or truncated in between is detected.
function queryKey(args) {
  const fields = [args.serverId, args.mountId, args.path, args.keywords, args.match, args.exclude, args.caseSensitive, args.filePattern ?? null, args.maxDepth, args.since ?? null, args.until ?? null, args.unit, args.output, args.includeArchives];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 16);
}
// These optional hints let a live server reuse its classification and credit
// bytes already scanned. After a restart they are recomputed normally.
const hintKey = randomBytes(32);
function hintTag(value) {
  const fields = [value.q, value.p, value.o, value.f, value.r, value.h];
  return createHmac('sha256', hintKey).update(JSON.stringify(fields)).digest('base64url');
}
function encodeCursor(args, task, position) {
  let print = position.fingerprint;
  let length = position.length;
  if (position.previous) { print = fingerprint(position.previous); length = position.previous.length; }
  const value = { v: 1, q: queryKey(args), p: task.relative, o: position.offset, l: position.line, t: serializeTime(position.time), f: print, n: length, k: position.skip ?? 0 };
  if (position.replay) value.r = position.replay;
  if (position.formatId !== undefined) value.h = position.formatId;
  if (value.r !== undefined || value.h !== undefined) value.tag = hintTag(value);
  if (position.after) value.after = true;
  if (task.entry) value.e = task.entry;
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
function decodeCursor(args, cursor) {
  let value;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch (_error) { fail(CODE.INVALID_ARGUMENT, 'cursor'); }
  const valid = value !== null && typeof value === 'object' && value.v === 1 && value.q === queryKey(args) && typeof value.p === 'string'
    && Number.isSafeInteger(value.o) && value.o >= 0 && (value.l === null || (Number.isSafeInteger(value.l) && value.l >= 1))
    && typeof value.f === 'string' && /^[0-9a-f]{16}$/u.test(value.f) && Number.isInteger(value.n) && value.n >= 0 && value.n <= IO.FINGERPRINT
    && value.n <= value.o && Number.isInteger(value.k) && value.k >= 0 && value.k <= (SKIP.LINE | SKIP.RECORD)
    && (value.after === undefined || value.after === true)
    && (value.r === undefined || (Number.isSafeInteger(value.r) && value.r >= 0 && value.r <= 2 * LIMIT.READ_BYTES + TIME.SAMPLE_BYTES))
    && (value.h === undefined || value.h === null || FORMATS.some((format) => format.id === value.h))
    && (value.e === undefined || typeof value.e === 'string') && (value.t === null || deserializeTime(value.t) !== null);
  if (!valid) fail(CODE.INVALID_ARGUMENT, 'cursor');
  // The path is validated like any tool path and must lie under the search root.
  try { resolvePath('/root', value.p); } catch (_error) { fail(CODE.INVALID_ARGUMENT, 'cursor'); }
  const inside = args.path === '.' || value.p === args.path || value.p.startsWith(`${args.path}/`);
  if (!inside) fail(CODE.INVALID_ARGUMENT, 'cursor');
  const trustedHint = value.tag !== undefined && value.tag === hintTag(value);
  let replay = 0;
  let formatId;
  if (trustedHint) { replay = value.r ?? 0; formatId = value.h; }
  return { path: value.p, after: value.after === true, replay, formatId, entry: value.e, offset: value.o, line: value.l, time: deserializeTime(value.t), fingerprint: value.f, length: value.n, skip: value.k };
}
function segments(value) {
  if (value === '.') return [];
  return value.split('/');
}
// Position of `candidate` relative to the cursor path in depth-first order.
function relation(candidate, cursorPath) {
  const a = segments(candidate);
  const b = segments(cursorPath);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = compareNames(a[index], b[index]);
    if (order < 0) return 'before';
    if (order > 0) return 'after';
  }
  if (a.length === b.length) return 'equal';
  if (a.length < b.length) return 'ancestor';
  return 'after';
}

// ---- task discovery ---------------------------------------------------------
function isMemberArchive(name) {
  const format = archiveFormat(name);
  return format === 'tar' || format === 'tar.gz' || format === 'zip';
}
function skippable(error) {
  return [CODE.SYMLINK_DENIED, CODE.NOT_REGULAR_FILE, CODE.NOT_DIRECTORY, CODE.NOT_FOUND, CODE.PERMISSION_DENIED].includes(error.code);
}
function skipError(meta, error) {
  if (error.code === CODE.SYMLINK_DENIED) skip(meta, 'symlink');
  else if (error.code === CODE.NOT_REGULAR_FILE || error.code === CODE.NOT_DIRECTORY) skip(meta, 'special');
  else { skip(meta, 'unavailable'); mark(meta, REASON.SKIPPED); }
}
async function* walk(io, absolute, relative, depth, context) {
  const { args, security, meta, cursor } = context;
  const listing = await readDirectory(io, absolute, { maxEntries: security.maxDirectoryEntries, budget: context.entries, meta });
  if (listing.truncated) mark(meta, REASON.ENTRIES);
  for (const entry of listing.entries) {
    if (context.stopped) return;
    const childRelative = path.posix.join(relative, entry.name);
    const childAbsolute = path.posix.join(absolute, entry.name);
    let position = 'after';
    if (cursor) position = relation(childRelative, cursor.path);
    if (position === 'before' || (position === 'equal' && cursor.after)) continue;
    const type = entryType(entry.attrs);
    if (type === 'symlink') { skip(meta, 'symlink'); continue; }
    if (type === 'special' || type === 'unknown') { skip(meta, 'special'); continue; }
    if (type === 'directory') {
      if (depth >= args.maxDepth) { mark(meta, REASON.DEPTH); continue; }
      // All earlier siblings have been enumerated. If opening/listing this
      // directory stalls, retry here without walking filtered subtrees again.
      if (position === 'after') context.nextDirectory = childRelative;
      try {
        await inspectPath(io, childAbsolute, 'directory');
        yield* walk(io, childAbsolute, childRelative, depth + 1, context);
      } catch (error) {
        if (!skippable(error)) throw error;
        skipError(meta, error);
      }
      continue;
    }
    if (position === 'ancestor' || !matchesPattern(entry.name, args.filePattern)) continue;
    if (isMemberArchive(entry.name) && !args.includeArchives) continue;
    let resume = null;
    if (position === 'equal') resume = cursor;
    yield { absolute: childAbsolute, relative: childRelative, resume };
  }
}

// ---- one file ---------------------------------------------------------------
function newOutcome(task) {
  let resume = ORIGIN;
  if (task.resume) resume = task.resume;
  return { task, entry: task.resume?.entry, matches: [], count: 0, timeline: new Map(), skipped: [], reasons: new Set(), done: false, resume, scanBytes: 0, probes: 0, pruned: false };
}
function scannerFor(context, outcome, format, reference, start, ordered = true) {
  const { query, args, security } = context;
  const options = {
    query, format, timeContext: reference, unit: args.unit, since: context.since, until: context.until,
    maxLineBytes: security.maxLineBytes, earlyStop: ordered, offset: start.offset, line: start.line, lastTime: start.time, previous: start.previous, skip: start.skip
  };
  if (args.output === 'count') {
    options.count = (time) => {
      outcome.count++;
      if (!time) return;
      const key = formatTime(time, 'minute');
      outcome.timeline.set(key, (outcome.timeline.get(key) ?? 0) + 1);
    };
  } else options.emit = (match) => { outcome.matches.push(match); return outcome.matches.length < args.maxResults; };
  const scanner = new FileScanner(options);
  outcome.scanner = scanner;
  return scanner;
}
function noTime(context, format) { return (context.since || context.until) && !format; }
// Feeds chunks to the scanner; returns false when stopped early by request.
// A deadline stop waits until the resume point has advanced, so every page
// of a paged scan makes progress even inside a line longer than one chunk.
async function drive(context, outcome, scanner, chunks) {
  const origin = scanner.base;
  for await (const chunk of chunks) {
    outcome.scanBytes += chunk.length;
    scanner.push(chunk);
    if (scanner.stopped) return true;
    if (scanner.base > origin && context.shouldStop()) return false;
  }
  return true;
}
function finishScan(outcome, scanner, eof) {
  scanner.finish(eof);
  if (scanner.unordered) outcome.reasons.add(REASON.TIME_ORDER);
  if (scanner.longLines) { outcome.skipped.push(['longLine', scanner.longLines]); outcome.reasons.add(REASON.LINE); }
  outcome.resume = scanner.resume;
  outcome.done = eof || scanner.reachedUntil;
}

async function scanPlain(io, context, outcome, handle, size, attrs) {
  const { since, until } = context;
  const reference = timeContext(attrs);
  let start = ORIGIN;
  const resume = outcome.task.resume;
  if (resume?.offset > 0) {
    const previous = await readAll(io, handle, resume.offset - resume.length, resume.offset);
    if (resume.offset <= size && previous.length === resume.length && fingerprint(previous) === resume.fingerprint) start = { ...resume, previous };
    else outcome.reasons.add(REASON.CHANGED);
  } else if (resume) start = resume;

  // A page may end inside the initial format sample or an unfinished record.
  // Reconstruct only that prefix. New bytes consume this page's scan budget.
  let head;
  let newHeadBytes = 0;
  let format;
  if (start.formatId === undefined) {
    const wanted = Math.min(size, TIME.SAMPLE_BYTES);
    const paid = Math.min(wanted, start.offset + (start.replay ?? 0));
    newHeadBytes = context.budget.take(wanted - paid);
    const length = paid + newHeadBytes;
    head = await readAll(io, handle, 0, length);
    if (length < wanted) {
      context.budgetHit = true;
      outcome.scanBytes += newHeadBytes;
      outcome.resume = { ...start, replay: head.length };
      return;
    }
    if (looksBinary(head)) { outcome.skipped.push('binary'); outcome.done = true; return; }
    format = detectFormat(head, reference);
    if (noTime(context, format)) { outcome.skipped.push('noTimestamp'); outcome.reasons.add(REASON.NO_TIMESTAMP); outcome.done = true; return; }
  } else format = FORMATS.find((item) => item.id === start.formatId) ?? null;
  let ordered = true;
  if (format && (since || until) && size > TIME.SAMPLE_BYTES) {
    // Sampled header times decide whether time pruning and bisection are
    // trustworthy for this file (one concurrent round of probes).
    const outline = await outlineTimes(io, handle, size, format, reference, head ?? await readAll(io, handle, 0, TIME.SAMPLE_BYTES));
    outcome.probes += outline.probes;
    ordered = outline.ordered;
    if (ordered && start.offset === 0) {
      // Whole files outside the window are skipped; otherwise bisect to its start.
      if (until && outline.first && compareTime(outline.first.time, until) > TIME.SKEW_MS) { outcome.done = true; outcome.pruned = true; return; }
      if (since && outline.last && compareTime(outline.last.time, since) < -TIME.SKEW_MS) { outcome.done = true; outcome.pruned = true; return; }
      if (since) {
        const seek = await seekSince(io, handle, size, format, reference, since, TIME.SKEW_MS, outline.samples);
        outcome.probes += seek.probes;
        ordered = seek.ordered;
        if (ordered && seek.offset > 0) start = { offset: seek.offset, line: null, time: null, previous: Buffer.alloc(0), skip: 0 };
      }
    }
    if (!ordered) outcome.reasons.add(REASON.TIME_ORDER);
  }
  const scanner = scannerFor(context, outcome, format, reference, start, ordered);
  const state = {};
  let from = start.offset;
  if (from === 0 && head) {
    outcome.scanBytes += newHeadBytes;
    scanner.push(head);
    from = head.length;
  }
  const replayEnd = Math.min(size, start.offset + (start.replay ?? 0));
  if (!scanner.stopped && replayEnd > from) {
    scanner.push(await readAll(io, handle, from, replayEnd));
    from = replayEnd;
  }
  outcome.resume = scanner.resume;
  let complete = scanner.stopped;
  if (!scanner.stopped) complete = await drive(context, outcome, scanner, readRange(io, handle, from, size, { budget: context.budget, state }));
  if (state.budgetLimited) { complete = false; context.budgetHit = true; }
  finishScan(outcome, scanner, complete && !scanner.stopped);
  outcome.resume.replay = scanner.carry.length;
  outcome.resume.formatId = format?.id ?? null;
  for (const match of outcome.matches) match.next.formatId = outcome.resume.formatId;
}

// gzip has no random access: decompress from the start, skip to a resume
// offset, and rely on the until early stop. Decompressed bytes use the budget.
async function scanGzip(io, context, outcome, handle, size, attrs) {
  const resume = outcome.task.resume;
  const stream = gunzip(readRange(io, handle, 0, size), io.operation);
  let state = 'head';
  let position = 0;
  let previous = Buffer.alloc(0);
  let format = null;
  let scanner = null;
  const reference = timeContext(attrs);
  let skipTo = 0;
  if (resume) skipTo = resume.offset;
  const sampleTarget = Math.min(TIME.SAMPLE_BYTES, Math.max(IO.BINARY_SNIFF, context.security.maxScanBytes));
  const head = [];
  let headLength = 0;
  const begin = () => {
    const sample = Buffer.concat(head, headLength);
    if (looksBinary(sample)) { outcome.skipped.push('binary'); return false; }
    format = detectFormat(sample.subarray(0, TIME.SAMPLE_BYTES), reference);
    if (noTime(context, format)) { outcome.skipped.push('noTimestamp'); outcome.reasons.add(REASON.NO_TIMESTAMP); return false; }
    if (format && context.until && !resume) {
      const first = firstHeaderIn(sample, format, reference);
      if (first && compareTime(first.time, context.until) > TIME.SKEW_MS) { outcome.pruned = true; return false; }
    }
    return true;
  };
  // Hands bytes to the scanner, discarding everything before skipTo.
  const feed = (bytes) => {
    let rest = bytes;
    if (position < skipTo) {
      const cut = Math.min(rest.length, skipTo - position);
      previous = Buffer.concat([previous, rest.subarray(0, cut)]).subarray(-IO.FINGERPRINT);
      position += cut;
      rest = rest.subarray(cut);
      if (position < skipTo) return true;
      const expected = previous.subarray(Math.max(0, previous.length - resume.length));
      if (expected.length !== resume.length || fingerprint(expected) !== resume.fingerprint) return false;
      scanner = scannerFor(context, outcome, format, reference, { offset: resume.offset, line: resume.line, time: resume.time, previous: Buffer.from(expected), skip: resume.skip });
    }
    if (!scanner) scanner = scannerFor(context, outcome, format, reference, ORIGIN);
    position += rest.length;
    outcome.scanBytes += rest.length;
    if (rest.length) scanner.push(rest);
    return true;
  };
  let complete = true;
  let changed = false;
  let expanded = 0;
  try {
    for await (const chunk of stream) {
      const length = context.budget.take(chunk.length);
      expanded += length;
      if (length < chunk.length) { context.budgetHit = true; complete = false; }
      const bytes = chunk.subarray(0, length);
      if (state === 'head') {
        head.push(bytes); headLength += bytes.length;
        if (headLength < sampleTarget) {
          if (!complete) break;
          continue;
        }
        if (!begin()) { outcome.done = true; return; }
        state = 'body';
        for (const part of head.splice(0)) { if (!feed(part)) { changed = true; break; } }
      } else if (!feed(bytes)) changed = true;
      if (changed || !complete || scanner?.stopped) break;
      if (scanner && scanner.base > skipTo && context.shouldStop()) { complete = false; break; }
    }
    if (state === 'head' && complete) {
      if (!begin()) { outcome.done = true; return; }
      for (const part of head.splice(0)) { if (!feed(part)) { changed = true; break; } }
    }
  } finally { await stream.return(); }
  // A resume offset beyond the end means the file was replaced or truncated.
  if (complete && !changed && position < skipTo) changed = true;
  if (changed) { outcome.reasons.add(REASON.CHANGED); outcome.restart = true; return; }
  if (!scanner) scanner = scannerFor(context, outcome, format, reference, ORIGIN);
  finishScan(outcome, scanner, complete && !scanner.stopped && position >= skipTo);
  // Every gzip page replays the stream from byte zero. Once a full call's
  // expansion allowance is consumed, a fresh page cannot get any farther.
  if (!complete && expanded === context.security.maxScanBytes && context.budgetHit && !scanner.stopped) {
    outcome.skipped.push('gzipScanLimit');
    outcome.reasons.add(REASON.SCAN);
    outcome.done = true;
  } else if (!scanner.base && resume && !outcome.done) outcome.resume = resume;
}

async function scanArchive(io, context, outcome) {
  const { security } = context;
  try {
    const archive = await loadArchive(io, outcome.task.absolute, outcome.task.relative, security, { content: true, processingBudget: context.budget.remaining });
    context.budget.take(archive.bytesRead + archive.expandedBytes);
    outcome.scanBytes += archive.bytesRead + archive.expandedBytes;
    const resume = outcome.task.resume;
    let skipping = Boolean(resume?.entry);
    for (const entry of archive.entries) {
      if (entry.type !== 'file') continue;
      let start = ORIGIN;
      if (skipping) {
        if (entry.name !== resume.entry) continue;
        skipping = false;
        const previous = entry.content.subarray(Math.max(0, resume.offset - resume.length), resume.offset);
        if (resume.offset <= entry.content.length && previous.length === resume.length && fingerprint(previous) === resume.fingerprint) {
          start = { offset: resume.offset, line: resume.line, time: resume.time, previous: Buffer.from(previous), skip: resume.skip };
        } else outcome.reasons.add(REASON.CHANGED);
      }
      if (looksBinary(entry.content)) { outcome.skipped.push('binary'); continue; }
      const format = detectFormat(entry.content.subarray(0, TIME.SAMPLE_BYTES), {});
      if (noTime(context, format)) { outcome.skipped.push('noTimestamp'); continue; }
      const before = outcome.matches.length;
      const scanner = scannerFor(context, outcome, format, {}, start);
      scanner.push(entry.content.subarray(start.offset));
      scanner.finish(!scanner.stopped);
      if (scanner.longLines) { outcome.skipped.push(['longLine', scanner.longLines]); outcome.reasons.add(REASON.LINE); }
      for (const match of outcome.matches.slice(before)) match.entry = entry.name;
      if (scanner.stopped && !scanner.reachedUntil) { outcome.entry = entry.name; return; }
    }
    // The cursor named a member that no longer exists.
    if (skipping) outcome.reasons.add(REASON.CHANGED);
    outcome.done = true;
  } catch (error) {
    if (![CODE.LIMIT_EXCEEDED, CODE.INVALID_ARCHIVE, CODE.UNSUPPORTED_ARCHIVE].includes(error.code)) throw error;
    if (error.code === CODE.LIMIT_EXCEEDED) outcome.skipped.push('archiveLimit');
    else outcome.skipped.push('archive');
    outcome.reasons.add(REASON.SKIPPED);
    outcome.done = true;
  }
}
async function scanTask(io, context, task) {
  const outcome = newOutcome(task);
  if (context.stopped) return outcome;
  try {
    await inspectPath(io, task.absolute, 'file');
    if (isMemberArchive(task.relative)) { await scanArchive(io, context, outcome); return outcome; }
    const { handle, size, attrs } = await openFile(io, task.absolute);
    try {
      if (await detectGzip(io, handle, size, task.relative)) {
        await scanGzip(io, context, outcome, handle, size, attrs);
        if (outcome.restart) {
          // The file changed since the cursor was issued; rescan it from the start.
          Object.assign(outcome, { restart: false, task: { ...task, resume: null }, matches: [], count: 0, timeline: new Map(), resume: ORIGIN });
          await scanGzip(io, context, outcome, handle, size, attrs);
        }
      } else await scanPlain(io, context, outcome, handle, size, attrs);
    } finally { await io.closeHandle(handle); }
  } catch (error) {
    if (error.code === CODE.TIMEOUT && io.operation.signal.aborted) {
      if (!outcome.done && outcome.scanner) finishScan(outcome, outcome.scanner, false);
      return outcome;
    }
    if (error.connectionLost) { outcome.lost = true; if (outcome.scanner) outcome.resume = outcome.scanner.resume; return outcome; }
    if (context.directory && error.code === CODE.INVALID_ARCHIVE) {
      outcome.matches = [];
      outcome.count = 0;
      outcome.timeline.clear();
      outcome.skipped.push('archive');
      outcome.reasons.add(REASON.SKIPPED);
      outcome.done = true;
      return outcome;
    }
    if (!skippable(error)) throw error;
    outcome.skippedError = error;
    outcome.done = true;
  }
  return outcome;
}

// ---- orchestration ----------------------------------------------------------
function publicMatch(match) {
  const value = { path: match.path };
  if (match.entry) value.entry = match.entry;
  value.line = match.line;
  value.offset = match.offset;
  if (match.time) value.time = formatTime(match.time);
  if (match.lines !== undefined) value.lines = match.lines;
  if (match.invalid) value.invalidUtf8 = true;
  value.text = match.text;
  return value;
}
const BUCKETS = [1, 5, 10, 15, 30, 60, 120, 360, 720, 1440];
const minuteOf = (key) => Date.parse(`${key.replace(' ', 'T')}:00Z`);
function buildTimeline(minutes) {
  if (!minutes.size) return { bucketMinutes: null, buckets: [] };
  const keys = [...minutes.keys()].sort(compareNames);
  const span = (minuteOf(keys.at(-1)) - minuteOf(keys[0])) / 60000;
  let size = BUCKETS.at(-1);
  for (const candidate of BUCKETS) { if (span / candidate < RESPONSE.TIMELINE_BUCKETS) { size = candidate; break; } }
  const buckets = new Map();
  for (const [key, count] of minutes) {
    const start = Math.floor(minuteOf(key) / (size * 60000)) * size * 60000;
    const label = formatTime({ wall: start, offset: null }, 'minute');
    buckets.set(label, (buckets.get(label) ?? 0) + count);
  }
  return { bucketMinutes: size, buckets: [...buckets].sort((a, b) => compareNames(a[0], b[0])).map(([time, count]) => ({ time, count })) };
}

// Files are scanned concurrently but committed strictly in depth-first order,
// so results and cursors are deterministic regardless of completion order.
export async function searchFiles(io, absolute, args, security, { softDeadline = Number.POSITIVE_INFINITY } = {}) {
  const meta = { ...newMeta(), filesScanned: 0, scanBytes: 0 };
  let since = null;
  let until = null;
  if (args.since) since = parseQueryTime(args.since);
  if (args.until) until = parseQueryTime(args.until);
  if ((args.since && !since) || (args.until && !until) || (since && until && compareTime(until, since) < 0)) fail(CODE.INVALID_ARGUMENT, 'time');
  let cursor = null;
  if (args.cursor) cursor = decodeCursor(args, args.cursor);
  const attrs = await inspectPath(io, absolute);
  const context = {
    args, security, meta, cursor, since, until, directory: attrs.isDirectory(), query: compileQuery(args), stopped: false, budgetHit: false,
    budget: new Budget(security.maxScanBytes), entries: { entries: 0, maximum: security.maxOperationEntries, exceeded: false },
    shouldStop: () => context.stopped || performance.now() > softDeadline
  };
  let tasks;
  if (attrs.isDirectory()) tasks = walk(io, absolute, args.path, 0, context);
  else {
    if (cursor && cursor.path !== args.path) fail(CODE.INVALID_ARGUMENT, 'cursor');
    tasks = [{ absolute, relative: args.path, resume: cursor }].values();
  }
  const matches = [];
  let total = 0;
  const files = new Map();
  const timeline = new Map();
  let output = 0;
  let next = null;
  let stopReason = null;
  let last = null;
  const pending = [];
  let walking = true;
  const refill = async () => {
    while (walking && !context.stopped && pending.length < IO.FILE_CONCURRENCY) {
      let item;
      try { item = await tasks.next(); }
      catch (error) {
        if (error.connectionLost) stopReason = REASON.CONNECTION;
        else if (error.code === CODE.TIMEOUT && io.operation.signal.aborted) stopReason = REASON.TIME;
        else throw error;
        walking = false;
        return;
      }
      if (item.done) { walking = false; return; }
      const promise = scanTask(io, context, item.value);
      promise.catch(() => {});
      pending.push(promise);
      if (cursor && !last) break;
    }
  };
  const stop = (reason, task, position, entry) => {
    context.stopped = true;
    stopReason = reason;
    let target = task;
    if (entry) target = { ...task, entry };
    if (position) next = encodeCursor(args, target, position);
  };
  try {
    await refill();
    while (pending.length && !context.stopped) {
      const outcome = await pending.shift();
      const task = outcome.task;
      meta.scanBytes += outcome.scanBytes;
      if (outcome.probes) meta.timeProbes = (meta.timeProbes ?? 0) + outcome.probes;
      if (outcome.skippedError) skipError(meta, outcome.skippedError);
      else if (outcome.pruned) skip(meta, 'outsideTime');
      else meta.filesScanned++;
      for (const reason of outcome.skipped) {
        if (Array.isArray(reason)) skip(meta, reason[0], reason[1]);
        else skip(meta, reason);
      }
      for (const reason of outcome.reasons) mark(meta, reason);
      if (args.output === 'count') {
        total += outcome.count;
        if (outcome.count) files.set(task.relative, (files.get(task.relative) ?? 0) + outcome.count);
        for (const [key, value] of outcome.timeline) timeline.set(key, (timeline.get(key) ?? 0) + value);
      } else {
        for (const match of outcome.matches) {
          if (matches.length >= args.maxResults) break;
          const item = publicMatch({ ...match, path: task.relative });
          const size = Buffer.byteLength(JSON.stringify(item)) * 2;
          if (output + size > LIMIT.RESULT / 2) break;
          output += size;
          matches.push({ item, task, match });
        }
        const taken = matches.filter((entry) => entry.task === task).length;
        const more = taken < outcome.matches.length || !outcome.done || pending.length > 0 || walking;
        if (taken < outcome.matches.length && matches.length < args.maxResults) {
          const tail = matches.at(-1);
          stop(REASON.OUTPUT, tail.task, tail.match.next, tail.match.entry);
          break;
        }
        if (matches.length >= args.maxResults && more) {
          const tail = matches.at(-1);
          stop(REASON.RESULTS, tail.task, tail.match.next, tail.match.entry);
          break;
        }
      }
      if (outcome.lost) { stop(REASON.CONNECTION, task, outcome.resume, outcome.entry); break; }
      if (!outcome.done) {
        let reason = REASON.TIME;
        if (context.budgetHit) reason = REASON.SCAN;
        stop(reason, task, outcome.resume, outcome.entry);
        break;
      }
      last = { task, position: { ...ORIGIN, after: true } };
      if (!stopReason && context.directory && context.shouldStop() && (pending.length || walking)) {
        stop(REASON.TIME, task, last.position);
        break;
      }
      await refill();
    }
    if (!context.stopped && stopReason) {
      if (context.nextDirectory) stop(stopReason, { relative: context.nextDirectory }, ORIGIN);
      else if (last) stop(stopReason, last.task, last.position);
      else next = args.cursor ?? encodeCursor(args, { relative: args.path }, ORIGIN);
    }
  } finally {
    context.stopped = true;
    await Promise.allSettled(pending);
  }
  if (stopReason) mark(meta, stopReason);
  if (context.entries.exceeded) mark(meta, REASON.ENTRIES);
  if (args.output === 'count') {
    const ranked = [...files].map(([file, count]) => ({ path: file, count })).sort((a, b) => b.count - a.count || compareNames(a.path, b.path));
    if (ranked.length > RESPONSE.ENTRIES) mark(meta, REASON.OUTPUT);
    return { data: { total, cursor: next, filesMatched: ranked.length, files: ranked.slice(0, RESPONSE.ENTRIES), timeline: buildTimeline(timeline) }, meta };
  }
  return { data: { cursor: next, matches: matches.map((entry) => entry.item) }, meta };
}
