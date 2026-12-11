import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { MAX_DOCUMENT_BYTES, validateBundle, validatePolicy } from './contracts.js';
import { parseDocument } from './documents.js';
import { compare, playback } from './engine.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const runSchema = z.strictObject({
  id: z.uuid(), status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  attempts: z.number().int().min(0), bundleHash: hash, baselineHash: hash.nullable(), candidateHash: hash,
  errorCode: z.string().max(256).nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export type ReplayRun = z.infer<typeof runSchema>;
export interface ReplaySubmission {
  bundle: unknown;
  candidate: unknown;
  baseline?: unknown;
  idempotencyKey: string;
}
export interface ReplayClientOptions {
  baseUrl: string;
  token: string;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
}
export class ReplayClientError extends Error {
  constructor(readonly code: string, readonly retryable = false, readonly status?: number) {
    super(code);
    this.name = 'ReplayClientError';
  }
}
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ReplayClientError('invalid_response');
  return result.data;
}

export class ReplayClient {
  #origin: string;
  #token: string;
  #timeout: number;
  #attempts: number;
  constructor(options: ReplayClientOptions) {
    let url: URL;
    try { url = new URL(options.baseUrl); } catch { throw new ReplayClientError('invalid_configuration'); }
    const loopback = ['127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(options.allowLoopbackHttp && loopback && url.protocol === 'http:'))
      || url.username || url.password || url.search || url.hash || url.pathname !== '/'
      || !/^rpl_[A-Za-z0-9_-]{43}$/.test(options.token)) throw new ReplayClientError('invalid_configuration');
    this.#origin = url.origin;
    this.#token = options.token;
    this.#timeout = options.timeoutMs ?? 15_000;
    this.#attempts = options.maxAttempts ?? 3;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 60_000
      || !Number.isInteger(this.#attempts) || this.#attempts < 1 || this.#attempts > 5) {
      throw new ReplayClientError('invalid_configuration');
    }
  }

  async #request(path: string, body: unknown, signal?: AbortSignal, key?: string): Promise<unknown> {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    if (serialized !== undefined && Buffer.byteLength(serialized) > MAX_DOCUMENT_BYTES) {
      throw new ReplayClientError('document_too_large');
    }
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw new ReplayClientError('cancelled');
      const controller = new AbortController();
      const timeout = setTimeout(() => { controller.abort(); }, this.#timeout);
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      let pause = Math.min(250 * 2 ** (attempt - 1), 2000);
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${this.#token}`, accept: 'application/json' };
        if (serialized !== undefined) headers['content-type'] = 'application/json';
        if (key !== undefined) headers['idempotency-key'] = key;
        const response = await fetch(this.#origin + path, {
          method: serialized === undefined ? 'GET' : 'POST', headers,
          ...(serialized === undefined ? {} : { body: serialized }), signal: combined, redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          const retryable = [429, 502, 503, 504].includes(response.status);
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter) {
            const milliseconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
            if (Number.isFinite(milliseconds)) pause = Math.max(pause, Math.min(30_000, milliseconds));
          }
          throw new ReplayClientError('http_error', retryable, response.status);
        }
        if (!response.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
          await response.body?.cancel();
          throw new ReplayClientError('invalid_response');
        }
        if (!response.body) throw new ReplayClientError('invalid_response');
        const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const bytes: unknown = chunk.value;
            if (!(bytes instanceof Uint8Array)) throw new ReplayClientError('invalid_response');
            size += bytes.byteLength;
            if (size > MAX_DOCUMENT_BYTES) throw new ReplayClientError('response_too_large');
            chunks.push(bytes);
          }
        } finally { await reader.cancel().catch(() => undefined); }
        try { return parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { throw new ReplayClientError('invalid_response'); }
      } catch (error) {
        if (signal?.aborted) throw new ReplayClientError('cancelled');
        const failure = error instanceof ReplayClientError ? error : new ReplayClientError('transport_error', true);
        if (!failure.retryable || attempt >= this.#attempts) throw failure;
      } finally { clearTimeout(timeout); }
      try { await delay(pause, undefined, signal ? { signal } : {}); }
      catch { throw new ReplayClientError('cancelled'); }
    }
  }

  async submit(input: ReplaySubmission, signal?: AbortSignal): Promise<ReplayRun> {
    const bundle = validateBundle(input.bundle);
    const candidate = validatePolicy(input.candidate);
    const baseline = input.baseline === undefined ? undefined : validatePolicy(input.baseline);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(input.idempotencyKey)) throw new ReplayClientError('invalid_idempotency_key');
    const documents = [{ kind: 'bundle', value: bundle }, { kind: 'policy', value: candidate },
      ...(baseline ? [{ kind: 'policy', value: baseline }] : [])];
    for (const document of documents) {
      if (Buffer.byteLength(JSON.stringify(document.value)) > MAX_DOCUMENT_BYTES) throw new ReplayClientError('document_too_large');
    }
    for (const document of documents) {
      const result = checked(z.strictObject({ kind: z.literal(document.kind), hash }),
        await this.#request(`/v1/${document.kind === 'bundle' ? 'bundles' : 'policies'}`, document.value, signal));
      if (result.hash !== digest(document.value)) throw new ReplayClientError('content_mismatch');
    }
    const references = { bundleHash: digest(bundle), candidateHash: digest(candidate),
      ...(baseline ? { baselineHash: digest(baseline) } : {}) };
    const run = checked(runSchema, await this.#request('/v1/runs', references, signal, input.idempotencyKey));
    if (run.bundleHash !== references.bundleHash || run.candidateHash !== references.candidateHash
      || run.baselineHash !== (references.baselineHash ?? null)) throw new ReplayClientError('content_mismatch');
    return run;
  }

  async getRun(id: string, signal?: AbortSignal): Promise<ReplayRun> {
    if (!z.uuid().safeParse(id).success) throw new ReplayClientError('invalid_run_id');
    const run = checked(runSchema, await this.#request(`/v1/runs/${id}`, undefined, signal));
    if (run.id !== id) throw new ReplayClientError('content_mismatch');
    return run;
  }

  async getReport(id: string, input: Omit<ReplaySubmission, 'idempotencyKey'>, signal?: AbortSignal) {
    const expected = input.baseline === undefined ? playback(input.bundle, input.candidate)
      : compare(input.bundle, input.baseline, input.candidate);
    const run = await this.getRun(id, signal);
    const candidate = expected.mode === 'recorded-playback' ? expected : expected.candidate;
    if (run.bundleHash !== candidate.bundleHash || run.candidateHash !== candidate.policyHash
      || run.baselineHash !== (expected.mode === 'recorded-playback' ? null : expected.baseline.policyHash)) {
      throw new ReplayClientError('content_mismatch');
    }
    if (run.status !== 'succeeded') throw new ReplayClientError('report_not_available', false, 409);
    const actual = await this.#request(`/v1/runs/${id}/report`, undefined, signal);
    if (!isDeepStrictEqual(actual, expected)) {
      throw new ReplayClientError('report_mismatch');
    }
    return expected;
  }
}
