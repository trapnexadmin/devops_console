ALTER TABLE opsdeck_connections
  ADD COLUMN aws_registration text,
  DROP CONSTRAINT opsdeck_connections_provider_scope,
  ADD CONSTRAINT opsdeck_connections_provider_scope CHECK (
    (provider = 'aws' AND aws_registration IS NOT NULL AND target_id IS NULL AND target_digest IS NULL) OR
    (provider = 'digitalocean' AND aws_registration IS NULL AND target_id IS NULL AND target_digest IS NULL) OR
    (provider IN ('postgresql','mongodb','github') AND aws_registration IS NULL AND target_id IS NOT NULL
      AND target_digest IS NOT NULL AND target_digest ~ '^[0-9a-f]{64}$')
  ),
  ADD UNIQUE (workspace_id, aws_registration);

CREATE TABLE opsdeck_server_grants (
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  user_id uuid NOT NULL,
  server_id text NOT NULL,
  PRIMARY KEY (workspace_id, connection_id, user_id, server_id),
  FOREIGN KEY (workspace_id, connection_id) REFERENCES opsdeck_connections(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, user_id) REFERENCES opsdeck_memberships(workspace_id, user_id) ON DELETE CASCADE
);
