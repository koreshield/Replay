import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { contentHash } from './storage.js';

export const uuid = z.uuid();
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const submissionSchema = z.strictObject({ bundleHash: digest, candidateHash: digest, baselineHash: digest.optional() });
export type Submission = z.infer<typeof submissionSchema>;
export const runSchema = z.object({
  id: uuid, workspace_id: uuid, bundle_hash: digest, baseline_hash: digest.nullable(), candidate_hash: digest,
  status: z.enum(['queued', 'running', 'succeeded', 'failed']), attempts: z.number().int(),
  report_key: z.string().nullable(), report_hash: digest.nullable(), error_code: z.string().nullable(),
  lease_token: uuid.nullable(), request_hash: digest,
  created_at: z.date(), updated_at: z.date(),
});
export type Run = z.infer<typeof runSchema>;
export class ServiceError extends Error {
  constructor(readonly statusCode: number, readonly code: string) { super(code); }
}

export function makePool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000, statement_timeout: 5000, idle_in_transaction_session_timeout: 10000, application_name: 'replay' });
}

export async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error: unknown) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export class Repository {
  constructor(readonly pool: Pool) {}
  async authenticate(token: string): Promise<string | undefined> {
    const result = await this.pool.query('SELECT workspace_id FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL', [contentHash(token)]);
    return z.array(z.object({ workspace_id: uuid })).parse(result.rows)[0]?.workspace_id;
  }
  async ready(): Promise<void> {
    const result = await this.pool.query("SELECT EXISTS(SELECT 1 FROM worker_heartbeats WHERE seen_at > now() - interval '30 seconds') AS alive");
    const row = z.array(z.object({ alive: z.boolean() })).parse(result.rows)[0];
    if (!row?.alive) throw new Error('No recent worker heartbeat');
  }
  async registerDocument(workspace: string, kind: 'bundle' | 'policy', hash: string, key: string, bytes: number): Promise<void> {
    await this.pool.query('INSERT INTO documents(workspace_id, kind, hash, object_key, bytes) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [workspace, kind, hash, key, bytes]);
  }
  async submit(workspace: string, idempotency: string, input: Submission): Promise<Run> {
    const hash = contentHash(JSON.stringify(input));
    return transaction(this.pool, async client => {
      await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspace]);
      const existing = await client.query('SELECT * FROM runs WHERE workspace_id=$1 AND idempotency_key=$2', [workspace, idempotency]);
      const previous = z.array(runSchema).parse(existing.rows)[0];
      if (previous) {
        if (previous.request_hash !== hash) throw new ServiceError(409, 'idempotency_conflict');
        return previous;
      }
      const count = await client.query("SELECT count(*)::integer AS count FROM runs WHERE workspace_id=$1 AND status IN ('queued','running')", [workspace]);
      const queued = z.array(z.object({ count: z.number() })).parse(count.rows)[0];
      if (!queued) throw new Error('Invalid queue count');
      if (queued.count >= 100) throw new ServiceError(429, 'workspace_queue_full');
      for (const [kind, value] of [['bundle', input.bundleHash], ['policy', input.candidateHash], ['policy', input.baselineHash]]) {
        if (!value) continue;
        const found = await client.query('SELECT hash FROM documents WHERE workspace_id=$1 AND kind=$2 AND hash=$3', [workspace, kind, value]);
        if (found.rowCount !== 1) throw new ServiceError(404, 'document_not_found');
      }
      const inserted = await client.query('INSERT INTO runs(id,workspace_id,idempotency_key,request_hash,bundle_hash,baseline_hash,candidate_hash) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', [randomUUID(), workspace, idempotency, hash, input.bundleHash, input.baselineHash ?? null, input.candidateHash]);
      return runSchema.parse(inserted.rows[0]);
    });
  }
  async find(workspace: string, id: string): Promise<Run | undefined> {
    const result = await this.pool.query('SELECT * FROM runs WHERE workspace_id=$1 AND id=$2', [workspace, id]);
    return z.array(runSchema).parse(result.rows)[0];
  }
  async list(workspace: string, before?: { createdAt: string; id: string }): Promise<Run[]> {
    const result = before
      ? await this.pool.query('SELECT * FROM runs WHERE workspace_id=$1 AND (created_at,id) < ($2::timestamptz,$3::uuid) ORDER BY created_at DESC,id DESC LIMIT 50', [workspace, before.createdAt, before.id])
      : await this.pool.query('SELECT * FROM runs WHERE workspace_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50', [workspace]);
    return z.array(runSchema).parse(result.rows);
  }
  async heartbeat(id: string): Promise<void> {
    await this.pool.query('INSERT INTO worker_heartbeats(id) VALUES ($1) ON CONFLICT(id) DO UPDATE SET seen_at=now()', [id]);
  }
  async claim(): Promise<Run | undefined> {
    await this.pool.query("UPDATE runs SET status='failed',error_code='attempts_exhausted',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE status='running' AND lease_until<=now() AND attempts>=3");
    const result = await this.pool.query(`WITH next AS (
      SELECT id FROM runs WHERE attempts<3 AND ((status='queued' AND available_at<=now()) OR (status='running' AND lease_until<=now()))
      ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE runs SET status='running',attempts=attempts+1,lease_token=$1,lease_until=now()+interval '90 seconds',updated_at=now()
      FROM next WHERE runs.id=next.id RETURNING runs.*`, [randomUUID()]);
    return z.array(runSchema).parse(result.rows)[0];
  }
  async complete(run: Run, key: string, hash: string): Promise<boolean> {
    const result = await this.pool.query("UPDATE runs SET status='succeeded',report_key=$3,report_hash=$4,lease_token=NULL,lease_until=NULL,error_code=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>now()", [run.id, run.lease_token, key, hash]);
    return result.rowCount === 1;
  }
  async fail(run: Run, code: string, permanent: boolean): Promise<void> {
    await this.pool.query("UPDATE runs SET status=CASE WHEN $4 OR attempts>=3 THEN 'failed' ELSE 'queued' END,error_code=$3,lease_token=NULL,lease_until=NULL,available_at=now()+interval '5 seconds'*attempts,updated_at=now() WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>now()", [run.id, run.lease_token, code, permanent]);
  }
}
