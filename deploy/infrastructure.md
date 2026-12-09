# Signed-in EC2 and Droplet inventory

## Connect AWS from the workspace

With v0.7A deployed, a workspace owner or admin can open **Infrastructure → Connect AWS** and use **Connect a new EC2 inventory role**. Enter the role ARN, label, region and environment. Use the external ID displayed in the form when configuring the target role trust policy. The OpsDeck workload role requires `sts:AssumeRole` on that ARN. The target role needs `ec2:DescribeInstances` in the selected region. These IAM permissions are set in AWS.

Select **Verify new role and connect**. OpsDeck loads the regional EC2 inventory and saves the verified connection in PostgreSQL. Compare the first result with the AWS console, then use **Member access** to grant a viewer selected instances. The form distinguishes failure to assume the role from a denied EC2 inventory request. Deployers can still supply pre-registered roles using the registry format below.

## Upgrade from v0.5

Use **publish-only** with the reviewed, merged release SHA. From the scanned image digest, run `node team/admin.mjs migrate` against the OpsDeck control plane as the existing migration owner. Migration 5 keeps existing Droplet connections and connection-wide grants. Standard staging deployments can use `migrate-staging` for their runtime grants. For the existing custom runtime role, run this as the table owner in the same database and schema:

```sql
GRANT SELECT, INSERT, DELETE ON opsdeck_server_grants TO ops_user;
```

Run `node team/admin.mjs check-db` in the candidate image as the actual runtime role. Expect `ready: true`, migrations 1–5 and empty missing lists. Use **deploy-existing** with that same SHA and digest. Retain the previous registry and image together. When rolling back to v0.5 restore its registry file before restart, since it cannot parse the new registry field. Selected-server grants are stored separately and v0.5 cannot display them. [AWS release workflow](aws/publish-before-migrate.md)

## Register a role

Add an entry to the top-level `awsInventory` array in the deployment-owned target registry mounted through `OPSDECK_TARGET_REGISTRY_FILE`. Keep existing targets and monitors. Each entry represents one trusted binding between a workspace, an account role and a region. Use the actual workspace UUID from the signed-in `/team/api/me` response. The example uses fictitious identifiers.

```json
{
  "targets": [],
  "awsInventory": [{
    "id": "staging-mumbai",
    "workspace": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "label": "AWS Mumbai",
    "environment": "staging",
    "roleArn": "arn:aws:iam::222222222222:role/OpsDeckInventory",
    "region": "ap-south-1"
  }]
}
```

Grant the **OpsDeck application workload role** `sts:AssumeRole` on the exact target role ARN. The Team container must have access to its workload credentials. In the target account configure the inventory role's trust policy with the application's IAM role ARN and the external ID derived from the registration. Replace both example account IDs and the example workspace UUID for your installation.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"AWS": "arn:aws:iam::111111111111:role/OpsDeckRuntime"},
    "Action": "sts:AssumeRole",
    "Condition": {"StringEquals": {"sts:ExternalId": "opsdeck-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa-staging-mumbai"}}
  }]
}
```

Attach this permissions policy to the target role. EC2 instance discovery uses a regional Describe operation. The application also passes this regional scope in its 15-minute STS session policy. [AWS EC2 IAM documentation](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/iam-policies-for-amazon-ec2.html) · [AWS AssumeRole documentation](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRole.html)

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "ec2:DescribeInstances",
    "Resource": "*",
    "Condition": {"StringEquals": {"aws:RequestedRegion": "ap-south-1"}}
  }]
}
```

Reload the Team service with the updated registry. As an owner or admin open **Infrastructure → Connect AWS**, match the account role, region and external ID, then select **Verify role and connect**. Use a separate registration ID for each regional connection. Changing the role or region requires disconnecting and enrolling the replacement. For DigitalOcean use **Connect DigitalOcean** with a scoped Droplet read token.

## Verify with a staging viewer

1. As owner, compare an EC2 ID, account, region, state and instance type and a Droplet ID, region, state and plan against the providers. Refresh each connection. The last successful check should advance.
2. On each connection open **Member access → Choose servers**, select one server for a viewer, and save. **Grant all servers** includes future discoveries. Saving selected servers replaces a whole-connection grant.
3. Sign in as that viewer in a separate browser. Check Infrastructure, the overview count and workspace search. Confirm that only the selected servers appear and that the viewer has no refresh or access controls.
4. Clear a selection as owner. Reload as viewer and search for the revoked ID. Its row and search hit should disappear. A scoped connection with no visible servers should disappear too.
5. Record the reviewed SHA, image digest, account/region, authorized resource IDs and observed results with the release. A failed refresh retains the prior successful snapshot and flags the failed check. The stored snapshot contains at most 1,000 rows per connection. Whole-connection users see the provider total and partial-coverage label when it exceeds that limit.
