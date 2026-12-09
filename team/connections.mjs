import { listEc2 as awsInventory } from './aws-inventory.mjs';
import { randomUUID } from 'node:crypto';
import { audit, providerAdmins, publicConnection, grantRoles } from './store.mjs';
import { requireRow, TeamError } from './errors.mjs';
import { guidedAwsTarget } from './guided-connections.mjs';

export const inventoryReaders = [...providerAdmins, ...grantRoles];
const operators = [...providerAdmins, 'operator'];
const environments = ['development', 'staging', 'production'];

function connectionValues(input) {
  if (typeof input?.token !== 'string' || !/^[\x21-\x7e]{16,512}$/.test(input.token)) {
    throw new TeamError(400, 'Enter a scoped DigitalOcean token.');
  }
  let expiresAt = null;
  if (input.expiresAt != null && input.expiresAt !== '') {
    if (typeof input.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(input.expiresAt) ||
        !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.now()) {
      throw new TeamError(400, 'Choose a future expiry date.');
    }
    expiresAt = new Date(input.expiresAt);
  }
  return { token: input.token, expiresAt };
}
function awsBinding({roleArn,region,externalId}) {
  return JSON.stringify([roleArn,region,externalId]);
}
function safeInventory(items, aws = false) {
  const resources = items.slice(0, 1000).map(i => ({
    id: i.id, ...(aws ? {account:i.account} : {}), name: String(i.name).slice(0, 256), region: String(i.region).slice(0, 50),
    state: String(i.state).slice(0, 50), size: String(i.size).slice(0, 100)
  }));
  return { count: items.length, resources: JSON.stringify(resources) };
}

export function connectionActions(store, vault, listDroplets, registrations = new Map(), listEc2 = awsInventory) {
  const within = (actor, workspace, roles, action) => store.within(actor, workspace, roles, action);
  async function discover(token) {
    try { return safeInventory(await listDroplets(token)); }
    catch (error) {
      if (error.code === 'credentials') throw new TeamError(424, 'DigitalOcean rejected the token or its read permissions.');
      if (error.status === 503) throw new TeamError(503, 'DigitalOcean discovery is temporarily unavailable.');
      throw new TeamError(502, 'DigitalOcean discovery failed.');
    }
  }
  async function verify(actor, workspace, roles, id, action, get, existing) {
    try { return await get(); }
    catch (error) {
      await within(actor, workspace, roles, async (db, role) => {
        if (existing !== undefined) {
          const row = await store.connection(db, workspace, id, actor, role, 'write');
          if (row.revision !== existing) throw new TeamError(409, 'Connection changed. Refresh and try again.');
          const status = error.status === 424 ? 'Access rejected or expired' : 'Provider check unavailable';
          await db.query('UPDATE opsdeck_connections SET access_error=$1,revision=revision+1 WHERE workspace_id=$2 AND id=$3',
            [status,workspace,id]);
        }
        await audit(db, workspace, actor, action, id, 'failure');
      });
      throw error;
    }
  }
  const actions = {
    awsOptions(actor, workspace) {
      return within(actor,workspace,providerAdmins,async () =>
        [...registrations.values()].filter(entry=>entry.workspace===workspace));
    },
    list(actor, workspace) {
      return within(actor, workspace, inventoryReaders, (db, role) => store.connections(db, workspace, actor, role));
    },
    async create(actor, workspace, input) {
      await within(actor, workspace, providerAdmins, async () => {});
      const provider = input?.provider ?? 'digitalocean';
      if (!['digitalocean','aws'].includes(provider)) throw new TeamError(400,'Unknown infrastructure provider.');
      const guided = provider === 'aws' && Object.hasOwn(input,'guided');
      if (guided && (!input.guided || typeof input.guided !== 'object' || Array.isArray(input.guided) ||
          Object.keys(input).some(key => !['provider','guided'].includes(key)))) {
        throw new TeamError(400,'Enter the guided AWS role details.');
      }
      if (provider === 'aws' && !guided && typeof input.registration !== 'string') {
        throw new TeamError(400,'Choose an AWS registration.');
      }
      const aws = provider === 'aws' && (guided ? guidedAwsTarget(workspace,input.guided) :
        requireRow(registrations.get(workspace+'/'+input.registration),'AWS registration unavailable.'));
      const label = aws ? aws.label : input?.label;
      const environment = aws ? aws.environment : input?.environment;
      if (typeof label !== 'string' || !label.trim() || label.trim().length > 100 || !environments.includes(environment)) {
        throw new TeamError(400, 'Enter a label and a valid environment.');
      }
      const { token, expiresAt } = aws ? {token:awsBinding(aws),expiresAt:null} : connectionValues(input);
      const row = { id: randomUUID(), workspace_id: workspace, provider };
      const { count, resources } = await verify(actor, workspace, providerAdmins, row.id, 'connection.create', async () =>
        aws ? safeInventory(await listEc2(aws),true) : discover(token));
      const sealed = vault.seal(row, token);
      return within(actor, workspace, providerAdmins, async db => {
        const { rows } = await db.query(`INSERT INTO opsdeck_connections
          (id,workspace_id,provider,label,environment,key_version,ciphertext,credential_expires_at,last_checked_at,resource_count,resources,aws_registration,guided_target)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10,$11,$12)
          ON CONFLICT (workspace_id,aws_registration) DO NOTHING RETURNING *`,
        [row.id,workspace,row.provider,label.trim(),environment,sealed.key_version,sealed.ciphertext,expiresAt,count,resources,
          aws ? aws.id : null,guided ? aws : null]);
        if (!rows.length) throw new TeamError(409,'This AWS role and region are already connected for the selected environment.');
        await audit(db,workspace,actor,'connection.create',row.id);
        return publicConnection(rows[0]);
      });
    },
    async rotate(actor, workspace, id, input) {
      const row = await within(actor, workspace, providerAdmins, (db, role) => store.connection(db,workspace,id,actor,role));
      if (row.provider === 'aws') throw new TeamError(400,'Disconnect and enroll the new AWS role.');
      const { token, expiresAt } = connectionValues(input);
      const { count, resources } = await verify(actor, workspace, providerAdmins, id, 'connection.rotate', () => discover(token));
      const sealed = vault.seal(row, token);
      return within(actor, workspace, providerAdmins, async (db, role) => {
        const current = await store.connection(db,workspace,id,actor,role,'write');
        if (current.revision !== row.revision) throw new TeamError(409,'Connection changed. Refresh and try again.');
        const { rows } = await db.query(`UPDATE opsdeck_connections SET key_version=$1,ciphertext=$2,
          credential_expires_at=$3,last_checked_at=now(),resource_count=$4,resources=$5,access_error=NULL,revision=revision+1
          WHERE workspace_id=$6 AND id=$7 RETURNING *`, [sealed.key_version,sealed.ciphertext,expiresAt,count,resources,workspace,id]);
        await audit(db,workspace,actor,'connection.rotate',id);
        return publicConnection(rows[0]);
      });
    },
    async refresh(actor, workspace, id) {
      const row = await within(actor, workspace, operators, (db, role) => store.connection(db,workspace,id,actor,role));
      const { count, resources } = await verify(actor, workspace, operators, id, 'connection.refresh', async () => {
        if (row.credential_expires_at && row.credential_expires_at <= new Date()) throw new TeamError(424,'The stored token has expired.');
        let token;
        try { token = vault.open(row); }
        catch { throw new TeamError(424, 'The saved connection could not be opened. Ask an admin to replace its credentials.'); }
        if (row.provider === 'aws') {
          const entry = row.guided_target ?? registrations.get(workspace+'/'+row.aws_registration);
          if (!entry || awsBinding(entry) !== token ||
              entry.environment !== row.environment) throw new TeamError(424,'AWS registration changed. Enroll the connection again.');
          return safeInventory(await listEc2(entry),true);
        }
        return discover(token);
      }, row.revision);
      return within(actor, workspace, operators, async (db, role) => {
        const current = await store.connection(db,workspace,id,actor,role,'write');
        if (current.revision !== row.revision) throw new TeamError(409,'Connection changed. Refresh and try again.');
        const { rows } = await db.query(`UPDATE opsdeck_connections SET last_checked_at=now(),
          resource_count=$1,resources=$2,access_error=NULL,revision=revision+1 WHERE workspace_id=$3 AND id=$4 RETURNING *`,
        [count,resources,workspace,id]);
        await audit(db,workspace,actor,'connection.refresh',id);
        return publicConnection(rows[0]);
      });
    },
    remove(actor, workspace, id) {
      return within(actor, workspace, providerAdmins, async (db,role) => {
        await store.connection(db,workspace,id,actor,role,'write');
        await db.query('DELETE FROM opsdeck_connections WHERE workspace_id=$1 AND id=$2',[workspace,id]);
        await audit(db,workspace,actor,'connection.disconnect',id);
      });
    },
    access(actor, workspace, id) {
      return within(actor,workspace,providerAdmins,async (db,role) => {
        const row = await store.connection(db,workspace,id,actor,role);
        const whole = await db.query('SELECT user_id FROM opsdeck_connection_grants WHERE workspace_id=$1 AND connection_id=$2',[workspace,id]);
        const scoped = await db.query('SELECT user_id,server_id FROM opsdeck_server_grants WHERE workspace_id=$1 AND connection_id=$2',[workspace,id]);
        return {userIds:whole.rows.map(grant=>grant.user_id),serverGrants:scoped.rows,resources:row.resources.map(({id,name})=>({id,name}))};
      });
    },
    grant(actor, workspace, id, memberId, enabled, serverIds) {
      return within(actor,workspace,providerAdmins,async (db,role) => {
        const row = await store.connection(db,workspace,id,actor,role,'write');
        const args = [workspace,id,memberId];
        if (!enabled || serverIds !== undefined) {
          await db.query(`UPDATE opsdeck_operations SET status='cancelled' WHERE workspace_id=$1 AND connection_id=$2
            AND requester=$3 AND status IN ('pending','approved')`,args);
        }
        await db.query('DELETE FROM opsdeck_server_grants WHERE workspace_id=$1 AND connection_id=$2 AND user_id=$3',args);
        if (enabled) {
          const { rows } = await db.query('SELECT role FROM opsdeck_memberships WHERE workspace_id=$1 AND user_id=$2 FOR SHARE',
            [workspace,memberId]);
          const member = requireRow(rows[0],'Workspace member not found.');
          if (!grantRoles.includes(member.role)) throw new TeamError(400,'Connection grants apply to viewers and operators.');
          if (serverIds !== undefined) {
            const available = new Set(row.resources.map(server=>String(server.id)));
            if (member.role !== 'viewer' || !Array.isArray(serverIds) || serverIds.length > 1000 ||
                !serverIds.every(server=>available.has(server))) throw new TeamError(400,'Select available servers for a viewer.');
            await db.query('DELETE FROM opsdeck_connection_grants WHERE workspace_id=$1 AND connection_id=$2 AND user_id=$3',args);
            await db.query('INSERT INTO opsdeck_server_grants SELECT $1,$2,$3,unnest($4::text[])',
              [...args,[...new Set(serverIds)]]);
          } else await db.query('INSERT INTO opsdeck_connection_grants VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[workspace,id,memberId]);
        } else {
          await db.query('DELETE FROM opsdeck_connection_grants WHERE workspace_id=$1 AND connection_id=$2 AND user_id=$3',
            [workspace,id,memberId]);
        }
        await db.query('UPDATE opsdeck_connections SET revision=revision+1 WHERE workspace_id=$1 AND id=$2',[workspace,id]);
        await audit(db,workspace,actor,serverIds !== undefined ? 'connection.server_access' :
          enabled ? 'connection.grant' : 'connection.revoke',id + '/' + memberId,'success',
          serverIds !== undefined ? {serverIds:[...new Set(serverIds)]} : {});
      });
    }
  };
  return actions;
}
