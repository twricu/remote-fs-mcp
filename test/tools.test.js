import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mockService, params } from './helpers/mock.js';
import { RESPONSE, TOOL } from '../src/common/constants.js';

test('list_mounts is offline, bounded and contains only public identifiers', async () => {
  const fixture = mockService();
  const result = await fixture.service.run(TOOL.MOUNTS, {});
  assert.deepEqual(result.data.mounts, [{ serverId: 'test', mountId: 'logs', permissions: ['read'] }]);
  assert.equal(fixture.connectionCount(), 0);
  assert.equal((await fixture.service.run(TOOL.MOUNTS, { host: 'other' })).error.code, 'INVALID_ARGUMENT');
});
test('shared authorization rejects unconfigured targets and host overrides before connection', async () => {
  const fixture = mockService();
  for (const [change, code] of [[{ serverId: 'other' }, 'SERVER_NOT_FOUND'], [{ mountId: 'other' }, 'MOUNT_NOT_FOUND'], [{ host: 'evil' }, 'INVALID_ARGUMENT']]) {
    assert.equal((await fixture.service.run(TOOL.READ, { ...params(), ...change })).error.code, code);
  }
  assert.equal(fixture.connectionCount(), 0);
});
test('read permission covers directory, metadata, content, tail and search', async () => {
  for (const tool of [TOOL.DIRECTORY, TOOL.STAT, TOOL.READ, TOOL.TAIL, TOOL.SEARCH]) {
    const args = params('a.txt');
    if (tool === TOOL.DIRECTORY || tool === TOOL.SEARCH) args.path = '.';
    if (tool === TOOL.SEARCH) args.keywords = ['x'];
    const fixture = mockService({ permissions: ['write', 'delete'] });
    assert.equal((await fixture.service.run(tool, args)).error.code, 'PERMISSION_DENIED', tool);
    assert.equal(fixture.connectionCount(), 0);
    const allowed = mockService({ permissions: ['read'] });
    assert.equal((await allowed.service.run(tool, args)).ok, true, tool);
  }
});
test('unsafe relative paths are rejected before any connection', async () => {
  const fixture = mockService();
  for (const value of ['../secret', '/etc/passwd', 'sub/../../x', 'a\\b', 'a\0b', '', 'sub//x', 'sub/./x', 'sub/', 'a'.repeat(4097)]) {
    const result = await fixture.service.run(TOOL.STAT, params(value));
    assert.equal(result.ok, false, JSON.stringify(value));
  }
  assert.equal(fixture.connectionCount(), 0);
});
test('mount ancestors, intermediate and target symlinks all fail', async () => {
  for (const location of ['/mnt', '/mnt/logs', '/mnt/logs/sub', '/mnt/logs/sub/deep.txt']) {
    const fixture = mockService();
    fixture.nodes.set(location, { type: 'symlink' });
    assert.equal((await fixture.service.run(TOOL.READ, params('sub/deep.txt'))).error.code, 'SYMLINK_DENIED');
    assert.equal(fixture.calls.some((call) => call.method === 'open'), false);
  }
});
test('deep ordinary paths are allowed without an artificial 64-segment cap', async () => {
  const fixture = mockService();
  const parts = [];
  for (let index = 0; index < 80; index++) {
    parts.push('d' + index);
    fixture.nodes.set('/mnt/logs/' + parts.join('/'), { type: 'directory' });
  }
  fixture.nodes.set('/mnt/logs/' + parts.join('/') + '/file', { type: 'file', content: Buffer.from('ok') });
  assert.equal((await fixture.service.run(TOOL.READ, params(parts.join('/') + '/file'))).data.content, 'ok');
});

test('list_directory uses READDIR types, skips links and special files and releases handles', async () => {
  const fixture = mockService();
  const result = await fixture.service.run(TOOL.DIRECTORY, params());
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.entries.map((entry) => entry.path), ['a.txt', 'binary', 'empty', 'sub', 'unicode']);
  assert.deepEqual(Object.keys(result.data.entries[0]), ['path', 'type', 'size', 'mtime']);
  assert.equal(result.meta.skipped.symlink, 1);
  assert.equal(result.meta.skipped.special, 1);
  assert.equal(fixture.channels[0].handles.size, 0);
  // Listing needs no per-entry lstat: only the path chain is inspected.
  assert.deepEqual(fixture.calls.filter((call) => call.method === 'lstat').map((call) => call.args[0]), ['/', '/mnt', '/mnt/logs']);
  assert.ok(fixture.calls.filter((call) => call.method === 'readdir').length > 1);
});
test('directory limit, empty directory, exact boundary and invalid limits', async () => {
  const fixture = mockService();
  const limited = await fixture.service.run(TOOL.DIRECTORY, { ...params(), limit: 1 });
  assert.equal(limited.data.entries.length, 1);
  assert.equal(limited.data.total, 5);
  assert.equal(limited.data.nextOffset, 1);
  assert.deepEqual(limited.meta.reasons, ['result_limit']);
  const exact = await fixture.service.run(TOOL.DIRECTORY, { ...params('sub'), limit: 1 });
  assert.equal(exact.meta.truncated, false);
  assert.equal(exact.data.nextOffset, null);
  fixture.nodes.set('/mnt/logs/new', { type: 'directory' });
  assert.deepEqual((await fixture.service.run(TOOL.DIRECTORY, params('new'))).data.entries, []);
  for (const limit of [0, 10001, 1.5]) assert.equal((await fixture.service.run(TOOL.DIRECTORY, { ...params(), limit })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await fixture.service.run(TOOL.DIRECTORY, params('a.txt'))).error.code, 'NOT_DIRECTORY');
});
test('large directories can be listed and paged without losing valid entries', async () => {
  const fixture = mockService();
  for (let index = 0; index < 350; index++) fixture.nodes.set('/mnt/logs/file-' + index, { type: 'file', content: Buffer.alloc(0) });
  const all = await fixture.service.run(TOOL.DIRECTORY, { ...params(), limit: 500 });
  assert.equal(all.meta.truncated, false);
  assert.equal(all.data.entries.length, 355);
  let offset = 0;
  const collected = [];
  for (let page = 0; page < 10; page++) {
    const result = await fixture.service.run(TOOL.DIRECTORY, { ...params(), offset, limit: 100 });
    collected.push(...result.data.entries.map((entry) => entry.path));
    if (result.data.nextOffset === null) break;
    assert.ok(result.data.nextOffset > offset);
    offset = result.data.nextOffset;
  }
  assert.deepEqual(collected, all.data.entries.map((entry) => entry.path));
});
test('list_directory sorts by mtime and size, filters by pattern and type, and recurses with a depth bound', async () => {
  const fixture = mockService();
  fixture.nodes.set('/mnt/logs/old.log', { type: 'file', content: Buffer.alloc(30), mtime: 1600000000 });
  fixture.nodes.set('/mnt/logs/new.log', { type: 'file', content: Buffer.alloc(10), mtime: 1800000000 });
  fixture.nodes.set('/mnt/logs/sub/inner', { type: 'directory' });
  fixture.nodes.set('/mnt/logs/sub/inner/x.log', { type: 'file', content: Buffer.alloc(1) });
  const newest = await fixture.service.run(TOOL.DIRECTORY, { ...params(), sort: 'mtime', pattern: '*.log' });
  assert.deepEqual(newest.data.entries.map((entry) => entry.path), ['new.log', 'old.log']);
  const oldest = await fixture.service.run(TOOL.DIRECTORY, { ...params(), sort: 'mtime', order: 'asc', pattern: '*.log' });
  assert.deepEqual(oldest.data.entries.map((entry) => entry.path), ['old.log', 'new.log']);
  const largest = await fixture.service.run(TOOL.DIRECTORY, { ...params(), sort: 'size', limit: 1 });
  assert.equal(largest.data.entries[0].path, 'old.log');
  const directories = await fixture.service.run(TOOL.DIRECTORY, { ...params(), type: 'directory' });
  assert.deepEqual(directories.data.entries.map((entry) => entry.path), ['sub']);
  const deep = await fixture.service.run(TOOL.DIRECTORY, { ...params(), recursive: true, pattern: '*.log' });
  assert.deepEqual(deep.data.entries.map((entry) => entry.path), ['new.log', 'old.log', 'sub/inner/x.log']);
  const shallow = await fixture.service.run(TOOL.DIRECTORY, { ...params(), recursive: true, maxDepth: 1, type: 'file', pattern: '*.*' });
  assert.deepEqual(shallow.data.entries.map((entry) => entry.path), ['a.txt', 'new.log', 'old.log', 'sub/deep.txt']);
  assert.ok(shallow.meta.reasons.includes('depth_limit'));
  // A symlinked subdirectory is never descended into.
  fixture.nodes.set('/mnt/logs/sub/inner', { type: 'symlink' });
  const linked = await fixture.service.run(TOOL.DIRECTORY, { ...params(), recursive: true });
  assert.equal(linked.data.entries.some((entry) => entry.path.startsWith('sub/inner')), false);
  for (const change of [{ pattern: 'a/b' }, { maxDepth: -1 }, { sort: 'random' }]) assert.equal((await fixture.service.run(TOOL.DIRECTORY, { ...params(), ...change })).error.code, 'INVALID_ARGUMENT');
});
test('stat handles directories and zero-sized files; rejects missing, denied and unsafe targets', async () => {
  const fixture = mockService();
  fixture.nodes.set('/mnt/logs/denied', { type: 'file', denied: true });
  assert.equal((await fixture.service.run(TOOL.STAT, params())).data.type, 'directory');
  assert.equal((await fixture.service.run(TOOL.STAT, params('empty'))).data.size, 0);
  for (const [file, code] of [['missing', 'NOT_FOUND'], ['denied', 'PERMISSION_DENIED'], ['link', 'SYMLINK_DENIED'], ['pipe', 'NOT_REGULAR_FILE']]) assert.equal((await fixture.service.run(TOOL.STAT, params(file))).error.code, code);
});

test('read_file keeps UTF-8 sequences intact, ends on line boundaries and reports EOF', async () => {
  const fixture = mockService();
  const first = await fixture.service.run(TOOL.READ, { ...params('unicode'), maxBytes: 7 });
  assert.equal(first.data.content, '中文');
  assert.equal(first.data.nextOffset, 6);
  const next = await fixture.service.run(TOOL.READ, { ...params('unicode'), offset: 6, maxBytes: 4 });
  assert.equal(next.data.content, '😀');
  const lines = await fixture.service.run(TOOL.READ, { ...params('a.txt'), maxBytes: 14 });
  assert.equal(lines.data.content, 'first\n');
  assert.equal(lines.data.nextOffset, 6);
  assert.equal(lines.data.eof, false);
  for (const file of ['empty', 'a.txt']) {
    const eof = await fixture.service.run(TOOL.READ, { ...params(file), offset: 100000 });
    assert.equal(eof.data.eof, true); assert.equal(eof.data.content, '');
  }
  assert.equal((await fixture.service.run(TOOL.READ, { ...params('unicode'), offset: 1 })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await fixture.service.run(TOOL.READ, { ...params('unicode'), maxBytes: 1 })).error.code, 'INVALID_ARGUMENT');
});
test('large files use 64 KiB default reads, allow 4 MiB requests and resume beyond that range', async () => {
  const fixture = mockService();
  fixture.nodes.set('/mnt/logs/large', { type: 'file', content: Buffer.alloc(4194341, 97) });
  const initial = await fixture.service.run(TOOL.READ, params('large'));
  assert.equal(initial.data.bytesReturned, RESPONSE.READ_BYTES);
  assert.equal(initial.data.nextOffset, RESPONSE.READ_BYTES);
  assert.equal(initial.meta.truncated, true);
  const full = await fixture.service.run(TOOL.READ, { ...params('large'), maxBytes: 4194304 });
  assert.equal(full.data.content.length, 4194304);
  assert.equal(full.data.nextOffset, 4194304);
  const remaining = await fixture.service.run(TOOL.READ, { ...params('large'), offset: full.data.nextOffset });
  assert.equal(remaining.data.content, 'a'.repeat(37));
  assert.equal(remaining.data.eof, true);
  assert.equal(remaining.meta.truncated, false);
});
test('read_file decodes invalid bytes leniently but rejects binary, directories and conflicting arguments', async () => {
  const fixture = mockService();
  fixture.nodes.set('/mnt/logs/bad', { type: 'file', content: Buffer.from([0x61, 0xff, 0x0a]) });
  const bad = await fixture.service.run(TOOL.READ, params('bad'));
  assert.equal(bad.data.content, 'a�\n');
  assert.equal(bad.meta.invalidUtf8, true);
  fixture.nodes.set('/mnt/logs/padded', { type: 'file', content: Buffer.concat([Buffer.from('x'.repeat(9000) + '\n'), Buffer.alloc(6), Buffer.from('after\n')]) });
  assert.ok((await fixture.service.run(TOOL.READ, params('padded'))).data.content.endsWith('[NUL×6]after\n'));
  assert.equal((await fixture.service.run(TOOL.READ, params('binary'))).error.code, 'UNSUPPORTED_CONTENT');
  assert.equal((await fixture.service.run(TOOL.READ, params())).error.code, 'NOT_REGULAR_FILE');
  const invalid = [{ maxBytes: 4194305 }, { offset: -1 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { offset: 1, line: 2 }, { line: 1, since: '2026-01-01' },
    { encoding: 'base64', line: 1 }, { encoding: 'base64', since: '2026-01-01' }, { since: 'yesterday' }, { line: 0 }];
  for (const change of invalid) assert.equal((await fixture.service.run(TOOL.READ, { ...params('a.txt'), ...change })).error.code, 'INVALID_ARGUMENT', JSON.stringify(change));
});
test('read_file starts at a line number and returns raw bytes as base64', async () => {
  const fixture = mockService();
  const line = await fixture.service.run(TOOL.READ, { ...params('a.txt'), line: 2 });
  assert.equal(line.data.content, 'Hello world\nlast\n');
  assert.equal(line.data.offset, 6);
  assert.equal(line.data.line, 2);
  assert.equal((await fixture.service.run(TOOL.READ, { ...params('a.txt'), line: 9 })).error.code, 'INVALID_ARGUMENT');
  const raw = await fixture.service.run(TOOL.READ, { ...params('binary'), encoding: 'base64' });
  assert.equal(raw.data.content, Buffer.from([0, 1, 2]).toString('base64'));
  assert.equal(raw.data.eof, true);
  const part = await fixture.service.run(TOOL.READ, { ...params('unicode'), encoding: 'base64', offset: 1, maxBytes: 2 });
  assert.deepEqual(Buffer.from(part.data.content, 'base64'), Buffer.from('中文😀hello').subarray(1, 3));
});
test('read_file since/until selects a time range by bisection instead of reading from the start', async () => {
  const fixture = mockService();
  const rows = [];
  for (let minute = 0; minute < 600; minute++) rows.push(`2026-12-07 ${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.000 INFO row ${minute} ${'x'.repeat(400)}\n`);
  fixture.nodes.set('/mnt/logs/app.log', { type: 'file', content: Buffer.from(rows.join('')) });
  const result = await fixture.service.run(TOOL.READ, { ...params('app.log'), since: '2026-12-07 05:00', until: '2026-12-07 05:02' });
  assert.equal(result.data.content, rows.slice(300, 303).join(''));
  assert.equal(result.data.untilReached, true);
  assert.equal(result.data.line, null);
  const bytes = fixture.calls.filter((call) => call.method === 'read').reduce((sum, call) => sum + call.args[1], 0);
  assert.ok(bytes < 1048576, String(bytes));
  const after = await fixture.service.run(TOOL.READ, { ...params('app.log'), since: '2026-12-08' });
  assert.equal(after.data.content, ''); assert.equal(after.data.eof, true);
  assert.equal((await fixture.service.run(TOOL.READ, { ...params('a.txt'), since: '2026-12-07' })).error.code, 'UNSUPPORTED_CONTENT');
});
test('gzip logs are read and tailed transparently', async () => {
  const fixture = mockService();
  fixture.nodes.set('/mnt/logs/old.log.gz', { type: 'file', content: gzipSync(Buffer.from('one\ntwo\nthree\n')) });
  const read = await fixture.service.run(TOOL.READ, params('old.log.gz'));
  assert.equal(read.data.content, 'one\ntwo\nthree\n');
  assert.equal(read.data.compressed, 'gzip');
  assert.equal(read.data.size, null);
  assert.equal((await fixture.service.run(TOOL.READ, { ...params('old.log.gz'), line: 3 })).data.content, 'three\n');
  assert.equal((await fixture.service.run(TOOL.TAIL, { ...params('old.log.gz'), lines: 2 })).data.content, 'two\nthree\n');
  const raw = await fixture.service.run(TOOL.READ, { ...params('old.log.gz'), encoding: 'base64' });
  assert.equal(raw.data.compressed, undefined);
  fixture.nodes.set('/mnt/logs/fake.gz', { type: 'file', content: Buffer.from('plain text\n') });
  assert.equal((await fixture.service.run(TOOL.READ, params('fake.gz'))).data.content, 'plain text\n');
  fixture.nodes.set('/mnt/logs/broken.log.gz', { type: 'file', content: Buffer.from([0x1f, 0x8b, 1, 2, 3]) });
  assert.equal((await fixture.service.run(TOOL.READ, params('broken.log.gz'))).error.code, 'INVALID_ARCHIVE');
});
test('tail LF/CRLF, no final newline, empty file and bounded huge line', async () => {
  const fixture = mockService({ security: { maxReadBytes: 262144 } });
  assert.equal((await fixture.service.run(TOOL.TAIL, { ...params('a.txt'), lines: 2 })).data.content, 'Hello world\nlast\n');
  assert.equal((await fixture.service.run(TOOL.TAIL, params('unicode'))).data.content, '中文😀hello\n第二行\n');
  assert.equal((await fixture.service.run(TOOL.TAIL, params('empty'))).data.linesReturned, 0);
  fixture.nodes.set('/mnt/logs/no-newline', { type: 'file', content: Buffer.from('a\nb') });
  assert.equal((await fixture.service.run(TOOL.TAIL, { ...params('no-newline'), lines: 1 })).data.content, 'b');
  fixture.nodes.set('/mnt/logs/huge', { type: 'file', content: Buffer.alloc(300000, 65) });
  const huge = await fixture.service.run(TOOL.TAIL, params('huge'));
  // The tail window, its preceding byte, and the 8 KiB binary sniff.
  assert.equal(huge.meta.bytesRead, RESPONSE.TAIL_BYTES + 8192 + 1); assert.equal(huge.meta.truncated, true);
  assert.equal(huge.data.content, '');
  assert.equal((await fixture.service.run(TOOL.TAIL, { ...params('huge'), maxBytes: 262144 })).meta.bytesRead, 262144 + 8192 + 1);
  assert.equal((await fixture.service.run(TOOL.TAIL, params('a.txt'))).meta.bytesRead, 23);
  for (const change of [{ lines: 0 }, { lines: 100001 }, { maxBytes: 262145 }]) assert.equal((await fixture.service.run(TOOL.TAIL, { ...params('a.txt'), ...change })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await fixture.service.run(TOOL.TAIL, params('binary'))).error.code, 'UNSUPPORTED_CONTENT');
});
test('timeout closes its channel and allows subsequent operations', async () => {
  const fixture = mockService({ security: { operationTimeoutMs: 20 }, channelOptions: { hang: 'read' } });
  assert.equal((await fixture.service.run(TOOL.READ, params('a.txt'))).error.code, 'TIMEOUT');
  assert.equal(fixture.channels[0].destroyed, true);
  assert.deepEqual(fixture.releases, [{ discard: true }]);
  assert.equal((await fixture.service.run(TOOL.STAT, params('a.txt'))).ok, true);
  // Read tools release their lease once handles are closed, after responding.
  while (fixture.releases.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.releases.at(-1), { discard: false });
});

test('a zero depth administrator limit lists only the direct children', async () => {
  const { service } = mockService({ security: { maxSearchDepth: 0 } });
  const args = { ...params(), recursive: true };
  const result = await service.run(TOOL.DIRECTORY, args);
  assert.ok(result.data.entries.some((entry) => entry.path === 'sub'));
  assert.ok(result.data.entries.every((entry) => !entry.path.includes('/')));
  assert.equal((await service.run(TOOL.DIRECTORY, { ...args, maxDepth: 1 })).error.code, 'INVALID_ARGUMENT');
});

test('read since starts at the first qualifying record despite bounded disorder', async () => {
  const fixture = mockService();
  const contents = '2026-12-07 10:00:00 FIRST\n' + '2026-12-07 09:59:45 filler\n'.repeat(16000) + '2026-12-07 10:00:01 LAST\n';
  fixture.nodes.set('/mnt/logs/jitter', { type: 'file', content: Buffer.from(contents) });
  const result = await fixture.service.run(TOOL.READ, { ...params('jitter'), since: '2026-12-07 10:00' });
  assert.equal(result.data.offset, 0);
  assert.ok(result.data.content.startsWith('2026-12-07 10:00:00 FIRST\n'));
});

test('read since recognizes an unterminated final header in plain and gzip logs', async () => {
  const fixture = mockService();
  const final = '2026-12-07 10:00:00 last';
  const bytes = Buffer.from('2026-12-07 09:00:00 first\n' + final);
  for (const [name, content] of [['a', bytes], ['a.gz', gzipSync(bytes)]]) {
    fixture.nodes.set('/mnt/logs/' + name, { type: 'file', content });
    const result = await fixture.service.run(TOOL.READ, { ...params(name), since: '2026-12-07 10:00' });
    assert.equal(result.data.content, final);
    assert.equal(result.data.eof, true);
  }
});

test('tiny read pages never expose a prefix of an out-of-window header', async () => {
  const fixture = mockService();
  const first = '2026-12-07 09:00:00 first\n';
  const bytes = Buffer.from(first + '2026-12-07 10:00:00 last');
  for (const [name, content] of [['a', bytes], ['a.gz', gzipSync(bytes)]]) {
    fixture.nodes.set('/mnt/logs/' + name, { type: 'file', content });
    let text = '';
    let offset = 0;
    let untilReached = false;
    for (let page = 0; page < 10 && !untilReached; page++) {
      const result = await fixture.service.run(TOOL.READ, { ...params(name), offset, until: '2026-12-07 09:00', maxBytes: 5 });
      text += result.data.content;
      offset = result.data.nextOffset;
      untilReached = result.data.untilReached;
    }
    assert.ok(untilReached);
    assert.equal(text, first);
    assert.equal(offset, Buffer.byteLength(first));
  }
});

test('read_file accepts its nextOffset before malformed bytes and rejects offsets inside valid characters', async () => {
  const fixture = mockService();
  const firstLine = Buffer.from('a'.repeat(65535) + '\n');
  const suffix = Buffer.concat([Buffer.from([0xb0, 0xa1]), Buffer.from('😀\n')]);
  const bytes = Buffer.concat([firstLine, suffix]);
  for (const [name, content] of [['mixed', bytes], ['mixed.gz', gzipSync(bytes)]]) {
    fixture.nodes.set('/mnt/logs/' + name, { type: 'file', content });
    const first = await fixture.service.run(TOOL.READ, params(name));
    assert.equal(first.data.nextOffset, firstLine.length);
    const next = await fixture.service.run(TOOL.READ, { ...params(name), offset: first.data.nextOffset });
    assert.equal(next.data.content, '��😀\n');
    assert.equal(next.meta.invalidUtf8, true);
    assert.equal(next.data.eof, true);
    for (const inside of [1, 2, 3]) {
      const result = await fixture.service.run(TOOL.READ, { ...params(name), offset: firstLine.length + 2 + inside, maxBytes: 1 });
      assert.equal(result.error.code, 'INVALID_ARGUMENT');
    }
  }
});

test('tail_file distinguishes a complete first line from a partial one at the byte limit', async () => {
  const fixture = mockService();
  for (const line of ['last\n', 'last\r\n', 'last', '\n']) {
    // Align the start of the window with a gzip tail-buffer chunk boundary.
    const bytes = Buffer.from('a'.repeat(1048575) + '\n' + line);
    for (const [name, content] of [['tail', bytes], ['tail.gz', gzipSync(bytes)]]) {
      fixture.nodes.set('/mnt/logs/' + name, { type: 'file', content });
      const args = { ...params(name), maxBytes: Buffer.byteLength(line), lines: 1 };
      const result = await fixture.service.run(TOOL.TAIL, args);
      assert.equal(result.data.content, line.replace('\r\n', '\n'));
      assert.equal(result.data.linesReturned, 1);
      assert.equal(result.data.offset, 1048576);
      assert.equal(result.data.nextOffset, bytes.length);
      assert.equal(result.meta.truncated, false);
      const short = await fixture.service.run(TOOL.TAIL, { ...args, lines: 2 });
      assert.ok(short.meta.reasons.includes('read_limit'));
      if (line.length > 1) {
        const partial = await fixture.service.run(TOOL.TAIL, { ...args, maxBytes: args.maxBytes - 1 });
        assert.equal(partial.data.linesReturned, 0);
      }
    }
  }
});
