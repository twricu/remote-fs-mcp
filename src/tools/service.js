import { CODE, fail, FsError, errorResult } from '../common/errors.js';
import { MUTATING_TOOLS, TIME, TOOL } from '../common/constants.js';
import { Operation, Semaphore } from '../security/limits.js';
import { authorize } from '../security/mount-policy.js';
import { inspectPath, resolvePath } from '../security/path-policy.js';
import { audit } from '../security/audit.js';
import { Connections } from '../ssh/client.js';
import { SftpIO } from '../sftp/operations.js';
import { metadata, newMeta } from '../sftp/meta.js';
import { readFile, tailFile } from '../sftp/read.js';
import { listDirectory } from '../sftp/list.js';
import { searchFiles } from '../sftp/search.js';
import { toolSchemas } from './schemas.js';
import { writeContent, writeFile, createDirectory, deletePath, movePath } from '../sftp/mutate.js';
import { readArchive, extractArchive } from '../sftp/archive.js';
import { fits } from './output.js';

export class FileService {
  constructor(config, { connections = new Connections(config.security.connectionTimeoutMs), log = audit } = {}) {
    this.config = config;
    this.connections = connections;
    this.log = log;
    this.schemas = toolSchemas(config.security);
    this.semaphore = new Semaphore(config.security.maxConcurrentOperations);
    this.operations = new Set();
    this.closed = false;
  }
  async dispatch(tool, io, args, authorized, softDeadline) {
    const { mount, absolute, destination } = authorized;
    const security = this.config.security;
    // Read tools inspect the full chain below, which covers the mount itself;
    // mutating tools verify both mount roots before touching anything.
    if (MUTATING_TOOLS.has(tool)) {
      await inspectPath(io, mount.path, 'directory');
      if (destination) await inspectPath(io, destination.mount.path, 'directory');
    }
    if (tool === TOOL.WRITE) return writeFile(io, absolute, args, authorized.bytes);
    if (tool === TOOL.MKDIR) return createDirectory(io, absolute, args, mount.path);
    if (tool === TOOL.MOVE) return movePath(io, absolute, destination.absolute, args, security);
    if (tool === TOOL.DELETE) return deletePath(io, absolute, args, security);
    if (tool === TOOL.SEARCH) return searchFiles(io, absolute, args, security, { softDeadline });
    if (tool === TOOL.DIRECTORY) {
      await inspectPath(io, absolute, 'directory');
      return listDirectory(io, absolute, args, security);
    }
    let expected = 'file';
    if (tool === TOOL.STAT) expected = undefined;
    const attrs = await inspectPath(io, absolute, expected);
    if (tool === TOOL.STAT) return { data: metadata(attrs, args.path), meta: newMeta() };
    if (tool === TOOL.READ) return readFile(io, absolute, args, security);
    if (tool === TOOL.TAIL) return tailFile(io, absolute, args, security);
    if (tool === TOOL.ARCHIVE) return readArchive(io, absolute, args, security);
    return extractArchive(io, absolute, destination, args, security);
  }
  async run(tool, params, signal) {
    const started = performance.now();
    const timeout = this.config.security.operationTimeoutMs;
    const operation = new Operation(timeout, signal);
    this.operations.add(operation);
    let release;
    let lease;
    let io;
    let searchOperation;
    let args;
    let result;
    try {
      if (this.closed) fail(CODE.CANCELLED);
      const schema = this.schemas.get(tool);
      if (!schema) fail(CODE.INVALID_ARGUMENT);
      const parsed = schema.safeParse(params);
      if (!parsed.success) fail(CODE.INVALID_ARGUMENT);
      args = parsed.data;
      operation.check();
      if (tool === TOOL.MOUNTS) {
        const mounts = [];
        for (const server of this.config.servers.values()) {
          for (const mount of server.mounts.values()) mounts.push({ serverId: server.id, mountId: mount.id, permissions: [...mount.permissions] });
        }
        result = { ok: true, meta: newMeta(), data: { mounts } };
      } else {
        const authorized = authorize(this.config, tool, args);
        if (tool === TOOL.WRITE) authorized.bytes = writeContent(args, this.config.security);
        if (tool === TOOL.ARCHIVE && args.entry !== undefined) resolvePath('/archive', args.entry);
        release = await this.semaphore.acquire(operation);
        lease = await this.connections.lease(authorized.server, operation);
        // Long scans return a partial result with a cursor before the hard deadline.
        const softDeadline = started + timeout * TIME.SOFT_DEADLINE_RATIO;
        if (tool === TOOL.SEARCH) searchOperation = new Operation(softDeadline - performance.now(), operation.signal);
        io = new SftpIO(lease.channel, searchOperation ?? operation);
        const output = await this.dispatch(tool, io, args, authorized, softDeadline);
        operation.check();
        output.meta.bytesRead = io.bytesRead;
        result = { ok: true, meta: output.meta, data: output.data };
      }
      if (!fits(result)) throw new FsError(CODE.LIMIT_EXCEEDED);
    } catch (error) { result = errorResult(error); }
    finally {
      if (io && io.unusable) { io.detach(); lease.release({ discard: true }); }
      else if (io && MUTATING_TOOLS.has(tool)) {
        // Mutations report a failed final close instead of claiming success.
        let discard = true;
        try { ({ discard } = await io.close()); }
        catch (_error) { if (result?.ok) result = errorResult(new FsError(CODE.REMOTE_ERROR)); }
        lease.release({ discard });
      } else if (io) {
        // A search that stops early can leave pipelined reads in flight; the
        // result does not wait for them. Handles close in the background and
        // the channel is reused only if it drains in time.
        const lent = lease;
        io.close().then(({ discard }) => lent.release({ discard }), () => lent.release({ discard: true }));
      } else if (lease) lease.release({ discard: true });
      if (release) release();
      if (result?.ok) {
        try { operation.check(); }
        catch (error) { result = errorResult(error); }
      }
      searchOperation?.dispose();
      operation.dispose();
      this.operations.delete(operation);
    }
    if (!result.ok && operation.mayHaveChanged) result.meta = { mayHaveChanged: true };
    let publicTool = 'unknown';
    if (this.schemas.has(tool)) publicTool = tool;
    const fields = { tool: publicTool, code: 'OK', durationMs: Math.round(performance.now() - started) };
    if (args) { fields.serverId = args.serverId; fields.mountId = args.mountId; }
    if (!result.ok) fields.code = result.error.code;
    else fields.bytesRead = result.meta.bytesRead;
    this.log('tool', fields);
    return result;
  }
  close() {
    this.closed = true;
    for (const operation of this.operations) operation.abort();
    this.connections.close();
  }
}
