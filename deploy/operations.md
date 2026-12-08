# Staging server operations

Migration 6 adds the request ledger. Follow the existing publish-before-migrate procedure. Run the scanned candidate's migration as the migration owner. For the custom runtime role apply:

```sql
GRANT SELECT, INSERT, UPDATE ON opsdeck_operations TO ops_user;
```

With the migration document configured, run **migrate-existing** in GitHub Actions to apply migration 6, grant the runtime privileges, and check readiness as `ops_user`. [AWS migration workflow](aws/publish-before-migrate.md)

Check readiness as the runtime role for migrations 1–6. Keep the v0.6A registry with its image for rollback.

## Authorize a staging server

In the existing protected target registry, add an entry to the top-level `operationGrants` array. Replace all placeholders with exact identifiers. The operator must also hold whole-connection access to this staging connection.

```json
{"workspace":"WORKSPACE_UUID","connection":"CONNECTION_UUID","operator":"MEMBER_UUID","server":"INSTANCE_OR_DROPLET_ID","actions":["start","stop","reboot"]}
```

Reload the application after registry changes. The operator requests an action on the Operations page. A different member with the approver role has 15 minutes from request creation to review it. Review checks current membership, connection access, registry permissions and server inventory. Removing a connection grant or changing the requester's role cancels pending and approved operations.

## Dispatch one approved request

Run the reviewed image as a separate staging executor with the control-plane database settings, the current protected target registry and a protected JSON file mounted at `OPSDECK_EXECUTOR_BINDING_FILE`. Keep provider write credentials exclusively on the executor. Provide one binding for the connection to be operated:

```json
{"workspace":"WORKSPACE_UUID","connection":"CONNECTION_UUID","provider":"aws","region":"ap-south-1","roleArn":"arn:aws:iam::222222222222:role/OpsDeckStagingActions"}
```

The executor workload assumes this dedicated role using external ID `opsdeck-WORKSPACE_UUID-CONNECTION_UUID`. Trust only the executor principal. Limit the target role to approved staging instance ARNs and start, stop or reboot permissions. The worker additionally limits the STS session to the requested instance and action. For DigitalOcean use a dedicated token with the required Droplet action scopes, supplied via a read-only mount:

```json
{"workspace":"WORKSPACE_UUID","connection":"CONNECTION_UUID","provider":"digitalocean","tokenFile":"/run/secrets/staging-droplet-actions"}
```

Copy the request UUID from Operations and execute once:

```bash
node team/dispatch-operation.mjs REQUEST_UUID
```

A database transaction rechecks the approval and access, and claims the request before contacting the provider. Submitted requests show the provider receipt. Verify the actual state in Infrastructure after refreshing. For a reboot, confirm the guest boot time or the provider's action history. A lost response is marked uncertain. A worker crash can leave a request dispatching. In either case inspect provider history and state before requesting any further action. The worker refuses to replay the original request.

## Current scope

This release slice covers staging EC2 and Droplet start, graceful stop and reboot. Dispatch is explicit. Automatic outcome reconciliation, volume snapshots and create/resize previews are subsequent v0.6B work. Record a real two-person staging exercise and its provider receipt for each provider before wider rollout.
