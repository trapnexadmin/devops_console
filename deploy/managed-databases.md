# Managed database inventory

**Databases → Managed databases** lists the provider resources registered for the selected workspace and environment. Open a resource for live health, engine version, plan, storage, topology, maintenance and backup information available from the provider. Refresh to recheck the resource. RDS PostgreSQL displays both automated and manual snapshots. DigitalOcean PostgreSQL displays backup timestamps and sizes. DigitalOcean Managed MongoDB displays instance metadata.

Cloud inventory access is granted per resource. An owner or admin can see registered resources in their workspace. A viewer or operator also needs their OpsDeck member UUID in the resource's `readers` list. The app derives membership from the signed-in session and checks it again before returning provider results. Searches use the same access rules. Audit records successful detail reads without recording upstream connection details.

## Register staging resources

Add `managedDatabases` to the existing deployment-owned `OPSDECK_TARGET_REGISTRY_FILE`. Keep the current `targets`, `monitors`, and other keys. Use the UUIDs from your workspace and the provider identity shown by each provider. These are example values.

```json
{
  "managedDatabases": [
    {
      "id": "reporting-rds",
      "workspace": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "label": "Reporting PostgreSQL",
      "environment": "staging",
      "provider": "rds",
      "engine": "postgresql",
      "roleArn": "arn:aws:iam::222222222222:role/OpsDeckRdsInventory",
      "region": "ap-south-1",
      "instanceIdentifier": "reporting-staging",
      "resourceId": "db-ABCDEFGHIJKLMNOPQRSTUVWX",
      "readers": ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]
    },
    {
      "id": "orders-do",
      "workspace": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "label": "Orders PostgreSQL",
      "environment": "staging",
      "provider": "digitalocean",
      "engine": "postgresql",
      "resourceId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "tokenFile": "/run/secrets/opsdeck-database-read-token",
      "readers": ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]
    }
  ]
}
```

Use the RDS immutable resource ID (`DbiResourceId`) in addition to the instance identifier. This command retrieves it through your AWS administrator session:

```bash
aws rds describe-db-instances --region ap-south-1 \
  --db-instance-identifier reporting-staging \
  --query 'DBInstances[0].DbiResourceId' --output text
```

Use the DigitalOcean cluster UUID as `resourceId`. Set `engine` to `mongodb` for a DigitalOcean Managed MongoDB cluster. Supply a token with the necessary `database:read` scope in a protected read-only file mounted into the OpsDeck application container. The token remains in the provider's trust boundary. DigitalOcean can return credentials and connection strings as part of its database metadata. OpsDeck discards those fields and omits endpoint details from its API. [DigitalOcean database API](https://docs.digitalocean.com/reference/api/reference/databases/)

### RDS role

Give the OpsDeck application workload identity `sts:AssumeRole` permission on the approved inventory role. Configure the target role's trust policy to allow that exact principal and require `sts:ExternalId` equal to `opsdeck-db-<workspace UUID>-<managed database id>`. The first example uses `opsdeck-db-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-reporting-rds`. Grant the inventory role the following read operations in the registered region. The assumed session enforces the same action and region limits.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["rds:DescribeDBInstances", "rds:DescribeDBSnapshots"],
    "Resource": "*",
    "Condition": {"StringEquals": {"aws:RequestedRegion": "ap-south-1"}}
  }]
}
```

A successful lookup verifies the returned instance ARN, immutable resource ID and engine against the registration. Snapshot reads filter to that resource ID and exclude shared or public entries. The UI shows up to 20 entries and flags partial history. It can still show instance details when the backup endpoint rejects a read. [RDS instance discovery](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DescribeDBInstances.html) · [RDS snapshots](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_DescribeDBSnapshots.html)

### Link a data explorer

To link an existing PostgreSQL or MongoDB explorer, add `"sourceTarget": "reporting-reader"` to the managed database entry. The target must already be registered and must use the same workspace, environment and engine. Its hostname and port must match a current provider-reported endpoint. **Open data explorer** appears only for a viewer who holds a read or query grant on the separately enrolled source. Manage SQL and MongoDB data access through the existing source permissions. [Source enrollment](sources.md)

## Release and staging verification

No new OpsDeck database migration is required for this slice. Deploy the candidate using the existing scanned-digest workflow. Add the `managedDatabases` key once the candidate is running and reload the service to load the protected configuration. Keep the previous registry for a rollback to v0.6B.

1. As an owner, open one registered RDS PostgreSQL instance and one DigitalOcean cluster. Compare their immutable IDs, current status and backup timestamps with their respective provider consoles.
2. Sign in with an invited viewer and confirm that only the assigned resources appear in Databases and search. Try opening a route for an unassigned resource. Remove the viewer from `readers`, reload the application and verify the managed inventory access is revoked.
3. On an assigned resource with an enrolled source, grant and revoke the viewer's source read access. Confirm that the explorer link follows the source grant and that revocation preserves the separate managed-inventory grant.
4. Record the release SHA, image digest and provider observations. Backup creation and restores, cluster lifecycle changes, and approved data edits require their own staging acceptance.
