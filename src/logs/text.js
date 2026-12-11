import { isUtf8 } from 'node:buffer';
import { IO } from '../common/constants.js';

const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const NUL_RUN = 4;

// Largest index <= end that does not split a UTF-8 sequence.
export function utf8End(buffer, end) {
  let index = end;
  let continuation = 0;
  while (index > 0 && continuation < 3 && (buffer[index - 1] & 0xc0) === 0x80) { index--; continuation++; }
  if (index === 0) return end;
  const lead = buffer[index - 1];
  let need = 1;
  if (lead >= 0xf0) need = 4;
  else if (lead >= 0xe0) need = 3;
  else if (lead >= 0xc0) need = 2;
  if (need === 1 || continuation + 1 >= need) return end;
  return index - 1;
}
// Offsets in malformed data are readable. Only move the boundary when it
// actually falls inside a valid encoded character, using up to 3 bytes on
// either side of the offset.
export function utf8Boundary(bytes, offset) {
  if ((bytes[offset] & 0xc0) !== 0x80) return offset;
  const start = utf8End(bytes, offset);
  if (start === offset) return offset;
  const lead = bytes[start];
  let length = 2;
  if (lead >= 0xf0) length = 4;
  else if (lead >= 0xe0) length = 3;
  if (start + length <= bytes.length && isUtf8(bytes.subarray(start, start + length))) return start;
  return offset;
}
// Smallest index >= start that begins a UTF-8 sequence (skips continuation bytes).
export function utf8Start(buffer, start, limit = buffer.length) {
  let index = start;
  while (index < limit && index - start < 3 && (buffer[index] & 0xc0) === 0x80) index++;
  return index;
}
export function looksBinary(head) {
  return head.subarray(0, IO.BINARY_SNIFF).includes(0);
}
// Logs are decoded leniently: invalid sequences become U+FFFD and long NUL
// runs (crash padding) are collapsed, so one bad byte never hides a file.
export function renderText(bytes) {
  const invalid = !isUtf8(bytes);
  if (!bytes.includes(0)) return { text: decoder.decode(bytes), invalid };
  let text = '';
  let position = 0;
  let index = bytes.indexOf(0);
  while (index !== -1) {
    let end = index;
    while (end < bytes.length && bytes[end] === 0) end++;
    if (end - index >= NUL_RUN) {
      text += decoder.decode(bytes.subarray(position, index)) + `[NUL×${end - index}]`;
      position = end;
    }
    index = bytes.indexOf(0, end);
  }
  text += decoder.decode(bytes.subarray(position));
  return { text, invalid };
}
// Clip a line around a hit so long lines stay useful without flooding output.
export function clipAround(bytes, hit, maximum) {
  if (bytes.length <= maximum) return renderText(bytes);
  let start = Math.max(0, Math.min(hit - (maximum >> 2), bytes.length - maximum));
  start = utf8Start(bytes, start);
  const end = utf8End(bytes, Math.min(bytes.length, start + maximum));
  const rendered = renderText(bytes.subarray(start, end));
  let text = rendered.text;
  if (start > 0) text = `…${text}`;
  if (end < bytes.length) text += '…';
  return { text, invalid: rendered.invalid };
}
export function clipHead(bytes, maximum) {
  if (bytes.length <= maximum) return renderText(bytes);
  const rendered = renderText(bytes.subarray(0, utf8End(bytes, maximum)));
  return { text: `${rendered.text}…`, invalid: rendered.invalid };
}
export function stripCr(bytes, start, end) {
  if (end > start && bytes[end - 1] === 13) return end - 1;
  return end;
}
export function countNewlines(bytes, start, end) {
  let count = 0;
  let index = bytes.indexOf(10, start);
  while (index !== -1 && index < end) { count++; index = bytes.indexOf(10, index + 1); }
  return count;
}

// previous is the byte before the window, or undefined at the start of a file.
export function tailLines(window, previous, count) {
  let from = 0;
  if (previous !== undefined && previous !== 10) {
    const newline = window.indexOf(10);
    if (newline === -1) from = window.length;
    else from = newline + 1;
  }
  let end = window.length;
  const trailing = end > from && window[end - 1] === 10;
  if (trailing) end--;
  let cut = from;
  let lines = 0;
  if (end > from || trailing) {
    cut = end;
    while (true) {
      let newline = -1;
      if (cut > from) newline = window.lastIndexOf(10, cut - 1);
      lines++;
      if (newline < from) { cut = from; break; }
      if (lines === count) { cut = newline + 1; break; }
      cut = newline;
    }
  }
  const output = [];
  let invalid = false;
  let position = cut;
  for (let index = 0; index < lines; index++) {
    let stop = window.indexOf(10, position);
    if (stop === -1 || stop > end) stop = end;
    const rendered = renderText(window.subarray(position, stripCr(window, position, stop)));
    if (rendered.invalid) invalid = true;
    output.push(rendered.text);
    position = stop + 1;
  }
  let content = output.join('\n');
  if (trailing && output.length) content += '\n';
  return { cut, content, linesReturned: output.length, invalid, short: lines < count && previous !== undefined };
}
