import Fastify, { LogController } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_DOCUMENT_BYTES, ReplayError, validateBundle, validatePolicy } from '../contracts.js';
import { parseDocument } from '../documents.js';
import { ServiceError, submissionSchema, uuid } from './database.js';
import type { Repository, Run } from './database.js';
import { contentHash, documentKey, loadArtifact } from './storage.js';
import type { ArtifactStore } from './storage.js';

function present(run: Run): object {
  return { id: run.id, status: run.status, attempts: run.attempts, bundleHash: run.bundle_hash, baselineHash: run.baseline_hash, candidateHash: run.candidate_hash, errorCode: run.error_code, createdAt: run.created_at.toISOString(), updatedAt: run.updated_at.toISOString() };
}

export async function createApi(repository: Repository, store: ArtifactStore, logging = true): Promise<FastifyInstance> {
  const app = Fastify({ logger: logging, logController: new LogController({ disableRequestLogging: true }), bodyLimit: MAX_DOCUMENT_BYTES, requestTimeout: 15000, connectionTimeout: 15000, keepAliveTimeout: 5000, trustProxy: false, requestIdHeader: false });
  const workspaces = new WeakMap<FastifyRequest, string>();
  const workspace = (request: FastifyRequest): string => {
    const value = workspaces.get(request);
    if (!value) throw new ServiceError(401, 'unauthorized');
    return value;
  };
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
    try {
      const source = typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body);
      done(null, parseDocument(source));
    } catch { done(new ServiceError(400, 'invalid_json')); }
  });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    if (['/healthz', '/readyz'].includes(request.routeOptions.url ?? '')) return;
    const header = request.headers.authorization;
    if (!header || !/^Bearer rpl_[A-Za-z0-9_-]{43}$/.test(header)) throw new ServiceError(401, 'unauthorized');
    const owner = await repository.authenticate(header.slice(7));
    if (!owner) throw new ServiceError(401, 'unauthorized');
    workspaces.set(request, owner);
  });
  app.addHook('onResponse', async (request, reply) => {
    request.log.info({ event: 'request', route: request.routeOptions.url ?? 'unmatched', method: request.method, status: reply.statusCode, durationMs: reply.elapsedTime });
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError) return reply.code(error.statusCode).send({ error: error.code, requestId: request.id });
    if (error instanceof ReplayError || error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_document', requestId: request.id });
    const status = z.object({ statusCode: z.number().int().min(400).max(499) }).safeParse(error);
    if (status.success) return reply.code(status.data.statusCode).send({ error: 'request_rejected', requestId: request.id });
    request.log.error({ event: 'request_failed', requestId: request.id });
    return reply.code(503).send({ error: 'service_unavailable', requestId: request.id });
  });
  app.get('/healthz', async () => ({ status: 'alive' }));
  let readyUntil = 0;
  app.get('/readyz', async () => {
    if (Date.now() >= readyUntil) {
      await repository.ready();
      await store.ready();
      readyUntil = Date.now() + 5000;
    }
    return { status: 'ready' };
  });
  for (const kind of ['bundle', 'policy'] satisfies ('bundle' | 'policy')[]) {
    app.post(kind === 'bundle' ? '/v1/bundles' : '/v1/policies', async (request, reply) => {
      const owner = workspace(request);
      const document = kind === 'bundle' ? validateBundle(request.body) : validatePolicy(request.body);
      const content = JSON.stringify(document);
      const hash = contentHash(content);
      const key = documentKey(owner, kind, hash);
      await store.put(key, content);
      await repository.registerDocument(owner, kind, hash, key, Buffer.byteLength(content));
      return reply.code(201).send({ kind, hash });
    });
  }
  app.post('/v1/runs', async (request, reply) => {
    const idempotency = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).parse(request.headers['idempotency-key']);
    const run = await repository.submit(workspace(request), idempotency, submissionSchema.parse(request.body));
    return reply.code(202).header('location', `/v1/runs/${run.id}`).send(present(run));
  });
  app.get('/v1/runs', async request => {
    const query = z.strictObject({ before: z.string().max(512).optional() }).parse(request.query);
    let before: { createdAt: string; id: string } | undefined;
    if (query.before) {
      before = z.strictObject({ createdAt: z.iso.datetime(), id: uuid }).parse(parseDocument(Buffer.from(query.before, 'base64url').toString('utf8')));
    }
    const runs = await repository.list(workspace(request), before);
    const last = runs.at(-1);
    return { runs: runs.map(present), nextCursor: runs.length === 50 && last ? Buffer.from(JSON.stringify({ createdAt: last.created_at.toISOString(), id: last.id })).toString('base64url') : null };
  });
  app.get('/v1/runs/:id', async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const run = await repository.find(workspace(request), id);
    if (!run) throw new ServiceError(404, 'run_not_found');
    return present(run);
  });
  app.get('/v1/runs/:id/report', async request => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const run = await repository.find(workspace(request), id);
    if (!run) throw new ServiceError(404, 'run_not_found');
    if (!run.report_key || !run.report_hash || run.status !== 'succeeded') throw new ServiceError(409, 'report_not_available');
    return loadArtifact(store, run.report_key, run.report_hash);
  });
  return app;
}
