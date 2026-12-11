import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { MAX_DEPTH, MAX_DOCUMENT_BYTES, ReplayError } from './contracts.js';

export function parseDocument(source: string): unknown {
  if (Buffer.byteLength(source, 'utf8') > MAX_DOCUMENT_BYTES) throw new ReplayError('Document exceeds byte limit');
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const character of source) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{' || character === '[') {
      depth += 1;
      if (depth > MAX_DEPTH) throw new ReplayError('Document exceeds nesting limit');
    } else if (character === '}' || character === ']') depth -= 1;
  }
  try {
    const parsed: unknown = JSON.parse(source);
    rejectDuplicateKeys(source);
    return parsed;
  } catch (error: unknown) {
    if (error instanceof ReplayError) throw error;
    throw new ReplayError('Document is not valid JSON');
  }
}

export async function readDocument(path: string): Promise<unknown> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ReplayError('Document must be a regular file');
    if (stat.size > MAX_DOCUMENT_BYTES) throw new ReplayError('Document exceeds byte limit');
    const buffer = Buffer.alloc(MAX_DOCUMENT_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_DOCUMENT_BYTES) throw new ReplayError('Document exceeds byte limit');
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
    } catch {
      throw new ReplayError('Document is not valid UTF-8');
    }
    return parseDocument(source);
  } finally {
    await handle.close();
  }
}

function rejectDuplicateKeys(source: string): void {
  const stack: { kind: 'object' | 'array'; keys: Set<string>; expectingKey: boolean }[] = [];
  const tokens = source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],]/g);
  for (const match of tokens) {
    const token = match[0];
    const frame = stack.at(-1);
    if (token === '{' || token === '[') {
      stack.push({ kind: token === '{' ? 'object' : 'array', keys: new Set(), expectingKey: token === '{' });
    } else if (token === '}' || token === ']') stack.pop();
    else if (token === ',') {
      if (frame?.kind === 'object') frame.expectingKey = true;
    } else if (frame?.kind === 'object' && frame.expectingKey) {
      const key: unknown = JSON.parse(token);
      if (typeof key !== 'string') throw new ReplayError('Invalid object key');
      if (frame.keys.has(key)) throw new ReplayError('Duplicate JSON object key');
      frame.keys.add(key);
      frame.expectingKey = false;
    }
  }
}
