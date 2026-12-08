import { randomUUID } from 'node:crypto';
import { TeamError, requireRow } from './errors.mjs';
import { audit, grantRoles, providerAdmins } from './store.mjs';
import { managedDatabaseProviders } from './managed-database-providers.mjs';
import { inEnvironment } from '../public/team-routes.js';

const roles = [...providerAdmins,...grantRoles];
const summary = ({id,label,engine,provider,environment}) => ({id,label,engine,provider,environment});

export function managedDatabaseActions(store, registry, sources, providers = managedDatabaseProviders) {
  const entries = registry?.managedDatabases ?? new Map();
  const active = new Set();
  const canRead = (item,actor,role) => providerAdmins.includes(role) || item.readers.includes(actor);
  const within = (ctx,job) => store.within(ctx.actor,ctx.workspace,roles,job);
  const select = (ctx,environment,id,afterRead = false) => within(ctx,async (db,role)=>{
    const item = entries.get(ctx.workspace+'/'+id);
    const authorized = requireRow(item && inEnvironment(item,environment) && canRead(item,ctx.actor,role) ? item : null,
      'Managed database not found.');
    if (afterRead) await audit(db,ctx.workspace,ctx.actor,'managed-database.read',id);
    return authorized;
  });

  return {
    list(ctx,environment) {
      return within(ctx,async (_db,role)=>({databases:[...entries.values()]
        .filter(item=>item.workspace===ctx.workspace && inEnvironment(item,environment) && canRead(item,ctx.actor,role))
        .map(summary).sort((a,b)=>a.label.localeCompare(b.label) || a.id.localeCompare(b.id))}));
    },
    async detail(ctx,environment,id) {
      const item = await select(ctx,environment,id);
      if (active.size>=12) throw new TeamError(429,'Managed database read capacity reached. Try again shortly.');
      const slot = randomUUID(), key = 'managed-db/'+id, maxMs = 12_000;
      const deadline = AbortSignal.timeout(maxMs);
      const signal = AbortSignal.any([ctx.signal,deadline]);
      let leased = false;
      active.add(slot);
      try {
        leased = await store.claimReadSlot(ctx.workspace,key,slot,maxMs);
        if (!leased) throw new TeamError(429,'This managed database is busy. Try again shortly.');
        signal.throwIfAborted();
        const {endpoints,...details} = await providers[item.provider](item,signal);
        signal.throwIfAborted();
        await ctx.reauthenticate();
        let sourceId = null;
        if (item.sourceTarget) {
          const target = registry.targets.get(ctx.workspace+'/'+item.sourceTarget);
          if (target && endpoints.some(endpoint=>endpoint.host===target.host && endpoint.port===target.port)) {
            const {sources:catalog} = await sources.list(ctx);
            sourceId = catalog.find(source=>source.targetId===item.sourceTarget && source.available && source.canRead)?.id ?? null;
          }
        }
        signal.throwIfAborted();
        await select(ctx,environment,id,true);
        return {database:{...summary(item),...details,resourceId:item.resourceId,checkedAt:new Date().toISOString(),sourceId}};
      } catch(error) {
        if (ctx.signal.aborted) throw new TeamError(409,'Managed database read was canceled.');
        if (deadline.aborted) throw new TeamError(504,'Managed database read timed out.');
        throw error;
      } finally {
        active.delete(slot);
        if (leased) await store.releaseReadSlot(ctx.workspace,key,slot);
      }
    }
  };
}
