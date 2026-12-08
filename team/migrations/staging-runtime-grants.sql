GRANT SELECT ON opsdeck_team_migrations, opsdeck_workspaces TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE ON opsdeck_users TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  opsdeck_memberships, opsdeck_invitations, opsdeck_sessions, opsdeck_connections TO opsdeck_runtime;
GRANT SELECT, INSERT, DELETE ON opsdeck_login_requests, opsdeck_connection_grants, opsdeck_server_grants TO opsdeck_runtime;
GRANT SELECT, INSERT ON opsdeck_audit_events TO opsdeck_runtime;
GRANT USAGE ON SEQUENCE opsdeck_audit_events_id_seq TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON opsdeck_read_slots TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE ON opsdeck_monitor_leases, opsdeck_incidents TO opsdeck_runtime;
GRANT SELECT, INSERT, DELETE ON opsdeck_monitor_samples TO opsdeck_runtime;
GRANT SELECT, INSERT, DELETE ON opsdeck_monitor_evidence TO opsdeck_runtime;
GRANT SELECT, INSERT ON opsdeck_incident_events TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE ON opsdeck_alert_deliveries TO opsdeck_runtime;
GRANT SELECT, INSERT, UPDATE ON opsdeck_operations TO opsdeck_runtime;
