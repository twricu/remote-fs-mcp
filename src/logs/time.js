import { TIME } from '../common/constants.js';

// Timestamps are compared as written (wall clock). Only when both the record
// and the query carry a UTC offset are they compared as instants.
const MONTHS = new Map(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map((name, index) => [name, index + 1]));
const DAY_MS = 86400000;
const digit = (code) => code >= 48 && code <= 57;
const number = (bytes, start, length) => {
  let value = 0;
  for (let index = start; index < start + length; index++) {
    const code = bytes[index];
    if (!digit(code)) return -1;
    value = value * 10 + code - 48;
  }
  return value;
};
const month = (bytes, start) => {
  if (start + 3 > bytes.length) return 0;
  return MONTHS.get(String.fromCharCode(bytes[start] | 32, bytes[start + 1] | 32, bytes[start + 2] | 32)) ?? 0;
};
function stamp(year, mon, day, hour, minute, second, millis, offset) {
  if (mon < 1 || mon > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  return { wall: Date.UTC(year, mon - 1, day, hour, minute, second, millis), offset };
}
// Fraction digits and an optional Z / ±HH[:]MM suffix after a seconds field.
function tail(bytes, index, end) {
  let millis = 0;
  if (index < end && (bytes[index] === 46 || bytes[index] === 44) && index + 1 < end && digit(bytes[index + 1])) {
    index++;
    let scale = 100;
    while (index < end && digit(bytes[index])) { millis += (bytes[index] - 48) * scale; scale /= 10; index++; }
    millis = Math.floor(millis);
  }
  let offset = null;
  if (index < end && bytes[index] === 90) offset = 0;
  else if (index + 5 <= end && (bytes[index] === 43 || bytes[index] === 45)) {
    let sign = 1;
    if (bytes[index] === 45) sign = -1;
    const hours = number(bytes, index + 1, 2);
    let minutes = -1;
    if (bytes[index + 3] === 58 && index + 6 <= end) minutes = number(bytes, index + 4, 2);
    else if (bytes[index + 3] !== 58) minutes = number(bytes, index + 3, 2);
    if (hours >= 0 && hours <= 14 && minutes >= 0 && minutes < 60) offset = sign * (hours * 60 + minutes);
  }
  return { millis, offset };
}
function isoAt(bytes, start, end) {
  if (end - start < 19) return null;
  const separator = bytes[start + 4];
  if ((separator !== 45 && separator !== 47) || bytes[start + 7] !== separator) return null;
  if ((bytes[start + 10] !== 84 && bytes[start + 10] !== 32) || bytes[start + 13] !== 58 || bytes[start + 16] !== 58) return null;
  const year = number(bytes, start, 4); const mon = number(bytes, start + 5, 2); const day = number(bytes, start + 8, 2);
  const hour = number(bytes, start + 11, 2); const minute = number(bytes, start + 14, 2); const second = number(bytes, start + 17, 2);
  if (year < 0 || mon < 0 || day < 0 || hour < 0 || minute < 0 || second < 0) return null;
  const { millis, offset } = tail(bytes, start + 19, end);
  return stamp(year, mon, day, hour, minute, second, millis, offset);
}
function lineStart(bytes, start, end) {
  if (start + 3 <= end && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf) return start + 3;
  return start;
}
// Year-less formats (syslog, klog) take the year from the file mtime and roll
// back one year when the date would otherwise be after the file was written.
function inferYear(context, mon, day) {
  const reference = new Date(context.referenceMs ?? Date.now());
  const year = reference.getUTCFullYear();
  if (Date.UTC(year, mon - 1, day) > reference.getTime() + DAY_MS) return year - 1;
  return year;
}
const JSON_KEYS = ['"@timestamp"', '"timestamp"', '"time"', '"ts"', '"@t"', '"datetime"', '"date"', '"t"'].map((key) => Buffer.from(key));

function jsonValueStart(bytes, start, end) {
  const head = bytes.subarray(start, Math.min(end, start + 1024));
  for (const key of JSON_KEYS) {
    const found = head.indexOf(key);
    if (found < 0) continue;
    let index = start + found + key.length;
    while (index < end && (bytes[index] === 32 || bytes[index] === 58)) index++;
    return index;
  }
  return -1;
}

// Whether more bytes from this line could still change its timestamp.
// JSON key priority is determined inside the first 1024 bytes. Other
// formats locate the seconds field within 160 bytes (access logs may
// have a client prefix). Fractions can be longer than those prefixes.
export function headerComplete(bytes, format) {
  const end = bytes.length;
  let from = 160;
  if (format.id === 'json') {
    if (end < 1024) return false;
    let index = jsonValueStart(bytes, 0, end);
    if (index < 0) return true;
    if (index === end) return false;
    if (bytes[index] === 34) from = index + 1 + 19;
    else {
      while (index < end && (digit(bytes[index]) || bytes[index] === 46)) index++;
      return index < end;
    }
  } else if (format.id === 'iso') {
    from = lineStart(bytes, 0, end);
    if (bytes[from] === 91) from++;
    from += 19;
  } else if (format.id === 'syslog') from = lineStart(bytes, 0, end) + 15;
  else if (format.id === 'klog') from = lineStart(bytes, 0, end) + 14;
  else if (end >= 160) {
    const open = bytes.indexOf(91);
    if (open < 0 || open >= 128) return true;
    from = open + 21;
    if (bytes[from] === 32) from++;
  }
  if (end <= from) return false;
  if (bytes[from] === 44 || bytes[from] === 46) {
    from++;
    while (from < end && digit(bytes[from])) from++;
  }
  if (from === end) return false;
  if (bytes[from] === 43 || bytes[from] === 45) return end - from >= 6;
  return true;
}

export const FORMATS = Object.freeze([
  {
    id: 'iso',
    test(bytes, start, end) {
      let index = lineStart(bytes, start, end);
      if (bytes[index] === 91) index++;
      return end - index >= 19 && digit(bytes[index]) && digit(bytes[index + 3]) && digit(bytes[index + 18]) && bytes[index + 13] === 58;
    },
    parse(bytes, start, end) {
      let index = lineStart(bytes, start, end);
      if (bytes[index] === 91) index++;
      return isoAt(bytes, index, end);
    }
  },
  {
    id: 'syslog',
    test(bytes, start, end) {
      const index = lineStart(bytes, start, end);
      return end - index >= 15 && month(bytes, index) > 0 && bytes[index + 3] === 32 && bytes[index + 9] === 58 && bytes[index + 12] === 58;
    },
    parse(bytes, start, end, context) {
      const index = lineStart(bytes, start, end);
      const mon = month(bytes, index);
      let day = number(bytes, index + 4, 2);
      if (bytes[index + 4] === 32) day = number(bytes, index + 5, 1);
      const hour = number(bytes, index + 7, 2); const minute = number(bytes, index + 10, 2); const second = number(bytes, index + 13, 2);
      if (!mon || day < 0 || hour < 0 || minute < 0 || second < 0) return null;
      const { millis } = tail(bytes, index + 15, end);
      return stamp(inferYear(context, mon, day), mon, day, hour, minute, second, millis, null);
    }
  },
  {
    id: 'klog',
    test(bytes, start, end) {
      const index = lineStart(bytes, start, end);
      const level = bytes[index];
      return end - index >= 14 && (level === 73 || level === 87 || level === 69 || level === 70) && digit(bytes[index + 1]) && bytes[index + 5] === 32 && bytes[index + 8] === 58 && bytes[index + 11] === 58;
    },
    parse(bytes, start, end, context) {
      const index = lineStart(bytes, start, end);
      const mon = number(bytes, index + 1, 2); const day = number(bytes, index + 3, 2);
      const hour = number(bytes, index + 6, 2); const minute = number(bytes, index + 9, 2); const second = number(bytes, index + 12, 2);
      if (mon < 0 || day < 0 || hour < 0 || minute < 0 || second < 0) return null;
      const { millis } = tail(bytes, index + 14, end);
      return stamp(inferYear(context, mon, day), mon, day, hour, minute, second, millis, null);
    }
  },
  {
    // Apache/nginx access logs: client [11/Dec/2026:10:20:30 +0800] "GET ...
    id: 'access',
    test(bytes, start, end) {
      const open = bytes.subarray(start, Math.min(end, start + 128)).indexOf(91);
      if (open === -1) return false;
      const index = start + open + 1;
      return end - index >= 20 && bytes[index + 2] === 47 && bytes[index + 6] === 47 && bytes[index + 11] === 58 && month(bytes, index + 3) > 0;
    },
    parse(bytes, start, end) {
      const open = bytes.subarray(start, Math.min(end, start + 128)).indexOf(91);
      if (open === -1) return null;
      const index = start + open + 1;
      const day = number(bytes, index, 2); const mon = month(bytes, index + 3); const year = number(bytes, index + 7, 4);
      const hour = number(bytes, index + 12, 2); const minute = number(bytes, index + 15, 2); const second = number(bytes, index + 18, 2);
      if (day < 0 || !mon || year < 0 || hour < 0 || minute < 0 || second < 0) return null;
      let position = index + 20;
      if (bytes[position] === 32) position++;
      const { millis, offset } = tail(bytes, position, end);
      return stamp(year, mon, day, hour, minute, second, millis, offset);
    }
  },
  {
    // JSON lines; each line is a record. Values may be ISO strings or epoch numbers.
    id: 'json',
    test(bytes, start) { return bytes[lineStart(bytes, start, start + 3)] === 123; },
    parse(bytes, start, end) {
      let index = jsonValueStart(bytes, start, end);
      if (index < 0 || index >= end) return null;
      if (bytes[index] === 34) return isoAt(bytes, index + 1, end);
      if (digit(bytes[index])) {
        let value = 0;
        let fraction = 0;
        let scale = 0.1;
        while (index < end && digit(bytes[index])) { value = value * 10 + bytes[index] - 48; index++; }
        if (bytes[index] === 46) { index++; while (index < end && digit(bytes[index])) { fraction += (bytes[index] - 48) * scale; scale /= 10; index++; } }
        let millis = (value + fraction) * 1000;
        if (value > 1e17) millis = value / 1e6;
        else if (value > 1e14) millis = value / 1e3;
        else if (value > 1e11) millis = value + fraction;
        return { wall: Math.floor(millis), offset: 0 };
      }
      return null;
    }
  }
]);

// Pick the format whose header test and parser agree on the most sample lines.
export function detectFormat(bytes, context = {}) {
  let best = null;
  let bestCount = 0;
  for (const format of FORMATS) {
    let count = 0;
    let start = 0;
    for (let lines = 0; start < bytes.length && lines < TIME.SAMPLE_LINES; lines++) {
      let end = bytes.indexOf(10, start);
      if (end === -1) end = bytes.length;
      if (format.test(bytes, start, end) && format.parse(bytes, start, end, context)) count++;
      start = end + 1;
    }
    if (count > bestCount) { best = format; bestCount = count; }
  }
  return best;
}
export function compareTime(record, query) {
  if (record.offset !== null && query.offset !== null) return (record.wall - record.offset * 60000) - (query.wall - query.offset * 60000);
  return record.wall - query.wall;
}
const QUERY = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/u;
export function parseQueryTime(value) {
  const match = value.match(QUERY);
  if (!match) return null;
  const [, year, mon, day, hour = '0', minute = '0', second = '0', fraction = '', zone] = match;
  let offset = null;
  if (zone === 'Z') offset = 0;
  else if (zone) {
    const digits = zone.replace(':', '');
    let sign = 1;
    if (digits[0] === '-') sign = -1;
    offset = sign * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)));
  }
  const parsed = stamp(Number(year), Number(mon), Number(day), Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, '0').slice(0, 3)), offset);
  if (!parsed) return null;
  const check = new Date(parsed.wall);
  if (check.getUTCDate() !== Number(day)) return null;
  return parsed;
}
const pad = (value, length = 2) => String(value).padStart(length, '0');
export function formatTime(record, precision = 'ms') {
  const date = new Date(record.wall);
  let text = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  if (precision === 'minute') return text;
  text += `:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`;
  if (record.offset === 0) text += 'Z';
  else if (record.offset !== null) {
    const absolute = Math.abs(record.offset);
    let sign = '+';
    if (record.offset < 0) sign = '-';
    text += `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  }
  return text;
}
export function serializeTime(record) {
  if (!record) return null;
  return [record.wall, record.offset];
}
export function deserializeTime(value) {
  if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0])) return null;
  if (value[1] !== null && !(Number.isInteger(value[1]) && Math.abs(value[1]) <= 900)) return null;
  return { wall: value[0], offset: value[1] };
}
