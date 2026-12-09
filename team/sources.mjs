import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { TeamError, requireRow } from './errors.mjs';
import { audit, grantRoles, providerAdmins } from './store.mjs';
import { pilotLimits } from './target-registry.mjs';
import { postgresRead } from './postgres-reader.mjs';
import { mongoRead } from './mongo-reader.mjs';
import { githubRead } from './github-history.mjs';
import { guidedDatabaseTarget } from './guided-connections.mjs';

const readers = [...providerAdmins,...grantRoles];
const providers = {postgresql:postgresRead,mongodb:mongoRead,github:githubRead};
const auditKey = randomBytes(32);
const emptyRegistry = {targets:new Map(),limits:pilotLimits};
const descriptor = ({id,label,environment,provider}) => ({id,label,environment,provider});
const join = `FROM opsdeck_connections c LEFT JOIN opsdeck_connection_grants g
  ON g.workspace_id=c.workspace_id AND g.connection_id=c.id AND g.user_id=$3
  WHERE c.workspace_id=$1 AND c.target_id IS NOT NULL AND ($2 OR g.user_id IS NOT NULL)`;
const permissions = 'g.user_id IS NOT NULL AS can_read, coalesce(g.query_access,false) AS can_query';

function credentials(provider, input) {
  if (provider === 'github') {
    if (input.password !== undefined) throw new TeamError(400,'Use the registered GitHub App, not a personal token.');
    return 'registered-installation';
  }
  if (typeof input.password !== 'string' || !input.password || Buffer.byteLength(input.password) > 1024 || input.password.includes('\0')) {
    throw new TeamError(400,'Supply the password for the enrolled read-only database identity.');
  }
  return input.password;
}

export function sourceActions(store,vault,registry = emptyRegistry,adapters = providers,controlDatabase) {
  const active = new Set();
  const {targets,limits} = registry;
  const resolve = row => row.guided_target ?? targets.get(row.workspace_id+'/'+row.target_id);
  const available = row => resolve(row)?.digest === row.target_digest;
  const summary = row => ({
    ...descriptor(row),targetId:row.target_id,revision:row.revision,checkedAt:row.last_checked_at,accessError:row.access_error,
    available:available(row),canRead:row.can_read,canQuery:row.can_query
  });
  const within = (ctx,roles,job) => store.within(ctx.actor,ctx.workspace,roles,job);
  async function lookup(db,ctx,id,role,lock = false) {
    const {rows} = await db.query(`SELECT c.*,${permissions} ${join} AND c.id=$4${lock ? ' FOR UPDATE OF c' : ''}`,
      [ctx.workspace,providerAdmins.includes(role),ctx.actor,id]);
    return requireRow(rows[0],'Source not found.');
  }
  function invalidate(workspace,id,actor) {
    for (const work of active) {
      if (work.workspace === workspace && work.id === id && (!actor || work.actor === actor)) work.controller.abort();
    }
  }
  async function dispatch(ctx,target,secret,operation,input,id,job) {
    const key = ctx.workspace+'/'+target.id;
    if (active.size >= 24 || [...active].filter(task => task.key === key).length >= 2) {
      throw new TeamError(429,'Read capacity reached. Try again after the current request.');
    }
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(limits.ms);
    const signal = AbortSignal.any([ctx.signal,deadline,controller.signal]);
    const work = {key,workspace:ctx.workspace,actor:ctx.actor,id,controller};
    const holder = randomUUID();
    let leased = false;
    active.add(work);
    try {
      signal.throwIfAborted();
      leased = await store.claimReadSlot(ctx.workspace,target.id,holder,limits.ms);
      if (!leased) throw new TeamError(429,'Registered target is busy. Retry when a read completes.');
      signal.throwIfAborted();
      const result = await adapters[target.provider](target,secret,operation,input,{signal,limits});
      signal.throwIfAborted();
      await ctx.reauthenticate();
      return await job(result);
    } catch (error) {
      if (deadline.aborted) throw new TeamError(504,'The read deadline expired.');
      if (signal.aborted) throw new TeamError(409,'The read was canceled or access changed.');
      throw error;
    } finally {
      active.delete(work);
      if (leased) await store.releaseReadSlot(ctx.workspace,target.id,holder);
    }
  }

  function registered(row) {
    if (!available(row)) throw new TeamError(409,'Registration changed or was removed. Disconnect and re-enroll this source.');
    return resolve(row);
  }

  async function enroll(ctx,input,mode,id,guided = false) {
    const replace = mode === 'rotate';
    const old = await within(ctx,providerAdmins,async (db,role) => replace ? lookup(db,ctx,id,role) : null);
    const fields = ['password',...(replace ? [] : [guided ? 'target' : 'targetId'])];
    if (Object.keys(input).some(k => !fields.includes(k))) {
      throw new TeamError(400,'Choose an enrolled target; custom destinations are not accepted.');
    }
    if (!guided && !replace && typeof input.targetId !== 'string') throw new TeamError(400,'Choose a registered target.');
    const target = guided ? await guidedDatabaseTarget(ctx.workspace,input.target,controlDatabase) :
      old ? registered(old) : targets.get(ctx.workspace+'/'+input.targetId);
    if (!target) throw new TeamError(404,'Target not registered for this workspace.');
    const secret = credentials(target.provider,input);
    const connection = old ?? {id:randomUUID(),workspace_id:ctx.workspace,provider:target.provider};
    const details = {engine:target.provider,target:target.id,correlationId:randomUUID()};
    const save = () => within(ctx,providerAdmins,async (db,role) => {
      if (mode === 'test') {
        await audit(db,ctx.workspace,ctx.actor,'source.test',target.id,'success',details);
        return {verified:true,checkedAt:new Date().toISOString()};
      }
      const sealed = vault.seal(connection,secret);
      if (old) {
        const current = await lookup(db,ctx,id,role,true);
        if (current.revision !== old.revision) throw new TeamError(409,'Source changed. Retry with current settings.');
        await db.query(`UPDATE opsdeck_connections SET ciphertext=$3,key_version=$4,revision=revision+1,last_checked_at=now(),access_error=NULL
          WHERE workspace_id=$1 AND id=$2`,[ctx.workspace,id,sealed.ciphertext,sealed.key_version]);
      } else {
        const inserted = await db.query(`INSERT INTO opsdeck_connections
          (id,workspace_id,provider,label,environment,key_version,ciphertext,target_id,target_digest,last_checked_at,resource_count,resources,guided_target)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),0,'[]',$10)
          ON CONFLICT (workspace_id,target_id) WHERE target_id IS NOT NULL DO NOTHING`,
        [connection.id,ctx.workspace,target.provider,target.label,target.environment,sealed.key_version,sealed.ciphertext,
          target.id,target.digest,guided ? target : null]);
        if (!inserted.rowCount) throw new TeamError(409,'This target is already enrolled. Use the existing connection.');
      }
      await audit(db,ctx.workspace,ctx.actor,'source.'+mode,connection.id,'success',details);
      return {id:connection.id};
    });
    try { return await dispatch(ctx,target,secret,'test',{},connection.id,save); }
    catch (error) {
      await store.sourceReadFailure(ctx.workspace,ctx.actor,'source.'+mode,connection.id,null,
        {...details,status:error instanceof TeamError ? error.status : 500});
      if (error instanceof TeamError) throw new TeamError(error.status,error.message+' Reference: '+details.correlationId);
      throw error;
    }
  }
  return {
    cancelMember(workspace,member) {
      for (const work of active) if (work.workspace === workspace && work.actor === member) work.controller.abort();
    },
    list(ctx) {
      return within(ctx,readers,async (db,role) => {
        const manager = providerAdmins.includes(role);
        const {rows} = await db.query(`SELECT c.id,c.workspace_id,c.provider,c.label,c.environment,c.target_id,c.target_digest,c.guided_target,c.revision,c.access_error,
          c.last_checked_at,${permissions} ${join} ORDER BY c.label,c.id`,[ctx.workspace,manager,ctx.actor]);
        return {sources:rows.filter(row => manager || available(row)).map(summary),
          targets:manager ? [...targets.values()].filter(t => t.workspace === ctx.workspace).map(descriptor) : [],limits};
      });
    },
    test:(ctx,input) => enroll(ctx,input,'test'),
    create:(ctx,input) => enroll(ctx,input,'create'),
    setup:(ctx,input,test) => enroll(ctx,input,test ? 'test' : 'create',undefined,true),
    async rotate(ctx,id,input) {
      const result = await enroll(ctx,input,'rotate',id);
      invalidate(ctx.workspace,id);
      return result;
    },
    async remove(ctx,id) {
      await within(ctx,providerAdmins,async (db,role) => {
        await lookup(db,ctx,id,role,true);
        await db.query('DELETE FROM opsdeck_connections WHERE workspace_id=$1 AND id=$2',[ctx.workspace,id]);
        await audit(db,ctx.workspace,ctx.actor,'source.disconnect',id);
      });
      invalidate(ctx.workspace,id);
    },
    access(ctx,id) {
      return within(ctx,providerAdmins,async (db,role) => {
        await lookup(db,ctx,id,role);
        const {rows} = await db.query(`SELECT user_id AS "userId",CASE WHEN query_access THEN 'query' ELSE 'read' END AS level
          FROM opsdeck_connection_grants WHERE workspace_id=$1 AND connection_id=$2`,[ctx.workspace,id]);
        return {grants:rows};
      });
    },
    async grant(ctx,id,member,level) {
      if (!['none','read','query'].includes(level)) throw new TeamError(400,'Invalid source access level.');
      await within(ctx,providerAdmins,async (db,role) => {
        const row = await lookup(db,ctx,id,role,true);
        if (level !== 'none') {
          registered(row);
          if (level === 'query' && row.provider === 'github') throw new TeamError(400,'Query access applies only to databases.');
          const membership = await db.query('SELECT role FROM opsdeck_memberships WHERE workspace_id=$1 AND user_id=$2 FOR SHARE',[ctx.workspace,member]);
          if (!readers.includes(requireRow(membership.rows[0],'Workspace member not found.').role)) throw new TeamError(403,'Role not eligible for source access.');
        }
        await db.query('DELETE FROM opsdeck_connection_grants WHERE workspace_id=$1 AND connection_id=$2 AND user_id=$3',[ctx.workspace,id,member]);
        if (level !== 'none') await db.query(`INSERT INTO opsdeck_connection_grants (workspace_id,connection_id,user_id,query_access)
          VALUES ($1,$2,$3,$4)`,[ctx.workspace,id,member,level === 'query']);
        await db.query('UPDATE opsdeck_connections SET revision=revision+1 WHERE workspace_id=$1 AND id=$2',[ctx.workspace,id]);
        await audit(db,ctx.workspace,ctx.actor,'source.access',id+'/'+member,'success',{level});
      });
      invalidate(ctx.workspace,id,member);
    },
    async read(ctx,id,operation,input) {
      function allowed(row) {
        const db = row.provider !== 'github';
        if (!(db ? ['metadata','query'] : ['history','jobs']).includes(operation)) throw new TeamError(404,'Unsupported source operation.');
        if (!row.can_read || (operation === 'query' && !row.can_query)) throw new TeamError(403,'An explicit source grant is required.');
      }
      const row = await within(ctx,readers,(db,role) => lookup(db,ctx,id,role));
      const target = registered(row);
      const started = Date.now();
      const trace = randomUUID();
      const details = {engine:row.provider,correlationId:trace,limits,
        fingerprint:createHmac('sha256',auditKey).update(JSON.stringify(input)).digest('hex')};
      const object = target.objects?.find(o => (o.schema ? o.schema+'.'+o.name : o.name) === input.object);
      if (object) details.object = input.object;
      try {
        allowed(row);
        const keys = operation === 'metadata' ? [] : operation === 'jobs' ? ['runId','attempt','page'] :
          operation === 'history' ? ['repository','workflow','ref','status','from','to','page'] :
          ['object','page','pageSize',...(row.provider === 'postgresql' ? ['sql'] : ['filter','projection','sort'])];
        if (Object.keys(input).some(k => !keys.includes(k))) throw new TeamError(400,'Unsupported read parameters.');
        if (operation === 'query' && !object) throw new TeamError(403,'Choose an approved object.');
        let secret;
        try { secret = vault.open(row); }
        catch { throw new TeamError(424,'Source credentials cannot be opened. Check the keyring or rotate the source credentials.'); }
        return await dispatch(ctx,target,secret,operation,input,id,result => within(ctx,readers,async (db,role) => {
          const current = await lookup(db,ctx,id,role,true);
          allowed(current);
          if (current.revision !== row.revision) throw new TeamError(409,'Source or access changed during the read. Reload and retry.');
          const elapsedMs = Date.now()-started;
          if (elapsedMs >= limits.ms) throw new TeamError(504,'The read deadline expired.');
          const payload = {...result,elapsedMs,checkedAt:new Date().toISOString(),correlationId:trace};
          if (Buffer.byteLength(JSON.stringify(payload)) > limits.bytes) throw new TeamError(413,'Result exceeds the byte limit. Narrow the scope or page size.');
          await db.query('UPDATE opsdeck_connections SET last_checked_at=now(),access_error=NULL WHERE workspace_id=$1 AND id=$2',[ctx.workspace,id]);
          await audit(db,ctx.workspace,ctx.actor,'source.'+operation,id,'success',{...details,elapsedMs,truncated:result.truncated ?? null});
          return payload;
        }));
      } catch (error) {
        await store.sourceReadFailure(ctx.workspace,ctx.actor,'source.'+operation,id,row.revision,
          {...details,elapsedMs:Date.now()-started,status:error instanceof TeamError ? error.status : 500});
        if (error instanceof TeamError) throw new TeamError(error.status,error.message+' Reference: '+trace);
        throw error;
      }
    }
  };
}
