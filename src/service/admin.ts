import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { makePool, transaction, uuid } from './database.js';
import { contentHash } from './storage.js';

async function main(): Promise<void> {
  const connection = z.string().min(1).parse(process.env['DATABASE_URL']);
  const pool = makePool(connection);
  try {
    const [command, argument] = process.argv.slice(2);
    if (command === 'migrate') {
      const directory = fileURLToPath(new URL('../../migrations/', import.meta.url));
      await transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(782394012)');
        await client.query('CREATE TABLE IF NOT EXISTS replay_migrations(name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
        for (const name of (await readdir(directory)).filter(name => /^\d{3}-[a-z-]+\.sql$/.test(name)).sort()) {
          const sql = await readFile(directory + name, 'utf8');
          const checksum = createHash('sha256').update(sql).digest('hex');
          const prior = await client.query('SELECT checksum FROM replay_migrations WHERE name=$1', [name]);
          const applied = z.array(z.object({ checksum: z.string() })).parse(prior.rows)[0];
          if (applied && applied.checksum !== checksum) throw new Error('Migration checksum mismatch');
          if (!applied) {
            await client.query(sql);
            await client.query('INSERT INTO replay_migrations(name,checksum) VALUES ($1,$2)', [name, checksum]);
          }
        }
      });
      process.stdout.write('{"status":"migrated"}\n');
    } else if (command === 'grant-runtime') {
      await pool.query(`GRANT USAGE ON SCHEMA public TO replay_app;
        GRANT SELECT, UPDATE ON workspaces TO replay_app;
        GRANT SELECT ON api_keys TO replay_app;
        GRANT SELECT, INSERT ON documents TO replay_app;
        GRANT SELECT, INSERT, UPDATE ON runs TO replay_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON worker_heartbeats TO replay_app`);
      process.stdout.write('{"status":"runtime_granted"}\n');
    } else if (command === 'create-workspace') {
      const name = z.string().min(1).max(128).parse(argument);
      const id = randomUUID();
      await pool.query('INSERT INTO workspaces(id,name) VALUES ($1,$2)', [id, name]);
      process.stdout.write(JSON.stringify({ workspaceId: id }) + '\n');
    } else if (command === 'issue-key') {
      const workspace = uuid.parse(argument);
      const token = 'rpl_' + randomBytes(32).toString('base64url');
      const id = randomUUID();
      await pool.query('INSERT INTO api_keys(id,workspace_id,token_hash) VALUES ($1,$2,$3)', [id, workspace, contentHash(token)]);
      process.stdout.write(JSON.stringify({ keyId: id, token }) + '\n');
    } else if (command === 'revoke-key') {
      const id = uuid.parse(argument);
      const result = await pool.query('UPDATE api_keys SET revoked_at=now() WHERE id=$1', [id]);
      if (result.rowCount !== 1) throw new Error('Key not found');
      process.stdout.write('{"status":"revoked"}\n');
    } else throw new Error('Unknown administration command');
  } finally { await pool.end(); }
}
try { await main(); }
catch { process.stderr.write('{"error":"administration_failed"}\n'); process.exitCode = 1; }
