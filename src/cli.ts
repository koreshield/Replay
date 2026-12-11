#!/usr/bin/env node
import { z } from 'zod';
import { bundleSchema, policySchema, validateBundle, ReplayError } from './contracts.js';
import { readDocument } from './documents.js';
import { compare, playback } from './engine.js';

const usage = `Replay: offline recorded playback

replay validate <bundle.json>
replay playback <bundle.json> --policy <policy.json>
replay compare <bundle.json> --baseline <policy.json> --candidate <policy.json>
replay schema <bundle|policy>

JSON reports go to stdout. Errors go to stderr.
Exit codes: 0 success, 1 assertion/comparison failure, 2 invalid input, 3 incomplete evidence.
`;

function write(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function main(args: string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
    process.stdout.write(usage);
    return 0;
  }
  const [command, path] = args;
  if (command === 'schema' && args.length === 2 && (path === 'bundle' || path === 'policy')) {
    write(z.toJSONSchema(path === 'bundle' ? bundleSchema : policySchema));
    return 0;
  }
  if (command === 'validate' && args.length === 2 && path) {
    const bundle = validateBundle(await readDocument(path));
    write({ status: 'valid', bundleId: bundle.id, schemaVersion: bundle.schemaVersion });
    return 0;
  }
  if (command === 'playback' && args.length === 4 && path && args[2] === '--policy' && args[3]) {
    const report = playback(await readDocument(path), await readDocument(args[3]));
    write(report);
    return report.status === 'pass' ? 0 : report.status === 'incomplete' ? 3 : 1;
  }
  if (command === 'compare' && args.length === 6 && path && args[2] === '--baseline' && args[3] && args[4] === '--candidate' && args[5]) {
    const report = compare(await readDocument(path), await readDocument(args[3]), await readDocument(args[5]));
    write(report);
    return report.status === 'regression-demonstrated' ? 0 : report.status === 'incomplete' ? 3 : 1;
  }
  throw new ReplayError('Invalid arguments. Use --help for command syntax.');
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error: unknown) {
  const message = error instanceof ReplayError ? error.message : 'Unable to read input document';
  process.stderr.write(JSON.stringify({ error: message }) + '\n');
  process.exitCode = 2;
}
