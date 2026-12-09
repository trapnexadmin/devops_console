# Live workspace databases and GitHub Actions

## Set up a database from the workspace

With v0.7A deployed, an owner or admin can choose **Databases → Enroll source**. If pre-registered destinations are available, choose **Set up a new database** to open guided setup. Use a database-native read-only identity. Add the dashboard's public outbound IP to the provider's trusted sources or IP access list.

- For **DigitalOcean PostgreSQL**, use the public database hostname and port from the DigitalOcean cluster details. Paste the cluster CA certificate when it is required for TLS. Enter approved tables and columns one per line, such as `public.orders = id, status`.
- For **MongoDB Atlas**, enter the Atlas hostname or a `mongodb+srv://` URI without credentials. Use an Atlas username/password database user scoped to the selected database, with read access and index listing for the approved collections. Enter approved collections and fields one per line, such as `orders = _id, status`. OpsDeck authenticates the password user against `admin` and checks the SRV destinations on each new read.

Choose **Test connection**, then re-enter the reader password and select **Verify and save**. Assign **Read** or **Query** under **Source access**. The new targets apply immediately. The guided flow uses public IPv4 provider endpoints. The deployment-owned registry still supports separately approved private endpoints and GitHub Apps.

Apply migration 7 for the release through the existing **publish-only → migrate-existing → deploy-existing** workflow using the scanned image digest. Migration 7 adds an optional column to `opsdeck_connections`. Existing connections and source grants keep working. The existing runtime table grants cover the new column. Subsequent connections require no registry edits or dashboard restart. [AWS migration workflow setup](aws/ssm-migration-setup.md)

The self-hosted workspace at `/` and `/demo` provides **Databases** and **Deployments** in the main sidebar. The deployer registers approved destinations and the owner or admin selects from those targets when enrolling a source. An unset registry shows **Not connected** in those views. **Infrastructure** shows authorized Droplet snapshots.

## Upgrade from v0.4 A

1. Record the deployed image and back up the control plane and the **existing** vault keyring. Use the same OIDC, PostgreSQL CA, origin and keys. No change to Keycloak or existing DigitalOcean credentials is necessary.
2. Before starting the new Team image, run `node team/admin.mjs migrate` **from the new image or checkout**, with the **migration owner** and a verified connection to the control-plane database. For the standard Compose `opsdeck_runtime` role use `migrate-staging` (the Compose migration job already uses it). This applies [002](../team/migrations/002_team_sources.sql) once; do not re-run the original schema SQL or insert a migration marker manually.
3. If using a custom runtime role, apply the [runtime grants](../team/migrations/staging-runtime-grants.sql) as the migration owner, substituting the actual role. The new table `opsdeck_read_slots` needs `SELECT`, `INSERT`, `UPDATE` and `DELETE`. Existing table-level grants cover `target_id`, `target_digest`, `query_access` and audit `details`. Verify the required privileges as the runtime role and run `SELECT version FROM opsdeck_team_migrations ORDER BY version`. Expect `1` and `2`. Audit uses insert/select authority.
4. Deploy the reviewed **`ops-dashboard`** image. On AWS, publish and scan the image, then deploy the same digest with SSM. Check `/healthz`, sign in at `/` and `/demo`, and verify an existing Droplet connection, its grants and last check as owner and viewer. Retain the prior image digest and confirm schema compatibility before rollback. [AWS sequence](https://github.com/trapnexadmin/devops_console/blob/main/deploy/aws/publish-before-migrate.md)
5. To pause new enrollment/reads, remove the registry from every replica and restart/drain the old replicas. For rollback to v0.4 A, disconnect B-C sources with the new app first (export the protected registration and retain recovery credentials if re-enrollment will be needed). Don't run older handlers against new provider rows. Leave the additive schema in place, restore the previous image and verify existing Droplets; do not delete the database. Disconnected B-C sources need new grants when re-enrolled.

## Register destinations

Mount a protected, deployment-owned JSON file read-only. In the `ops-dashboard` Compose service set **`OPSDECK_TARGET_REGISTRY_FILE=/run/opsdeck/targets.json`** and mount the protected directory at `/run/opsdeck:ro`. Files, including CA and App key files, must be readable by the container's non-root Node user. Keep that directory on the deployment host with the runtime secrets. `OPSDECK_TARGET_REGISTRY` is the alternative inline JSON setting. Configure one of the two settings.

Example (replace the workspace UUID, endpoints, IDs and paths; omit providers you don't use):

```json
{
  "limits": {"ms":30000,"rows":1000,"bytes":5242880},
  "targets": [
    {
      "id":"sales-pg","workspace":"00000000-0000-4000-8000-000000000001",
      "provider":"postgresql","label":"Reporting","environment":"staging",
      "host":"reporting.example.net","port":25060,"database":"reports","username":"reports_reader",
      "caFile":"/run/opsdeck/reporting-ca.crt",
      "objects":[{"schema":"reporting","name":"items","fields":["id","label"]}]
    },
    {
      "id":"events-mongo","workspace":"00000000-0000-4000-8000-000000000001",
      "provider":"mongodb","label":"Events","environment":"staging",
      "host":"documents.example.net","port":27017,"database":"reports","username":"reports_reader","authSource":"reports",
      "caFile":"/run/opsdeck/documents-ca.crt",
      "objects":[{"name":"items","fields":["_id","label","units"]}]
    },
    {
      "id":"release-history","workspace":"00000000-0000-4000-8000-000000000001",
      "provider":"github","label":"Release history","environment":"staging",
      "appId":12345,"installationId":23456,"repositoryId":34567,"repository":"example-org/sandbox",
      "privateKeyFile":"/run/opsdeck/github-app.pem","workflows":{"45678":"Sandbox API"}
    }
  ]
}
```

Find the intended workspace UUID in the owner's authenticated `/team/api/me` workspace list. IDs are local to the workspace. Registry changes take effect on app restart; a changed destination/scope is not silently trusted with the old password/grants. Disconnect and re-enroll it. Mount only trusted CA files; optional `caFile` otherwise uses driver/system trust. At the network boundary allow only registered database destinations/ports, the control plane, OIDC provider and, if enabled, `api.github.com:443`. An allowlist of names is not a network firewall. Use trusted DNS, verified certificates and a **direct** database endpoint, not a wildcard, replica discovery URI, arbitrary proxy or production admin login.

## Provision read identities before enrollment

- **PostgreSQL:** use a dedicated reporting database, **never** the database used for `OPSDECK_DATABASE_URL`. As its DBA, grant the dedicated non-owner reader `CONNECT` on that database, `USAGE` on each approved schema and `SELECT` on the approved columns of each table/view. Use ordinary reporting tables or trusted read-only views. Keep superuser, inherited write/ownership, schema creation, unsafe routines and sensitive columns out of the reader's authority. Configure the role for read-only transactions; the adapter must enforce read-only even if a browser sends a forged request.
- **MongoDB:** create a dedicated user with scoped read-only permissions on the registered reporting database or narrower approved collections; never use a cluster admin. Register only fields safe to return. For stable pagination include an allowed unique key (`_id` on MongoDB). Use a trusted direct TLS endpoint. Aggregation and arbitrary server commands are not part of this pilot.
- **GitHub:** create a GitHub App with **Actions: read-only** and the standard **Metadata: read-only** permission. Install it on **Only select repositories**, and have the installation owner authorize the workspace/repo mapping **out of band**. Record the App ID (not OAuth client ID), installation ID, numeric repository ID and exact full name in the registry. Mount the App's RSA private key server-side. Replacing the signing key for the same App is an operator action; reload replicas and revalidate the installation. Do not put a PAT or App private key in the browser. [Installation tokens and scoping](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

**DigitalOcean `42501` case:** OpsDeck sign-in checks the control plane, not the privileges of the reporting user. On an isolated target with `public` schema access revoked from `PUBLIC`, enroll `public.items` and give the reader only a column-level table grant. Testing the source should fail at schema access. As DBA **on that target database only**, grant `USAGE ON SCHEMA public TO reports_reader` and retry. A separate table/column access failure needs the specific `GRANT SELECT (id,label) ON public.items TO reports_reader`; `USAGE` alone is not table access. A successful engine test is **not** a Team query grant.

## Use and verify

1. As an owner/admin, choose **Databases → Enroll source** or **Deployments → Enroll source**, select a registered target, and test/verify it. For databases enter only the read-only password. Test reads discard the data. Saved database credentials use the same authenticated vault encryption/rekey lifecycle as Droplet credentials. Validate replacements before switching. GitHub uses the registered App installation.
2. **Source access**: management is a workspace role, not permission to browse data. Give a member (including yourself if appropriate) **read** for metadata or workflow history; **query** also permits reading database rows. Removing the grant or changing the workspace role removes access. Viewers cannot enroll, rotate or change grants. Deep links do not grant access.
3. Pick an approved object. Browse a page before writing a query. PostgreSQL accepts a restricted single `SELECT` on the selected object; select text in the editor to execute only that selection. MongoDB accepts validated find filters, projections and sorts; the result table/tree uses extended JSON to retain BSON types. Inputs/results live only in the page; no result cache, offline storage or saved query text. Opt-in refresh rereads only supported views while visible and backs off on errors.
4. For GitHub, inspect a run and a specific attempt's jobs. Verify the SHA, attempt, conclusion, timestamps and link against the sandbox repository. A registered workflow can map to an application; an enrollment label or branch is **not** evidence that the run deployed to a particular environment. Unmapped environments stay unknown. This release does not dispatch workflows or require a webhook.
5. Limits may only be lowered from 30 seconds, 1,000 records and 5 MiB. Two simultaneous provider calls per registered workspace target are leased in the control plane across replicas. Reads use short-lived driver connections. Closing a view/canceling aborts the HTTP request; if a proxy doesn't propagate disconnects, the server deadline still applies. In-flight results are reauthorized against session, membership, source revision and grant before delivery. Across replicas, active work may run to its deadline; unauthorized results must not be delivered. A local cancellation is not a provider-confirmed termination.
6. In a disposable sandbox, seed allowed and unshared data. Check management, metadata and query grants, denied writes, reads outside the grant, provider limits, cancellation, TLS, revocation, credential rotation and rekey. Verify scoped audit evidence and redaction. Check that `/demo` enters the same live console as `/`, and `/preview` opens sample data. Run `npm test` with `OPSDECK_TEST_DATABASE_URL` set to a disposable PostgreSQL instance.

The connected acceptance gate needs a designated PostgreSQL and MongoDB test database plus an authorized GitHub App installation and repository with at least one Actions run. Record the reviewed commit, deployed image, migration versions, `/healthz` result, redacted evidence and denied-access cases per provider. Keep local browser and fixture results distinct from staging evidence. See the [release gates](../ROADMAP.md) for the order of rollout and verification.
