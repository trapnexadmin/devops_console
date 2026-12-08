# OpsDeck

OpsDeck brings connected infrastructure, databases, deployment history and workspace access into one signed-in DevOps console. On the self-hosted app, both `/` and `/demo` enter the live workspace. `/preview` opens the sample dashboard.

## Hosted v0.3 pilot

Use **Connected → Connect DigitalOcean** with a custom token limited to Droplet read and its required read scopes. The portal checks the token by retrieving inventory before saving it. The AWS connection accepts temporary role credentials for one commercial region and performs only EC2 DescribeInstances. Use a role limited to EC2 discovery.

The Sites sign-in gateway provides the viewer identity. The API scopes records to that identity and accepts settings changes only from the portal origin. Provider credentials are encrypted in the hosted database using the runtime secret `OPSDECK_CONNECTION_KEY`. `OPSDECK_SITE_ORIGIN` contains the canonical HTTPS origin. Keep the encryption key stable across deployments. Removing a connection deletes its saved credentials from OpsDeck. To revoke the provider token itself, use the issuing provider.

The workspace shows the time and resource count from the last successful read. Refresh loads inventory on demand. Layout and sample preferences are browser-local. Connected credentials and results are excluded from browser storage and offline caching.

Provider references: [DigitalOcean Droplet read scopes](https://docs.digitalocean.com/reference/api/scopes/droplet/read/), [AWS DescribeInstances](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstances.html).

## Local development

Run `node server/local.mjs` from the repository root and open `http://127.0.0.1:8000`. This keeps the v0.2 local read-only controls in the demo navigation. Configure `DIGITALOCEAN_TOKEN` for DigitalOcean. For AWS, install AWS CLI v2 and use a scoped profile or role, with `OPSDECK_AWS_REGIONS` set to a comma-separated region list. For GitHub, set `OPSDECK_GITHUB_REPOSITORY` and `OPSDECK_GITHUB_TOKEN` to a single repository and a token with Actions read access. Keep local runs single-user and bound to loopback.

Run `node scripts/build.mjs && node --test` on Node.js 24. The build embeds the browser assets in the Sites Worker artifact. Tests cover the built artifact, authentication boundaries, credential encryption and rotation, and simulated provider APIs. Database migrations are in `drizzle/`.

## Self-hosted live Team console

Use the standalone Node server with PostgreSQL, an HTTPS reverse proxy and a trusted OIDC provider. The live console uses the Demo sidebar, top bar, metrics, widgets and responsive navigation. Use the workspace and environment selectors to scope resource views and search. Audit and membership administration are workspace-wide. The hosted v0.3 Worker uses its own configuration and credentials.

| Page | Data and actions |
| --- | --- |
| Overview | Authorized inventory and readable-source counts, provider snapshots, and GitHub workflow activity read in this session |
| Infrastructure | AWS EC2 and DigitalOcean Droplet snapshots, scoped refresh, role enrollment and per-server viewer access |
| Databases | Read-only access to enrolled PostgreSQL and MongoDB sources, with separate metadata and query grants |
| Deployments | GitHub Actions runs and job attempts for enrolled repositories |
| Monitoring and Alerts | Enrolled endpoint checks, optional AWS evidence, incident response and configured email delivery |
| Audit log and Settings | Scoped audit activity, connections, invitations and member roles |
| Storage and Operations | Unavailable in the live console |

**Reload overview** reads scoped summaries from OpsDeck. Overview revalidates while visible and uses the current session’s summaries during navigation. Use **Infrastructure → Refresh from provider** to check EC2 or Droplets. Inventory counts are deduplicated across visible snapshots, with per-connection coverage and last successful check shown separately. The console clears protected data on scope changes, expiry and sign-out. Theme and widget layout are the live console's browser preferences. First open the app online to update any old OpsDeck service worker and enable the disconnected screen.

The deployed v0.5 console uses schema version 4. This v0.6A server inventory change requires migration 5. [AWS role enrollment and release verification](deploy/infrastructure.md) · [Database and GitHub enrollment](deploy/sources.md) · [Management roadmap](ROADMAP.md)

### Deploy

On AWS, follow the protected workflow and reviewed release branch procedure. Retain the previous image digest, RDS backup, CA and keyring. Use the full reviewed SHA for `publish-only`, then pass the exact scanned digest to `deploy-existing`. [AWS deployment guide](https://github.com/trapnexadmin/devops_console/blob/main/deploy/aws/README.md)

For a standalone staging server, use the [Docker Compose deployment](deploy/README.md).

1. Provision a dedicated PostgreSQL database and a dedicated, non-superuser OpsDeck database role. Keep the database on a private network, enforce TLS for remote database connections, and take encrypted backups. Apply migrations with a role that owns the app tables. A separate runtime role can be granted the table permissions used by the app.
2. Register a confidential OIDC web application with the exact callback `https://your-opsdeck-host/auth/callback`. Allow the authorization code flow with PKCE S256. Configure your provider to include verified email claims in the ID token for invitations. Set `OPSDECK_BOOTSTRAP_SUBJECT` to your own stable OIDC `sub` from this client to create the initial workspace owner. The first eligible sign-in claims the empty primary workspace. Remove the bootstrap setting afterward.
3. Configure the names in `.env.example`. Supply the PostgreSQL URL, OIDC client secret, and keyring using the corresponding `_FILE` variables and secret mounts readable by the Node process only. The keyring shape is `{"active":"key-1","keys":{"key-1":"BASE64_32_BYTE_KEY"}}`. Generate each key from 32 random bytes. Use a secret manager or protected secret storage and keep encryption keys recoverable independently of database backups.
4. From the checkout run `npm ci`, `npm run team:migrate`, and `npm run team:start` with those settings loaded. On Docker, build the repository Dockerfile and run `node team/admin.mjs migrate` once with the migration identity before starting the app container. Map port 8000 only to loopback or a private proxy network and terminate TLS at your reverse proxy. Configure the proxy to exclude cookie headers, callback query strings, and request bodies from logs. Use the exact public HTTPS origin in `OPSDECK_ORIGIN`. For HTTP-only local development, explicitly set `OPSDECK_ALLOW_HTTP_LOCAL=true` with a loopback origin.
5. Sign in, invite a second verified identity, then create a staging **DigitalOcean** connection with a scoped Droplet-read token. Grant the invited viewer or operator access to that connection. Invitations expire in seven days. The invited user signs in with the matching verified email. OpsDeck stores invitations and has no outbound email dependency.

### Access and credentials

- The owner manages invitations and roles. Owners and admins configure, replace, disconnect, and share connections. Operators can refresh assigned inventory. Viewers see cached inventory for assigned connections or individually shared servers. Auditors see scoped audit events. The approver role is reserved for a later change-approval workflow.
- Identity is based on the verified OIDC issuer and subject. Sessions use opaque, server-stored token hashes, expire after eight hours, and expire after 30 minutes of inactivity. The API derives workspace membership and connection access from PostgreSQL on each request. Provider permissions are scoped by the DigitalOcean token or registered AWS role.
- The database contains ciphertext, timestamps and sanitized inventory snapshots. AES-256-GCM binds each token to its workspace, connection, provider and key version. Connections use a stable UUID and a revision for concurrent changes. Record token expiry if known. Disconnect removes the saved connection. Revoke the token at DigitalOcean to end its provider access.
- To rekey, add a new key version and set it active consistently across app replicas. Keep the old keys loaded, then run `npm run team:rekey`. Retain old keys according to the backup retention and restore policy until affected snapshots have expired or been retired. Restore into an isolated environment first. To move a v0.3 connection to the team runtime, enroll a fresh scoped token in the team console.

### Verify

Run `npm test`. Set `OPSDECK_TEST_DATABASE_URL` to an isolated PostgreSQL database to also run the team integration test. The test creates and drops its own schema and exercises owner sign-in, invited user access, provider credential protection, revocation, and audit events with a controlled identity provider and AWS and DigitalOcean fixtures.

## v0.5 endpoint monitoring

Monitoring shows enrolled HTTPS checks and optional EC2, RDS, EBS and CloudWatch observations. Alerts combines endpoint failures, workload and verified-release evidence, and incident response. Owners and admins can set rules, silence email temporarily and enable delivery to a registered recipient. Overview shows recent health and active incidents for the selected scope. This version uses control-plane schema version 4. [Configure and verify monitoring](deploy/monitoring.md)
