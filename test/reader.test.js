import test from 'node:test';
import assert from 'node:assert/strict';
import { Budget, readAll, readRange } from '../src/sftp/reader.js';

// A fake SFTP layer: random completion order, an optional server read cap.
function fakeIo(content, { maxRead = Infinity, readChunk = 4096, seed = 1, corrupt = false } = {}) {
  let state = seed;
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  const io = { readChunk, bytesRead: 0, requests: [], inflight: 0, maxInflight: 0 };
  io.call = (method, handle, buffer, offset, length, position) => {
    io.requests.push({ length, position });
    io.inflight++;
    io.maxInflight = Math.max(io.maxInflight, io.inflight);
    return new Promise((resolve) => setTimeout(() => {
      io.inflight--;
      const bytes = content.subarray(position, position + Math.min(length, maxRead));
      bytes.copy(buffer, offset);
      let count = bytes.length;
      if (corrupt) count = length + 1;
      resolve([count, buffer, position]);
    }, Math.floor(random() * 3)));
  };
  return io;
}
const content = Buffer.from(Array.from({ length: 300000 }, (_, index) => index % 251));

test('pipelined reads return exact bytes in order despite out-of-order completion and server read caps', async () => {
  for (const maxRead of [Infinity, 5000, 4096, 1000]) {
    const io = fakeIo(content, { maxRead });
    assert.deepEqual(await readAll(io, null, 123, 250000), content.subarray(123, 250000), String(maxRead));
    assert.equal(io.bytesRead, 250000 - 123);
    assert.ok(io.maxInflight > 1);
  }
});
test('a short read at or above 4 KiB teaches the reader the real chunk size', async () => {
  const io = fakeIo(content, { maxRead: 5000, readChunk: 32768 });
  await readAll(io, null, 0, 200000);
  assert.equal(io.requests[0].length, 32768);
  // The rest of each capped request is refilled in parallel server-sized pieces.
  assert.ok(io.requests.slice(7).every((request) => request.length <= 5000));
  assert.ok(io.maxInflight > 7);
});
test('a streamed read ramps up from one request and widens with consumption', async () => {
  const io = fakeIo(content);
  const iterator = readRange(io, null, 0, content.length, { window: 65536 });
  await iterator.next();
  assert.equal(io.requests.length, 1);
  let consumed = 4096;
  for await (const bytes of { [Symbol.asyncIterator]: () => iterator }) consumed += bytes.length;
  assert.equal(consumed, content.length);
  assert.ok(io.maxInflight > 1);
  assert.ok(io.maxInflight <= 65536 / 4096);
});
test('budgets stop reading at their limit and files shorter than expected end cleanly', async () => {
  const io = fakeIo(content);
  const state = {};
  const budget = new Budget(10000);
  assert.equal((await readAll(io, null, 0, content.length, { budget, state })).length, 10000);
  assert.equal(state.budgetLimited, true);
  assert.equal(budget.exhausted, true);
  const shrunk = {};
  const truncated = fakeIo(content.subarray(0, 1000));
  assert.deepEqual(await readAll(truncated, null, 0, 50000, { state: shrunk }), content.subarray(0, 1000));
  assert.equal(shrunk.eof, true);
});
test('a server reporting more bytes than requested is a remote error', async () => {
  await assert.rejects(readAll(fakeIo(content, { corrupt: true }), null, 0, 100), { code: 'REMOTE_ERROR' });
});
