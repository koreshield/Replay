import { ReplayClient } from '../dist/client.js';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readDocument } from '../dist/documents.js';
import { makePool, Repository } from '../dist/service/database.js';
import { R2Store, contentHash, documentKey } from '../dist/service/storage.js';
import { readConfiguration } from '../dist/service/config.js';
import { createApi } from '../dist/service/api.js';
import { workOnce } from '../dist/service/worker.js';

const pool = makePool(process.env.REPLAY_TEST_DATABASE_URL);
const repository = new Repository(pool);
const objects = new Map();
let storageUnavailable = false;
const objectServer = createServer(async (request, response) => {
  if (storageUnavailable) { response.writeHead(503); response.end(); return; }
  assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
  const path = new URL(request.url, 'http://localhost').pathname;
  if (request.method === 'HEAD') { response.writeHead(200); response.end(); return; }
  if (request.method === 'PUT') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    objects.set(path, Buffer.concat(chunks));
    response.writeHead(200, { etag: '"test"' }); response.end(); return;
  }
  const content = objects.get(path);
  if (!content) { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { 'content-type': 'application/json', 'content-length': content.length });
  response.end(content);
});
await new Promise(resolve => objectServer.listen(0, '127.0.0.1', resolve));
const address = objectServer.address();
assert.ok(address && typeof address === 'object');
const config = readConfiguration({ NODE_ENV: 'test', DATABASE_URL: process.env.REPLAY_TEST_DATABASE_URL, R2_ENDPOINT: `http://127.0.0.1:${address.port}`, R2_BUCKET: 'replay-test', R2_ACCESS_KEY_ID: 'local-test', R2_SECRET_ACCESS_KEY: 'local-test' });
const store = new R2Store(config);
const api = await createApi(repository, store, false);
const fixture = await readDocument('fixtures/tool-output-injection.json');
const candidate = await readDocument('policies/corrected.json');
const baseline = await readDocument('policies/vulnerable.json');

after(async () => { await api.close(); store.close(); await pool.end(); await new Promise(resolve => objectServer.close(resolve)); });

async function workspace() {
  const id = randomUUID();
  const token = 'rpl_' + randomBytes(32).toString('base64url');
  const keyId = randomUUID();
  await pool.query('INSERT INTO workspaces(id,name) VALUES ($1,$2)', [id, 'Integration workspace']);
  await pool.query('INSERT INTO api_keys(id,workspace_id,token_hash) VALUES ($1,$2,$3)', [keyId, id, contentHash(token)]);
  return { id, token, keyId, headers: { authorization: `Bearer ${token}` } };
}
async function upload(owner, kind, payload) {
  const response = await api.inject({ method: 'POST', url: kind === 'bundle' ? '/v1/bundles' : '/v1/policies', headers: owner.headers, payload });
  assert.equal(response.statusCode, 201, response.body);
  return response.json().hash;
}
async function submission(owner, withBaseline = false) {
  const bundleHash = await upload(owner, 'bundle', fixture);
  const candidateHash = await upload(owner, 'policy', candidate);
  return withBaseline ? { bundleHash, candidateHash, baselineHash: await upload(owner, 'policy', baseline) } : { bundleHash, candidateHash };
}
async function postRun(owner, input, key = randomUUID()) {
  return api.inject({ method: 'POST', url: '/v1/runs', headers: { ...owner.headers, 'idempotency-key': key }, payload: input });
}
async function expire(run) { await pool.query("UPDATE runs SET lease_until=now()-interval '1 second' WHERE id=$1", [run.id]); }

test('API to PostgreSQL to object store to worker to report, including sanitized provenance', async () => {
  const owner = await workspace();
  const sanitized = structuredClone(fixture);
  sanitized.provenance = { kind: 'sanitized-incident', author: 'integration-test', description: 'Fictional test of the sanitized import contract', sourceReference: 'test-incident-1', reviewedBy: 'test-reviewer', reviewedAt: '2026-12-11T00:00:00Z' };
  const bundleHash = await upload(owner, 'bundle', sanitized);
  const candidateHash = await upload(owner, 'policy', candidate);
  const baselineHash = await upload(owner, 'policy', baseline);
  const result = await postRun(owner, { bundleHash, candidateHash, baselineHash });
  assert.equal(result.statusCode, 202, result.body);
  const id = result.json().id;
  assert.equal((await api.inject({ url: `/v1/runs/${id}/report`, headers: owner.headers })).statusCode, 409);
  assert.equal(await workOnce(repository, store), true);
  const report = await api.inject({ url: `/v1/runs/${id}/report`, headers: owner.headers });
  assert.equal(report.statusCode, 200, report.body);
  assert.equal(report.json().status, 'regression-demonstrated');
  assert.equal((await api.inject({ url: `/v1/runs/${id}`, headers: owner.headers })).json().status, 'succeeded');
  assert.equal((await api.inject({ url: '/v1/runs', headers: owner.headers })).json().runs.length, 1);
  assert.ok([...objects.keys()].every(key => key.startsWith('/replay-test/workspaces/')));
});

test('unauthenticated, revoked, and cross-workspace access fail closed', async () => {
  const owner = await workspace();
  const stranger = await workspace();
  const input = await submission(owner);
  assert.equal((await api.inject({ url: '/v1/runs' })).statusCode, 401);
  assert.equal((await postRun(stranger, input)).statusCode, 404);
  const result = await postRun(owner, input);
  const id = result.json().id;
  assert.equal((await api.inject({ url: `/v1/runs/${id}`, headers: stranger.headers })).statusCode, 404);
  assert.equal((await api.inject({ url: `/v1/runs/${id}/report`, headers: stranger.headers })).statusCode, 404);
  await pool.query('UPDATE api_keys SET revoked_at=now() WHERE id=$1', [owner.keyId]);
  assert.equal((await api.inject({ url: '/v1/runs', headers: owner.headers })).statusCode, 401);
  await workOnce(repository, store);
});

test('concurrent identical submissions share one durable run, conflicting reuse fails', async () => {
  const owner = await workspace();
  const input = await submission(owner);
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 8 }, () => postRun(owner, input, key)));
  assert.ok(results.every(response => response.statusCode === 202));
  assert.equal(new Set(results.map(response => response.json().id)).size, 1);
  const different = { ...input, baselineHash: await upload(owner, 'policy', baseline) };
  assert.equal((await postRun(owner, different, key)).statusCode, 409);
  await workOnce(repository, store);
});

test('concurrent workers cannot claim the same live lease and stale workers cannot complete', async () => {
  const owner = await workspace();
  const created = await postRun(owner, await submission(owner));
  const claims = await Promise.all(Array.from({ length: 8 }, () => repository.claim()));
  const active = claims.filter(Boolean);
  assert.equal(active.length, 1);
  const first = active[0];
  assert.equal(first.id, created.json().id);
  await expire(first);
  const recovered = await repository.claim();
  assert.equal(recovered.id, first.id);
  assert.notEqual(recovered.lease_token, first.lease_token);
  assert.equal(await repository.complete(first, 'stale', 'a'.repeat(64)), false);
  await repository.fail(recovered, 'temporary', false);
  await pool.query("UPDATE runs SET available_at=now()-interval '1 second' WHERE id=$1", [first.id]);
  await workOnce(repository, store);
  assert.equal((await repository.find(owner.id, first.id)).status, 'succeeded');
});

test('three crashed attempts terminate instead of leaving a job stuck running', async () => {
  const owner = await workspace();
  const created = await postRun(owner, await submission(owner));
  for (let attempt = 0; attempt < 3; attempt++) { const run = await repository.claim(); await expire(run); }
  assert.equal(await repository.claim(), undefined);
  const run = await repository.find(owner.id, created.json().id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'attempts_exhausted');
});

test('object integrity failure is terminal and does not publish a report', async () => {
  const owner = await workspace();
  const input = await submission(owner);
  const created = await postRun(owner, input);
  objects.set('/replay-test/' + documentKey(owner.id, 'bundle', input.bundleHash), Buffer.from('{}'));
  await workOnce(repository, store);
  const run = await repository.find(owner.id, created.json().id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'invalid_artifact');
  assert.equal(run.report_key, null);
});

test('storage failures cannot acknowledge uploads or lose queued work', async () => {
  const owner = await workspace();
  const input = await submission(owner);
  const created = await postRun(owner, input);
  storageUnavailable = true;
  try {
    const failedUpload = await api.inject({ method: 'POST', url: '/v1/bundles', headers: owner.headers, payload: fixture });
    assert.equal(failedUpload.statusCode, 503);
    await workOnce(repository, store);
    assert.equal((await repository.find(owner.id, created.json().id)).status, 'queued');
  } finally { storageUnavailable = false; }
  await pool.query("UPDATE runs SET available_at=now()-interval '1 second' WHERE id=$1", [created.json().id]);
  await workOnce(repository, store);
  assert.equal((await repository.find(owner.id, created.json().id)).status, 'succeeded');
});

test('invalid JSON, duplicate keys, oversized requests, and extra fields are rejected', async () => {
  const owner = await workspace();
  for (const payload of ['{"id":1,"id":2}', '{']) {
    assert.equal((await api.inject({ method: 'POST', url: '/v1/bundles', headers: { ...owner.headers, 'content-type': 'application/json' }, payload })).statusCode, 400);
  }
  assert.equal((await api.inject({ method: 'POST', url: '/v1/bundles', headers: owner.headers, payload: { ...fixture, execute: 'sh' } })).statusCode, 400);
  assert.equal((await api.inject({ method: 'POST', url: '/v1/bundles', headers: { ...owner.headers, 'content-type': 'application/json' }, payload: ' '.repeat(1048577) })).statusCode, 413);
});

test('readiness requires a recent worker and accessible storage', async () => {
  assert.equal((await api.inject({ url: '/healthz' })).statusCode, 200);
  assert.equal((await api.inject({ url: '/readyz' })).statusCode, 503);
  await repository.heartbeat(randomUUID());
  assert.equal((await api.inject({ url: '/readyz' })).statusCode, 200);
});

test('operator commands issue usable keys and revoke them without plaintext database storage', async () => {
  const env = { ...process.env, DATABASE_URL: process.env.REPLAY_TEST_DATABASE_URL };
  const runAdmin = (...args) => {
    const result = spawnSync(process.execPath, ['dist/service/admin.js', ...args], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const owner = runAdmin('create-workspace', 'Operator test');
  const key = runAdmin('issue-key', owner.workspaceId);
  assert.equal(await repository.authenticate(key.token), owner.workspaceId);
  runAdmin('revoke-key', key.keyId);
  assert.equal(await repository.authenticate(key.token), undefined);
});

test('production configuration requires PostgreSQL and HTTPS R2', () => {
  assert.throws(() => readConfiguration({ ...config, NODE_ENV: 'production' }));
  assert.throws(() => readConfiguration({ ...config, DATABASE_URL: 'sqlite:/tmp/db' }));
  assert.throws(() => readConfiguration({ ...config, NODE_ENV: 'production', R2_ENDPOINT: 'https://example.com/' }));
  assert.equal(readConfiguration({ ...config, NODE_ENV: 'production', R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com/' }).NODE_ENV, 'production');
});

test('runtime role can execute jobs but cannot change schemas, credentials, or migration history', async () => {
  await pool.query("DO $$ BEGIN CREATE ROLE replay_app LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
  const granted = spawnSync(process.execPath, ['dist/service/admin.js', 'grant-runtime'], { env: { ...process.env, DATABASE_URL: process.env.REPLAY_TEST_DATABASE_URL }, encoding: 'utf8' });
  assert.equal(granted.status, 0, granted.stderr);
  const url = new URL(process.env.REPLAY_TEST_DATABASE_URL);
  url.username = 'replay_app';
  url.password = '';
  const runtime = makePool(url.toString());
  const runtimeRepository = new Repository(runtime);
  try {
    await assert.rejects(runtime.query('CREATE TABLE runtime_forbidden(id integer)'), { code: '42501' });
    await assert.rejects(runtime.query('UPDATE api_keys SET revoked_at=now() WHERE false'), { code: '42501' });
    await assert.rejects(runtime.query('DELETE FROM replay_migrations WHERE false'), { code: '42501' });
    const owner = await workspace();
    const input = await submission(owner);
    assert.equal(await runtimeRepository.authenticate(owner.token), owner.id);
    const run = await runtimeRepository.submit(owner.id, randomUUID(), input);
    await workOnce(runtimeRepository, store);
    assert.equal((await runtimeRepository.find(owner.id, run.id)).status, 'succeeded');
  } finally { await runtime.end(); }
});

test('workspace queue capacity and cursor pagination remain bounded', async () => {
  const owner = await workspace();
  const input = await submission(owner);
  await pool.query(`INSERT INTO runs(id,workspace_id,idempotency_key,request_hash,bundle_hash,candidate_hash)
    SELECT gen_random_uuid(),$1,'capacity-'||i,$2,$3,$4 FROM generate_series(1,100) i`, [owner.id, 'a'.repeat(64), input.bundleHash, input.candidateHash]);
  assert.equal((await postRun(owner, input)).statusCode, 429);
  const first = (await api.inject({ url: '/v1/runs', headers: owner.headers })).json();
  assert.equal(first.runs.length, 50);
  const second = (await api.inject({ url: `/v1/runs?before=${first.nextCursor}`, headers: owner.headers })).json();
  assert.equal(second.runs.length, 50);
  assert.equal(new Set([...first.runs, ...second.runs].map(run => run.id)).size, 100);
  await pool.query("UPDATE runs SET status='failed',error_code='test_finished' WHERE workspace_id=$1", [owner.id]);
});


test('integration client submits idempotently and verifies a comparison report', async () => {
  const owner = await workspace();
  const baseUrl = await api.listen({ host: '127.0.0.1', port: 0 });
  const client = new ReplayClient({ baseUrl, token: owner.token, allowLoopbackHttp: true });
  const input = { bundle: fixture, candidate, baseline, idempotencyKey: randomUUID() };
  const first = await client.submit(input);
  const repeated = await client.submit(input);
  assert.equal(first.id, repeated.id);
  await workOnce(repository, store);
  const finished = await client.getRun(first.id);
  assert.equal(finished.status, 'succeeded');
  const report = await client.getReport(first.id, input);
  assert.equal(report.status, 'regression-demonstrated');
  const outsider = await workspace();
  const other = new ReplayClient({ baseUrl, token: outsider.token, allowLoopbackHttp: true });
  await assert.rejects(other.getRun(first.id), error => error.status === 404);
});
