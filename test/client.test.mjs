import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ReplayClient, playback, validateBundle, validatePolicy } from '../dist/index.js';

const bundle = validateBundle(JSON.parse(await readFile(new URL('../fixtures/tool-output-injection.json', import.meta.url), 'utf8')));
const candidate = validatePolicy(JSON.parse(await readFile(new URL('../policies/corrected.json', import.meta.url), 'utf8')));
const token = `rpl_${'a'.repeat(43)}`;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = '00000000-0000-4000-8000-000000000001';
const run = { id, status: 'succeeded', attempts: 1, bundleHash: hash(bundle), candidateHash: hash(candidate), baselineHash: null,
  errorCode: null, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z' };
async function server(t, handler, options = {}) {
  const requests = [];
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined });
    res.setHeader('content-type', 'application/json');
    handler(req, res, requests);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => { http.closeAllConnections(); return new Promise(resolve => http.close(resolve)); });
  return { requests, client: new ReplayClient({ baseUrl: `http://127.0.0.1:${http.address().port}`, token, allowLoopbackHttp: true, ...options }) };
}
test('validates configuration without exposing credentials', () => {
  for (const baseUrl of ['http://example.com', 'https://user:secret@example.com', 'https://example.com/path', 'https://example.com?token=secret']) {
    assert.throws(() => new ReplayClient({ baseUrl, token }), { message: 'invalid_configuration' });
  }
});
test('validates all documents before uploading', async t => {
  const { client, requests } = await server(t, () => assert.fail());
  await assert.rejects(client.submit({ bundle, candidate, baseline: {}, idempotencyKey: 'incident_001' }));
  await assert.rejects(client.submit({ bundle, candidate, idempotencyKey: 'bad' }));
  assert.equal(requests.length, 0);
});
test('uploads normalized documents and verifies run and report', async t => {
  const { client, requests } = await server(t, (req, res, received) => {
    if (req.url === '/v1/bundles') res.end(JSON.stringify({ kind: 'bundle', hash: hash(received.at(-1).body) }));
    else if (req.url === '/v1/policies') res.end(JSON.stringify({ kind: 'policy', hash: hash(received.at(-1).body) }));
    else if (req.url.endsWith('/report')) res.end(JSON.stringify(playback(bundle, candidate)));
    else res.end(JSON.stringify(run));
  });
  assert.deepEqual(await client.submit({ bundle, candidate, idempotencyKey: 'incident_001' }), run);
  assert.equal(requests[2].headers['idempotency-key'], 'incident_001');
  assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
  assert.deepEqual(await client.getReport(id, { bundle, candidate }), playback(bundle, candidate));
});
test('retries transient failures but does not retry revoked credentials', async t => {
  const { client, requests } = await server(t, (_req, res, received) => {
    res.statusCode = received.length === 1 ? 503 : 401;
    res.end('{"secret":"must not surface"}');
  });
  await assert.rejects(client.getRun(id), error => error.status === 401 && error.message === 'http_error');
  assert.equal(requests.length, 2);
});
test('rejects mismatched upload hashes', async t => {
  const { client, requests } = await server(t, (_req, res) => res.end(JSON.stringify({ kind: 'bundle', hash: '0'.repeat(64) })));
  await assert.rejects(client.submit({ bundle, candidate, idempotencyKey: 'incident_001' }), { code: 'content_mismatch' });
  assert.equal(requests.length, 1);
});
test('rejects redirects without forwarding a second request', async t => {
  const { client, requests } = await server(t, (_req, res) => { res.writeHead(302, { location: '/other' }); res.end(); }, { maxAttempts: 1 });
  await assert.rejects(client.getRun(id), { code: 'transport_error' });
  assert.equal(requests.length, 1);
});
test('bounds response bytes and rejects duplicate JSON keys', async t => {
  const { client } = await server(t, (_req, res, requests) => res.end(requests.length === 1 ? ' '.repeat(1048577) : '{"id":1,"id":2}'));
  await assert.rejects(client.getRun(id), { code: 'response_too_large' });
  await assert.rejects(client.getRun(id), { code: 'invalid_response' });
});
test('deadline covers stalled response bodies and cancellation prevents requests', async t => {
  const { client, requests } = await server(t, (_req, res) => { res.writeHead(200); res.write('{'); }, { timeoutMs: 30, maxAttempts: 1 });
  await assert.rejects(client.getRun(id), { code: 'transport_error' });
  await assert.rejects(client.getRun(id, globalThis.AbortSignal.abort()), { code: 'cancelled' });
  assert.equal(requests.length, 1);
});
test('rejects reports that disagree with deterministic playback', async t => {
  const { client } = await server(t, (req, res) => res.end(JSON.stringify(req.url.endsWith('/report') ? { ...playback(bundle, candidate), status: 'fail' } : run)));
  await assert.rejects(client.getReport(id, { bundle, candidate }), { code: 'report_mismatch' });
});
