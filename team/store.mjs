import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { TeamError, requireRow } from './errors.mjs';

export const grantRoles = ['operator', 'viewer'];
export const inviteRoles = ['admin', 'operator', 'viewer', 'auditor', 'approver'];
export const providerAdmins = ['owner', 'admin'];

export async function transaction(pool, job) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await job(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(pool, workspaceName, { stagingGrants = false } = {}) {
  const migration = await readFile(new URL('./migrations/001_team.sql', import.meta.url), 'utf8');
  const sources = await readFile(new URL('./migrations/002_team_sources.sql', import.meta.url), 'utf8');
  const monitoring = await readFile(new URL('./migrations/003_team_monitoring.sql', import.meta.url), 'utf8');
  const incidentEvidence = await readFile(new URL('./migrations/004_team_incident_evidence.sql', import.meta.url), 'utf8');
  const infrastructure = await readFile(new URL('./migrations/005_team_infrastructure.sql', import.meta.url), 'utf8');
  const operations = await readFile(new URL('./migrations/006_operations.sql', import.meta.url), 'utf8');
  const onboarding = await readFile(new URL('./migrations/007_guided_connections.sql', import.meta.url), 'utf8');
  const grants = stagingGrants
    ? await readFile(new URL('./migrations/staging-runtime-grants.sql', import.meta.url), 'utf8')
    : null;
  await transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(245179616)');
    await db.query('CREATE TABLE IF NOT EXISTS opsdeck_team_migrations (version integer PRIMARY KEY)');
    const applied = await db.query('SELECT version FROM opsdeck_team_migrations WHERE version = 1');
    if (!applied.rowCount) {
      await db.query(migration);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (1)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version = 2')).rowCount) {
      await db.query(sources);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (2)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version = 3')).rowCount) {
      await db.query(monitoring);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (3)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version = 4')).rowCount) {
      await db.query(incidentEvidence);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (4)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version = 5')).rowCount) {
      await db.query(infrastructure);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (5)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version=6')).rowCount) {
      await db.query(operations);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (6)');
    }
    if (!(await db.query('SELECT version FROM opsdeck_team_migrations WHERE version=7')).rowCount) {
      await db.query(onboarding);
      await db.query('INSERT INTO opsdeck_team_migrations VALUES (7)');
    }
    await db.query(
      "INSERT INTO opsdeck_workspaces (id, slug, name) VALUES ($1, 'primary', $2) ON CONFLICT (slug) DO NOTHING",
      [randomUUID(), workspaceName]
    );
    if (grants) await db.query(grants);
  });
}

const first = async (db, sql, values) => (await db.query(sql, values)).rows[0];
const visible = `($3::boolean OR EXISTS (
  SELECT 1 FROM opsdeck_connection_grants g
  WHERE g.workspace_id = c.workspace_id AND g.connection_id = c.id AND g.user_id = $4
))`;
export function publicConnection(row) {
  const { id, provider, label, environment, revision, credential_expires_at, last_checked_at,
    resource_count, resources, access_error } = row;
  return { id, provider, label, environment, revision, credentialExpiresAt: credential_expires_at,
    checkedAt: last_checked_at, count: resource_count, resources, accessError: access_error };
}

export async function databaseReadiness(pool) {
  const migrationTable = 'opsdeck_team_migrations';
  let appliedMigrations = null;
  let missingRelations = [];
  let missingPrivileges = [];
  try {
    const { rows:[result] } = await pool.query({
      text:`WITH required AS (
        SELECT relation, privilege, to_regclass(relation) AS oid FROM (VALUES
          ('opsdeck_operations','SELECT'),('opsdeck_operations','INSERT'),('opsdeck_operations','UPDATE'),
          ('opsdeck_server_grants','SELECT'),('opsdeck_server_grants','INSERT'),('opsdeck_server_grants','DELETE'),
          ('opsdeck_read_slots','SELECT'),('opsdeck_read_slots','INSERT'),('opsdeck_read_slots','UPDATE'),('opsdeck_read_slots','DELETE'),
          ('opsdeck_monitor_leases','SELECT'),('opsdeck_monitor_leases','INSERT'),('opsdeck_monitor_leases','UPDATE'),
          ('opsdeck_monitor_samples','SELECT'),('opsdeck_monitor_samples','INSERT'),('opsdeck_monitor_samples','DELETE'),
          ('opsdeck_incidents','SELECT'),('opsdeck_incidents','INSERT'),('opsdeck_incidents','UPDATE'),
          ('opsdeck_monitor_evidence','SELECT'),('opsdeck_monitor_evidence','INSERT'),('opsdeck_monitor_evidence','DELETE'),
          ('opsdeck_incident_events','SELECT'),('opsdeck_incident_events','INSERT'),
          ('opsdeck_alert_deliveries','SELECT'),('opsdeck_alert_deliveries','INSERT'),('opsdeck_alert_deliveries','UPDATE')
        ) AS checks(relation,privilege)
      )
      SELECT ARRAY(SELECT version FROM opsdeck_team_migrations ORDER BY version) AS applied,
        ARRAY(SELECT DISTINCT relation FROM required WHERE oid IS NULL ORDER BY relation) AS missing_relations,
        ARRAY(SELECT privilege || ' ON ' || relation FROM required
          WHERE oid IS NOT NULL AND NOT has_table_privilege(oid,privilege) ORDER BY relation,privilege) AS missing_privileges`,
      query_timeout:2000
    });
    appliedMigrations = result.applied;
    missingRelations = result.missing_relations;
    missingPrivileges = result.missing_privileges;
  } catch (error) {
    if (error.code === '42P01') missingRelations = [migrationTable];
    else if (error.code === '42501') missingPrivileges = ['SELECT ON ' + migrationTable];
    else throw error;
  }
  const missingMigrations = appliedMigrations === null ? null :
    [1,2,3,4,5,6,7].filter(version => !appliedMigrations.includes(version));
  return {
    ready:missingMigrations?.length === 0 && missingRelations.length === 0 && missingPrivileges.length === 0,
    appliedMigrations,missingMigrations,missingRelations,missingPrivileges
  };
}

export function createStore(pool) {
  const read = (sql, args) => first(pool, sql, args);
  return {
    async ready() {
      return (await databaseReadiness(pool)).ready;
    },
    async saveLogin(browserHash, { state, verifier, nonce }) {
      await pool.query(
        "INSERT INTO opsdeck_login_requests VALUES ($1,$2,$3,$4,now() + interval '10 minutes')",
        [browserHash, state, verifier, nonce]
      );
      await pool.query('DELETE FROM opsdeck_login_requests WHERE expires_at <= now()');
    },
    takeLogin(browserHash) {
      return read(
        'DELETE FROM opsdeck_login_requests WHERE browser_hash = $1 AND expires_at > now() RETURNING state, verifier, nonce',
        [browserHash]
      );
    },
    login(identity, bootstrapSubject) {
      return transaction(pool, async db => {
        const { issuer, subject, email } = identity;
        const bootstrap = subject === bootstrapSubject;
        if (bootstrap) await db.query('SELECT pg_advisory_xact_lock(245179617)');
        const ws = bootstrap ? await first(db,
          "SELECT id FROM opsdeck_workspaces WHERE slug = 'primary'", []) : null;
        const owner = ws && !await first(db,
          'SELECT 1 FROM opsdeck_memberships WHERE workspace_id = $1 LIMIT 1', [ws.id]);
        const invitations = email ? (await db.query(
          'SELECT workspace_id, role FROM opsdeck_invitations WHERE email = $1 AND expires_at > now() ORDER BY workspace_id FOR UPDATE',
          [email]
        )).rows : [];
        const user = await first(db, 'SELECT id FROM opsdeck_users WHERE issuer = $1 AND subject = $2', [issuer, subject]);
        const member = user && await first(db, 'SELECT 1 FROM opsdeck_memberships WHERE user_id = $1 LIMIT 1', [user.id]);
        if (!owner && !invitations.length && !member) throw new TeamError(403, 'This identity has no workspace invitation.');
        const saved = await first(db,
          `INSERT INTO opsdeck_users (id,issuer,subject,email) VALUES ($1,$2,$3,$4)
           ON CONFLICT (issuer,subject) DO UPDATE SET email = EXCLUDED.email RETURNING id`, [randomUUID(), issuer, subject, email]);
        if (owner) await db.query("INSERT INTO opsdeck_memberships VALUES ($1,$2,'owner')", [ws.id, saved.id]);
        for (const invite of invitations) {
          await db.query('INSERT INTO opsdeck_memberships VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [invite.workspace_id,saved.id,invite.role]);
          await db.query('DELETE FROM opsdeck_invitations WHERE workspace_id = $1 AND email = $2', [invite.workspace_id,email]);
          await audit(db, invite.workspace_id, saved.id, 'member.joined', saved.id);
        }
        return saved.id;
      });
    },
    async saveSession(hash, user) {
      await pool.query("INSERT INTO opsdeck_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now() + interval '8 hours')", [hash,user]);
      await pool.query("DELETE FROM opsdeck_sessions WHERE expires_at <= now() OR last_seen_at < now() - interval '30 minutes'");
    },
    session(hash, touch = true) {
      const current = `s.token_hash = $1 AND s.user_id = u.id AND s.expires_at > now()
        AND s.last_seen_at >= now() - interval '30 minutes'`;
      return read(touch ? `UPDATE opsdeck_sessions s SET last_seen_at = now() FROM opsdeck_users u
        WHERE ${current} RETURNING u.id, u.email` :
        `SELECT u.id,u.email FROM opsdeck_sessions s,opsdeck_users u WHERE ${current}`,[hash]);
    },
    clearSession(hash) { return pool.query('DELETE FROM opsdeck_sessions WHERE token_hash = $1', [hash]); },
    async workspaces(user) {
      return (await pool.query(`SELECT w.id,w.name,m.role FROM opsdeck_workspaces w
        JOIN opsdeck_memberships m ON m.workspace_id = w.id WHERE m.user_id = $1 ORDER BY w.name`, [user])).rows;
    },
    within(user, workspace, roles, action) {
      return transaction(pool, async db => {
        const row = requireRow(await first(db,
          'SELECT role FROM opsdeck_memberships WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
          [workspace, user]), 'Workspace not found.');
        if (!roles.includes(row.role)) throw new TeamError(403, 'Your role cannot perform this action.');
        return action(db, row.role);
      });
    },
    sourceReadFailure(workspace, actor, action, id, revision, details) {
      return transaction(pool,async db => {
        if ([424,429,502,503,504].includes(details.status)) {
          await db.query(`UPDATE opsdeck_connections SET access_error='Last provider read failed'
            WHERE workspace_id=$1 AND id=$2 AND revision=$3`,[workspace,id,revision]);
        }
        await audit(db,workspace,actor,action,id,'failure',details);
      });
    },
    async claimReadSlot(workspace,target,holder,ms) {
      for (const slot of [1,2]) {
        const acquired = await pool.query(`INSERT INTO opsdeck_read_slots (workspace_id,target_id,slot,holder,expires_at)
          VALUES ($1,$2,$3,$4,clock_timestamp()+($5::int * interval '1 millisecond'))
          ON CONFLICT (workspace_id,target_id,slot) DO UPDATE SET holder=EXCLUDED.holder,expires_at=EXCLUDED.expires_at
          WHERE opsdeck_read_slots.expires_at <= clock_timestamp() RETURNING slot`,[workspace,target,slot,holder,ms+1000]);
        if (acquired.rowCount) return true;
      }
      return false;
    },
    releaseReadSlot(workspace,target,holder) {
      return pool.query('DELETE FROM opsdeck_read_slots WHERE workspace_id=$1 AND target_id=$2 AND holder=$3',[workspace,target,holder]);
    },
    async connections(db, workspace, user, role) {
      const {rows} = await db.query(`WITH inventory AS (
        SELECT c.*, ${visible} AS full_access, ARRAY(SELECT g.server_id FROM opsdeck_server_grants g
          WHERE $2::boolean AND g.workspace_id=c.workspace_id AND g.connection_id=c.id AND g.user_id=$4) AS server_ids
        FROM opsdeck_connections c WHERE c.workspace_id=$1 AND c.provider IN ('digitalocean','aws')
      ), authorized AS (
        SELECT id,provider,label,environment,revision,credential_expires_at,last_checked_at,access_error,
          full_access,resource_count,CASE WHEN full_access THEN resources ELSE
            (SELECT jsonb_agg(server ORDER BY position) FROM jsonb_array_elements(resources) WITH ORDINALITY AS r(server,position)
             WHERE server->>'id' = ANY(server_ids)) END AS resources
        FROM inventory WHERE full_access OR cardinality(server_ids)>0
      )
      SELECT id,provider,label,environment,revision,credential_expires_at,last_checked_at,access_error,resources,
        CASE WHEN full_access THEN resource_count ELSE jsonb_array_length(resources) END AS resource_count
      FROM authorized WHERE resources IS NOT NULL ORDER BY label,id`,
      [workspace,role==='viewer',providerAdmins.includes(role),user]);
      return rows.map(publicConnection);
    },
    connection(db, workspace, id, user, role, lock = '') {
      return first(db, `SELECT c.* FROM opsdeck_connections c
        WHERE c.workspace_id = $1 AND c.id = $2 AND c.provider IN ('digitalocean','aws') AND ${visible}${lock === 'write' ? ' FOR UPDATE OF c' : ''}`,
      [workspace,id,providerAdmins.includes(role),user]).then(row => requireRow(row, 'Connection not found.'));
    }
  };
}

export async function audit(db, workspace, actor, action, object = null, outcome = 'success', details = {}) {
  await db.query('INSERT INTO opsdeck_audit_events (workspace_id,actor_id,action,object_id,outcome,details) VALUES ($1,$2,$3,$4,$5,$6)',
    [workspace, actor, action, object, outcome, details]);
}

export async function rekey(pool, vault) {
  let total = 0;
  while (true) {
    const batch = await transaction(pool, async db => {
      const { rows } = await db.query('SELECT * FROM opsdeck_connections WHERE key_version <> $1 ORDER BY id LIMIT 100 FOR UPDATE', [vault.active]);
      for (const row of rows) {
        const encrypted = vault.seal(row, vault.open(row));
        await db.query('UPDATE opsdeck_connections SET key_version=$1,ciphertext=$2,revision=revision+1 WHERE id=$3',
          [encrypted.key_version,encrypted.ciphertext,row.id]);
      }
      return rows.length;
    });
    total += batch;
    if (!batch) return total;
  }
}
