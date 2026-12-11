import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { readConfiguration } from './config.js';

async function main(): Promise<void> {
  const [path, key] = process.argv.slice(2);
  if (!path || !key || !/^backups\/[a-zA-Z0-9_-]+\.dump$/.test(key)) throw new Error('Invalid backup arguments');
  const info = await stat(path);
  if (!info.isFile() || info.size === 0 || info.size > 1_073_741_824) throw new Error('Invalid backup size');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    const value: unknown = chunk;
    if (!(value instanceof Uint8Array)) throw new Error('Invalid backup stream');
    hash.update(value);
  }
  const checksum = hash.digest('hex');
  const config = readConfiguration(process.env);
  const client = new S3Client({ endpoint: config.R2_ENDPOINT, region: 'auto', forcePathStyle: true, maxAttempts: 1,
    credentials: { accessKeyId: config.R2_ACCESS_KEY_ID, secretAccessKey: config.R2_SECRET_ACCESS_KEY }, requestChecksumCalculation: 'WHEN_REQUIRED' });
  const body = createReadStream(path);
  try {
    await client.send(new PutObjectCommand({ Bucket: config.R2_BUCKET, Key: key, Body: body, ContentLength: info.size,
      ContentType: 'application/octet-stream', Metadata: { sha256: checksum } }), { abortSignal: AbortSignal.timeout(120000) });
    process.stdout.write(JSON.stringify({ status: 'backed_up', key, bytes: info.size, sha256: checksum }) + '\n');
  } finally { body.destroy(); client.destroy(); }
}
try { await main(); }
catch { process.stderr.write('{"error":"backup_failed"}\n'); process.exitCode = 1; }
