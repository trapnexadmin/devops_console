CREATE TABLE opsdeck_operations (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES opsdeck_workspaces(id),
  connection_id uuid NOT NULL,
  server_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('aws','digitalocean')),
  label text NOT NULL,
  action text NOT NULL CHECK (action IN ('start','stop','reboot')),
  requester uuid NOT NULL REFERENCES opsdeck_users(id),
  reviewer uuid REFERENCES opsdeck_users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','dispatching','submitted','uncertain','cancelled')),
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  CHECK (reviewer IS DISTINCT FROM requester),
  CHECK (status='cancelled' OR ((status='pending') = (reviewer IS NULL)))
);
CREATE INDEX opsdeck_operations_recent ON opsdeck_operations (workspace_id,created_at DESC);
