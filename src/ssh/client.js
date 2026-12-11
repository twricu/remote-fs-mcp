import ssh2 from 'ssh2';
import { CONNECTION_STATE, IO } from '../common/constants.js';
import { CODE, FsError } from '../common/errors.js';

const COMPRESSION = Object.freeze(['zlib@openssh.com', 'zlib', 'none']);

// ssh2 throws synchronously when closing a channel on a connection whose
// compressor is already finalized; a dead connection needs no channel close.
function destroyChannel(entry, channel) {
  if (entry.state !== CONNECTION_STATE.READY) return;
  try { channel.destroy(); } catch (_error) { entry.client.destroy(); }
}

// One SSH connection and one shared SFTP channel per server. Operations borrow
// the channel; an operation that ends with requests still in flight (cancel,
// timeout) retires it so a stuck server cannot block later operations.
export class Connections {
  constructor(timeoutMs) { this.timeoutMs = timeoutMs; this.entries = new Map(); this.closed = false; }
  start(server) {
    const client = new ssh2.Client();
    const entry = { client, state: CONNECTION_STATE.CONNECTING, waiters: 0, shared: null, opening: null };
    this.entries.set(server.id, entry);
    let denied = false;
    entry.promise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) { entry.state = CONNECTION_STATE.DISCONNECTED; reject(error); client.destroy(); }
        else { entry.state = CONNECTION_STATE.READY; resolve(client); }
      };
      const timer = setTimeout(() => finish(new FsError(CODE.TIMEOUT)), this.timeoutMs);
      client.on('error', (error) => {
        let code = CODE.REMOTE_ERROR;
        if (denied) code = CODE.HOST_KEY_REJECTED;
        else if (error.level === 'client-authentication') code = CODE.AUTH_FAILED;
        else if (error.level === 'client-timeout') code = CODE.TIMEOUT;
        finish(new FsError(code));
      });
      client.on('close', () => {
        entry.state = CONNECTION_STATE.DISCONNECTED;
        entry.shared = null;
        let code = CODE.REMOTE_ERROR;
        if (denied) code = CODE.HOST_KEY_REJECTED;
        finish(new FsError(code));
      });
      client.once('ready', () => finish());
      const options = {
        host: server.host, port: server.port, username: server.username,
        readyTimeout: this.timeoutMs, tryKeyboard: false, agentForward: false,
        keepaliveInterval: IO.KEEPALIVE_MS, keepaliveCountMax: IO.KEEPALIVE_COUNT,
        hostVerifier: (key) => { const allowed = server.verifier(key); if (!allowed) denied = true; return allowed; },
        authHandler: server.methods.map((method) => ({ ...method, username: server.username }))
      };
      if (server.compression) options.algorithms = { compress: [...COMPRESSION] };
      try { client.connect(options); } catch (_error) { finish(new FsError(CODE.REMOTE_ERROR)); }
    });
    // A cancelled last waiter must never leave an unhandled connection rejection.
    entry.promise.catch(() => {});
    return entry;
  }
  async connect(server, operation) {
    operation.check();
    if (this.closed) throw new FsError(CODE.CANCELLED);
    let entry = this.entries.get(server.id);
    let reused = true;
    if (!entry || entry.state === CONNECTION_STATE.DISCONNECTED) { entry = this.start(server); reused = false; }
    entry.waiters++;
    try { await operation.wait(entry.promise); }
    finally {
      entry.waiters--;
      if (entry.state === CONNECTION_STATE.CONNECTING && entry.waiters === 0) entry.client.destroy();
    }
    return { entry, reused };
  }
  openChannel(entry, operation) {
    if (entry.shared && !entry.shared.retired) return Promise.resolve(entry.shared);
    if (!entry.opening) {
      entry.opening = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new FsError(CODE.TIMEOUT)), this.timeoutMs);
        try {
          entry.client.sftp((error, channel) => {
            clearTimeout(timer);
            if (error) { reject(new FsError(CODE.REMOTE_ERROR)); return; }
            const shared = { channel, users: 0, retired: false };
            channel.on('error', () => {});
            channel.on('close', () => { shared.retired = true; if (entry.shared === shared) entry.shared = null; });
            entry.shared = shared;
            resolve(shared);
          });
        } catch (_error) { clearTimeout(timer); reject(new FsError(CODE.REMOTE_ERROR)); }
      }).finally(() => { entry.opening = null; });
      entry.opening.catch(() => {});
    }
    return operation.wait(entry.opening);
  }
  async lease(server, operation) {
    for (let attempt = 0; ; attempt++) {
      const { entry, reused } = await this.connect(server, operation);
      try {
        const shared = await this.openChannel(entry, operation);
        shared.users++;
        let released = false;
        return {
          channel: shared.channel,
          release: ({ discard = false } = {}) => {
            if (released) return;
            released = true;
            shared.users--;
            if (discard) { shared.retired = true; if (entry.shared === shared) entry.shared = null; }
            if (shared.retired && shared.users === 0) destroyChannel(entry, shared.channel);
          }
        };
      } catch (error) {
        // A connection idle across a VPN drop may look ready until used. Retry
        // once with a fresh connection; nothing has touched the filesystem yet.
        if (attempt === 0 && reused && !operation.signal.aborted) {
          entry.state = CONNECTION_STATE.DISCONNECTED;
          entry.shared = null;
          entry.client.destroy();
          continue;
        }
        throw error;
      }
    }
  }
  close() {
    this.closed = true;
    for (const entry of this.entries.values()) { entry.state = CONNECTION_STATE.CLOSING; entry.client.destroy(); }
    this.entries.clear();
  }
}
