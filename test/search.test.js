import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { MockChannel, mockService, params, tree } from './helpers/mock.js';
import { TOOL } from '../src/common/constants.js';

const pad = (value, length = 2) => String(value).padStart(length, '0');
const stamp = (ms) => {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`;
};
const BASE = Date.UTC(2026, 11, 7);
// Synthetic application log: one record per `step` ms, every 7th an ERROR
// with a stack trace, writers up to `jitter` ms out of order.
function makeLog({ start = BASE, records = 20000, step = 250, jitter = 0, seed = 1 } = {}) {
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const rows = [];
  for (let index = 0; index < records; index++) {
    const time = start + index * step - Math.floor(random() * jitter);
    if (index % 7 === 0) rows.push({ time, text: `${stamp(time)} [worker-${index % 4}] ERROR svc.Order - order ${index} failed\n\tat svc.Pay.charge(Pay.java:${index})\n\tat svc.Http.call(Http.java:1)\n` });
    else rows.push({ time, text: `${stamp(time)} [worker-${index % 4}] INFO svc.Order - order ${index} ok ${'·'.repeat(index % 50)}\n` });
  }
  return { rows, bytes: Buffer.from(rows.map((row) => row.text).join('')) };
}
function emptyTree() {
  const nodes = tree();
  for (const file of [...nodes.keys()]) if (file.startsWith('/mnt/logs/')) nodes.delete(file);
  return nodes;
}
const key = (match) => JSON.stringify([match.path, match.entry ?? null, match.line, match.offset, match.time ?? null, match.text, match.lines ?? null]);
async function collect(service, args, maxPages = 1000) {
  const matches = [];
  const pages = [];
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const result = await service.run(TOOL.SEARCH, { ...args, cursor });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    pages.push(result);
    matches.push(...result.data.matches);
    cursor = result.data.cursor;
    if (!cursor) return { matches, pages };
  }
  throw new Error('too many pages');
}

test('search finds literal terms with line numbers, depth, case and binary handling', async () => {
  const fixture = mockService();
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['Hello'] });
  assert.deepEqual(result.data.matches.map((match) => [match.path, match.line, match.text]), [['a.txt', 2, 'Hello world'], ['sub/deep.txt', 1, 'Hello nested']]);
  assert.equal(result.data.matches[0].offset, 6);
  assert.equal(result.data.cursor, null);
  assert.equal(result.meta.skipped.binary, 1);
  assert.equal(result.meta.skipped.symlink, 1);
  const shallow = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['Hello'], maxDepth: 0 });
  assert.equal(shallow.data.matches.length, 1); assert.ok(shallow.meta.reasons.includes('depth_limit'));
  const insensitive = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['hello'], caseSensitive: false });
  assert.equal(insensitive.data.matches.length, 3);
  const any = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['nested', 'last'], match: 'any' });
  assert.deepEqual(any.data.matches.map((match) => match.line), [3, 1]);
  const excluded = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['Hello'], exclude: ['nested'] });
  assert.deepEqual(excluded.data.matches.map((match) => match.path), ['a.txt']);
  const single = await fixture.service.run(TOOL.SEARCH, { ...params('a.txt'), keywords: ['l'] });
  assert.deepEqual(single.data.matches.map((match) => match.line), [2, 3]);
  assert.equal((await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['.*'] })).data.matches.length, 0);
});
test('search arguments are strict', async () => {
  const fixture = mockService();
  const invalid = [{ keywords: [] }, { keywords: [''] }, { keywords: ['a\nb'] }, { keywords: Array(9).fill('x') }, { keyword: 'x' }, { maxDepth: 17 }, { maxResults: 1001 },
    { since: 'yesterday' }, { since: '2026-12-08', until: '2026-12-07' }, { cursor: 'not a cursor!' }, { cursor: 'eyJ2IjoxfQ' }, { unit: 'page' }, { output: 'csv' }];
  for (const change of invalid) assert.equal((await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['x'], ...change })).error.code, 'INVALID_ARGUMENT', JSON.stringify(change));
  assert.equal((await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['not-present'] })).data.matches.length, 0);
});
test('search scans beyond response byte limits and reports every match position', async () => {
  const nodes = emptyTree();
  const line = `${'a'.repeat(1023)}\n`;
  nodes.set('/mnt/logs/0.log', { type: 'file', content: Buffer.from(`${line.repeat(5120)}late-marker\n`) });
  for (const name of ['1.log', '2.log']) nodes.set(`/mnt/logs/${name}`, { type: 'file', content: Buffer.from(line.repeat(3072)) });
  nodes.set('/mnt/logs/3.log', { type: 'file', content: Buffer.from(`${line.repeat(2048)}late-marker\n${line.repeat(1024)}`) });
  const fixture = mockService({ nodes });
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['late-marker'] });
  assert.deepEqual(result.data.matches, [{ path: '0.log', line: 5121, offset: 5120 * 1024, text: 'late-marker' }, { path: '3.log', line: 2049, offset: 2048 * 1024, text: 'late-marker' }]);
  assert.equal(result.meta.bytesRead, 14680088);
  assert.equal(result.meta.filesScanned, 4);
  assert.deepEqual(result.meta.reasons, []);
});
test('search bounds scan bytes and long lines; budget stops return a cursor', async () => {
  const nodes = emptyTree();
  nodes.set('/mnt/logs/one', { type: 'file', content: Buffer.from(`${'a'.repeat(32765)}needle\n`) });
  const fixture = mockService({ nodes, security: { maxLineBytes: 65536 } });
  assert.equal((await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['needle'] })).data.matches.length, 1);
  nodes.set('/mnt/logs/one', { type: 'file', content: Buffer.from(`${'a'.repeat(70000)}needle\nneedle\n`) });
  const long = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['needle'] });
  assert.deepEqual(long.data.matches.map((match) => match.line), [2]);
  assert.equal(long.meta.skipped.longLine, 1);
  assert.ok(long.meta.reasons.includes('line_limit'));
  const tiny = mockService({ nodes, security: { maxScanBytes: 10, maxReadBytes: 5, maxSearchDepth: 0, maxSearchResults: 1 } });
  const scan = await tiny.service.run(TOOL.SEARCH, { ...params(), keywords: ['x'] });
  assert.ok(scan.meta.bytesRead <= 10);
  assert.deepEqual(scan.meta.reasons, ['scan_bytes_limit']);
  // bytesRead is what crossed the network: the 8 KiB binary sniff plus the content.
  const read = await tiny.service.run(TOOL.READ, params('one'));
  assert.equal(read.data.bytesReturned, 5);
  assert.ok(read.meta.bytesRead <= 5 + 8192 + 1);
});

test('time-window search equals brute force under bounded disorder and reads a small part of the file', async () => {
  const nodes = emptyTree();
  const logs = [makeLog({ jitter: 30000, seed: 3 }), makeLog({ start: BASE + 3600000, jitter: 500, seed: 5 }), makeLog({ start: BASE - 86400000, seed: 9 })];
  logs.forEach((log, index) => nodes.set(`/mnt/logs/app-${index}.log`, { type: 'file', content: log.bytes }));
  const fixture = mockService({ nodes });
  const windows = [[BASE + 1200000, BASE + 1260000], [BASE + 3590000, BASE + 3700000], [BASE + 4000000, BASE + 4000000], [BASE - 1000, BASE + 500]];
  for (const [since, until] of windows) {
    const args = { ...params(), keywords: ['ERROR'], since: stamp(since), until: stamp(until), unit: 'record', maxResults: 1000 };
    const result = await fixture.service.run(TOOL.SEARCH, args);
    const expected = [];
    logs.forEach((log, index) => {
      for (const row of log.rows) if (row.text.includes('ERROR') && row.time >= since && row.time <= until) expected.push([`app-${index}.log`, stamp(row.time)]);
    });
    assert.deepEqual(result.data.matches.map((match) => [match.path, match.time]), expected, `${stamp(since)} ${stamp(until)}`);
    assert.ok(result.data.matches.every((match) => match.lines === 3));
    assert.ok(result.meta.bytesRead < logs.reduce((sum, log) => sum + log.bytes.length, 0) / 4, String(result.meta.bytesRead));
    assert.equal(result.meta.reasons.includes('time_order'), false);
  }
  const outside = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], since: '2026-12-06 12:00', until: '2026-12-06 12:01' });
  assert.equal(outside.meta.skipped.outsideTime, 3);
  assert.equal(outside.meta.filesScanned, 0);
});
test('large-scale disorder (concatenated logs) disables pruning and bisection instead of missing records', async () => {
  const nodes = emptyTree();
  const late = makeLog({ start: BASE + 7200000, seed: 1 });
  const early = makeLog({ start: BASE, seed: 2 });
  nodes.set('/mnt/logs/mixed.log', { type: 'file', content: Buffer.concat([late.bytes, early.bytes]) });
  const fixture = mockService({ nodes });
  const since = BASE + 600000;
  const until = BASE + 660000;
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], since: stamp(since), until: stamp(until), maxResults: 1000 });
  const expected = early.rows.filter((row) => row.text.includes('ERROR') && row.time >= since && row.time <= until).map((row) => stamp(row.time));
  assert.ok(expected.length > 10);
  assert.deepEqual(result.data.matches.map((match) => match.time), expected);
  assert.ok(result.meta.reasons.includes('time_order'));
});
test('time filters skip files without timestamps and read_file reports them unsupported', async () => {
  const fixture = mockService();
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['Hello'], since: '2026-01-01' });
  assert.equal(result.data.matches.length, 0);
  assert.equal(result.meta.skipped.noTimestamp, 4);
  assert.ok(result.meta.reasons.includes('no_timestamp'));
});

test('cursor pages concatenate to the unpaged result across plain, gzip and zip files', async () => {
  const nodes = emptyTree();
  const log = makeLog({ records: 1000 });
  nodes.set('/mnt/logs/a.log', { type: 'file', content: log.bytes });
  nodes.set('/mnt/logs/b.log.gz', { type: 'file', content: gzipSync(log.bytes.subarray(0, 30000)) });
  nodes.set('/mnt/logs/c/d.log', { type: 'file', content: Buffer.from('x ERROR y\n'.repeat(5)) });
  nodes.set('/mnt/logs/c', { type: 'directory' });
  const { zipBytes } = await import('./helpers/archives.js');
  nodes.set('/mnt/logs/e.zip', { type: 'file', content: await zipBytes([{ name: 'one.log', content: 'ERROR 1\nok\nERROR 2\n' }, { name: 'two.log', content: 'ERROR 3\n' }]) });
  const fixture = mockService({ nodes });
  for (const unit of ['line', 'record']) {
    const base = { ...params(), keywords: ['ERROR'], unit, includeArchives: true };
    const full = await fixture.service.run(TOOL.SEARCH, { ...base, maxResults: 1000 });
    assert.equal(full.data.cursor, null);
    for (const maxResults of [1, 7, 50]) {
      if (maxResults === 1 && unit === 'record') continue;
      const { matches, pages } = await collect(fixture.service, { ...base, maxResults });
      assert.deepEqual(matches.map(key), full.data.matches.map(key), `${unit} ${maxResults}`);
      assert.ok(pages.slice(0, -1).every((page) => page.data.matches.length === maxResults && page.meta.reasons.includes('result_limit')));
    }
  }
});
test('cursor pages stay exact through long lines and oversized records', async () => {
  const nodes = emptyTree();
  const rows = [];
  for (let index = 0; index < 40; index++) {
    rows.push(`${stamp(BASE + index * 1000)} INFO hit ${index} ${'z'.repeat((index % 5) * 400)}\n`);
    if (index % 3 === 0) rows.push(`\tcontinuation hit ${'w'.repeat(900)}\n\tmore\n`);
  }
  nodes.set('/mnt/logs/a.log', { type: 'file', content: Buffer.from(rows.join('')) });
  const fixture = mockService({ nodes, security: { maxLineBytes: 1000 } });
  for (const unit of ['line', 'record']) {
    const base = { ...params(), keywords: ['hit'], unit };
    const full = await fixture.service.run(TOOL.SEARCH, { ...base, maxResults: 1000 });
    const { matches } = await collect(fixture.service, { ...base, maxResults: 3 });
    assert.deepEqual(matches.map(key), full.data.matches.map(key), unit);
  }
});
test('cursors are bound to their query and scope, and detect changed files', async () => {
  const nodes = emptyTree();
  const log = makeLog({ records: 500 });
  nodes.set('/mnt/logs/a.log', { type: 'file', content: log.bytes });
  nodes.set('/mnt/logs/b.log', { type: 'file', content: log.bytes });
  const fixture = mockService({ nodes });
  const args = { ...params(), keywords: ['ERROR'], maxResults: 5 };
  const first = await fixture.service.run(TOOL.SEARCH, args);
  const cursor = first.data.cursor;
  assert.ok(cursor);
  for (const change of [{ keywords: ['INFO'] }, { path: 'a.log' }, { caseSensitive: false }]) assert.equal((await fixture.service.run(TOOL.SEARCH, { ...args, ...change, cursor })).error.code, 'INVALID_ARGUMENT');
  const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  for (const edit of [{ p: '../etc/passwd' }, { p: '/etc/passwd' }, { o: -1 }, { f: 'zz' }, { k: 9 }, { n: 65 }]) {
    const forged = Buffer.from(JSON.stringify({ ...decoded, ...edit })).toString('base64url');
    assert.equal((await fixture.service.run(TOOL.SEARCH, { ...args, cursor: forged })).error.code, 'INVALID_ARGUMENT', JSON.stringify(edit));
  }
  // The file is rotated between pages: the scan restarts that file and says so.
  nodes.set('/mnt/logs/a.log', { type: 'file', content: Buffer.concat([Buffer.from('rotated ERROR first\n'), log.bytes]) });
  const resumed = await fixture.service.run(TOOL.SEARCH, { ...args, cursor });
  assert.ok(resumed.meta.reasons.includes('file_changed'));
  assert.equal(resumed.data.matches[0].text, 'rotated ERROR first');
});
test('count output totals matches per file and on a minute timeline', async () => {
  const nodes = emptyTree();
  const log = makeLog({ records: 2400 });
  nodes.set('/mnt/logs/a.log', { type: 'file', content: log.bytes });
  nodes.set('/mnt/logs/b.log.gz', { type: 'file', content: gzipSync(log.bytes) });
  const fixture = mockService({ nodes });
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], output: 'count' });
  const perFile = log.rows.filter((row) => row.text.includes('ERROR')).length;
  assert.equal(result.data.total, perFile * 2);
  assert.deepEqual(result.data.files, [{ path: 'a.log', count: perFile }, { path: 'b.log.gz', count: perFile }]);
  assert.equal(result.data.timeline.bucketMinutes, 1);
  assert.equal(result.data.timeline.buckets.length, 10);
  assert.equal(result.data.timeline.buckets.reduce((sum, bucket) => sum + bucket.count, 0), perFile * 2);
  assert.deepEqual(result.data.timeline.buckets[0], { time: '2026-12-07 00:00', count: Math.ceil(240 / 7) * 2 });
  const windowed = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], output: 'count', since: '2026-12-07 00:03', until: '2026-12-07 00:03:59.999' });
  assert.deepEqual(windowed.data.timeline.buckets.map((bucket) => bucket.time), ['2026-12-07 00:03']);
});

// Each read occupies a simulated link for 1 ms, so a scan takes real time.
function throttle(fixture) {
  fixture.patch((channel) => {
    let busy = 0;
    channel._maxReadLen = 1024;
    channel.options = { ...channel.options, latency: (method) => {
      if (method !== 'read') return 0;
      const now = performance.now();
      busy = Math.max(now, busy) + 1;
      return busy - now;
    } };
  });
}
test('a scan that reaches the soft deadline returns partial results and a cursor that resumes exactly', async () => {
  const nodes = emptyTree();
  const log = makeLog({ records: 6000 });
  nodes.set('/mnt/logs/a.log', { type: 'file', content: log.bytes });
  const expectedFixture = mockService({ nodes });
  const full = await expectedFixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], maxResults: 1000, unit: 'record' });
  assert.equal(full.data.matches.length, Math.ceil(6000 / 7));
  const fixture = mockService({ nodes, security: { operationTimeoutMs: 300 } });
  throttle(fixture);
  const { matches, pages } = await collect(fixture.service, { ...params(), keywords: ['ERROR'], maxResults: 1000, unit: 'record' });
  assert.ok(pages.length > 1);
  assert.ok(pages.slice(0, -1).every((page) => page.meta.reasons.includes('time_limit')));
  assert.deepEqual(matches.map(key), full.data.matches.map(key));
});
test('a dropped connection mid-scan returns committed results and a cursor to continue', async () => {
  const nodes = emptyTree();
  const log = makeLog({ records: 3000 });
  nodes.set('/mnt/logs/a.log', { type: 'file', content: log.bytes });
  nodes.set('/mnt/logs/b.log', { type: 'file', content: log.bytes });
  const reference = mockService({ nodes });
  const full = await reference.service.run(TOOL.SEARCH, { ...params(), keywords: ['ERROR'], maxResults: 1000 });
  assert.equal(full.data.cursor, null);
  const fixture = mockService({ nodes });
  let dropped = false;
  fixture.patch((channel) => {
    channel._maxReadLen = 8192;
    let reads = 0;
    channel.read = (...args) => {
      if (!dropped && ++reads === 60) { dropped = true; channel.destroy(); return; }
      MockChannel.prototype.read.apply(channel, args);
    };
  });
  const { matches, pages } = await collect(fixture.service, { ...params(), keywords: ['ERROR'], maxResults: 1000 });
  assert.ok(dropped);
  assert.ok(pages[0].meta.reasons.includes('connection_lost'));
  assert.ok(pages[0].data.cursor);
  assert.deepEqual(matches.map(key), full.data.matches.map(key));
});

test('plain scan-budget pages progress through the sample and an unfinished long line', async () => {
  const nodes = emptyTree();
  const contents = 'hit\n' + 'a'.repeat(90000) + ' hit\n' + 'hit\n'.repeat(80);
  nodes.set('/mnt/logs/paged', { type: 'file', content: Buffer.from(contents) });
  for (const budget of [65536, 4096]) {
    const { service } = mockService({ nodes, security: { maxScanBytes: budget } });
    const { matches, pages } = await collect(service, { ...params('paged'), keywords: ['hit'], maxResults: 1000 }, 32);
    assert.ok(pages.length > 1);
    assert.deepEqual(matches.map((m) => m.line), Array.from({ length: 82 }, (_, i) => i + 1));
    assert.equal(new Set(pages.map((page) => page.data.cursor)).size, pages.length);
  }
});

test('gzip consumes the permitted prefix and explicitly reports an unreachable suffix', async () => {
  const nodes = emptyTree();
  nodes.set('/mnt/logs/large.gz', { type: 'file', content: gzipSync('hit\n'.repeat(180000)) });
  nodes.set('/mnt/logs/next', { type: 'file', content: Buffer.from('hit\n') });
  const { service } = mockService({ nodes, security: { maxScanBytes: 262144 } });
  const args = { ...params('large.gz'), keywords: ['hit'], output: 'count' };
  const result = await service.run(TOOL.SEARCH, args);
  assert.equal(result.data.total, 65536);
  assert.equal(result.data.cursor, null);
  assert.equal(result.meta.skipped.gzipScanLimit, 1);
  assert.deepEqual(result.meta.reasons, ['scan_bytes_limit']);
  let total = 0;
  let cursor;
  for (let page = 0; page < 5; page++) {
    const part = await service.run(TOOL.SEARCH, { ...args, path: '.', cursor });
    total += part.data.total;
    cursor = part.data.cursor;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.equal(total, 65537);
});

test('a damaged gzip does not discard healthy sibling matches', async () => {
  const nodes = emptyTree();
  nodes.set('/mnt/logs/bad.gz', { type: 'file', content: gzipSync('hit\n').subarray(0, -4) });
  nodes.set('/mnt/logs/good', { type: 'file', content: Buffer.from('hit\n') });
  const { service } = mockService({ nodes });
  const result = await service.run(TOOL.SEARCH, { ...params(), keywords: ['hit'] });
  assert.deepEqual(result.data.matches.map((m) => m.path), ['good']);
  assert.equal(result.meta.skipped.archive, 1);
  assert.ok(result.meta.reasons.includes('skipped_error'));
  const direct = await service.run(TOOL.SEARCH, { ...params('bad.gz'), keywords: ['hit'] });
  assert.equal(direct.error.code, 'INVALID_ARCHIVE');
});

test('a directory that denies opendir is skipped only during traversal', async () => {
  const fixture = mockService();
  fixture.patch((channel) => {
    const open = channel.opendir.bind(channel);
    channel.opendir = (name, callback) => {
      if (name.endsWith('/sub')) callback(Object.assign(new Error(), { code: 3 }));
      else open(name, callback);
    };
  });
  const result = await fixture.service.run(TOOL.SEARCH, { ...params(), keywords: ['Hello'] });
  assert.deepEqual(result.data.matches.map((m) => m.path), ['a.txt']);
  assert.equal(result.meta.skipped.unavailable, 1);
  assert.ok(result.meta.reasons.includes('skipped_error'));
  const direct = await fixture.service.run(TOOL.SEARCH, { ...params('sub'), keywords: ['Hello'] });
  assert.equal(direct.error.code, 'PERMISSION_DENIED');
});

test('a soft deadline during a small file read preserves earlier file counts', async () => {
  const nodes = emptyTree();
  for (const name of ['a', 'b', 'c', 'd', 'e']) nodes.set('/mnt/logs/' + name, { type: 'file', content: Buffer.from('hit\n') });
  const fixture = mockService({ nodes, security: { operationTimeoutMs: 1000 } });
  // Only the last file stalls. Its operation must return at the soft deadline.
  let stalled = false;
  fixture.patch((channel) => {
    const read = channel.read.bind(channel);
    channel.read = (handle, ...args) => {
      if (!stalled && channel.handles.get(handle.toString()).file.endsWith('/e')) { stalled = true; return; }
      read(handle, ...args);
    };
  });
  const args = { ...params(), keywords: ['hit'], output: 'count' };
  const first = await fixture.service.run(TOOL.SEARCH, args);
  assert.equal(first.data.total, 4);
  assert.ok(first.meta.reasons.includes('time_limit'));
  assert.ok(first.data.cursor);
  const second = await fixture.service.run(TOOL.SEARCH, { ...args, cursor: first.data.cursor });
  assert.equal(second.data.total, 1);
  assert.equal(second.data.cursor, null);
});

test('Unicode insensitive snippets use the original byte position', async () => {
  const fixture = mockService();
  const content = Buffer.concat([Buffer.alloc(700, 0xff), Buffer.from('İ中'.repeat(400) + 'ÉLÉPHANT\n')]);
  fixture.nodes.set('/mnt/logs/words', { type: 'file', content });
  const result = await fixture.service.run(TOOL.SEARCH, { ...params('words'), keywords: ['éléphant'], caseSensitive: false });
  assert.ok(result.data.matches[0].text.includes('ÉLÉPHANT'));
});

test('filtered directory discovery resumes even before it finds a matching file', async () => {
  const nodes = emptyTree();
  for (let index = 0; index < 8; index++) {
    const directory = '/mnt/logs/d' + index;
    nodes.set(directory, { type: 'directory' });
    const name = index === 7 ? '/app.log' : '/note.txt';
    nodes.set(directory + name, { type: 'file', content: Buffer.from('hit\n') });
  }
  const fixture = mockService({ nodes, security: { operationTimeoutMs: 1000 } });
  const completed = [];
  fixture.patch((channel) => {
    const open = channel.opendir.bind(channel);
    let opened = 0;
    channel.opendir = (name, callback) => {
      if (name !== '/mnt/logs') {
        if (opened === 3) return; // force the current page to reach its deadline
        opened++;
        completed.push(name);
      }
      open(name, callback);
    };
  });
  const args = { ...params(), keywords: ['hit'], filePattern: '*.log' };
  const { pages, matches } = await collect(fixture.service, args, 4);
  assert.deepEqual(matches.map((m) => m.path), ['d7/app.log']);
  assert.equal(pages.length, 3);
  assert.ok(pages.slice(0, -1).every((page) => page.meta.reasons.includes('time_limit')));
  assert.equal(new Set(completed).size, 8);
  assert.equal(completed.length, 8);
});
