import { Readable, pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { CODE, FsError, fail } from '../common/errors.js';
import { IO } from '../common/constants.js';

export const unlimited = Object.freeze({ take: (length) => length });
const MIN_CHUNK = 4096;

export class Budget {
  constructor(bytes) { this.remaining = bytes; this.exhausted = false; }
  take(length) {
    const granted = Math.min(length, this.remaining);
    this.remaining -= granted;
    if (granted < length) this.exhausted = true;
    return granted;
  }
}

// Ordered, pipelined reads of [start, end). Several requests stay in flight so
// throughput is bounded by bandwidth rather than by one round trip per chunk.
// Short reads (server read caps) are refilled before later data is yielded.
// The in-flight window starts at one chunk and grows with consumption, so a
// short read does not prefetch megabytes over a slow link.
export async function* readRange(io, handle, start, end, { budget = unlimited, window = IO.READ_WINDOW, ramp = true, state = {} } = {}) {
  let chunk = io.readChunk;
  let consumed = 0;
  if (!ramp) consumed = window;
  const queue = [];
  let next = start;
  let inflight = 0;
  state.eof = false;
  state.budgetLimited = false;
  const issue = (position, length) => {
    const buffer = Buffer.allocUnsafe(length);
    const promise = io.call('read', handle, buffer, 0, length, position).then((values) => {
      const count = values[0];
      if (!Number.isInteger(count) || count < 0 || count > length) fail(CODE.REMOTE_ERROR);
      return count;
    });
    promise.catch(() => {});
    return { position, length, buffer, promise };
  };
  const fill = () => {
    while (next < end && inflight < Math.min(window, Math.max(chunk, consumed)) && !state.eof) {
      const wanted = Math.min(chunk, end - next);
      const length = budget.take(wanted);
      if (length < wanted) state.budgetLimited = true;
      if (length === 0) return;
      queue.push(issue(next, length));
      next += length;
      inflight += length;
      if (length < wanted) return;
    }
  };
  fill();
  while (queue.length) {
    const request = queue[0];
    const count = await request.promise;
    queue.shift();
    inflight -= request.length;
    io.bytesRead += count;
    if (count === 0) { state.eof = true; return; }
    if (count < request.length) {
      // Learn the server's real read cap so later requests are not split
      // again, and refill the rest in parallel pieces of that size.
      if (request.length === chunk && count >= MIN_CHUNK) chunk = count;
      const piece = Math.max(count, MIN_CHUNK);
      const end = request.position + request.length;
      const pieces = [];
      for (let position = request.position + count; position < end; position += piece) pieces.push(issue(position, Math.min(piece, end - position)));
      queue.unshift(...pieces);
      inflight += request.length - count;
    }
    consumed += count;
    yield request.buffer.subarray(0, count);
    fill();
  }
}

// Exact ranges are fully pipelined from the first request.
export async function readAll(io, handle, start, end, options = {}) {
  const parts = [];
  let length = 0;
  for await (const bytes of readRange(io, handle, start, end, { ramp: false, ...options })) { parts.push(bytes); length += bytes.length; }
  return Buffer.concat(parts, length);
}

export function isGzipName(name) { return name.toLowerCase().endsWith('.gz') && !name.toLowerCase().endsWith('.tar.gz'); }
export function hasGzipMagic(bytes) { return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b; }

// Streams decompressed bytes with constant memory. Concatenated gzip members
// (common after appending rotated logs) are handled by zlib.
export async function* gunzip(source, operation) {
  const inflater = createGunzip({ chunkSize: IO.SCAN_BLOCK });
  let failure = null;
  const output = pipeline(Readable.from(source, { objectMode: false }), inflater, (error) => { if (error) failure = error; });
  const abort = () => output.destroy(operation.signal.reason);
  operation.signal.addEventListener('abort', abort, { once: true });
  try {
    for await (const bytes of output) {
      operation.check();
      yield bytes;
    }
  } catch (error) {
    operation.check();
    if (error instanceof FsError) throw error;
    if (failure instanceof FsError) throw failure;
    fail(CODE.INVALID_ARCHIVE, 'gzip');
  } finally {
    operation.signal.removeEventListener('abort', abort);
    output.destroy();
  }
}
