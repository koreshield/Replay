import { compare, playback } from '../engine.js';
import { ReplayError } from '../contracts.js';
import type { Repository } from './database.js';
import { contentHash, documentKey, loadArtifact } from './storage.js';
import type { ArtifactStore } from './storage.js';

export async function workOnce(repository: Repository, store: ArtifactStore): Promise<boolean> {
  const run = await repository.claim();
  if (!run) return false;
  try {
    const bundle = await loadArtifact(store, documentKey(run.workspace_id, 'bundle', run.bundle_hash), run.bundle_hash);
    const candidate = await loadArtifact(store, documentKey(run.workspace_id, 'policy', run.candidate_hash), run.candidate_hash);
    const report = run.baseline_hash
      ? compare(bundle, await loadArtifact(store, documentKey(run.workspace_id, 'policy', run.baseline_hash), run.baseline_hash), candidate)
      : playback(bundle, candidate);
    const content = JSON.stringify(report);
    const hash = contentHash(content);
    const key = `workspaces/${run.workspace_id}/reports/${run.id}/${hash}.json`;
    await store.put(key, content);
    await repository.complete(run, key, hash);
  } catch (error: unknown) {
    const permanent = error instanceof ReplayError;
    await repository.fail(run, permanent ? 'invalid_artifact' : 'storage_or_execution_failure', permanent);
  }
  return true;
}
