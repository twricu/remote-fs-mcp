import { connectionLost, safeError } from '../common/errors.js';
import { IO } from '../common/constants.js';

// Per-operation view of a (possibly shared) SFTP channel. Every request goes
// through the operation deadline; late callbacks after cancellation are ignored.
export class SftpIO {
  constructor(channel, operation) {
    this.channel = channel;
    this.operation = operation;
    this.handles = new Set();
    this.pending = 0;
    this.waiters = new Set();
    this.idle = [];
    this.broken = null;
    // Bytes received from the server by this operation (data reads).
    this.bytesRead = 0;
    this.onClose = () => {
      if (!this.broken) this.broken = connectionLost();
      for (const waiter of this.waiters) waiter.reject(this.broken);
      this.waiters.clear();
    };
    channel.on('error', this.onClose);
    channel.on('close', this.onClose);
  }
  get readChunk() {
    const negotiated = this.channel._maxReadLen;
    if (Number.isInteger(negotiated) && negotiated > 0) return Math.min(negotiated, IO.MAX_READ_CHUNK);
    return IO.READ_CHUNK;
  }
  get writeChunk() {
    const negotiated = this.channel._maxWriteLen;
    if (Number.isInteger(negotiated) && negotiated > 0) return Math.min(negotiated, IO.MAX_READ_CHUNK);
    return IO.WRITE_CHUNK;
  }
  settle() {
    this.pending--;
    if (this.pending === 0) { for (const resolve of this.idle.splice(0)) resolve(); }
  }
  call(method, ...args) {
    this.operation.check();
    if (this.broken) return Promise.reject(this.broken);
    this.pending++;
    const pending = new Promise((resolve, reject) => {
      const waiter = { reject };
      this.waiters.add(waiter);
      const done = (error, values) => {
        if (!this.waiters.delete(waiter)) { this.settle(); return; }
        this.settle();
        if (error?.code === 1 && method === 'readdir') resolve(false);
        else if (error) reject(this.broken ?? safeError(error));
        else if (values.length > 1) resolve(values);
        else resolve(values[0]);
      };
      try { this.channel[method](...args, (error, ...values) => done(error, values)); }
      catch (error) { done(error, []); }
    });
    return this.operation.wait(pending);
  }
  async open(file, directory = false) {
    let handle;
    if (directory) handle = await this.call('opendir', file);
    else handle = await this.call('open', file, 'r');
    this.handles.add(handle);
    return handle;
  }
  async closeHandle(handle) {
    this.handles.delete(handle);
    await this.call('close', handle);
  }
  mutate(method, ...args) {
    this.operation.check();
    this.operation.mayHaveChanged = true;
    return this.call(method, ...args);
  }
  async openWrite(file, flags, mode = 0o644) {
    const handle = await this.mutate('open', file, flags, { mode });
    this.handles.add(handle);
    return handle;
  }
  drain(timeoutMs) {
    if (this.pending === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.idle.push(() => { clearTimeout(timer); resolve(true); });
    });
  }
  // True when the channel cannot be reused (lost, or an aborted operation
  // may still have requests in flight).
  get unusable() { return Boolean(this.broken) || this.operation.signal.aborted; }
  detach() {
    this.channel.removeListener('error', this.onClose);
    this.channel.removeListener('close', this.onClose);
  }
  // Returns whether the channel must be discarded instead of reused.
  async close() {
    let discard = this.unusable;
    if (!discard) {
      const handles = [...this.handles];
      this.handles.clear();
      try { await Promise.all(handles.map((handle) => this.call('close', handle))); }
      catch (_error) { discard = true; }
      if (!discard && !(await this.drain(IO.DRAIN_MS))) discard = true;
    }
    if (this.pending > 0) discard = true;
    this.detach();
    return { discard };
  }
}
