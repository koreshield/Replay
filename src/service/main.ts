import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfiguration } from './config.js';
import { makePool, Repository } from './database.js';
import { R2Store } from './storage.js';
import { createApi } from './api.js';
import { workOnce } from './worker.js';

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode !== 'api' && mode !== 'worker') throw new Error('Choose api or worker');
  const config = readConfiguration(process.env);
  const pool = makePool(config.DATABASE_URL);
  pool.on('error', () => { process.stderr.write('{"event":"database_pool_error"}\n'); });
  const repository = new Repository(pool);
  const store = new R2Store(config);
  if (mode === 'api') {
    const app = await createApi(repository, store);
    app.addHook('onClose', async () => { store.close(); await pool.end(); });
    const shutdown = (): void => { void app.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    try { await app.listen({ host: config.HOST, port: config.PORT }); }
    catch (error: unknown) { await app.close(); throw error; }
  } else {
    let stopping = false;
    process.once('SIGTERM', () => { stopping = true; });
    process.once('SIGINT', () => { stopping = true; });
    const workerId = randomUUID();
    let heartbeatBusy = false;
    const beat = async (): Promise<void> => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      try { await repository.heartbeat(workerId); }
      catch { process.stderr.write('{"event":"worker_heartbeat_failed"}\n'); }
      finally { heartbeatBusy = false; }
    };
    const timer = setInterval(() => { void beat(); }, 5000);
    try {
      await beat();
      while (!stopping) {
        try { if (!(await workOnce(repository, store))) await delay(1000); }
        catch { process.stderr.write('{"event":"worker_iteration_failed"}\n'); await delay(1000); }
      }
    } finally {
      clearInterval(timer);
      while (heartbeatBusy) await delay(10);
      try { await pool.query('DELETE FROM worker_heartbeats WHERE id=$1', [workerId]); }
      finally { store.close(); await pool.end(); }
    }
  }
}

try { await main(); }
catch { process.stderr.write('{"event":"service_startup_or_shutdown_failed"}\n'); process.exitCode = 1; }
