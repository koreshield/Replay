REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE TABLE api_keys (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  revoked_at timestamptz(3)
);
CREATE TABLE documents (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('bundle', 'policy')),
  object_key text NOT NULL,
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 1048576),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, kind, hash)
);
CREATE TABLE runs (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  bundle_kind text NOT NULL DEFAULT 'bundle' CHECK (bundle_kind = 'bundle'),
  policy_kind text NOT NULL DEFAULT 'policy' CHECK (policy_kind = 'policy'),
  bundle_hash text NOT NULL,
  baseline_hash text,
  candidate_hash text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  lease_token uuid,
  lease_until timestamptz(3),
  available_at timestamptz(3) NOT NULL DEFAULT now(),
  report_key text,
  report_hash text,
  error_code text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, bundle_kind, bundle_hash) REFERENCES documents(workspace_id, kind, hash),
  FOREIGN KEY (workspace_id, policy_kind, baseline_hash) REFERENCES documents(workspace_id, kind, hash),
  FOREIGN KEY (workspace_id, policy_kind, candidate_hash) REFERENCES documents(workspace_id, kind, hash),
  CHECK ((status = 'running') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((status = 'succeeded') = (report_key IS NOT NULL AND report_hash IS NOT NULL))
);
CREATE INDEX runs_claim ON runs(available_at, created_at) WHERE status IN ('queued', 'running');
CREATE INDEX runs_workspace_list ON runs(workspace_id, created_at DESC, id DESC);
CREATE TABLE worker_heartbeats (
  id uuid PRIMARY KEY,
  seen_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE INDEX runs_expired ON runs(lease_until) WHERE status = 'running';
