import { createHash } from 'node:crypto';
import { IO, RESPONSE, TIME } from '../common/constants.js';
import { compareTime } from './time.js';
import { evaluate, evaluateUnicode, foldAscii, nextCandidate, resetCandidates } from './query.js';
import { clipAround, clipHead, countNewlines, stripCr } from './text.js';

const EMPTY = Buffer.alloc(0);
// What a resume point must discard first: the rest of a long line, and/or the
// rest of a record that was already examined (and reported, if it matched).
export const SKIP = Object.freeze({ LINE: 1, RECORD: 2 });

export function fingerprint(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}
// The up-to-64 bytes that end at `end`, joined with bytes from earlier blocks.
function tailBytes(previous, bytes, end) {
  if (end >= IO.FINGERPRINT) return Buffer.from(bytes.subarray(end - IO.FINGERPRINT, end));
  const joined = Buffer.concat([previous, bytes.subarray(0, end)]);
  return Buffer.from(joined.subarray(Math.max(0, joined.length - IO.FINGERPRINT)));
}
// Lines in [start, end), counting an unterminated last line.
function lineCount(bytes, start, end) {
  let count = countNewlines(bytes, start, end);
  if (end > start && bytes[end - 1] !== 10) count++;
  return count;
}

// Streaming matcher for one file.
// Results depend only on file content, never on chunk boundaries: each line
// (line mode) or record (record mode: a header line plus the lines after it)
// is examined on its first maxLineBytes bytes, header detection looks at the
// first maxLineBytes of a line, and nothing beyond about twice that bound is
// buffered.
// Invariants between pushes: `base` is the file offset of carry[0]; `line` is
// the line number there; `previous` holds the bytes just before `base`;
// `lastTime` is the newest header time before `base`. In record mode carry
// starts at the open record, unless that record outgrew maxLineBytes: then it
// was examined already (`pending`) and its later lines are only counted until
// the next header closes it.
export class FileScanner {
  constructor({ query, format, timeContext, unit, since, until, maxLineBytes, earlyStop = true, offset = 0, line = 1, lastTime = null, previous = EMPTY, skip = 0, emit, count }) {
    this.query = query; this.format = format; this.timeContext = timeContext;
    this.record = unit === 'record' && format !== null;
    this.since = since; this.until = until; this.maxLineBytes = maxLineBytes; this.earlyStop = earlyStop;
    this.base = offset; this.line = line ?? 1; this.lineKnown = line !== null; this.lastTime = lastTime; this.maxTime = lastTime;
    this.previous = previous; this.emit = emit; this.count = count;
    this.carry = EMPTY; this.scratch = EMPTY; this.cache = [];
    this.stopped = false; this.reachedUntil = false; this.unordered = false; this.longLines = 0;
    this.discarding = Boolean(skip & SKIP.LINE);
    this.pending = null;
    if (this.record && (skip & SKIP.RECORD)) this.pending = { match: null, lines: 0 };
  }
  get resume() {
    let skip = 0;
    if (this.discarding) skip |= SKIP.LINE;
    if (this.pending) skip |= SKIP.RECORD;
    let line = null;
    if (this.lineKnown) line = this.line;
    return { offset: this.base, line, time: this.lastTime, previous: this.previous, skip };
  }
  timeAt(bytes, start, end) {
    const stop = Math.min(end, start + this.maxLineBytes);
    if (!this.format.test(bytes, start, stop)) return null;
    return this.format.parse(bytes, start, stop, this.timeContext);
  }
  // Records each header. A header later than until + skew proves every later
  // record is outside the window, so scanning can stop, unless the file has
  // already shown disorder beyond the skew bound.
  observe(time) {
    if (this.maxTime && compareTime(time, this.maxTime) < -TIME.SKEW_MS) { this.unordered = true; this.earlyStop = false; }
    if (!this.maxTime || compareTime(time, this.maxTime) > 0) this.maxTime = time;
    this.lastTime = time;
    if (this.earlyStop && this.until && compareTime(time, this.until) > TIME.SKEW_MS) { this.reachedUntil = true; this.stopped = true; }
  }
  inWindow(time) {
    if (!this.since && !this.until) return true;
    if (!time) return false;
    if (this.since && compareTime(time, this.since) < 0) return false;
    if (this.until && compareTime(time, this.until) > 0) return false;
    return true;
  }
  view(bytes, end) {
    if (!this.query.fold || this.query.unicode) return bytes;
    if (this.scratch.length < end) this.scratch = Buffer.allocUnsafe(Math.max(end, IO.SCAN_BLOCK));
    return foldAscii(bytes, end, this.scratch, this.query.asciiTerms);
  }
  // Evaluates the first maxLineBytes of [start, end); returns the hit or -1.
  test(view, bytes, start, end) {
    const stop = Math.min(end, start + this.maxLineBytes);
    if (this.query.unicode) return evaluateUnicode(this.query, bytes, start, stop);
    return evaluate(this.query, view, start, stop);
  }
  push(chunk) {
    if (this.stopped || !chunk.length) return;
    let input = chunk;
    if (this.discarding) {
      const newline = input.indexOf(10);
      if (newline === -1) { this.skip(input, input.length, 0); return; }
      this.skip(input, newline + 1, 1);
      if (this.pending) this.pending.lines++;
      this.discarding = false;
      input = input.subarray(newline + 1);
      if (!input.length) return;
    }
    let bytes = input;
    if (this.carry.length) bytes = Buffer.concat([this.carry, input]);
    this.carry = EMPTY;
    const lastNewline = bytes.lastIndexOf(10);
    if (lastNewline === -1) { this.hold(bytes); return; }
    const end = lastNewline + 1;
    if (this.format) this.scanLines(bytes, end);
    else this.jumpLines(bytes, end);
  }
  skip(bytes, end, lines) {
    this.previous = tailBytes(this.previous, bytes, end);
    this.base += end;
    this.line += lines;
  }
  // Newlines in [start, end) of complete lines; also counts long lines.
  countLines(bytes, start, end) {
    let count = 0;
    let from = start;
    let index = bytes.indexOf(10, start);
    while (index !== -1 && index < end) {
      if (index - from > this.maxLineBytes) this.longLines++;
      count++;
      from = index + 1;
      index = bytes.indexOf(10, from);
    }
    return count;
  }
  // An unfinished line at carry[0]. Once it is longer than maxLineBytes it is
  // examined on that prefix and the rest is discarded up to its newline.
  hold(bytes) {
    const max = this.maxLineBytes;
    if (bytes.length <= max) { this.carry = bytes; return; }
    let header = null;
    if (this.format) header = this.timeAt(bytes, 0, max);
    if (this.record) {
      // Either a new record starts here, or this line extends the open one.
      if (header && this.pending) {
        this.closeRecord(EMPTY, EMPTY, 0, 0, this.line, this.line);
        if (this.stopped) return;
      }
      if (header) {
        this.observe(header);
        if (this.stopped) return;
      }
      if (!this.pending) this.startPending(this.view(bytes, max), bytes, 0, 0, this.line);
    } else {
      this.longLines++;
      let time = this.lastTime;
      if (header) {
        this.observe(header);
        if (this.stopped) return;
        time = header;
      }
      const hit = this.test(this.view(bytes, max), bytes, 0, max);
      if (hit !== -1 && this.inWindow(time)) {
        this.found(bytes, 0, max, hit, time, this.line, undefined, bytes.length, this.line, SKIP.LINE);
        if (this.stopped) return;
      }
    }
    this.skip(bytes, bytes.length, 0);
    this.discarding = true;
  }
  // No timestamp format: jump between keyword hits; count newlines in bulk.
  jumpLines(bytes, end) {
    const view = this.view(bytes, end);
    if (!this.query.all) resetCandidates(this.query, view, this.cache);
    let position = 0;
    let counted = 0;
    let line = this.line;
    while (position < end && !this.stopped) {
      let candidate = position;
      if (!this.query.unicode) candidate = nextCandidate(this.query, view, position, end, this.cache);
      if (candidate === -1) break;
      let start = 0;
      if (candidate > 0) start = bytes.lastIndexOf(10, candidate - 1) + 1;
      const stop = bytes.indexOf(10, candidate);
      line += this.countLines(bytes, counted, start);
      counted = start;
      const hit = this.test(view, bytes, start, stop);
      if (hit !== -1 && this.inWindow(null)) this.found(bytes, start, Math.min(stop, start + this.maxLineBytes), hit, null, line, undefined, stop + 1, line + 1);
      position = stop + 1;
    }
    if (this.stopped) return;
    this.line = line + this.countLines(bytes, counted, end);
    this.previous = tailBytes(this.previous, bytes, end);
    this.base += end;
    if (end < bytes.length) this.hold(bytes.subarray(end));
  }
  // With a timestamp format every line start is tested for a header (a few
  // byte comparisons); keyword hits are still located with indexOf.
  scanLines(bytes, end) {
    const max = this.maxLineBytes;
    const lineMode = !this.record;
    let view;
    if (lineMode) view = this.view(bytes, end);
    else view = this.view(bytes, bytes.length);
    if (lineMode && !this.query.all) resetCandidates(this.query, view, this.cache);
    let candidate = -1;
    if (lineMode && !this.query.unicode) candidate = nextCandidate(this.query, view, 0, end, this.cache);
    let line = this.line;
    let recordStart = 0;
    let recordLine = line;
    let start = 0;
    while (start < end) {
      const stop = bytes.indexOf(10, start);
      const time = this.timeAt(bytes, start, stop);
      if (time) {
        if (this.record && (start > recordStart || this.pending)) {
          this.closeRecord(view, bytes, recordStart, start, recordLine, line);
          if (this.stopped) return;
          recordStart = start;
          recordLine = line;
        }
        this.observe(time);
        if (this.stopped) return;
      }
      if (lineMode) {
        if (stop - start > max) this.longLines++;
        if (this.query.unicode || (candidate !== -1 && candidate < stop)) {
          const hit = this.test(view, bytes, start, stop);
          if (hit !== -1 && this.inWindow(this.lastTime)) {
            this.found(bytes, start, Math.min(stop, start + max), hit, this.lastTime, line, undefined, stop + 1, line + 1);
            if (this.stopped) return;
          }
          if (!this.query.unicode) candidate = nextCandidate(this.query, view, stop + 1, end, this.cache);
        }
      }
      line++;
      start = stop + 1;
    }
    if (lineMode) {
      this.line = line;
      this.previous = tailBytes(this.previous, bytes, end);
      this.base += end;
      if (end < bytes.length) this.hold(bytes.subarray(end));
      return;
    }
    if (this.pending) {
      // The open record was examined already; its complete lines are only counted.
      this.pending.lines += countNewlines(bytes, recordStart, end);
      recordStart = end;
      recordLine = line;
    } else if (end - recordStart > max) {
      this.startPending(view, bytes, recordStart, end, recordLine);
      recordStart = end;
      recordLine = line;
    } else if (bytes.length - end > max && end > recordStart) {
      // A long unfinished line either starts the next record or extends this one.
      if (this.timeAt(bytes, end, bytes.length)) {
        this.closeRecord(view, bytes, recordStart, end, recordLine, line);
        if (this.stopped) return;
      } else this.startPending(view, bytes, recordStart, end, recordLine);
      recordStart = end;
      recordLine = line;
    }
    this.line = recordLine;
    this.previous = tailBytes(this.previous, bytes, recordStart);
    this.base += recordStart;
    const rest = bytes.subarray(recordStart);
    if (rest.indexOf(10) === -1) this.hold(rest);
    else this.carry = rest;
  }
  recordTime(bytes, start, end) {
    let headerEnd = bytes.indexOf(10, start);
    if (headerEnd === -1 || headerEnd > end) headerEnd = end;
    if (headerEnd > start) {
      const time = this.timeAt(bytes, start, headerEnd);
      if (time) return time;
    }
    return this.lastTime;
  }
  // Examines the open record that starts at `start` on its first
  // maxLineBytes; its complete lines before `end` are dropped from memory.
  startPending(view, bytes, start, end, line) {
    this.longLines++;
    const limit = Math.min(bytes.length, start + this.maxLineBytes);
    const hit = this.test(view, bytes, start, limit);
    let match = null;
    if (hit !== -1) {
      const time = this.recordTime(bytes, start, limit);
      if (this.inWindow(time)) match = this.prepare(bytes, start, limit, hit, time, line, 0);
    }
    this.pending = { match, lines: countNewlines(bytes, start, end) };
  }
  closeRecord(view, bytes, start, end, line, nextLine) {
    if (this.pending) {
      const { match, lines } = this.pending;
      this.pending = null;
      if (!match) return;
      match.lines = lines + lineCount(bytes, start, end);
      this.deliver(match, bytes, end, nextLine, 0);
      return;
    }
    if (end <= start) return;
    if (end - start > this.maxLineBytes) this.longLines++;
    const hit = this.test(view, bytes, start, end);
    if (hit === -1) return;
    const limit = Math.min(end, start + this.maxLineBytes);
    const time = this.recordTime(bytes, start, limit);
    if (!this.inWindow(time)) return;
    this.found(bytes, start, limit, hit, time, line, lineCount(bytes, start, end), end, nextLine);
  }
  prepare(bytes, start, end, hit, time, line, lines) {
    if (this.count) return { time };
    let stop = end;
    if (stop > start && bytes[stop - 1] === 10) stop--;
    stop = stripCr(bytes, start, stop);
    let rendered;
    if (lines !== undefined) rendered = clipHead(bytes.subarray(start, stop), RESPONSE.RECORD_TEXT);
    else rendered = clipAround(bytes.subarray(start, stop), Math.max(0, hit), RESPONSE.MATCH_TEXT);
    return { line, offset: this.base + start, time, text: rendered.text, invalid: rendered.invalid, lines };
  }
  found(bytes, start, end, hit, time, line, lines, nextEnd, nextLine, skip = 0) {
    if (this.count) { this.count(time); return; }
    this.deliver(this.prepare(bytes, start, end, hit, time, line, lines), bytes, nextEnd, nextLine, skip);
  }
  // `next` is where a cursor resumes after this match.
  deliver(match, bytes, nextEnd, nextLine, skip) {
    if (this.count) { this.count(match.time); return; }
    match.next = { offset: this.base + nextEnd, line: nextLine, time: this.lastTime, previous: tailBytes(this.previous, bytes, nextEnd), skip };
    if (!this.lineKnown) { match.line = null; match.next.line = null; }
    if (this.emit(match) === false) this.stopped = true;
  }
  // At EOF the final unterminated line or open record is complete. A partial
  // scan reports an examined open record now; resuming skips its rest.
  finish(eof) {
    if (this.stopped) return;
    if (!eof) {
      if (this.pending?.match) {
        const match = this.pending.match;
        this.pending.match = null;
        match.lines = this.pending.lines;
        this.deliver(match, EMPTY, 0, this.line, this.resume.skip);
      }
      return;
    }
    const bytes = this.carry;
    this.carry = EMPTY;
    if (this.discarding) {
      this.discarding = false;
      if (this.pending) {
        this.pending.lines++;
        this.closeRecord(EMPTY, EMPTY, 0, 0, this.line, this.line + 1);
      }
      return;
    }
    if (!bytes.length && !this.pending) return;
    const view = this.view(bytes, bytes.length);
    if (this.record) {
      // Complete lines of the open record were already header-tested; only
      // an unterminated final line may still start a new record.
      let split = bytes.length;
      const lastStart = bytes.lastIndexOf(10) + 1;
      let header = null;
      if (lastStart < bytes.length && (lastStart > 0 || this.pending)) header = this.timeAt(bytes, lastStart, bytes.length);
      if (header) split = lastStart;
      const splitLine = this.line + countNewlines(bytes, 0, split);
      this.closeRecord(view, bytes, 0, split, this.line, splitLine);
      if (header && !this.stopped) {
        this.observe(header);
        if (!this.stopped) this.closeRecord(view, bytes, split, bytes.length, splitLine, splitLine + 1);
      }
      if (!this.stopped) this.skip(bytes, bytes.length, 0);
      return;
    }
    let time = null;
    if (this.format) {
      time = this.timeAt(bytes, 0, bytes.length);
      if (time) this.observe(time);
      else time = this.lastTime;
      if (this.stopped) return;
    }
    const hit = this.test(view, bytes, 0, bytes.length);
    if (hit !== -1 && this.inWindow(time)) this.found(bytes, 0, bytes.length, hit, time, this.line, undefined, bytes.length, this.line + 1);
    this.skip(bytes, bytes.length, 0);
  }
}
