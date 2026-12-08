# Publish before a control-plane migration

Use this procedure when a reviewed release requires a database schema change.
Never run the application migration in the GitHub runner or grant it database
credentials.

1. Confirm a tested recovery backup of the database and separately retain the
   existing encryption keyring. Inspect table and schema ownership. Plan a
   maintenance window; schema changes can take locks. If a migration is not
   backward compatible, stop and plan a coordinated upgrade.
2. Dispatch the AWS dashboard workflow from main with the reviewed full SHA and
   **publish-only** (the default). Leave image_digest empty. Approve the protected
   environment only after reviewing the revision. The job tests, builds, pushes,
   scans and reports the immutable digest. It does not invoke SSM or alter EC2.
   If an image was published but scanning failed, run **verify-existing** with
   that same SHA and digest; it checks the release tag and completes the scan
   without rebuilding or invoking SSM, provided the digest is a single image
   manifest. An older OCI index/manifest list cannot be Basic-scanned; rerun
   publish-only with image_digest empty to obtain a new Linux/AMD64 digest.
   The new build disables embedded attestations and uses platform-specific
   push, preserving the release SHA label on the scan/deployment image.
3. Verify a successful scan and record the digest and release SHA. Send the
   same inputs to **migrate-existing** on main and approve the protected
   environment after checking the backup and reviewing the migration. The
   restricted migration document pulls that exact image and verifies its
   revision. It uses the migration-owner credentials on EC2 to apply the
   release migrations and its runtime grants.
4. Check the **Migration and ops_user readiness checks passed** message in
   the workflow summary. On failure, open the command ID in Systems Manager
   Run Command and inspect the step output. The migration bootstrap is covered
   in [Enable migrations from GitHub Actions](ssm-migration-setup.md).
5. Dispatch the same workflow from main with the same full SHA, mode
   **deploy-existing**, and image_digest equal to the exact published digest.
   It verifies that the ECR digest carries an immutable tag for the requested
   release, checks the scan, and invokes only the restricted SSM deployment
   document. It does not build a different image. Approval is still required.
6. Use **publish-and-deploy** only for subsequent releases whose schema is already
   compatible. Both deployment modes retain the normal EC2 preflight, health
   checks and rollback behavior. A failed preflight does not initiate migrations.

The GitHub role must include ecr:StartImageScan for only the ops-dashboard
repository (see the current IAM policy example). The workflow waits briefly for
scan-on-push and requests a Basic scan once if no scan record exists. Existing
completed scans are reused; critical findings and unavailable scans block release.
Keep immutable ECR tags. The migration document is registered separately from the deployment document.
