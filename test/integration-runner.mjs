import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

function execute(command, args, env = process.env) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 120000, env });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.error || result.stdout}`);
  return result.stdout;
}
let directory;
let started = false;
try {
  let databaseUrl = process.env.REPLAY_TEST_DATABASE_URL;
  if (databaseUrl) {
    if (!new URL(databaseUrl).pathname.startsWith('/replay_test')) throw new Error('Integration database name must start with replay_test');
  } else {
    await mkdir('.local', { recursive: true });
    directory = await mkdtemp(join(process.cwd(), '.local', 'postgres-'));
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No local port');
    const port = address.port;
    await new Promise(resolve => socket.close(resolve));
    execute('initdb', ['-D', join(directory, 'data'), '-A', 'trust', '-U', 'replay_test', '--no-locale']);
    execute('pg_ctl', ['-D', join(directory, 'data'), '-l', join(directory, 'server.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${directory}`, '-w', 'start']);
    started = true;
    execute('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'replay_test', 'replay_test']);
    databaseUrl = `postgresql://replay_test@127.0.0.1:${port}/replay_test`;
  }
  execute(process.execPath, ['dist/service/admin.js', 'migrate'], { ...process.env, DATABASE_URL: databaseUrl });
  execute(process.execPath, ['dist/service/admin.js', 'migrate'], { ...process.env, DATABASE_URL: databaseUrl });
  const result = spawnSync(process.execPath, ['--test', 'test/service.integration.mjs'], { env: { ...process.env, REPLAY_TEST_DATABASE_URL: databaseUrl }, stdio: 'inherit', timeout: 120000 });
  process.exitCode = result.status ?? 1;
} catch (error) {
  process.stderr.write(String(error) + '\n');
  process.exitCode = 1;
} finally {
  if (started) {
    execute('pg_ctl', ['-D', join(directory, 'data'), '-m', 'fast', '-w', 'stop']);
  }
  if (directory) await rm(directory, { recursive: true, force: true });
}
