import test from 'node:test';
import assert from 'node:assert/strict';
import { FORMATS, compareTime, detectFormat, formatTime, parseQueryTime } from '../src/logs/time.js';
import { compileQuery, evaluate, foldAscii } from '../src/logs/query.js';
import { FileScanner } from '../src/logs/scanner.js';
import { renderText, tailLines } from '../src/logs/text.js';

const parse = (id, line, context = {}) => {
  const format = FORMATS.find((item) => item.id === id);
  const bytes = Buffer.from(line);
  if (!format.test(bytes, 0, bytes.length)) return null;
  const time = format.parse(bytes, 0, bytes.length, context);
  if (!time) return null;
  return formatTime(time);
};

test('timestamp formats parse common log headers byte-wise', () => {
  const cases = [
    ['iso', '2026-12-07 00:30:00.057 [trace] INFO x', '2026-12-07 00:30:00.057'],
    ['iso', '﻿[2026-12-07T00:30:00,5+08:00] WARN', '2026-12-07 00:30:00.500+08:00'],
    ['iso', '2026/12/07 00:30:00 plain', '2026-12-07 00:30:00.000'],
    ['iso', '2026-12-07T00:30:00.123456789Z', '2026-12-07 00:30:00.123Z'],
    ['iso', '2026-12-07T00:30:00-0530 x', '2026-12-07 00:30:00.000-05:30'],
    ['syslog', 'Sep  7 02:40:01 host kernel: x', '2026-09-07 02:40:01.000'],
    ['syslog', 'Sep 07 02:40:01 host kernel: x', '2026-09-07 02:40:01.000'],
    ['klog', 'I1207 00:30:00.123456   1 main.go:1] x', '2026-12-07 00:30:00.123'],
    ['access', '10.0.0.1 - - [07/Dec/2026:00:30:00 +0800] "GET / HTTP/1.1" 200', '2026-12-07 00:30:00.000+08:00'],
    ['json', '{"level":"info","ts":1796603400.25}', '2026-12-07 00:30:00.250Z'],
    ['json', '{"@timestamp":"2026-12-07T00:30:00.001Z","msg":"x"}', '2026-12-07 00:30:00.001Z'],
    ['json', '{"t":1796603400000}', '2026-12-07 00:30:00.000Z']
  ];
  const context = { referenceMs: Date.UTC(2026, 11, 10) };
  for (const [id, line, expected] of cases) assert.equal(parse(id, line, context), expected, line);
  for (const [id, line] of [['iso', '2026-13-07 00:30:00 x'], ['iso', '2026-12-07 24:00:00 x'], ['iso', '20261207 003000 x'], ['syslog', 'Foo  7 02:40:01 x'], ['access', '[07/Xyz/2026:00:30:00 +0800]'], ['iso', '\tat com.example.Foo(Foo.java:1)']]) {
    assert.equal(parse(id, line, context), null, line);
  }
});
test('year-less formats take the year from the file mtime and roll back across New Year', () => {
  const january = { referenceMs: Date.UTC(2027, 0, 2) };
  assert.equal(parse('syslog', 'Dec 31 23:59:59 host x', january), '2026-12-31 23:59:59.000');
  assert.equal(parse('syslog', 'Jan  1 00:00:01 host x', january), '2027-01-01 00:00:01.000');
});
test('format detection picks the dominant header format and ignores plain text', () => {
  const java = Buffer.from('2026-12-07 00:00:00.000 [a] ERROR x - boom\n\tat a.B(B.java:1)\n\tat c.D(D.java:2)\n2026-12-07 00:00:01.000 [a] INFO x - ok\n');
  assert.equal(detectFormat(java).id, 'iso');
  assert.equal(detectFormat(Buffer.from('Dec  7 00:00:00 h k: a\nDec  7 00:00:01 h k: b\n')).id, 'syslog');
  assert.equal(detectFormat(Buffer.from('hello\nworld\n')), null);
});
test('query times accept dates, minutes, fractions and offsets; comparisons use instants only when both sides have offsets', () => {
  assert.equal(formatTime(parseQueryTime('2026-12-07')), '2026-12-07 00:00:00.000');
  assert.equal(formatTime(parseQueryTime('2026-12-07T05:06')), '2026-12-07 05:06:00.000');
  assert.equal(formatTime(parseQueryTime('2026-12-07 05:06:07,8+0800')), '2026-12-07 05:06:07.800+08:00');
  for (const value of ['2026-02-30', '2026-12-07 25:00', '07/12/2026', '2026-12-07 05:06:07Zjunk']) assert.equal(parseQueryTime(value), null, value);
  const utc = parseQueryTime('2026-12-07 00:00:00Z');
  const china = parseQueryTime('2026-12-07 08:00:00+08:00');
  const wall = parseQueryTime('2026-12-07 08:00:00');
  assert.equal(compareTime(china, utc), 0);
  assert.equal(compareTime(wall, china), 0);
  assert.ok(compareTime(wall, utc) > 0);
});

test('queries match literal bytes with all/any/exclude and exact case folding', () => {
  const run = (options, line) => {
    const query = compileQuery(options);
    const bytes = Buffer.from(line);
    let view = bytes;
    if (query.fold && !query.unicode) view = foldAscii(bytes, bytes.length, Buffer.alloc(bytes.length), query.asciiTerms);
    return evaluate(query, view, 0, bytes.length);
  };
  // An `all` hit points at the longest term, which anchors the text clip.
  assert.equal(run({ keywords: ['timeout', 'order'] }, 'order 7 timeout'), 8);
  assert.equal(run({ keywords: ['timeout', 'missing'] }, 'order 7 timeout'), -1);
  assert.equal(run({ keywords: ['missing', 'timeout'], match: 'any' }, 'order 7 timeout'), 8);
  assert.equal(run({ keywords: ['timeout'], exclude: ['order'] }, 'order 7 timeout'), -1);
  assert.equal(run({ keywords: ['ERROR'], caseSensitive: false }, 'an error here'), 3);
  assert.equal(run({ keywords: ['.*'] }, 'abc'), -1);
  assert.equal(run({ keywords: ['错误'], caseSensitive: false }, '发生错误'), 6);
  // Folding never maps a non-ASCII byte onto an ASCII term byte or vice versa.
  const latin = Buffer.from([0xc3, 0x80, 0x41, 0xde, 0x7a]);
  for (const asciiTerms of [true, false]) {
    const folded = foldAscii(latin, latin.length, Buffer.alloc(latin.length), asciiTerms);
    assert.equal(folded[2], 0x61);
    for (const index of [0, 1, 3]) assert.ok(folded[index] >= 0x80);
  }
});
test('case-insensitive queries on random bytes agree with a reference implementation', () => {
  let seed = 7;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  const alphabet = Buffer.from('aAbBzZ \xc0\xc3\xde\xe0\xfe\x80', 'latin1');
  for (let round = 0; round < 500; round++) {
    const bytes = Buffer.alloc(40);
    for (let index = 0; index < bytes.length; index++) bytes[index] = alphabet[random() % alphabet.length];
    const query = compileQuery({ keywords: ['ab', 'Z'], caseSensitive: false });
    const view = foldAscii(bytes, bytes.length, Buffer.alloc(bytes.length), query.asciiTerms);
    const lower = Buffer.from(bytes.map((code) => (code >= 65 && code <= 90 ? code | 32 : code)));
    const expected = lower.includes('ab') && lower.includes('z');
    assert.equal(evaluate(query, view, 0, bytes.length) !== -1, expected, bytes.toString('hex'));
  }
});
test('Unicode case folding is exact for terms with non-ASCII cased letters', () => {
  const query = compileQuery({ keywords: ['ÉCHEC'], caseSensitive: false });
  assert.equal(query.unicode, true);
  const scanner = scan(Buffer.from('ok\nun échec ici\nfin\n'), { query });
  assert.deepEqual(scanner.map((match) => match.line), [2]);
});

const SAMPLE = Buffer.from([
  '2026-12-07 00:00:00.000 [main] INFO a - started\r\n',
  '2026-12-07 00:00:01.000 [main] ERROR a - failed to connect\n',
  '\tat net.Client.open(Client.java:10)\n',
  '\tat net.Pool.take(Pool.java:20) timeout\n',
  'plain continuation \xff bytes\n',
  '2026-12-07 00:00:02.000 [main] WARN a - ', 'x'.repeat(300), ' timeout\n',
  '2026-12-07 00:00:03.000 [main] INFO a - timeout recovered\n',
  '2026-12-07 00:00:04.000 [main] INFO a - tail timeout'
].join(''), 'latin1');
function scan(bytes, { query = compileQuery({ keywords: ['timeout'] }), unit = 'line', format, chunk = bytes.length, maxLineBytes = 1048576, since = null, until = null, count = null } = {}) {
  const matches = [];
  let detected = format;
  if (detected === undefined) detected = detectFormat(bytes);
  const scanner = new FileScanner({ query, format: detected, timeContext: {}, unit, since, until, maxLineBytes, emit: (match) => { matches.push(match); return true; }, count });
  for (let offset = 0; offset < bytes.length; offset += chunk) scanner.push(bytes.subarray(offset, offset + chunk));
  scanner.finish(true);
  matches.scanner = scanner;
  return matches;
}
const summary = (matches) => matches.map(({ line, offset, time, text, lines, next }) => ({ line, offset, time, text, lines, next: next.offset }));

test('scanner results do not depend on chunk boundaries in line and record mode', () => {
  for (const unit of ['line', 'record']) {
    for (const maxLineBytes of [1048576, 100]) {
      const expected = summary(scan(SAMPLE, { unit, maxLineBytes }));
      assert.ok(expected.length > 0);
      for (const chunk of [1, 2, 7, 64, 333]) assert.deepEqual(summary(scan(SAMPLE, { unit, chunk, maxLineBytes })), expected, `${unit} ${maxLineBytes} ${chunk}`);
    }
  }
});
test('line mode reports line numbers, offsets, header times and stripped CR', () => {
  const matches = scan(SAMPLE);
  assert.deepEqual(matches.map((match) => match.line), [4, 6, 7, 8]);
  assert.equal(matches[0].text, '\tat net.Pool.take(Pool.java:20) timeout');
  assert.equal(formatTime(matches[0].time), '2026-12-07 00:00:01.000');
  assert.equal(matches[0].offset, SAMPLE.indexOf('\tat net.Pool'));
  assert.equal(matches[3].text, '2026-12-07 00:00:04.000 [main] INFO a - tail timeout');
  const plain = scan(Buffer.from('a\r\nfind\r\n'), { query: compileQuery({ keywords: ['find'] }), format: null });
  assert.deepEqual(plain.map((match) => [match.line, match.text]), [[2, 'find']]);
});
test('record mode keeps stack traces with their header and reports the record time', () => {
  const matches = scan(SAMPLE, { unit: 'record' });
  assert.deepEqual(matches.map((match) => [match.line, match.lines]), [[2, 4], [6, 1], [7, 1], [8, 1]]);
  assert.ok(matches[0].text.startsWith('2026-12-07 00:00:01.000 [main] ERROR a - failed to connect\n\tat net.Client'));
  assert.ok(matches[0].text.includes('�'));
  assert.equal(matches[0].invalid, true);
  const errors = scan(SAMPLE, { unit: 'record', query: compileQuery({ keywords: ['ERROR', 'Pool.java'] }) });
  assert.equal(errors.length, 1);
  assert.equal(scan(SAMPLE, { unit: 'line', query: compileQuery({ keywords: ['ERROR', 'Pool.java'] }) }).length, 0);
});
test('time windows use the record header time for continuation lines', () => {
  const since = parseQueryTime('2026-12-07 00:00:01');
  const until = parseQueryTime('2026-12-07 00:00:02.500');
  assert.deepEqual(scan(SAMPLE, { since, until }).map((match) => match.line), [4, 6]);
  assert.deepEqual(scan(SAMPLE, { since, until, unit: 'record' }).map((match) => match.line), [2, 6]);
  const later = scan(SAMPLE, { since: parseQueryTime('2026-12-07 00:00:03') });
  assert.deepEqual(later.map((match) => match.line), [7, 8]);
});
test('long lines are examined on a bounded prefix, counted and never shift line numbers', () => {
  const bytes = Buffer.from(`${'a'.repeat(5000)} needle-late\nneedle-early ${'b'.repeat(5000)}\nneedle\n`);
  for (const chunk of [bytes.length, 100, 4096]) {
    const matches = scan(bytes, { query: compileQuery({ keywords: ['needle'] }), format: null, chunk, maxLineBytes: 1000 });
    assert.deepEqual(matches.map((match) => match.line), [2, 3]);
    assert.equal(matches.scanner.longLines, 2);
    assert.ok(matches[0].text.length <= 520);
  }
});
test('until stops the scan only after a header beyond the skew bound', () => {
  const rows = [];
  for (let second = 0; second < 200; second++) rows.push(`2026-12-07 00:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')}.000 x hit\n`);
  const matches = scan(Buffer.from(rows.join('')), { query: compileQuery({ keywords: ['hit'] }), until: parseQueryTime('2026-12-07 00:00:10') });
  assert.equal(matches.length, 11);
  assert.equal(matches.scanner.reachedUntil, true);
  assert.ok(matches.scanner.line < 100);
  // Disorder beyond the skew, once seen, disables the early stop.
  const until = parseQueryTime('2026-12-07 00:02:00');
  const repeated = Buffer.from(rows.slice(0, 100).join('') + rows.join(''));
  const late = scan(repeated, { query: compileQuery({ keywords: ['hit'] }), until });
  assert.equal(late.length, 100 + 121);
  assert.equal(late.scanner.unordered, true);
  assert.equal(late.scanner.reachedUntil, false);
  assert.equal(scan(Buffer.from(rows.join('')), { query: compileQuery({ keywords: ['hit'] }), until }).scanner.reachedUntil, true);
});
test('text helpers render NUL padding, invalid bytes and tail windows', () => {
  assert.deepEqual(renderText(Buffer.from([0x61, 0, 0, 0, 0, 0x62, 0, 0x63])), { text: 'a[NUL×4]b\u0000c', invalid: false });
  assert.equal(renderText(Buffer.from([0xe4, 0xb8])).invalid, true);
  assert.deepEqual(tailLines(Buffer.from('partial\none\ntwo\n'), 0x61, 5), { cut: 8, content: 'one\ntwo\n', linesReturned: 2, invalid: false, short: true });
  assert.equal(tailLines(Buffer.from('a\r\nb\r\n'), undefined, 1).content, 'b\n');
});
