import * as z from 'zod/v4';
import { idSchema } from '../config/validate.js';
import { LIMIT, RESPONSE, TOOL } from '../common/constants.js';

const TIME_TEXT = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:[.,]\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/u;

export function toolSchemas(security) {
  const common = { serverId: idSchema, mountId: idSchema, path: z.string().min(1).max(LIMIT.PATH_BYTES).default('.') };
  const integer = (minimum, maximum) => z.number().int().min(minimum).max(maximum);
  const destination = { destinationMountId: idSchema.optional(), destinationPath: z.string().min(1).max(LIMIT.PATH_BYTES) };
  const term = z.string().min(1).max(LIMIT.KEYWORD).refine((value) => Buffer.byteLength(value) <= LIMIT.KEYWORD && !/[\r\n\0]/u.test(value));
  const time = z.string().regex(TIME_TEXT);
  const readBytes = Math.min(RESPONSE.READ_BYTES, security.maxReadBytes);
  const tailBytes = Math.min(RESPONSE.TAIL_BYTES, security.maxReadBytes);
  const read = z.strictObject({
    ...common,
    offset: integer(0, Number.MAX_SAFE_INTEGER).default(0),
    line: integer(1, Number.MAX_SAFE_INTEGER).optional(),
    since: time.optional(),
    until: time.optional(),
    maxBytes: integer(1, security.maxReadBytes).default(readBytes),
    encoding: z.enum(['utf-8', 'base64']).default('utf-8')
  }).refine((value) => [value.offset > 0, value.line !== undefined, value.since !== undefined].filter(Boolean).length <= 1)
    .refine((value) => value.encoding === 'utf-8' || (value.line === undefined && value.since === undefined && value.until === undefined));
  return new Map([
    [TOOL.MOUNTS, z.strictObject({})],
    [TOOL.DIRECTORY, z.strictObject({
      ...common,
      recursive: z.boolean().default(false),
      maxDepth: integer(0, security.maxSearchDepth).default(security.maxSearchDepth),
      pattern: z.string().min(1).max(256).refine((value) => !/[/\\\0]/u.test(value)).optional(),
      type: z.enum(['any', 'file', 'directory']).default('any'),
      sort: z.enum(['name', 'mtime', 'size']).default('name'),
      order: z.enum(['asc', 'desc']).optional(),
      limit: integer(1, security.maxDirectoryEntries).default(Math.min(RESPONSE.ENTRIES, security.maxDirectoryEntries)),
      offset: integer(0, Number.MAX_SAFE_INTEGER).default(0)
    })],
    [TOOL.STAT, z.strictObject(common)],
    [TOOL.READ, read],
    [TOOL.TAIL, z.strictObject({ ...common, lines: integer(1, LIMIT.TAIL_LINES).default(RESPONSE.TAIL_LINES), maxBytes: integer(1, security.maxReadBytes).default(tailBytes) })],
    [TOOL.SEARCH, z.strictObject({
      ...common,
      keywords: z.array(term).min(1).max(LIMIT.KEYWORDS),
      match: z.enum(['all', 'any']).default('all'),
      exclude: z.array(term).max(LIMIT.KEYWORDS).default([]),
      caseSensitive: z.boolean().default(true),
      filePattern: z.string().min(1).max(256).refine((value) => !/[/\\\0]/u.test(value)).optional(),
      maxDepth: integer(0, security.maxSearchDepth).default(security.maxSearchDepth),
      since: time.optional(),
      until: time.optional(),
      unit: z.enum(['line', 'record']).default('line'),
      output: z.enum(['matches', 'count']).default('matches'),
      maxResults: integer(1, security.maxSearchResults).default(Math.min(RESPONSE.MATCHES, security.maxSearchResults)),
      includeArchives: z.boolean().default(false),
      cursor: z.string().min(1).max(LIMIT.CURSOR).regex(/^[A-Za-z0-9_-]+$/u).optional()
    })],
    [TOOL.WRITE, z.strictObject({ ...common, content: z.string().max(Math.ceil(security.maxWriteBytes * 4 / 3) + 4), encoding: z.enum(['utf-8', 'base64']).default('utf-8'), mode: z.enum(['create', 'overwrite', 'append']).default('create') })],
    [TOOL.MKDIR, z.strictObject({ ...common, recursive: z.boolean().default(false) })],
    [TOOL.MOVE, z.strictObject({ ...common, ...destination, overwrite: z.boolean().default(false) })],
    [TOOL.DELETE, z.strictObject({ ...common, recursive: z.boolean().default(false) })],
    [TOOL.ARCHIVE, z.strictObject({ ...common, mode: z.enum(['list', 'read', 'tail']).default('list'), entry: z.string().min(1).max(LIMIT.PATH_BYTES).optional(), offset: integer(0, Number.MAX_SAFE_INTEGER).default(0), limit: integer(1, security.maxDirectoryEntries).default(Math.min(RESPONSE.ENTRIES, security.maxDirectoryEntries)), maxBytes: integer(1, security.maxReadBytes).default(readBytes), lines: integer(1, LIMIT.TAIL_LINES).default(RESPONSE.TAIL_LINES) })],
    [TOOL.EXTRACT, z.strictObject({ ...common, ...destination, overwrite: z.boolean().default(false) })]
  ]);
}
