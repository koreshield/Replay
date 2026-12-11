import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Client, GetObjectCommand, HeadBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { MAX_DOCUMENT_BYTES, ReplayError } from '../contracts.js';
import { parseDocument } from '../documents.js';
import type { Configuration } from './config.js';

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
export interface ArtifactStore {
  put(key: string, content: string): Promise<void>;
  get(key: string): Promise<string>;
  ready(): Promise<void>;
  close(): void;
}
export class R2Store implements ArtifactStore {
  private readonly client: S3Client;
  constructor(private readonly config: Configuration) {
    this.client = new S3Client({
      endpoint: config.R2_ENDPOINT, region: 'auto', forcePathStyle: true, maxAttempts: 2,
      credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  async put(key: string, content: string): Promise<void> {
    if (Buffer.byteLength(content) > MAX_DOCUMENT_BYTES) throw new ReplayError('Artifact exceeds byte limit');
    await this.client.send(new PutObjectCommand({ Bucket: this.config.R2_BUCKET, Key: key, Body: content, ContentType: 'application/json' }), { abortSignal: AbortSignal.timeout(10_000) });
  }
  async get(key: string): Promise<string> {
    const signal = AbortSignal.timeout(10_000);
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.config.R2_BUCKET, Key: key }), { abortSignal: signal });
    const body = response.Body;
    if (!(body instanceof Readable)) throw new Error('Unsupported object response');
    const abort = (): void => { body.destroy(new Error('Object read timed out')); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) throw new Error('Object read timed out');
      if (response.ContentLength !== undefined && response.ContentLength > MAX_DOCUMENT_BYTES) throw new ReplayError('Artifact exceeds byte limit');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const value of body) {
        const chunk: unknown = value;
        if (!(chunk instanceof Uint8Array)) throw new Error('Invalid object response');
        size += chunk.byteLength;
        if (size > MAX_DOCUMENT_BYTES) throw new ReplayError('Artifact exceeds byte limit');
        chunks.push(Buffer.from(chunk));
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } finally {
      signal.removeEventListener('abort', abort);
      body.destroy();
    }
  }
  async ready(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.config.R2_BUCKET }), { abortSignal: AbortSignal.timeout(5000) });
  }
  close(): void { this.client.destroy(); }
}

export async function loadArtifact(store: ArtifactStore, key: string, hash: string): Promise<unknown> {
  const content = await store.get(key);
  if (contentHash(content) !== hash) throw new ReplayError('Artifact integrity mismatch');
  return parseDocument(content);
}
export function documentKey(workspace: string, kind: 'bundle' | 'policy', hash: string): string {
  return `workspaces/${workspace}/${kind}/${hash}.json`;
}
