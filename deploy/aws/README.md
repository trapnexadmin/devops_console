# Controlled AWS dashboard releases

This is an opt-in deployment pipeline for the existing EC2 Docker Compose installation.
It does not provision infrastructure, change the Keycloak image, migrate databases,
copy secrets, restart Caddy, or deploy automatically on push. GitHub Actions builds
on a hosted runner; EC2 pulls a versioned digest and replaces only the dashboard.

The intended initial application revision is
`45fe410d4e4aa6d6987d8d7ee0a241e84a9333ff`, preserved on
`release/opsdeck-v0.4-bc`. That revision diverged from `main`. Do not substitute an
older main-branch build for the release, or assume the imported running image was
built from that revision. Review and protect the release branch; advance it only
to tested, compatible release revisions. Review all deployment workflow changes
before merging them into main.

## 1. Confirm prerequisites and recovery

* EC2 Linux amd64, Docker Compose v2, AWS CLI v2, Python 3, curl, flock, timeout,
  at least 5 GiB free Docker storage, and SSM Agent 3.3.2746.0 or later connected
  to Systems Manager. See [SSM parameter handling](https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-troubleshooting.html).
* Host's existing EC2 role has AmazonSSMManagedInstanceCore and ECR pull permission
  for ops-dashboard. Do not put GitHub publish permissions on that instance role.
* Existing root-owned project folder with compose.proxy.yaml, compose.apps.yaml,
  and compose.dashboard.yaml. These refer to the existing secrets and certificates.
  The dashboard service must be named ops-dashboard, have the existing Docker
  healthcheck, and return JSON {"status":"ready"} at its HTTPS /healthz endpoint.
  The dashboard compose file must have exactly one unquoted image line matching
  the running dashboard image, from the same private ECR repository.
* Confirm the old database is reconciled and no writes remain on the old system,
  have a verified RDS backup and an image/Compose rollback copy, and retain the
  previous release image locally. Do not run image pruning during deployment.
* Confirm the application schema and permissions match the chosen revision.
  For v0.4 B–C, schema migration 2 is required. If necessary, follow the reviewed
  database migration procedure in the application's deploy/README.md and
  deploy/sources.md on that release revision using the appropriate owner role.
  Do not run migrations using the deployment workflow or restricted app user;
  schedule schema changes separately, with a rollback/compatibility plan.
* ECR repository ops-dashboard already exists; keep immutable tags and scanning
  enabled with Basic scan-on-push. The workflow briefly waits for scan-on-push and
  requests a Basic scan if no scan exists (requires ecr:StartImageScan). It waits for completion and
  fails closed on a scan error, timeout or critical findings; this does not
  certify package/dependency security. Review high and other findings manually.
  This host uses Linux/AMD64. The workflow publishes a single runnable image
  manifest with explicit platform-only push (no embedded provenance/SBOM
  attestations in the release index). It retains the OCI revision label and
  verifies the ECR media type before scanning the exact deployable digest.
  Existing OCI indexes are rejected: publish a new image; do not bypass the scan.
  If Enhanced scanning is enabled later, review and adapt this basic-scan gate.
* This is a single-host, in-place deployment: a short dashboard interruption
  is possible. Run in a maintenance window. Do not make simultaneous manual Compose
  changes or run cleanup commands while deployment is active.

## 2. GitHub environment

In the repository, Settings > Environments > New environment: **aws-production**.
Allow deployment only from the main branch; require a reviewer, prevent self-review
if you have another maintainer, and protect main and the release branch with review
rules. Do not activate the role if you cannot enforce the environment restrictions.
Add environment variables (not access keys):

| Variable | Value |
| --- | --- |
| AWS_REGION | your EC2/ECR region |
| AWS_DEPLOY_ROLE_ARN | ARN of the new GitHub deployment role |
| AWS_INSTANCE_ID | existing EC2 instance ID |

Keep infrastructure-specific values out of this public repository. The workflow
uses GitHub OIDC; no AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY is needed.
See [GitHub OIDC with AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws).

## 3. AWS IAM identity provider and role

In AWS IAM > Identity providers, reuse the existing GitHub OIDC provider if
present; otherwise add OpenID Connect with provider URL
https://token.actions.githubusercontent.com and audience sts.amazonaws.com.
Create a new customer-managed IAM policy, e.g. OpsDeckGitHubDeployDashboard,
from [iam-policy.example.json](iam-policy.example.json), replacing ACCOUNT_ID,
REGION and INSTANCE_ID with your actual values. This policy grants ECR publishing
for only ops-dashboard and SendCommand for only the custom command document and the
intended instance. GetCommandInvocation has no resource-level authorization;
the example limits it to the deployment region, and the workflow queries only status.

Create a new IAM role, e.g. hostnmeet-github-opsdeck-deploy, using Custom trust
policy [iam-trust.example.json](iam-trust.example.json), with ACCOUNT_ID replaced.
Attach only the new policy. This repository was created on 2026-11-28, after the
July 15, 2026 immutable OIDC subject rollout. The trust template uses the verified
public GitHub owner and repository IDs, the exact aws-production environment,
and the main branch ref. Preserve these conditions; do not use a wildcard subject.
See [GitHub immutable OIDC subjects](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).
Set AWS_DEPLOY_ROLE_ARN in the GitHub environment to this role's ARN.

## 4. Install reviewed host script (on EC2)

Copy deploy-dashboard.sh from the reviewed commit of this repository to a temporary
path on the EC2 host (use a pinned commit, not a mutable URL). Review it, then:

```bash
sudo install -o root -g root -m 0750 /tmp/deploy-dashboard.sh /usr/local/sbin/opsdeck-deploy-dashboard
sudo install -o root -g root -m 0600 /dev/null /etc/opsdeck-deploy.conf
sudoedit /etc/opsdeck-deploy.conf
```

Enter your actual non-secret settings, for example:

```bash
AWS_REGION=REGION
ECR_REGISTRY=ACCOUNT_ID.dkr.ecr.REGION.amazonaws.com
PROJECT_DIR=/opt/hostnmeet/opsdeck
DASHBOARD_HOST=YOUR_DASHBOARD_HOST
```

Protect this config, the project directory, deployment script and their parent
directories against writes by untrusted users. Ensure no one except trusted
operators can alter any referenced Compose or config files. Keep Compose's
existing runtime secrets and TLS cert mounts untouched and never copy them to GitHub.
Check syntax with `sudo bash -n /usr/local/sbin/opsdeck-deploy-dashboard`.
Do not run the script with a digest until you are ready for a deployment.

## 5. Create the restricted SSM command document

Using a trusted AWS administrator, in the correct region open Systems Manager >
Documents > Create document > Command document. Name it
**OpsDeck-DeployDashboard**, and paste [ssm-document.json](ssm-document.json)
as JSON. Save it as version 1. Alternatively from an administrator's CloudShell:

```bash
aws ssm create-document --name OpsDeck-DeployDashboard \
  --document-type Command --document-format JSON \
  --content file://ssm-document.json --region YOUR_REGION
```

The file must be present in CloudShell's current directory. Never grant GitHub
permission to modify that document, install arbitrary scripts, or invoke
AWS-RunShellScript. Document version 1 is explicitly pinned by the workflow.
Review any updates to the host script/document and pipeline together.

In Systems Manager > Fleet Manager or Managed nodes, confirm EC2 is online.
It needs outbound HTTPS to Systems Manager and ECR. No inbound SSH rule for
GitHub runners is needed. If the SSM agent is too old, update it before using
the document. Missing environment-variable interpolation fails closed.

For upgrades that require a schema change, configure the separate migration
document and migration-owner credentials once. [Enable migrations from GitHub Actions](ssm-migration-setup.md)

## 6. First deployment

1. Review and merge the CI/CD pull request into main, while leaving application
   source history intact. The manual workflow is available only when present on
   the default branch. Protect both main and the release branch.
2. Review the release branch head and confirm the source SHA (the workflow
   requires its full 40-character SHA, matching the tested release branch head).
3. GitHub > Actions > Deploy OpsDeck dashboard to AWS > Run workflow (main).
   Enter the reviewed SHA and run. The validate job checks out that exact branch
   head and runs npm ci/npm test without cloud credentials.
4. Review the pending aws-production deployment. Approve only after confirming
   the release SHA, schema compatibility, backup and configured host.
5. The approved job builds the exact tested revision on GitHub's runner,
   authenticates via OIDC, publishes a unique immutable git-<sha>-<run>-<attempt>
   tag, resolves its digest, waits for the Basic scan with zero critical findings,
   and sends the restricted SSM command only in a deployment mode. For schema
   changes or scan-only recovery, see [publish before migration](publish-before-migrate.md).
6. EC2 pulls the digest, checks candidate schema/config/keyring/OIDC using
   current mounts with no port publication, stores a rollback Compose copy,
   recreates only ops-dashboard, then verifies container health and HTTPS /healthz
   through local Caddy. It restores the prior Compose image on a failed rollout
   and reports failure even if rollback succeeds.
7. Inspect the SSM command result and ECR scan; manually test dashboard login,
   existing user identities and operations. Record the GitHub run, SHA and digest
   in your release log. Do not delete the old image/backups immediately.

## Local regression checks

From the repository root, run `bash -n deploy/aws/deploy-dashboard.sh` and
`python3 deploy/aws/test-deploy-dashboard.py`. The latter uses temporary files
and fake AWS/Docker/curl commands (no actual EC2 access). It exercises successful
deployment, preflight failure, health failure, recreate failure, invalid digest,
and the already-running case. Run `python3 deploy/aws/test-migrate-dashboard.py`
for the migration document, wrong revision, and runtime readiness checks.
A live staging deployment is still required.

## Emergency recovery

If the runner loses connectivity, do not assume the host command stopped. Check its
SSM command ID and terminal status first. A hard power loss or SIGKILL can bypass
the script rollback. If required, use your normal admin access to EC2. Inspect
backups/compose.dashboard.pre-*.yaml and the running image; select the correct
reviewed prior configuration. After confirming no deployment is active, restore
that file as compose.dashboard.yaml and run:

```bash
cd /opt/hostnmeet/opsdeck
docker compose -f compose.proxy.yaml -f compose.apps.yaml -f compose.dashboard.yaml \
  up -d --no-deps --no-build --pull never --force-recreate ops-dashboard
docker compose -f compose.proxy.yaml -f compose.apps.yaml -f compose.dashboard.yaml ps
```

Verify HTTPS readiness and login. If rollback fails or the prior schema is
incompatible, escalate using the recorded database recovery plan. Never restore
a stale RDS snapshot indiscriminately.

For another project or Keycloak, create a separate reviewed workflow, repository
policy scope, command document and host service deployment procedure rather than
granting broad shell access. The already migrated Keycloak image is unchanged.
