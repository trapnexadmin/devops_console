# Enable migrations from GitHub Actions

This is a one-time AWS administrator setup. Routine releases use only the protected GitHub workflow. The runner verifies the release and invokes the fixed Systems Manager document by name and version. The existing dashboard deployment document keeps its own version and permissions.

## Register the migration document

From a reviewed checkout in an administrator terminal or CloudShell, run:

```bash
python3 deploy/aws/render-migration-document.py > opsdeck-migrate-document.json
aws ssm create-document --name OpsDeck-MigrateDashboard \
  --document-type Command --document-format JSON \
  --content file://opsdeck-migrate-document.json --region ap-south-1
```

Alternately paste the renderer's output into **Systems Manager → Documents → Create document → Command document**. Register it in the same AWS account and region as the deployment. Add only the new document ARN to the GitHub role's existing restricted `ssm:SendCommand` statement and keep the existing target instance restriction. [IAM policy example](iam-policy.example.json)

The workflow uses migration document version 2 by default. On a fresh installation, the corrected document starts at version 1. Set the `AWS_MIGRATION_DOCUMENT_VERSION` variable in the `aws-production` GitHub environment to `1` in that case.

If the document already exists at version 1, upload the corrected JSON as version 2 using the Systems Manager document editor or this CloudShell command. Leave the GitHub environment variable unset or set it to `2`.

```bash
aws ssm update-document --name OpsDeck-MigrateDashboard \
  --document-version '$LATEST' --document-format JSON \
  --content file://opsdeck-migrate-document.json --region ap-south-1
```

Review the renderer and shell source together before publishing. Keep document creation, updates, and general-purpose Run Command under administrator control. The workflow verifies an explicit readiness receipt in the migration command output before marking a run successful.

## Provision the migration-owner configuration

Provision `/etc/opsdeck-migration-owner.json` on the managed node as a root-owned regular file with permissions `0600`. The file has three fields:

| Field | Value |
| --- | --- |
| `username` | PostgreSQL login that owns the existing OpsDeck migration table and schema objects |
| `password` | Password for that migration owner |
| `ca` | Trusted RDS CA bundle in PEM format, as a JSON string with escaped newlines |

Use your existing protected host provisioning if available. An AWS administrator can also provision it without an EC2 login:

1. Create a temporary Secrets Manager secret with the JSON above. Grant the instance role temporary `secretsmanager:GetSecretValue` on that exact secret ARN. If it uses a customer-managed KMS key, also grant the required decryption access for that secret.
2. In **Systems Manager → Run Command**, use the administrator's permission to invoke `AWS-RunShellScript` on the existing OpsDeck instance once. Replace the ARN in the following command. The command writes the secret directly to a temporary root-only file and moves it into place on success.

   ```bash
   set -eu
   umask 077
   tmp="$(mktemp /etc/.opsdeck-migration-owner.XXXXXX)"
   trap 'rm -f -- "$tmp"' EXIT
   aws secretsmanager get-secret-value --region ap-south-1 \
     --secret-id 'EXACT_MIGRATION_SECRET_ARN' \
     --query SecretString --output text > "$tmp"
   python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert all(isinstance(d[k],str) and d[k] for k in ("username","password","ca"))' "$tmp"
   chown root:root "$tmp"
   chmod 600 "$tmp"
   mv -T -- "$tmp" /etc/opsdeck-migration-owner.json
   ```

3. Remove the temporary Secrets Manager and KMS permissions from the instance role when provisioning succeeds. Use the same provisioning path when rotating the owner password or CA. The dashboard container keeps its existing runtime login. The temporary bootstrap command is reserved for the AWS administrator.

## Run a migration

Choose **migrate-existing** on the main workflow with the verified release SHA and digest after confirming a recoverable database backup. The command finds the existing database and schema using the dashboard’s `ops_user` connection. It applies the image's migrations and runtime grant manifest with the migration owner in a disposable container over verified TLS. That container receives owner credentials over stdin. Readiness runs using the application’s runtime credentials. Both checks use temporary containers without publishing ports.

A successful migration does not switch the app image. Then run **deploy-existing** using the same release SHA and digest. For a failure, open the workflow's command ID in **Systems Manager → Run Command → Command history** and check the migration stage and code. A schema change may have committed before a failed grant or readiness check. After correcting the reported issue, retry the same digest. The migration ledger skips versions already applied.

For an image already published and scanned, such as the failed v0.6B rollout, use its current release SHA and digest directly. The workflow must be merged on main first. Keep the reviewed release branch on the image’s source revision until the rollout finishes.
