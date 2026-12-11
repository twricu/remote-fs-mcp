import { CODE, fail } from '../common/errors.js';
import { IO, REASON } from '../common/constants.js';
import { checkType } from '../security/path-policy.js';
import { compareTime, detectFormat, headerComplete, parseQueryTime } from '../logs/time.js';
import { looksBinary, renderText, tailLines, utf8Boundary, utf8End } from '../logs/text.js';
import { newMeta, mark } from './meta.js';
import { Budget, gunzip, hasGzipMagic, isGzipName, readAll, readRange } from './reader.js';
import { seekSince } from './seek.js';

const STEP = 1048576;

export async function openFile(io, absolute) {
  const handle = await io.open(absolute);
  try {
    const attrs = await io.call('fstat', handle);
    checkType(attrs, 'file');
    if (!Number.isSafeInteger(attrs.size) || attrs.size < 0) fail(CODE.LIMIT_EXCEEDED);
    return { handle, size: attrs.size, attrs };
  } catch (error) {
    await io.closeHandle(handle).catch(() => {});
    throw error;
  }
}
export function timeContext(attrs) {
  let referenceMs = Date.now();
  if (Number.isFinite(attrs.mtime)) referenceMs = attrs.mtime * 1000;
  return { referenceMs };
}
export async function detectGzip(io, handle, size, name) {
  if (!isGzipName(name) || size < 2) return false;
  return hasGzipMagic(await readAll(io, handle, 0, 2));
}

// Sequential bytes from a plain file (seekable) or a gzip stream (forward
// only). Decompressed bytes count against the scan budget.
export class Source {
  constructor(io, handle, size, compressed, budget) {
    this.io = io; this.handle = handle; this.size = size; this.compressed = compressed; this.budget = budget;
    this.position = 0; this.chunks = []; this.buffered = 0; this.stream = null; this.ended = size === 0;
  }
  reset(offset) {
    this.close();
    this.position = offset; this.chunks = []; this.buffered = 0; this.ended = offset >= this.size;
  }
  async seek(offset) {
    if (!this.compressed) { this.reset(offset); return; }
    if (offset < this.position) fail(CODE.INVALID_ARGUMENT, 'offset');
    while (this.position < offset) { if (!(await this.take(Math.min(STEP, offset - this.position))).length) return; }
  }
  async pull(wanted) {
    if (this.ended) return false;
    if (!this.compressed) {
      // Plain files read exactly what is needed; no speculative prefetch.
      const from = this.position + this.buffered;
      const to = Math.min(this.size, from + Math.max(wanted, 1));
      if (from >= to) { this.ended = true; return false; }
      const bytes = await readAll(this.io, this.handle, from, to);
      if (!bytes.length) { this.ended = true; return false; }
      this.chunks.push(bytes);
      this.buffered += bytes.length;
      return true;
    }
    if (!this.stream) this.stream = gunzip(readRange(this.io, this.handle, 0, this.size), this.io.operation)[Symbol.asyncIterator]();
    const { value, done } = await this.stream.next();
    if (done) { this.ended = true; return false; }
    if (this.budget.take(value.length) < value.length) fail(CODE.LIMIT_EXCEEDED, 'scan.bytes');
    this.chunks.push(value);
    this.buffered += value.length;
    return true;
  }
  async take(length) {
    while (this.buffered < length && (await this.pull(length - this.buffered)));
    const all = Buffer.concat(this.chunks, this.buffered);
    const bytes = all.subarray(0, Math.min(length, all.length));
    const rest = all.subarray(bytes.length);
    this.chunks = [];
    if (rest.length) this.chunks.push(rest);
    this.buffered = rest.length;
    this.position += bytes.length;
    return bytes;
  }
  unread(bytes) {
    if (!bytes.length) return;
    this.chunks.unshift(bytes);
    this.buffered += bytes.length;
    this.position -= bytes.length;
  }
  // Plain files trust the fstat size instead of probing with another read.
  async atEnd() {
    if (this.buffered) return false;
    if (!this.compressed) return this.position >= this.size;
    return !(await this.pull(1));
  }
  close() {
    if (this.stream) this.stream.return().catch(() => {});
    this.stream = null;
  }
}

async function openSource(io, absolute, args, security) {
  const { handle, size, attrs } = await openFile(io, absolute);
  let compressed = false;
  try {
    if (args.encoding !== 'base64') compressed = await detectGzip(io, handle, size, args.path);
  } catch (error) { await io.closeHandle(handle).catch(() => {}); throw error; }
  return { handle, size, attrs, source: new Source(io, handle, size, compressed, new Budget(security.maxScanBytes)) };
}
async function sniff(io, handle, size, source) {
  if (!source.compressed) return readAll(io, handle, 0, Math.min(size, IO.BINARY_SNIFF));
  const head = await source.take(IO.BINARY_SNIFF);
  source.unread(head);
  return head;
}
async function sample(io, handle, size, source) {
  if (!source.compressed) return readAll(io, handle, 0, Math.min(size, 65536));
  const head = await source.take(65536);
  source.unread(head);
  return head;
}

async function seekLine(source, line, security) {
  let remaining = line - 1;
  let scanned = 0;
  while (remaining > 0) {
    const bytes = await source.take(STEP);
    if (!bytes.length) fail(CODE.INVALID_ARGUMENT, 'line');
    scanned += bytes.length;
    if (scanned > security.maxScanBytes) fail(CODE.LIMIT_EXCEEDED, 'scan.bytes');
    let index = -1;
    while (remaining > 0) {
      index = bytes.indexOf(10, index + 1);
      if (index === -1) break;
      remaining--;
    }
    if (remaining === 0) source.unread(bytes.subarray(index + 1));
  }
}
// Positions the source at the first record whose time is >= since.
async function seekTime(io, handle, size, source, format, context, since, security, meta) {
  if (!source.compressed) {
    const seek = await seekSince(io, handle, size, format, context, since);
    if (!seek.ordered) mark(meta, REASON.TIME_ORDER);
    source.reset(seek.offset);
  }
  let scanned = 0;
  let pending = Buffer.alloc(0);
  while (true) {
    const chunk = await source.take(STEP);
    if (!chunk.length && !pending.length) return false;
    scanned += chunk.length;
    if (scanned > security.maxScanBytes) fail(CODE.LIMIT_EXCEEDED, 'scan.bytes');
    let bytes = chunk;
    if (pending.length) bytes = Buffer.concat([pending, chunk]);
    let start = 0;
    while (true) {
      let stop = bytes.indexOf(10, start);
      if (stop === -1) {
        if (chunk.length || start === bytes.length) break;
        stop = bytes.length;
      }
      if (format.test(bytes, start, stop)) {
        const time = format.parse(bytes, start, stop, context);
        if (time && compareTime(time, since) >= 0) {
          source.unread(bytes.subarray(start));
          return true;
        }
      }
      if (stop === bytes.length) return false;
      start = stop + 1;
    }
    pending = Buffer.from(bytes.subarray(start));
  }
}
// A byte page containing only part of a line needs a complete header to
// decide whether any of it belongs in the result. Read ahead only on the
// first page of such a line, retaining the original response size.
async function completeLine(source, prefix, maximum, format) {
  let bytes = prefix;
  let extra = 0;
  let step = 256;
  while (!headerComplete(bytes, format)) {
    if (extra >= maximum) fail(CODE.LIMIT_EXCEEDED, 'scan.bytes');
    const chunk = await source.take(Math.min(step, maximum - extra));
    const newline = chunk.indexOf(10);
    if (newline >= 0) return Buffer.concat([bytes, chunk.subarray(0, newline)]);
    bytes = Buffer.concat([bytes, chunk]);
    if (!chunk.length || await source.atEnd()) break;
    extra += chunk.length;
    step = Math.min(step * 4, STEP);
  }
  return bytes;
}
function untilCut(bytes, format, context, until, start) {
  while (start < bytes.length) {
    let stop = bytes.indexOf(10, start);
    if (stop === -1) stop = bytes.length;
    if (format.test(bytes, start, stop)) {
      const time = format.parse(bytes, start, stop, context);
      if (time && compareTime(time, until) > 0) return start;
    }
    start = stop + 1;
  }
  return -1;
}

export async function readFile(io, absolute, args, security) {
  const meta = newMeta();
  const { handle, size, attrs, source } = await openSource(io, absolute, args, security);
  try {
    if (args.encoding === 'base64') {
      const start = Math.min(args.offset, size);
      const bytes = await readAll(io, handle, start, Math.min(size, start + args.maxBytes));
      const nextOffset = start + bytes.length;
      if (nextOffset < size) mark(meta, REASON.READ);
      return { data: { path: args.path, offset: start, nextOffset, eof: nextOffset >= size, size, encoding: 'base64', bytesReturned: bytes.length, content: bytes.toString('base64') }, meta };
    }
    // A plain file's head is sniffed concurrently with positioning and reading.
    let sniffing = null;
    if (source.compressed) { if (looksBinary(await sniff(io, handle, size, source))) fail(CODE.UNSUPPORTED_CONTENT, 'binary'); }
    else { sniffing = sniff(io, handle, size, source); sniffing.catch(() => {}); }
    const context = timeContext(attrs);
    let since = null;
    let until = null;
    if (args.since) since = parseQueryTime(args.since);
    if (args.until) until = parseQueryTime(args.until);
    if ((args.since && !since) || (args.until && !until)) fail(CODE.INVALID_ARGUMENT, 'time');
    let format = null;
    if (since || until) {
      format = detectFormat(await sample(io, handle, size, source), context);
      if (!format) fail(CODE.UNSUPPORTED_CONTENT, 'timestamp');
    }
    let line = null;
    let found = true;
    let prefix = 0;
    if (args.line !== undefined) { await seekLine(source, args.line, security); line = args.line; }
    else if (since) found = await seekTime(io, handle, size, source, format, context, since, security, meta);
    else {
      prefix = Math.min(3, args.offset);
      await source.seek(args.offset - prefix);
      if (args.offset === 0) line = 1;
    }
    const from = source.position;
    let span = Buffer.alloc(0);
    if (found) span = await source.take(prefix + args.maxBytes);
    if (source.compressed) prefix = Math.min(prefix, span.length);
    const offset = from + prefix;
    const startsLine = prefix === 0 || span[prefix - 1] === 10;
    const endOfPage = span.length;
    let bytes = span.subarray(prefix);
    const eof = !found || await source.atEnd();
    if (sniffing && looksBinary(await sniffing)) fail(CODE.UNSUPPORTED_CONTENT, 'binary');
    // Only an incomplete final sequence needs another read to distinguish
    // a split character from malformed bytes in a leniently decoded log.
    if (!eof && utf8End(span, endOfPage) < endOfPage) {
      const ahead = await source.take(3);
      source.unread(ahead);
      span = Buffer.concat([span, ahead]);
    }
    if (utf8Boundary(span, prefix) !== prefix) fail(CODE.INVALID_ARGUMENT, 'offset');
    let untilReached = false;
    if (until) {
      let inspected = bytes;
      const newline = bytes.lastIndexOf(10);
      if (!eof && newline >= 0) inspected = bytes.subarray(0, newline + 1);
      else if (!eof && startsLine) inspected = await completeLine(source, bytes, Math.min(security.maxScanBytes, Math.max(2048, security.maxLineBytes)), format);
      let start = 0;
      if (!startsLine) {
        const firstBreak = inspected.indexOf(10);
        start = firstBreak < 0 ? inspected.length : firstBreak + 1;
      }
      const cut = untilCut(inspected, format, context, until, start);
      if (cut !== -1) { bytes = bytes.subarray(0, cut); untilReached = true; }
    }
    if (!eof && !untilReached && bytes.length) {
      // End on a line boundary when possible so nextOffset starts a line.
      const newline = bytes.lastIndexOf(10);
      let end = utf8Boundary(span, endOfPage) - prefix;
      if (newline !== -1) end = newline + 1;
      if (end === 0) fail(CODE.INVALID_ARGUMENT, 'maxBytes');
      bytes = bytes.subarray(0, end);
    }
    const rendered = renderText(bytes);
    const nextOffset = offset + bytes.length;
    const complete = eof && nextOffset >= source.position + source.buffered;
    if (!complete && !untilReached) mark(meta, REASON.READ);
    if (rendered.invalid) meta.invalidUtf8 = true;
    let total = size;
    let compressed = null;
    if (source.compressed) { total = null; compressed = 'gzip'; }
    const data = { path: args.path, offset, nextOffset, eof: complete, size: total, compressed, encoding: 'utf-8', bytesReturned: bytes.length, line };
    if (untilReached) data.untilReached = true;
    data.content = rendered.text;
    return { data, meta };
  } finally {
    source.close();
    await io.closeHandle(handle);
  }
}

export async function tailFile(io, absolute, args, security) {
  const meta = newMeta();
  const { handle, size, source } = await openSource(io, absolute, args, security);
  try {
    let tail;
    let totalSize = size;
    let tailOffset = 0;
    let head;
    const retained = args.maxBytes + 1;
    if (!source.compressed) {
      tailOffset = Math.max(0, size - retained);
      if (tailOffset === 0) { tail = await readAll(io, handle, 0, size); head = tail; }
      else [tail, head] = await Promise.all([readAll(io, handle, tailOffset, size), sniff(io, handle, size, source)]);
    } else {
      head = await sniff(io, handle, size, source);
      const parts = [];
      let kept = 0;
      totalSize = 0;
      while (true) {
        const bytes = await source.take(STEP);
        if (!bytes.length) break;
        parts.push(bytes); kept += bytes.length; totalSize += bytes.length;
        while (parts.length > 1 && kept - parts[0].length >= retained) kept -= parts.shift().length;
      }
      tail = Buffer.concat(parts, kept);
      tailOffset = totalSize - kept;
    }
    const start = Math.max(0, totalSize - args.maxBytes);
    const from = start - tailOffset;
    const window = tail.subarray(from);
    if (looksBinary(head)) fail(CODE.UNSUPPORTED_CONTENT, 'binary');
    const { cut, content, linesReturned, invalid, short } = tailLines(window, tail[from - 1], args.lines);
    if (short) mark(meta, REASON.READ);
    if (invalid) meta.invalidUtf8 = true;
    let total = size;
    let compressed = null;
    if (source.compressed) { total = null; compressed = 'gzip'; }
    return { data: { path: args.path, offset: start + cut, nextOffset: start + window.length, size: total, compressed, linesReturned, content }, meta };
  } finally {
    source.close();
    await io.closeHandle(handle);
  }
}
