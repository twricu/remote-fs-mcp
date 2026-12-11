import { TIME } from '../common/constants.js';
import { compareTime } from '../logs/time.js';
import { readAll } from './reader.js';

function firstHeader(bytes, from, format, context) {
  let start = from;
  while (start < bytes.length) {
    let stop = bytes.indexOf(10, start);
    if (stop === -1) stop = bytes.length;
    if (format.test(bytes, start, stop)) {
      const time = format.parse(bytes, start, stop, context);
      if (time) return { start, time };
    }
    start = stop + 1;
  }
  return null;
}
export function firstHeaderIn(bytes, format, context) { return firstHeader(bytes, 0, format, context); }
export function lastHeaderIn(bytes, from, format, context) {
  let found = null;
  let start = from;
  while (start < bytes.length) {
    let stop = bytes.indexOf(10, start);
    if (stop === -1) stop = bytes.length;
    if (format.test(bytes, start, stop)) {
      const time = format.parse(bytes, start, stop, context);
      if (time) found = { start, time };
    }
    start = stop + 1;
  }
  return found;
}
// First header that starts at or after `position` (skipping the partial line).
export async function probeHeader(io, handle, size, position, format, context) {
  let length = TIME.PROBE_BYTES;
  while (true) {
    const end = Math.min(size, position + length);
    const bytes = await readAll(io, handle, position, end);
    let from = 0;
    if (position > 0) from = bytes.indexOf(10) + 1;
    if (from > 0 || position === 0) {
      const header = firstHeader(bytes, from, format, context);
      if (header) return { position: position + header.start, time: header.time };
    }
    if (end >= size || length >= TIME.MAX_PROBE_BYTES) return null;
    length *= 4;
  }
}
export async function lastHeader(io, handle, size, format, context) {
  let length = TIME.PROBE_BYTES;
  while (true) {
    const start = Math.max(0, size - length);
    const bytes = await readAll(io, handle, start, size);
    let from = 0;
    if (start > 0) from = bytes.indexOf(10) + 1;
    if (from > 0 || start === 0) {
      const header = lastHeaderIn(bytes, from, format, context);
      if (header) return { position: start + header.start, time: header.time };
    }
    if (start === 0 || length >= TIME.MAX_PROBE_BYTES) return null;
    length *= 4;
  }
}
// Whether samples (by file position) are chronological within SKEW_MS.
export function chronological(samples) {
  const sorted = [...samples].sort((a, b) => a.position - b.position);
  let newest = null;
  for (const sample of sorted) {
    if (newest && compareTime(sample.time, newest) < -TIME.SKEW_MS) return false;
    if (!newest || compareTime(sample.time, newest) > 0) newest = sample.time;
  }
  return true;
}
// First and last header plus evenly spaced probes (read concurrently). Time
// pruning, bisection and early stops are trusted only when these agree that
// the file is chronological; large-scale disorder (concatenated logs, clock
// steps, DST fallback) then forces a full scan instead of silent misses.
export async function outlineTimes(io, handle, size, format, context, head) {
  const first = firstHeader(head, 0, format, context);
  const positions = [1, 2, 3].map((part) => Math.floor((size * part) / 4));
  const [last, ...middle] = await Promise.all([
    lastHeader(io, handle, size, format, context),
    ...positions.map((position) => probeHeader(io, handle, size, position, format, context))
  ]);
  const samples = [];
  if (first) samples.push({ position: first.start, time: first.time });
  for (const probe of [...middle, last]) { if (probe) samples.push(probe); }
  return { first: samples[0] ?? null, last, samples, ordered: chronological(samples), probes: 1 + positions.length };
}
// Binary search for a safe scan start. With records at most SKEW_MS out of
// order, a header older than since - SKEW_MS proves that every earlier record
// is older than since, so starting there cannot miss a record in the window.
// Known samples narrow the range; probes that contradict the ordering
// assumption force a full scan. Reading and searching both need the first qualifying record.
export async function seekSince(io, handle, size, format, context, since, skew = TIME.SKEW_MS, known = []) {
  const samples = [...known];
  let low = 0;
  let high = size;
  for (const sample of known) {
    if (compareTime(sample.time, since) < -skew) low = Math.max(low, sample.position);
  }
  for (const sample of known) {
    if (sample.position > low && compareTime(sample.time, since) >= -skew) high = Math.min(high, sample.position);
  }
  let probes = 0;
  while (high - low > TIME.PROBE_BYTES) {
    const middle = low + Math.floor((high - low) / 2);
    const probe = await probeHeader(io, handle, size, middle, format, context);
    probes++;
    if (!probe || probe.position >= high) { high = middle; continue; }
    samples.push(probe);
    if (compareTime(probe.time, since) < -skew) low = probe.position;
    else high = middle;
  }
  if (!chronological(samples)) return { offset: 0, ordered: false, probes };
  return { offset: low, ordered: true, probes };
}
