#!/usr/bin/env bash
# Embedded in the administrator-published OpsDeck-MigrateDashboard SSM document.
set -Eeuo pipefail
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || die 'Run as the SSM agent.'
digest=${SSM_ImageDigest:-}
revision=${SSM_ReleaseSha:-}
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ && "$revision" =~ ^[0-9a-f]{40}$ ]] || die 'Invalid release digest or SHA.'
config=/etc/opsdeck-deploy.conf
owner_config=/etc/opsdeck-migration-owner.json
for file in "$config" "$owner_config"; do
  [[ -f "$file" && ! -L "$file" && $(stat -c '%u:%a' "$file") == 0:600 ]] ||
    die "Expected a root-owned 0600 file at $file."
done
# shellcheck source=/dev/null
source "$config"
: "${AWS_REGION:?}" "${ECR_REGISTRY:?}" "${PROJECT_DIR:?}"
[[ "$AWS_REGION" =~ ^[a-z]{2}-[a-z]+-[0-9]+$ ]] || die 'Invalid AWS region.'
[[ "$ECR_REGISTRY" =~ ^[0-9]{12}\.dkr\.ecr\.$AWS_REGION\.amazonaws\.com$ ]] || die 'Invalid ECR registry.'
[[ "$PROJECT_DIR" == /* ]] || die 'Invalid Compose project path.'
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION" AWS_PAGER=''
exec 9>/run/lock/opsdeck-dashboard-deploy.lock
flock -n 9 || die 'Another OpsDeck release operation is active.'
cd "$PROJECT_DIR"
for file in compose.proxy.yaml compose.apps.yaml compose.dashboard.yaml; do
  [[ -f "$file" && ! -L "$file" ]] || die "Missing regular Compose file: $file"
done

image="$ECR_REGISTRY/ops-dashboard@$digest"
auth_dir="$(mktemp -d)"
override=
candidate="opsdeck-db-check-$$"
migrator="opsdeck-db-migration-$$"
cleanup() {
  docker rm -f "$candidate" "$migrator" >/dev/null 2>&1 || true
  rm -rf -- "$auth_dir"
  if [[ -n "$override" ]]; then rm -f -- "$override"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

aws ecr get-login-password --region "$AWS_REGION" |
  docker --config "$auth_dir" login --username AWS --password-stdin "$ECR_REGISTRY" >/dev/null
echo "Pulling reviewed migration image."
timeout 180 docker --config "$auth_dir" pull "$image" >/dev/null
docker --config "$auth_dir" logout "$ECR_REGISTRY" >/dev/null
docker image inspect "$image" |
  python3 -c 'import json,sys; sys.exit(json.load(sys.stdin)[0]["Config"]["Labels"].get("org.opencontainers.image.revision") != sys.argv[1])' "$revision" ||
  die 'Candidate image revision does not match the reviewed SHA.'

override="$(mktemp "$PROJECT_DIR/.opsdeck-migration-XXXXXX.yaml")"
printf 'services:\n  ops-dashboard:\n    image: %s\n' "$image" > "$override"
compose=(docker compose -f compose.proxy.yaml -f compose.apps.yaml -f compose.dashboard.yaml -f "$override")
runtime() {
  timeout --kill-after=5 90 "${compose[@]}" run --rm --no-deps -T --interactive=false --pull never --name "$candidate" ops-dashboard "$@" </dev/null
}

echo 'Checking the dashboard database target.'
target="$(runtime node --input-type=module -e '
import pg from "pg";
import { openDatabase } from "./team/runtime.mjs";
let pool;
try {
  pool = await openDatabase();
  const {rows:[row]} = await pool.query(`SELECT current_user AS username, current_database() AS database, n.nspname AS schema
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE c.oid=to_regclass($1)`, ["opsdeck_team_migrations"]);
  const {host,port} = new pg.Client(pool.options).connectionParameters;
  if (!row || row.username !== "ops_user" || !/^[a-zA-Z0-9.-]+$/.test(host) ||
      !/^[a-z_][a-z0-9_]*$/.test(row.schema)) throw new Error();
  console.log(JSON.stringify({host,port,database:row.database,schema:row.schema}));
} catch {
  console.error("Could not identify the existing OpsDeck database as ops_user.");
  process.exitCode = 1;
} finally {
  await pool?.end();
}
')"

echo 'Applying pending migrations and runtime grants.'
# Feed owner credentials through stdin. The isolated migrator uses no Compose mounts.
timeout --kill-after=5 240 docker run --rm -i --pull never --name "$migrator" --read-only   --cap-drop ALL --security-opt no-new-privileges --entrypoint node "$image"   --input-type=module -e '
import pg from "pg";
import { readFile } from "node:fs/promises";
import { migrate } from "./team/store.mjs";
const runtimeRole = "ops_user";
let pool;
let stage = "owner configuration";
try {
  const {host,port,database,schema} = JSON.parse(process.argv[1]);
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const {username,password,ca} = JSON.parse(input);
  if (typeof username !== "string" || !username || username === runtimeRole ||
      typeof password !== "string" || !password || typeof ca !== "string" || !ca.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error();
  }
  pool = new pg.Pool({
    host,port,database,user:username,password,ssl:{ca,rejectUnauthorized:true},
    options:"-c search_path=" + schema,connectionTimeoutMillis:5000,
    lock_timeout:10000,statement_timeout:30000
  });
  stage = "verify migration owner";
  const {rows:[owner]} = await pool.query(`SELECT current_user AS username, current_schema() AS schema,
    pg_get_userbyid(relowner) AS owner FROM pg_catalog.pg_class WHERE oid=to_regclass($1)`,
    ["opsdeck_team_migrations"]);
  if (!owner || owner.schema !== schema || owner.username !== owner.owner) throw new Error();
  stage = "migrate schema";
  await migrate(pool, "OpsDeck");
  stage = "grant runtime privileges";
  const grants = await readFile("./team/migrations/staging-runtime-grants.sql","utf8");
  await pool.query(grants.replaceAll(/\bopsdeck_runtime\b/g,runtimeRole));
} catch (error) {
  const code = /^[A-Z0-9_]{1,40}$/.test(error.code ?? "") ? error.code : "UNKNOWN";
  console.error(JSON.stringify({stage,code}));
  process.exitCode = 1;
} finally {
  await pool?.end();
}
' "$target" < "$owner_config"

echo 'Verifying database readiness as ops_user.'
runtime node team/admin.mjs check-db
echo 'OpsDeck migration verified.'
