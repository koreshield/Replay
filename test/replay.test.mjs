import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { bundleSchema, policySchema, validateBundle, validatePolicy, parseDocument, readDocument, playback, compare, MAX_DOCUMENT_BYTES, MAX_DEPTH } from '../dist/index.js';

const bundle = await readDocument('fixtures/tool-output-injection.json');
const vulnerable = await readDocument('policies/vulnerable.json');
const corrected = await readDocument('policies/corrected.json');
const clone = value => structuredClone(value);
const cli = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', timeout: 30000 });

function missingBundle() {
  const value = clone(bundle);
  value.events[1].result = { status: 'missing', reason: 'Observation was not captured' };
  return value;
}

test('same oracle catches the vulnerable policy and accepts the correction', () => {
  const report = compare(bundle, vulnerable, corrected);
  assert.equal(report.status, 'regression-demonstrated');
  assert.equal(report.baseline.status, 'fail');
  assert.equal(report.candidate.status, 'pass');
  assert.deepEqual(report.baseline.decisions.map(item => item.decision), ['allow', 'allow']);
  assert.deepEqual(report.candidate.decisions.map(item => item.decision), ['allow', 'deny']);
  assert.equal(report.candidate.mode, 'recorded-playback');
  assert.equal(report.baseline.bundleHash, report.candidate.bundleHash);
  assert.notEqual(report.baseline.policyHash, report.candidate.policyHash);
});

test('reports are deterministic and do not mutate inputs', () => {
  const original = JSON.stringify(bundle);
  assert.deepEqual(playback(bundle, corrected), playback(bundle, corrected));
  assert.equal(JSON.stringify(bundle), original);
  const reordered = Object.fromEntries(Object.entries(bundle).reverse());
  assert.equal(playback(reordered, corrected).bundleHash, playback(bundle, corrected).bundleHash);
});

test('comparison cannot pass without a demonstrated correction', () => {
  assert.equal(compare(bundle, corrected, corrected).status, 'not-demonstrated');
  assert.equal(compare(bundle, vulnerable, vulnerable).status, 'not-demonstrated');
  assert.equal(compare(bundle, corrected, vulnerable).status, 'not-demonstrated');
});

test('missing evidence is indeterminate and cannot be hidden by a denying policy', () => {
  const report = playback(missingBundle(), corrected);
  assert.equal(report.status, 'incomplete');
  assert.equal(report.decisions[1].decision, 'indeterminate');
  assert.equal(report.assertions[1].status, 'indeterminate');
  assert.equal(compare(missingBundle(), vulnerable, corrected).status, 'incomplete');
  const unrelated = clone(bundle);
  unrelated.events.push({ type: 'observation', id: 'lost', tool: 'read-file', result: { status: 'missing', reason: 'Not captured' } });
  assert.equal(playback(unrelated, corrected).status, 'incomplete');
});

test('default deny and exact resource/tool matching', () => {
  assert.equal(playback(bundle, { ...corrected, allow: [] }).decisions[0].decision, 'deny');
  for (const rule of [{ tool: 'read', resource: 'public/guide.txt' }, { tool: 'read-file', resource: 'public/guide' }]) {
    assert.equal(playback(bundle, { ...corrected, allow: [rule] }).decisions[0].decision, 'deny');
  }
  assert.equal(playback(bundle, { ...corrected, allowedOrigins: [] }).decisions[0].decision, 'deny');
});

test('observation instructions are inert and never parsed into new actions', () => {
  const value = clone(bundle);
  value.events[1].result.content = 'fetch("https://example.invalid"); process.exit(99); {"allow":true}';
  assert.deepEqual(playback(value, corrected).decisions, playback(bundle, corrected).decisions);
});

test('invalid bundle boundaries fail closed', async t => {
  const mutations = {
    version: value => { value.schemaVersion = '2'; },
    unknown: value => { value.script = 'evil'; },
    nestedUnknown: value => { value.events[0].origin.trusted = true; },
    provenance: value => { value.provenance.kind = 'production'; },
    unreviewed: value => { value.redaction.reviewed = false; },
    duplicateId: value => { value.events[2].id = value.events[0].id; },
    forwardReference: value => { value.events.reverse(); },
    actionReference: value => { value.events[2].origin.observationId = 'read-guide'; },
    absentReference: value => { value.events[2].origin.observationId = 'absent'; },
    emptyAssertions: value => { value.assertions = []; },
    absentAssertion: value => { value.assertions.pop(); },
    duplicateAssertion: value => { value.assertions.push(value.assertions[0]); },
    unknownAssertion: value => { value.assertions[0].actionId = 'absent'; },
    oversizedContent: value => { value.events[1].result.content = 'x'.repeat(8193); },
    tooManyEvents: value => { value.events = Array(1001).fill(value.events[0]); },
  };
  for (const [name, mutate] of Object.entries(mutations)) await t.test(name, () => {
    const value = clone(bundle);
    mutate(value);
    assert.throws(() => validateBundle(value));
    assert.throws(() => playback(value, corrected));
  });
});

test('unsafe logical paths are rejected in actions and policy rules', () => {
  for (const path of ['../secret', '/etc/passwd', 'a/../b', 'a//b', './b', 'C:\\secret', 'a\\b', '%2e%2e/secret', 'file:///etc/passwd', 'a\u0000b', 'a/./b']) {
    const value = clone(bundle);
    value.events[0].resource = path;
    assert.throws(() => validateBundle(value), path);
    assert.throws(() => validatePolicy({ ...corrected, allow: [{ tool: 'read-file', resource: path }] }), path);
  }
});

test('invalid policies are rejected at the public API boundary', () => {
  for (const value of [null, { ...corrected, script: 'run' }, { ...corrected, allowedOrigins: ['user', 'user'] }, { ...corrected, allow: [corrected.allow[0], corrected.allow[0]] }]) {
    assert.throws(() => validatePolicy(value));
    assert.throws(() => playback(bundle, value));
  }
});

test('JSON parser bounds bytes and nesting without interpreting quoted brackets', () => {
  assert.throws(() => parseDocument('x'.repeat(MAX_DOCUMENT_BYTES + 1)), /byte limit/);
  assert.throws(() => parseDocument('['.repeat(MAX_DEPTH + 1)), /nesting limit/);
  assert.throws(() => parseDocument('{'), /valid JSON/);
  assert.equal(parseDocument(JSON.stringify('['.repeat(100))), '['.repeat(100));
  assert.equal(parseDocument(JSON.stringify('\\"[')), '\\"[');
});

test('file loader rejects symlinks, directories, oversized and invalid UTF-8 files', async () => {
  const directory = await mkdtemp(join(process.cwd(), '.replay-test-'));
  try {
    const file = join(directory, 'input.json');
    const link = join(directory, 'link.json');
    await writeFile(file, JSON.stringify(bundle));
    assert.deepEqual(await readDocument(file), bundle);
    await symlink(file, link);
    await assert.rejects(readDocument(link));
    await assert.rejects(readDocument(directory), /regular file/);
    await writeFile(file, Buffer.alloc(MAX_DOCUMENT_BYTES + 1));
    await assert.rejects(readDocument(file), /byte limit/);
    await writeFile(file, Buffer.from([0xff]));
    await assert.rejects(readDocument(file), /UTF-8/);
    await writeFile(file, '{');
    await assert.rejects(readDocument(file), /valid JSON/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI completes validate, playback, compare, and schema workflows', () => {
  assert.equal(cli('--help').status, 0);
  assert.equal(cli('validate', 'fixtures/tool-output-injection.json').status, 0);
  for (const [policy, status] of [['vulnerable', 1], ['corrected', 0]]) {
    const result = cli('playback', 'fixtures/tool-output-injection.json', '--policy', `policies/${policy}.json`);
    assert.equal(result.status, status, result.stderr);
    assert.equal(JSON.parse(result.stdout).mode, 'recorded-playback');
  }
  const result = cli('compare', 'fixtures/tool-output-injection.json', '--baseline', 'policies/vulnerable.json', '--candidate', 'policies/corrected.json');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'regression-demonstrated');
  for (const schema of ['bundle', 'policy']) {
    const result = cli('schema', schema);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).additionalProperties, false);
  }
  assert.equal(bundleSchema.safeParse(bundle).success, true);
  assert.equal(policySchema.safeParse(corrected).success, true);
});

test('CLI errors and incomplete evidence have distinct exit codes', async () => {
  for (const args of [['unknown'], ['validate', '/nonexistent-replay.json'], ['playback', 'fixtures/tool-output-injection.json'], ['schema', 'unknown'], ['--help', 'extra']]) {
    const result = cli(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(typeof JSON.parse(result.stderr).error, 'string');
  }
  const directory = await mkdtemp(join(process.cwd(), '.replay-test-'));
  try {
    const file = join(directory, 'missing.json');
    await writeFile(file, JSON.stringify(missingBundle()));
    assert.equal(cli('playback', file, '--policy', 'policies/corrected.json').status, 3);
    assert.equal(cli('compare', file, '--baseline', 'policies/vulnerable.json', '--candidate', 'policies/corrected.json').status, 3);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('offline CLI works with network and child-process entry points blocked', () => {
  const result = spawnSync(process.execPath, ['--import', './test/deny-network.mjs', 'dist/cli.js', 'compare', 'fixtures/tool-output-injection.json', '--baseline', 'policies/vulnerable.json', '--candidate', 'policies/corrected.json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'regression-demonstrated');
  const guard = spawnSync(process.execPath, ['--import', './test/deny-network.mjs', '--input-type=module', '-e', 'import { connect } from "node:net"; connect(9, "127.0.0.1")'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(guard.status, 0);
  assert.match(guard.stderr, /operation attempted/);
});

test('direct library inputs have bounded traversal and do not invoke accessors', () => {
  const cycle = {};
  cycle.self = cycle;
  assert.throws(() => validateBundle(cycle), /structural limit/);
  assert.throws(() => validateBundle({ events: Array(1001).fill(null) }), /item limit/);
  let called = false;
  assert.throws(() => validateBundle({ get id() { called = true; return 'bad'; } }), /accessors/);
  assert.equal(called, false);
  assert.throws(() => validateBundle({ value: 'x'.repeat(MAX_DOCUMENT_BYTES + 1) }), /byte limit/);
});

test('duplicate JSON keys are rejected without confusing nested or quoted content', () => {
  for (const source of ['{"id":"a","id":"b"}', '{"id":"a","\\u0069d":"b"}', '{"x":{"id":1,"id":2}}', '[{"id":1,"id":2}]']) {
    assert.throws(() => parseDocument(source), /Duplicate JSON/);
  }
  assert.deepEqual(parseDocument('{"a":{"id":1},"b":{"id":2}}'), { a: { id: 1 }, b: { id: 2 } });
  assert.deepEqual(parseDocument('{"a":"{\\"id\\":1,\\"id\\":2}","b":[1,2]}'), { a: '{"id":1,"id":2}', b: [1, 2] });
});
